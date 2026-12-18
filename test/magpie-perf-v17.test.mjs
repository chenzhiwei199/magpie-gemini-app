import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { createOpenCodeAuthHook } from '../extensions/opencode/auth.js';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { renderPanel } from '../extensions/opencode/reuse-panel.mjs';
import { uploadNativeImages, clearUploadSessionPool } from '../src/gateway/image-upload.mjs';
import { lengthDelimited as f, varintField as v } from '../native-wire/protobuf.mjs';

const CODEX_HEADERS = {
  'x-magpie-caller-agent': 'codex',
  'x-magpie-session': '00000000-0000-4000-a000-000000000017',
};

const TOOL_DECL = [{
  type: 'function',
  function: {
    name: 'exec_command',
    parameters: {
      type: 'object',
      properties: { cmd: { type: 'string' } },
      required: ['cmd'],
    },
  },
}];

function carbonFrame({ text = null, thoughtStep = null, modelThoughtBytes = 0, complete = false, handle = null, responseId = 'resp-v17' } = {}) {
  const modelParts = [f(1, Buffer.from(responseId))];
  if (text !== null) modelParts.push(f(2, f(1, Buffer.from(text))));
  if (modelThoughtBytes > 0) modelParts.push(f(12, f(1, Buffer.alloc(modelThoughtBytes, 0x61))));
  const parts = [];
  if (text !== null || modelThoughtBytes > 0) parts.push(f(1, Buffer.concat(modelParts)));
  if (thoughtStep !== null) parts.push(f(6, Buffer.from(thoughtStep)));
  if (complete) parts.push(v(9, 1));
  parts.push(f(30, Buffer.from('Used Carbon High model')));
  parts.push(v(41, 8));
  parts.push(v(42, 2));
  const body = f(1003, f(1, Buffer.concat(parts)));
  if (!handle) return body;
  const cont = f(1014, f(1, Buffer.concat([
    f(1, Buffer.from(handle.c)),
    f(2, Buffer.from(handle.r)),
    f(3, Buffer.from(handle.rc)),
  ])));
  return Buffer.concat([body, cont]);
}

function parseSse(raw) {
  const chunks = [];
  for (const block of raw.split('\n\n')) {
    const line = block.trim();
    if (!line.startsWith('data: ')) continue;
    const payload = line.slice(6);
    if (payload === '[DONE]') continue;
    chunks.push(JSON.parse(payload));
  }
  let content = '';
  const calls = [];
  let error = null;
  let finishReason = null;
  let incomplete = false;
  for (const chunk of chunks) {
    if (chunk.error) error = chunk.error;
    if (chunk.incomplete) incomplete = true;
    const choice = chunk.choices?.[0];
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    const d = choice?.delta;
    if (d?.content) content += d.content;
    if (d?.tool_calls) calls.push(...d.tool_calls);
  }
  return { chunks, content, calls, error, finishReason, incomplete };
}

test('OAuth refresh and loader rebuild preserve temporaryTurns, context-reference blobCache, and tier cache while isolating switch/logout', async () => {
  let clock = Date.now();
  let cred = { type: 'oauth', refresh: 'r-initial', access: 'a-initial', expires: clock + 3600_000 };
  let tierRpcCalls = 0;
  let refreshCalls = 0;
  let uploads = 0;
  const observedTurns = [];
  const handle1 = { c: 'conv-r', r: 'req-1', rc: 'rc-1' };
  const handle2 = { c: 'conv-r', r: 'req-2', rc: 'rc-2' };

  const { auth } = createOpenCodeAuthHook({
    now: () => clock,
    useContextReferences: () => true,
    fetchGoogleSubscription: async () => { tierRpcCalls++; return { payload: v(21, 3) }; },
    refreshNativeCredential: async (_cfg, refresh) => {
      refreshCalls++;
      return {
        accessToken: `a-rotated-${refreshCalls}`,
        refreshToken: `${refresh}-rot${refreshCalls}`,
        expiresInSeconds: 3600,
      };
    },
    client: {
      auth: {
        set: async ({ body }) => { cred = body; },
      },
    },
    uploadImages: async (_token, docs) => docs.map(d => ({ mimeType: d.mimeType, blobId: `blob-${++uploads}` })),
    openTurn: (_token, opts) => {
      const idx = observedTurns.push(opts);
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 256, requestBytes: opts.continuation ? 640 : 4096 }),
        events: (async function* () {
          yield {
            type: 'frame',
            bytes: carbonFrame({
              text: `Reply ${idx}`,
              complete: true,
              handle: idx === 1 ? handle1 : handle2,
            }),
          };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  const systemMsg = { role: 'system', content: 'System policy ' + 'rule line '.repeat(1200) };
  const bigUserMsg = { role: 'user', content: 'Large transcript ' + 'history record line\n'.repeat(3500) };
  const baseHistory = [systemMsg, bigUserMsg, { role: 'assistant', content: 'Ack' }, { role: 'user', content: 'Step 1' }];

  // Loader 1: seeds context-reference blobCache + parent handle1
  const loaded1 = await auth.loader(async () => cred);
  const r1 = await loaded1.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({ model: 'gemini-carbon', stream: false, messages: baseHistory }),
  });
  assert.equal(r1.status, 200);
  assert.equal(uploads, 2, 'initial turn uploads policy + completed history chunk');
  assert.equal(tierRpcCalls, 1);

  // Expire access token -> triggers OAuth refresh + refresh-token rotation + client.auth.set
  clock += 3600_000;
  const extHistory1 = [...baseHistory, { role: 'assistant', content: 'Reply 1' }, { role: 'user', content: 'Step 2 after refresh' }];
  const r2 = await loaded1.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({ model: 'gemini-carbon', stream: false, messages: extHistory1 }),
  });
  assert.equal(r2.status, 200);
  assert.equal(refreshCalls, 1);
  assert.equal(cred.refresh, 'r-initial-rot1');
  assert.ok(observedTurns[1].continuation, 'in-loader OAuth refresh must keep parent continuation');

  // Simulate Magpie forgetAccount(key): rebuild a brand-new loader from rotated cred
  const loaded2 = await auth.loader(async () => cred);
  const tierBeforeLoader2 = tierRpcCalls;
  const extHistory2 = [...extHistory1, { role: 'assistant', content: 'Reply 2' }, { role: 'user', content: 'Step 3 on rebuilt loader' }];
  const r3 = await loaded2.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({ model: 'gemini-carbon', stream: false, messages: extHistory2 }),
  });
  assert.equal(r3.status, 200);
  assert.ok(observedTurns[2].continuation, 'rebuilt loader after token refresh must preserve parent continuation');
  assert.equal(tierRpcCalls, tierBeforeLoader2, 'rebuilt loader reuses verified tier without extra RPC');

  // Force full context-references path (edited history) on rebuilt loader with rotated access token -> must reuse cached blobIds!
  const editedHistory = [systemMsg, bigUserMsg, { role: 'assistant', content: 'Edited Ack' }, { role: 'user', content: 'Branch question' }];
  const r4 = await loaded2.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({ model: 'gemini-carbon', stream: false, messages: editedHistory }),
  });
  assert.equal(r4.status, 200);
  assert.equal(observedTurns[3].continuation, undefined);
  assert.equal(uploads, 2, 'rotated accessToken on rebuilt loader must reuse both cached context-reference blobs');

  // Account switch -> must isolate continuation and blobCache
  cred = { type: 'oauth', refresh: 'r-second-account', access: 'a-second-account', expires: clock + 3600_000 };
  const loadedOther = await auth.loader(async () => cred);
  const extEdited = [...editedHistory, { role: 'assistant', content: 'Reply 4' }, { role: 'user', content: 'Other account step' }];
  const r5 = await loadedOther.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({ model: 'gemini-carbon', stream: false, messages: extEdited }),
  });
  assert.equal(r5.status, 200);
  assert.equal(observedTurns[4].continuation, undefined, 'different account must never inherit prior account continuation');
  assert.equal(uploads, 4, 'different account must upload under isolated blobCache scope');

  // Sign-out evicts account state cleanly
  const signedOutCred = cred;
  cred = null;
  const rOut = await loadedOther.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({ model: 'gemini-carbon', stream: false, messages: extEdited }),
  });
  assert.equal(rOut.status, 401);
  cred = signedOutCred;
  const loadedRelogin = await auth.loader(async () => cred);
  const r6 = await loadedRelogin.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({ model: 'gemini-carbon', stream: false, messages: editedHistory }),
  });
  assert.equal(r6.status, 200);
  assert.equal(uploads, 6, 'sign-out must evict cached blobs before re-login');
});

test('post-tool thinking progress keeps turn alive to seal parent continuation, while exceeding maxPostToolThoughtHoldMs still salvages tool call', async () => {
  const turns = [];
  let seq = 0;
  const parentHandle = { c: 'conv-pt', r: 'req-pt', rc: 'rc-pt' };
  const toolText = '先检查目录。\n```tool_call\n{"name":"exec_command","arguments":{"cmd":"pwd"}}\n```\n';

  const fetcher = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accountEpoch: 1, subscriptionTier: 'ultra', accessToken: 'tok-pt' }),
    postToolIdleMs: 55,
    maxPostToolThoughtHoldMs: 260,
    keepaliveMs: 0,
    openTurn: (_token, opts) => {
      const n = ++seq;
      turns.push(opts);
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 512, requestBytes: opts.continuation ? 420 : 2048 }),
        events: (async function* () {
          if (n === 1) {
            yield { type: 'frame', bytes: carbonFrame({ text: toolText, complete: false, handle: parentHandle }) };
            await sleep(35);
            yield { type: 'frame', bytes: carbonFrame({ thoughtStep: '\n1Verifying command safety step 1' }) };
            await sleep(35);
            yield { type: 'frame', bytes: carbonFrame({ modelThoughtBytes: 128 }) };
            await sleep(35);
            yield { type: 'frame', bytes: carbonFrame({ modelThoughtBytes: 256 }) };
            await sleep(20);
            yield { type: 'frame', bytes: carbonFrame({ text: toolText, complete: true, handle: parentHandle }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          yield { type: 'frame', bytes: carbonFrame({ text: '目录校验完成。', complete: true }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  const msg1 = [{ role: 'user', content: '检查当前工作区' }];
  const r1 = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({ model: 'gemini-carbon', stream: true, tools: TOOL_DECL, messages: msg1 }),
  });
  assert.equal(r1.status, 200);
  const sse1 = parseSse(await r1.text());
  assert.equal(sse1.incomplete, false, 'active post-tool thoughts should reach clean completion');
  assert.equal(sse1.calls.length, 1);
  assert.equal(sse1.finishReason, 'tool_calls');

  const msg2 = [
    ...msg1,
    { role: 'assistant', content: sse1.content, tool_calls: [{ id: sse1.calls[0].id, type: 'function', function: sse1.calls[0].function }] },
    { role: 'tool', tool_call_id: sse1.calls[0].id, content: '/tmp/workspace' },
  ];
  const r2 = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({ model: 'gemini-carbon', stream: true, tools: TOOL_DECL, messages: msg2 }),
  });
  assert.equal(r2.status, 200);
  assert.ok(turns[1].continuation, 'sealed post-tool turn must commit parent continuation handle');

  // Cap test: endless post-tool thoughts hit maxPostToolThoughtHoldMs, salvaging tool call without hanging or committing parent
  let capTurns = 0;
  const cappedFetcher = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accountEpoch: 1, subscriptionTier: 'ultra', accessToken: 'tok-cap' }),
    postToolIdleMs: 60,
    maxPostToolThoughtHoldMs: 90,
    keepaliveMs: 0,
    openTurn: (_token, opts) => {
      capTurns++;
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: null, ended: false, receivedBytes: 512, requestBytes: opts.continuation ? 420 : 2048 }),
        events: (async function* () {
          yield { type: 'frame', bytes: carbonFrame({ text: toolText, complete: false, handle: parentHandle }) };
          for (let i = 1; i <= 10; i++) {
            await sleep(25);
            yield { type: 'frame', bytes: carbonFrame({ thoughtStep: `\n${i}Endless thought step ${i}` }) };
          }
        })(),
      };
    },
  });
  const rCap = await cappedFetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({ model: 'gemini-carbon', stream: true, tools: TOOL_DECL, messages: msg1 }),
  });
  assert.equal(rCap.status, 200);
  const sseCap = parseSse(await rCap.text());
  assert.equal(capTurns, 1);
  assert.equal(sseCap.calls.length, 1);
  assert.equal(sseCap.incomplete, true);
});

test('slow INCOMPLETE_NATIVE_RESPONSE skips duplicate in-plugin retry, emits clear diagnostic message, and preserves reuse-panel log format', async () => {
  const logs = [];
  const origError = console.error;
  console.error = (...args) => logs.push(args.map(String).join(' '));
  try {
    let slowCalls = 0;
    const slowFetcher = createOpenCodeFetch({
      resolveAccessToken: async () => ({ accountEpoch: 1, subscriptionTier: 'ultra', accessToken: 'tok-inc' }),
      timeoutMs: 2000,
      maxTransportRetryElapsedMs: 45,
      minRetryRemainingMs: 50,
      keepaliveMs: 0,
      openTurn: () => {
        slowCalls++;
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 4096, requestBytes: 1024 }),
          events: (async function* () {
            yield { type: 'frame', bytes: carbonFrame({ text: '```tool_call\n{"name":"exec_command","arguments":{"cmd":"ls"}}', complete: false }) };
            await sleep(70);
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })(),
        };
      },
    });

    const res = await slowFetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: CODEX_HEADERS,
      body: JSON.stringify({ model: 'gemini-carbon', stream: true, tools: TOOL_DECL, messages: [{ role: 'user', content: 'run' }] }),
    });
    assert.equal(res.status, 200);
    const sse = parseSse(await res.text());
    assert.equal(slowCalls, 1, 'slow unsealed stream must not double latency with an in-plugin retry');
    assert.equal(sse.error?.code, 'INCOMPLETE_NATIVE_RESPONSE');
    assert.match(sse.error?.message ?? '', /closed the stream before marking the response complete after 1 upstream frames \(INCOMPLETE_NATIVE_RESPONSE\)/);
    assert.doesNotMatch(sse.error?.message ?? '', /Native response failed verification/);

    const timingLine = logs.find(l => l.includes('[gemini-app/timing]'));
    assert.ok(timingLine);
    const timingJson = JSON.parse(timingLine.slice(timingLine.indexOf('{')));
    assert.equal(timingJson.error_code, 'INCOMPLETE_NATIVE_RESPONSE');
    assert.equal(timingJson.frames, 1);
    assert.equal(timingJson.rx_bytes, 4096);
    assert.ok(timingJson.raw_text_bytes > 0);

    const html = renderPanel(logs.join('\n'));
    assert.match(html, /本地续接尝试率/);
  } finally {
    console.error = origError;
  }
});

test('uploadNativeImages reuses healthy pooled HTTP/2 session and evicts session after GOAWAY', async () => {
  clearUploadSessionPool();
  let connects = 0;
  const sessions = [];
  const mockConnect = () => {
    connects++;
    const client = new EventEmitter();
    client.destroyed = false;
    client.closed = false;
    client.destroy = () => { client.destroyed = true; client.closed = true; };
    client.request = (headers) => {
      const stream = new EventEmitter();
      stream.rstCode = 0;
      stream.close = () => {};
      stream.end = () => {
        queueMicrotask(() => {
          if (headers[':method'] === 'POST') {
            stream.emit('response', {
              ':status': 200,
              'x-goog-upload-status': 'active',
              'x-goog-upload-url': 'https://push.clients6.google.com/upload/?upload_id=u1',
            });
            stream.emit('end');
            stream.emit('close');
          } else {
            stream.emit('response', {
              ':status': 200,
              'x-goog-upload-status': 'final',
            });
            stream.emit('data', Buffer.from(`blob-${connects}`));
            stream.emit('end');
            stream.emit('close');
          }
        });
      };
      return stream;
    };
    sessions.push(client);
    return client;
  };

  try {
    const doc = [{ mimeType: 'text/plain', data: Buffer.from('context chunk') }];
    const out1 = await uploadNativeImages('tok-1', doc, {}, { connect: mockConnect, poolSessions: true });
    const out2 = await uploadNativeImages('tok-2', doc, {}, { connect: mockConnect, poolSessions: true });
    assert.equal(connects, 1, 'healthy upload session should be reused across sequential batches');
    assert.equal(out1[0].blobId, 'blob-1');
    assert.equal(out2[0].blobId, 'blob-1');

    // Simulate server GOAWAY while idle -> next batch opens a fresh session
    sessions[0].emit('goaway');
    const out3 = await uploadNativeImages('tok-2', doc, {}, { connect: mockConnect, poolSessions: true });
    assert.equal(connects, 2, 'idle session receiving GOAWAY must be evicted and replaced');
    assert.equal(out3[0].blobId, 'blob-2');
  } finally {
    clearUploadSessionPool();
  }
});

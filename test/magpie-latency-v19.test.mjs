import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { gunzipSync } from 'node:zlib';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import {
  openDirectTurn,
  clearNativeSessionPool,
  MIN_COMPRESS_REQUEST_BYTES,
} from '../src/gateway/native-transport.mjs';
import { frameGrpcMessage } from '../native-wire/robin-current.mjs';
import { lengthDelimited as f, varintField as v, parse } from '../native-wire/protobuf.mjs';

const CODEX_HEADERS = {
  'x-magpie-caller-agent': 'codex',
  'x-magpie-session': '00000000-0000-4000-a000-000000000019',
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

function buildStepCard({ title = null, subtitle = null, collapsed = 0 } = {}) {
  const sub = [];
  if (title !== null) sub.push(f(9, Buffer.from(title, 'utf8')));
  if (subtitle !== null) sub.push(f(10, Buffer.from(subtitle, 'utf8')));
  if (collapsed) sub.push(v(14, collapsed));
  return f(6, f(13, Buffer.concat(sub)));
}

function buildWireFrame({
  text = null,
  cards = [],
  complete = false,
  attribution = 'Used Neon High model',
  mode = 3,
  thinkingLevel = 2,
  handle = null,
  responseId = 'resp-v19',
} = {}) {
  const parts = [];
  if (text !== null) {
    const modelParts = [
      f(1, Buffer.from(responseId, 'utf8')),
      f(2, f(1, Buffer.from(text, 'utf8'))),
    ];
    parts.push(f(1, Buffer.concat(modelParts)));
  }
  for (const card of cards) parts.push(card);
  if (complete) parts.push(v(9, 1));
  if (attribution !== null) parts.push(f(30, Buffer.from(attribution, 'utf8')));
  if (mode !== null) parts.push(v(41, mode));
  if (thinkingLevel !== null) parts.push(v(42, thinkingLevel));
  const body = f(1003, f(1, Buffer.concat(parts)));
  if (!handle) return body;
  const cont = f(1014, f(1, Buffer.concat([
    f(1, Buffer.from(handle.c, 'utf8')),
    f(2, Buffer.from(handle.r, 'utf8')),
    f(3, Buffer.from(handle.rc, 'utf8')),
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
  let finishReason = null;
  for (const chunk of chunks) {
    const choice = chunk.choices?.[0];
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    const d = choice?.delta;
    if (d?.content) content += d.content;
    if (d?.tool_calls) calls.push(...d.tool_calls);
  }
  return { chunks, content, calls, finishReason };
}

function makeFakeHttp2Session({ failNextRequest = false } = {}) {
  const session = new EventEmitter();
  session.closed = false;
  session.destroyed = false;
  session.connecting = false;
  session.socket = null;
  session.requests = [];
  session.failNextRequest = failNextRequest;
  session.ping = (cb) => { setTimeout(() => cb(null, 1), 1); return true; };
  session.request = (headers) => {
    const req = new EventEmitter();
    req.headers = headers;
    req.rstCode = 0;
    req.closed = false;
    req.close = () => { req.closed = true; };
    req.end = (wire) => {
      req.wire = wire;
      if (session.failNextRequest) {
        session.failNextRequest = false;
        queueMicrotask(() => {
          req.rstCode = 2;
          req.emit('error', new Error('stale pooled stream reset'));
        });
        return;
      }
      queueMicrotask(() => {
        req.emit('response', { ':status': 200 });
        req.emit('data', frameGrpcMessage(buildWireFrame({ text: 'ok', complete: true })));
        req.emit('trailers', { 'grpc-status': '0' });
        req.emit('end');
      });
    };
    session.requests.push(req);
    return req;
  };
  session.close = () => {
    session.closed = true;
    session.emit('close');
  };
  session.destroy = () => {
    session.destroyed = true;
    session.closed = true;
  };
  return session;
}

test('openDirectTurn pools healthy HTTP/2 sessions per token, isolates accounts, and transparently reconnects stale idle sessions', async () => {
  clearNativeSessionPool();
  const created = [];
  const connect = () => {
    const s = makeFakeHttp2Session();
    created.push(s);
    return s;
  };

  try {
    // Turn 1 warms session for token-A
    const t1 = openDirectTurn('token-A', { messages: [{ role: 'user', content: 'turn 1' }] }, { connect, poolSessions: true });
    for await (const _ of t1.events) {}
    t1.cancel();
    assert.equal(created.length, 1);
    assert.equal(created[0].closed, false, 'cleanly finished session must stay open in pool');

    // Turn 2 with same token reuses pooled session
    const t2 = openDirectTurn('token-A', { messages: [{ role: 'user', content: 'turn 2' }] }, { connect, poolSessions: true });
    for await (const _ of t2.events) {}
    t2.cancel();
    assert.equal(created.length, 1, 'second turn on same account must reuse warm HTTP/2 session');
    assert.equal(created[0].requests.length, 2);

    // Different account token must NOT reuse token-A's HTTP/2 connection
    const tOther = openDirectTurn('token-B', { messages: [{ role: 'user', content: 'other account' }] }, { connect, poolSessions: true });
    for await (const _ of tOther.events) {}
    tOther.cancel();
    assert.equal(created.length, 2, 'distinct account token must open isolated HTTP/2 session');

    // Simulate stale NAT drop on token-A's pooled session before headers: must transparently dial fresh session
    created[0].failNextRequest = true;
    const t3 = openDirectTurn('token-A', { messages: [{ role: 'user', content: 'turn 3 after idle drop' }] }, { connect, poolSessions: true });
    let frames = 0;
    for await (const ev of t3.events) {
      if (ev.type === 'frame') frames++;
    }
    t3.cancel();
    assert.equal(frames, 1, 'stale pooled session failure before headers must transparently reconnect');
    assert.equal(created.length, 3);
    assert.equal(created[0].destroyed, true, 'stale pooled session must be destroyed');
    assert.equal(created[2].closed, false, 'replacement healthy session enters pool');

    // Peer GOAWAY evicts session from pool
    created[2].emit('goaway', 0, 0, Buffer.alloc(0));
    assert.equal(created[2].destroyed, true);
  } finally {
    clearNativeSessionPool();
  }
});

test('64KB Turn-1 prompt skips 1-doc context-reference upload, compresses via 16KB gRPC gzip threshold, and seals Turn-2 delta continuation', async () => {
  assert.equal(MIN_COMPRESS_REQUEST_BYTES, 16 * 1024);
  const policy62KB = 'System instruction line for Codex agent.\n'.repeat(1580);
  let wire;
  let reqHeaders;
  const directTurn = openDirectTurn('tok-gzip', {
    singleText: true,
    compressRequest: true,
    messages: [{ role: 'user', content: policy62KB + '\n你好呀' }],
  }, {
    connect: () => Object.assign(new EventEmitter(), {
      request(h) {
        reqHeaders = h;
        return Object.assign(new EventEmitter(), { end(buf) { wire = buf; } });
      },
    }),
  });
  directTurn.cancel();
  assert.equal(reqHeaders['grpc-encoding'], 'gzip', '62KB Turn-1 prompt must enable gRPC gzip');
  assert.ok(wire.length < 16 * 1024, `expected compressed wire < 16KB, got ${wire.length}`);
  const flag1 = wire[5 + wire.readUInt32BE(1)];
  assert.equal(flag1, 1);
  const len1 = wire.readUInt32BE(5 + wire.readUInt32BE(1) + 1);
  const raw1 = gunzipSync(wire.subarray(5 + wire.readUInt32BE(1) + 5, 5 + wire.readUInt32BE(1) + 5 + len1));
  assert.ok(parse(parse(raw1).find(x => x.number === 1007).payload).find(x => x.number === 1).payload.toString('utf8').endsWith('你好呀'));

  // End-to-end through createOpenCodeFetch with useContextReferences enabled
  let uploads = 0;
  const observedTurns = [];
  const handle1 = { c: 'conv-fast1', r: 'req-fast1', rc: 'rc-fast1' };
  const fetcher = createOpenCodeFetch({
    useContextReferences: () => true,
    resolveAccessToken: async () => ({ accountEpoch: 1, subscriptionTier: 'ultra', accessToken: 'tok-fast' }),
    uploadImages: async (_tok, docs) => docs.map(d => ({ mimeType: d.mimeType, blobId: `blob-${++uploads}` })),
    keepaliveMs: 0,
    openTurn: (_tok, opts) => {
      observedTurns.push(opts);
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 256, requestBytes: opts.continuation ? 520 : 4200 }),
        events: (async function* () {
          yield { type: 'frame', bytes: buildWireFrame({ text: '你好呀！有什么需要帮忙的吗？', complete: true, handle: handle1 }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  // Turn 1: 63KB system prompt + short greeting -> 0 uploads, inline compressed prompt
  const turn1Msgs = [
    { role: 'system', content: policy62KB },
    { role: 'user', content: '你好呀' },
  ];
  const r1 = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({ model: 'gemini-neon', stream: true, tools: TOOL_DECL, messages: turn1Msgs }),
  });
  assert.equal(r1.status, 200);
  assert.equal(parseSse(await r1.text()).content, '你好呀！有什么需要帮忙的吗？');
  assert.equal(uploads, 0, 'Turn-1 <128KB prompt with no prior history chunks must skip cold attachment upload');
  assert.equal(observedTurns[0].images.length, 0);
  assert.equal(observedTurns[0].compressRequest, true);

  // Turn 2: native delta continuation still works seamlessly
  const r2 = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      tools: TOOL_DECL,
      messages: [
        ...turn1Msgs,
        { role: 'assistant', content: '你好呀！有什么需要帮忙的吗？' },
        { role: 'user', content: '你也好呀' },
      ],
    }),
  });
  assert.equal(r2.status, 200);
  await r2.text();
  assert.ok(observedTurns[1].continuation, 'Turn 2 must use sealed parent continuation handle');
  assert.equal(uploads, 0);

  // Single huge >=128KB turn without parent still uses context-references
  const hugeSessionHeaders = { ...CODEX_HEADERS, 'x-magpie-session': '00000000-0000-4000-a000-000000000119' };
  const rHuge = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: hugeSessionHeaders,
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [
        { role: 'system', content: 'Policy line.\n'.repeat(11000) },
        { role: 'user', content: 'Analyze large inline spec' },
      ],
    }),
  });
  assert.equal(rHuge.status, 200);
  assert.equal(uploads, 1, '>=128KB turn without parent still offloads policy via contextReferences');
});

test('short <=512B greeting streams immediately on post-answer collapsed chip before field 9 seal, while tool calls and soft errors stay held for recovery', async () => {
  let releaseSeal;
  const sealGate = new Promise(r => { releaseSeal = r; });
  const handle1 = { c: 'conv-chip', r: 'req-chip', rc: 'rc-chip' };
  const greeting = '你好呀！有什么需要帮忙的吗？';

  const fetcher = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accountEpoch: 1, subscriptionTier: 'ultra', accessToken: 'tok-chip' }),
    keepaliveMs: 0,
    openTurn: () => ({
      cancel() {},
      getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 512, requestBytes: 1024 }),
      events: (async function* () {
        yield { type: 'frame', bytes: buildWireFrame({ text: greeting, complete: false }) };
        yield {
          type: 'frame',
          bytes: buildWireFrame({
            cards: [buildStepCard({ title: 'Answered greeting', collapsed: 1 })],
            attribution: 'Used Legacy model',
            mode: null,
            thinkingLevel: null,
            complete: false,
          }),
        };
        await sealGate;
        yield { type: 'frame', bytes: buildWireFrame({ text: greeting, complete: true, handle: handle1 }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });

  const res = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      tools: TOOL_DECL,
      messages: [{ role: 'user', content: '你好呀' }],
    }),
  });
  assert.equal(res.status, 200);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let earlySse = '';
  while (!earlySse.includes(greeting)) {
    const { value, done } = await reader.read();
    assert.equal(done, false, 'short greeting must stream immediately on collapsed chip before sealGate');
    earlySse += decoder.decode(value, { stream: true });
  }
  assert.equal(parseSse(earlySse).content, greeting);

  releaseSeal();
  let fullRaw = earlySse;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    fullRaw += decoder.decode(value, { stream: true });
  }
  assert.equal(parseSse(fullRaw).content, greeting);

  // Negative guard: soft-error boilerplate + collapsed chip must stay held and auto-recover on attempt 2
  let softAttempts = 0;
  const softFetcher = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accountEpoch: 1, subscriptionTier: 'ultra', accessToken: 'tok-soft' }),
    keepaliveMs: 0,
    openTurn: () => {
      const attempt = ++softAttempts;
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 300, requestBytes: 800 }),
        events: (async function* () {
          if (attempt === 1) {
            const boiler = 'I encountered an error doing what you asked. Could you try again?';
            yield { type: 'frame', bytes: buildWireFrame({ text: boiler, complete: false }) };
            yield { type: 'frame', bytes: buildWireFrame({ cards: [buildStepCard({ title: 'Done', collapsed: 1 })], attribution: 'Used Legacy model', mode: null, thinkingLevel: null }) };
            yield { type: 'frame', bytes: buildWireFrame({ text: boiler, complete: true }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          yield { type: 'frame', bytes: buildWireFrame({ text: 'Recovered clean reply.', complete: true }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const softRes = await softFetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({ model: 'gemini-neon', stream: true, tools: TOOL_DECL, messages: [{ role: 'user', content: 'Check status' }] }),
  });
  assert.equal(softRes.status, 200);
  const softParsed = parseSse(await softRes.text());
  assert.equal(softAttempts, 2, 'soft-error boilerplate must remain held across collapsed chip and retry');
  assert.equal(softParsed.content, 'Recovered clean reply.');
});

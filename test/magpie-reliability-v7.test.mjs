import test from 'node:test';
import assert from 'node:assert/strict';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { stripLeakedGroundingPrompt } from '../src/gateway/output-recovery.mjs';
import { lengthDelimited as f, varintField as v } from '../native-wire/protobuf.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const CODEX_HEADERS = {
  'x-magpie-caller-agent': 'codex',
  'x-magpie-session': '00000000-0000-4000-a000-000000000077',
};

const TEST_TOOLS = [{
  type: 'function',
  function: {
    name: 'exec_command',
    description: 'run shell command',
    parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
  },
}];

function neonFrame({ text = null, thoughtStep = null, complete = false, handle = null, responseId = 'resp-v7' } = {}) {
  const parts = [];
  if (text !== null) {
    parts.push(f(1, Buffer.concat([
      f(1, Buffer.from(responseId)),
      f(2, f(1, Buffer.from(text))),
    ])));
  }
  if (thoughtStep !== null) {
    parts.push(f(6, Buffer.from(thoughtStep)));
  }
  if (complete) parts.push(v(9, 1));
  parts.push(f(30, Buffer.from('Used 4 Neon High model')));
  parts.push(v(41, 3));
  parts.push(v(42, 2));
  const body = f(1003, f(1, Buffer.concat(parts)));
  if (!handle) return body;
  const cont = f(1014, f(1, Buffer.concat([f(1, Buffer.from(handle.c)), f(2, Buffer.from(handle.r)), f(3, Buffer.from(handle.rc))])));
  return Buffer.concat([body, cont]);
}

function parseSse(raw) {
  const chunks = [];
  let keepalives = 0;
  let done = false;
  for (const block of raw.split('\n\n')) {
    const line = block.trim();
    if (!line) continue;
    if (line === ': keepalive') { keepalives++; continue; }
    if (!line.startsWith('data: ')) continue;
    const data = line.slice(6);
    if (data === '[DONE]') { done = true; continue; }
    chunks.push(JSON.parse(data));
  }
  let content = '';
  const calls = [];
  let error = null;
  let roles = 0;
  for (const chunk of chunks) {
    if (chunk.error) error = chunk.error;
    const d = chunk.choices?.[0]?.delta;
    if (!d) continue;
    if (d.role) roles++;
    if (d.content) content += d.content;
    if (d.tool_calls) calls.push(...d.tool_calls);
  }
  return { chunks, keepalives, done, content, calls, error, roles };
}

const LEAKED_GROUNDING_SAMPLE =
  '\n\n\n\n\n\n 방금\nsystem\n' +
  'Do NOT issue search queries to the google search tool for this prompt unless the user explicitly asks for it.\n' +
  '**Citation guidelines** If your response uses information from the provided sources above, *always* cite them in your response.\n' +
  '  Your responses must include citations according to these strict guidelines:\n' +
  '  * **Source Requirement:** Any information derived from provided sources MUST be cited. Append the citation directly after the relevant sentence or phrase.\n' +
  '  * **Bullet Point Citations:** When using bullet points, each individual piece of information (sentence or phrase) within a bullet point must be cited separately.\n' +
  '  * **Citation Format:** Use "" to indicate source \'x\'. For multiple sources, use "". Do not refer to sources by index in any other way besides this format.\n' +
  '  * **Accuracy and Support:** Each citation must fully and accurately support the preceding sentence. Do not misrepresent, misinterpret, or fabricate information from the source.\n' +
  '  * **Contextual Reliance:** If the response does not include information from presented sources, do not provide citations. Base your response solely on the provided context. Do not invent or fabricate information. Only cite information that is explicitly stated within a provided source.\n' +
  '  * **A Citation Example:**\n' +
  '      "Here\'s the summary of the tax document:\n' +
  '          * **Client**: Justin Mason\n' +
  '          * **Date**: 2020-01-20\n' +
  '          * **Service**: The service is tax return preparation but can also include tax return filing."\n\n';

test('long-attempt NATIVE_CONNECTION_FAILED fails fast without stacking another retry and emits diagnostic message', async () => {
  const seenTimeouts = [];
  const fetcher = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accountEpoch: 1, subscriptionTier: 'ultra', accessToken: 'tok-v7' }),
    timeoutMs: 2000,
    progressTimeoutMs: 1000,
    maxTransportRetryElapsedMs: 60,
    minRetryRemainingMs: 100,
    keepaliveMs: 25,
    openTurn: (_token, opts) => {
      seenTimeouts.push(opts.timeoutMs);
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: null, ended: false, receivedBytes: 340, requestBytes: 4096 }),
        events: (async function* () {
          yield { type: 'frame', bytes: neonFrame({ thoughtStep: 'Analyzing deep dependency graph step 1' }) };
          await sleep(40);
          yield { type: 'frame', bytes: neonFrame({ thoughtStep: 'Analyzing deep dependency graph step 2' }) };
          await sleep(40);
          throw Object.assign(new Error('ping timeout'), { code: 'NATIVE_CONNECTION_FAILED', status: 502 });
        })(),
      };
    },
  });

  const res = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      tools: TEST_TOOLS,
      messages: [{ role: 'user', content: 'Run deep audit' }],
    }),
  });
  assert.equal(res.status, 200);
  const sse = parseSse(await res.text());
  assert.equal(seenTimeouts.length, 1, 'long transport drop must not stack a second attempt');
  assert.equal(sse.roles, 1);
  assert.ok(sse.error, 'SSE error frame should be emitted');
  assert.equal(sse.error.code, 'NATIVE_CONNECTION_FAILED');
  assert.match(sse.error.message, /NATIVE_CONNECTION_FAILED/);
  assert.match(sse.error.message, /after 2 upstream frames/);
  assert.doesNotMatch(sse.error.message, /Native response failed verification/);
});

test('quick transient NATIVE_CONNECTION_FAILED retries within shared requestDeadline with shrinking timeoutMs', async () => {
  const seenTimeouts = [];
  let calls = 0;
  const fetcher = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accountEpoch: 1, subscriptionTier: 'ultra', accessToken: 'tok-v7' }),
    timeoutMs: 1200,
    progressTimeoutMs: 600,
    maxTransportRetryElapsedMs: 400,
    minRetryRemainingMs: 150,
    openTurn: (_token, opts) => {
      const idx = ++calls;
      seenTimeouts.push(opts.timeoutMs);
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: idx === 1 ? null : 0, ended: idx > 1, receivedBytes: 200, requestBytes: 4096 }),
        events: (async function* () {
          if (idx === 1) {
            yield { type: 'frame', bytes: neonFrame({ thoughtStep: 'Initial step' }) };
            await sleep(30);
            throw Object.assign(new Error('brief blip'), { code: 'NATIVE_CONNECTION_FAILED', status: 502 });
          }
          yield { type: 'frame', bytes: neonFrame({ text: 'Recovered cleanly.', complete: true }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  const res = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      messages: [{ role: 'user', content: 'Say hi' }],
    }),
  });
  assert.equal(res.status, 200);
  const sse = parseSse(await res.text());
  assert.equal(seenTimeouts.length, 2);
  assert.ok(seenTimeouts[1] < seenTimeouts[0], `retry timeout (${seenTimeouts[1]}) must shrink below initial (${seenTimeouts[0]})`);
  assert.equal(sse.error, null);
  assert.equal(sse.content, 'Recovered cleanly.');
});

test('retries stop when remaining requestDeadline budget falls below minRetryRemainingMs', async () => {
  let attempts = 0;
  const fetcher = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accountEpoch: 1, subscriptionTier: 'ultra', accessToken: 'tok-v7' }),
    timeoutMs: 220,
    progressTimeoutMs: 220,
    minRetryRemainingMs: 120,
    openTurn: () => {
      attempts++;
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 120, requestBytes: 4096 }),
        events: (async function* () {
          await sleep(130);
          yield { type: 'frame', bytes: neonFrame({ thoughtStep: 'Thinking with empty text', complete: true }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  const res = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [{ role: 'user', content: 'Hello' }],
    }),
  });
  assert.equal(res.status, 502);
  assert.equal(attempts, 1, 'should not start another attempt when remaining budget < minRetryRemainingMs');
  const body = await res.json();
  assert.equal(body.error.code, 'EMPTY_NATIVE_RESPONSE');
});

test('failureMessage reports specific transport and gRPC codes instead of generic verification error', async () => {
  const cases = [
    { code: 'NATIVE_STREAM_RESET', statusObj: { httpStatus: 200, grpcStatus: null, http2ResetCode: 8, ended: false, receivedBytes: 100, requestBytes: 1000 }, pattern: /RST_STREAM code 8.*NATIVE_STREAM_RESET/ },
    { code: 'NATIVE_STREAM_CLOSED_EARLY', statusObj: { httpStatus: 200, grpcStatus: null, ended: false, receivedBytes: 100, requestBytes: 1000 }, pattern: /closed the HTTP\/2 stream.*NATIVE_STREAM_CLOSED_EARLY/ },
    { code: 'NATIVE_TURN_FAILED', statusObj: { httpStatus: 200, grpcStatus: 13, grpcMessage: 'internal backend error', ended: true, receivedBytes: 98000, requestBytes: 1000 }, pattern: /gRPC status 13.*internal backend error.*NATIVE_TURN_FAILED/ },
    { code: 'NATIVE_HTTP_REJECTED', statusObj: { httpStatus: 500, grpcStatus: null, ended: true, receivedBytes: 0, requestBytes: 1000 }, pattern: /HTTP 500.*NATIVE_HTTP_REJECTED/ },
  ];
  for (const tc of cases) {
    const fetcher = createOpenCodeFetch({
      resolveAccessToken: async () => ({ accountEpoch: 1, subscriptionTier: 'ultra', accessToken: 'tok-v7' }),
      maxTransportRetryElapsedMs: 0,
      openTurn: () => ({
        cancel() {},
        getSafeStatus: () => tc.statusObj,
        events: (async function* () {
          throw Object.assign(new Error('raw transport err'), { code: tc.code, status: 502 });
        })(),
      }),
    });
    const res = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 502, tc.code);
    const body = await res.json();
    assert.match(body.error.message, tc.pattern, tc.code);
    assert.doesNotMatch(body.error.message, /Native response failed verification/, tc.code);
  }
});

test('response_format keeps singleText, compression, context-reference reuse, SSE keepalive, and parent isolation', async () => {
  const policy = 'System policy block. ' + 'Detailed instructions for repository workflow. '.repeat(1200);
  const largeHistory = [
    { role: 'system', content: policy },
    { role: 'user', content: 'Earlier user message ' + 'record line\n'.repeat(5000) },
    { role: 'assistant', content: 'Acknowledged.' },
    { role: 'user', content: 'Next step' },
  ];
  let uploads = 0;
  const observedTurns = [];
  let turnSeq = 0;
  const parentHandle = { c: 'conv-primary', r: 'resp-primary', rc: 'rc-primary' };

  const fetcher = createOpenCodeFetch({
    useContextReferences: () => true,
    resolveAccessToken: async () => ({ accountEpoch: 1, subscriptionTier: 'ultra', accessToken: 'tok-v7' }),
    uploadImages: async (_token, docs) => docs.map(d => ({ mimeType: d.mimeType, blobId: `blob-${++uploads}` })),
    keepaliveMs: 20,
    openTurn: (_token, opts) => {
      const seq = ++turnSeq;
      observedTurns.push(opts);
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 512, requestBytes: 2048 }),
        events: (async function* () {
          if (seq === 1) {
            yield { type: 'frame', bytes: neonFrame({ text: 'Primary reply 1.', complete: true, handle: parentHandle }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          if (seq === 2) {
            // Streaming response_format: emit field 6 thinking first, then invalid JSON to verify recovery
            yield { type: 'frame', bytes: neonFrame({ thoughtStep: 'Summarizing thread title' }) };
            await sleep(35);
            yield { type: 'frame', bytes: neonFrame({ text: 'not json at all', complete: true, handle: { c: 'conv-rf', r: 'r-rf', rc: 'rc-rf' } }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          if (seq === 3) {
            // Structured-output retry succeeds with valid JSON
            yield { type: 'frame', bytes: neonFrame({ text: '{"title":"Stage 14 Audit"}', complete: true }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          // Turn 4: primary conversation resumes and must still match parentHandle!
          yield { type: 'frame', bytes: neonFrame({ text: 'Primary reply 2.', complete: true, handle: { c: 'conv-primary', r: 'resp-primary-2', rc: 'rc-primary-2' } }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  // 1. Primary conversation seeds parent handle and uploads context docs
  const r1 = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: largeHistory }),
  });
  assert.equal(r1.status, 200);
  const initialUploads = uploads;
  assert.ok(initialUploads >= 2, 'expected system + history context documents uploaded');

  // 2. Concurrent/interleaved streaming response_format turn (omitted effort -> thinkingLevel 1)
  const r2 = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'thread_description',
          strict: true,
          schema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false },
        },
      },
      messages: [
        ...largeHistory.slice(0, 3),
        { role: 'user', content: 'Generate JSON title.' },
      ],
    }),
  });
  assert.equal(r2.status, 200);
  const sse2 = parseSse(await r2.text());
  assert.equal(sse2.error, null);
  assert.equal(sse2.roles, 1, 'SSE role emitted once during thinking keepalive');
  assert.ok(sse2.keepalives >= 1, 'streaming response_format emits keepalive during field 6 thinking');
  assert.equal(JSON.parse(sse2.content).title, 'Stage 14 Audit');

  const rfTurn = observedTurns[1];
  assert.equal(rfTurn.singleText, true, 'response_format must not duplicate prompt text');
  assert.equal(rfTurn.compressRequest, true, 'response_format must keep gRPC compression');
  assert.equal(rfTurn.continuation, undefined, 'response_format must not attach mutable continuation');
  assert.equal(rfTurn.thinkingLevel, 1, 'response_format without explicit effort defaults to thinkingLevel 1');
  assert.ok(rfTurn.images.length >= 2, 'response_format reuses context-references attachments');
  assert.doesNotMatch(rfTurn.messages[0].content, /```tool_call/, 'no-tool context-references query must not instruct tool_call blocks');
  // History chunk (docs[1]) matches turn 1 byte-for-byte -> reused with zero re-upload; only the structured policy doc uploads once.
  assert.equal(uploads, initialUploads + 1, `expected history doc reused and only structured policy uploaded (initial=${initialUploads}, now=${uploads})`);
  assert.equal(rfTurn.images[1].blobId, observedTurns[0].images[1].blobId, 'history blobId must be reused from primary session scope');

  // 3. Primary conversation continues seamlessly with its untouched parentHandle
  const r3 = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [
        ...largeHistory,
        { role: 'assistant', content: 'Primary reply 1.' },
        { role: 'user', content: 'Follow-up after response_format' },
      ],
    }),
  });
  assert.equal(r3.status, 200);
  assert.ok(observedTurns[3].continuation, 'primary conversation must still continue on parentHandle after response_format');
});

test('response_format honors explicit reasoning_effort when caller provides one', async () => {
  const seenLevels = [];
  const fetcher = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accountEpoch: 1, subscriptionTier: 'ultra', accessToken: 'tok-v7' }),
    openTurn: (_token, opts) => {
      seenLevels.push(opts.thinkingLevel);
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 120, requestBytes: 512 }),
        events: (async function* () {
          yield { type: 'frame', bytes: neonFrame({ text: '{"ok":true}', complete: true }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  for (const body of [
    { model: 'gemini-neon', response_format: { type: 'json_object' }, reasoning_effort: 'high', messages: [{ role: 'user', content: 'json' }] },
    { model: 'gemini-neon', response_format: { type: 'json_object' }, reasoning_effort: 'none', messages: [{ role: 'user', content: 'json' }] },
    { model: 'gemini-neon', response_format: { type: 'json_object' }, messages: [{ role: 'user', content: 'json' }] },
  ]) {
    const res = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: CODEX_HEADERS,
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
  }
  assert.deepEqual(seenLevels, [2, 0, 1]);
});

test('stripLeakedGroundingPrompt cleans upstream boilerplate and keeps temporary-turns delta matched', async () => {
  assert.equal(stripLeakedGroundingPrompt('正常中文说明。' + LEAKED_GROUNDING_SAMPLE), '正常中文说明。');
  assert.equal(stripLeakedGroundingPrompt('第一段。' + LEAKED_GROUNDING_SAMPLE + '第二段。'), '第一段。\n\n第二段。');
  assert.equal(stripLeakedGroundingPrompt('讨论 Do NOT issue search queries 文本本身。'), '讨论 Do NOT issue search queries 文本本身。');

  const turns = [];
  let seq = 0;
  const fetcher = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accountEpoch: 1, subscriptionTier: 'ultra', accessToken: 'tok-v7' }),
    openTurn: (_token, opts) => {
      const idx = ++seq;
      turns.push(opts);
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 1800, requestBytes: 2048 }),
        events: (async function* () {
          if (idx === 1) {
            const raw = '先读取源码目录。' + LEAKED_GROUNDING_SAMPLE + '```tool_call\n{"name":"exec_command","arguments":{"cmd":"ls"}}\n```';
            yield { type: 'frame', bytes: neonFrame({ text: raw, complete: true, handle: { c: 'c-leak', r: 'r-1', rc: 'rc-1' } }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          yield { type: 'frame', bytes: neonFrame({ text: '已确认目录结构。', complete: true, handle: { c: 'c-leak', r: 'r-2', rc: 'rc-2' } }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  const baseMessages = [{ role: 'user', content: '请检查目录' }];
  const r1 = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({ model: 'gemini-neon', stream: true, tools: TEST_TOOLS, messages: baseMessages }),
  });
  assert.equal(r1.status, 200);
  const sse1 = parseSse(await r1.text());
  assert.equal(sse1.content, '先读取源码目录。');
  assert.doesNotMatch(sse1.content, /Citation guidelines|Justin Mason|방금/);
  assert.equal(sse1.calls.length, 1);
  const call = sse1.calls[0];

  // Next turn sends back the exact cleaned commentary + tool call + tool output -> must stay delta matched!
  const r2 = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      tools: TEST_TOOLS,
      messages: [
        ...baseMessages,
        { role: 'assistant', content: sse1.content, tool_calls: [{ id: call.id, type: 'function', function: call.function }] },
        { role: 'tool', tool_call_id: call.id, content: 'README.md\nsrc/' },
      ],
    }),
  });
  assert.equal(r2.status, 200);
  const sse2 = parseSse(await r2.text());
  assert.equal(sse2.content, '已确认目录结构。');
  assert.ok(turns[1].continuation, 'cleaned reply must match committed parent so next turn stays delta matched');
});

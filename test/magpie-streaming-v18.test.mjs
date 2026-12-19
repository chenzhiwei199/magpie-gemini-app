import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { VIRTUAL_BASE_URL, buildOpenCodeV2Models } from '../extensions/opencode/models.js';
import { extractNativeThoughtSummary } from '../src/gateway/output-recovery.mjs';
import { PRE_TOOL_TEXT_HOLD_BYTES } from '../src/native-provider.mjs';
import { lengthDelimited as f, varintField as v, parse } from '../native-wire/protobuf.mjs';

const CODEX_HEADERS = {
  'x-magpie-caller-agent': 'codex',
  'x-magpie-session': '00000000-0000-4000-a000-000000000018',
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

function buildStepCard({
  body = null,
  nestedBody = null,
  title = null,
  subtitle = null,
  action = null,
  collapsed = 0,
} = {}) {
  const sub = [];
  if (action !== null) sub.push(f(3, f(3, Buffer.from(action, 'utf8'))));
  if (body !== null) sub.push(f(4, Buffer.from(body, 'utf8')));
  if (nestedBody !== null) sub.push(f(6, f(1, Buffer.from(nestedBody, 'utf8'))));
  if (title !== null) sub.push(f(9, Buffer.from(title, 'utf8')));
  if (subtitle !== null) sub.push(f(10, Buffer.from(subtitle, 'utf8')));
  if (collapsed) sub.push(v(14, collapsed));
  return f(6, f(13, Buffer.concat(sub)));
}

function buildWireFrame({
  text = null,
  modelThought = null,
  cards = [],
  complete = false,
  attribution = 'Used Carbon High model',
  mode = 8,
  thinkingLevel = 2,
  fallback = null,
  downgradeReason = null,
  refusal = false,
  handle = null,
  responseId = 'resp-v18',
} = {}) {
  const parts = [];
  if (text !== null || modelThought !== null) {
    const modelParts = [f(1, Buffer.from(responseId, 'utf8'))];
    if (text !== null) modelParts.push(f(2, f(1, Buffer.from(text, 'utf8'))));
    if (modelThought !== null) modelParts.push(f(12, f(1, Buffer.from(modelThought, 'utf8'))));
    parts.push(f(1, Buffer.concat(modelParts)));
  }
  for (const card of cards) parts.push(card);
  if (complete) parts.push(v(9, 1));
  if (fallback !== null) parts.push(v(11, fallback));
  if (refusal) parts.push(f(13, Buffer.from('refused', 'utf8')));
  if (attribution !== null) parts.push(f(30, Buffer.from(attribution, 'utf8')));
  if (downgradeReason !== null) parts.push(v(31, downgradeReason));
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
  let reasoning = '';
  let content = '';
  const calls = [];
  const eventOrder = [];
  let finishReason = null;
  for (const chunk of chunks) {
    const choice = chunk.choices?.[0];
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    const d = choice?.delta;
    if (d?.reasoning_content) {
      reasoning += d.reasoning_content;
      eventOrder.push('reasoning');
    }
    if (d?.content) {
      content += d.content;
      eventOrder.push('content');
    }
    if (d?.tool_calls) {
      calls.push(...d.tool_calls);
      eventOrder.push('tool_call');
    }
  }
  return { chunks, reasoning, content, calls, eventOrder, finishReason };
}

test('extractNativeThoughtSummary decodes field 6 step cards, filters collapsed post-answer chips, and falls back to ModelResponse.field 12.1', () => {
  const cardBytes = Buffer.concat([
    buildStepCard({ title: 'Inspecting protocol', subtitle: 'Checking field 6 wire tags' }),
    buildStepCard({ title: 'Running check', action: 'Verifying stream gates' }),
    buildStepCard({ body: 'Direct body thought summary.' }),
    buildStepCard({ nestedBody: 'Nested field 6.1 thought summary.' }),
    buildStepCard({ title: 'Analyzed 4 files', subtitle: 'Collapsed UI summary chip', collapsed: 1 }),
  ]);
  const parsedCards = extractNativeThoughtSummary(parse(cardBytes));
  assert.deepEqual(parsedCards.steps, [
    '**Inspecting protocol**\nChecking field 6 wire tags\n\n',
    '**Running check**\nVerifying stream gates\n\n',
    'Direct body thought summary.\n\n',
    'Nested field 6.1 thought summary.\n\n',
  ]);
  assert.equal(parsedCards.modelThoughtText, null);

  const modelOnlyBytes = f(1, Buffer.concat([
    f(1, Buffer.from('resp-1')),
    f(12, f(1, Buffer.from('  Leading and trailing whitespace preserved  ', 'utf8'))),
  ]));
  const parsedModelThought = extractNativeThoughtSummary(parse(modelOnlyBytes));
  assert.deepEqual(parsedModelThought.steps, []);
  assert.equal(parsedModelThought.modelThoughtText, '  Leading and trailing whitespace preserved  ');
});

test('model metadata advertises reasoning capability and exports 512-byte pre-tool hold threshold', () => {
  assert.equal(PRE_TOOL_TEXT_HOLD_BYTES, 512);
  const v2 = buildOpenCodeV2Models();
  const carbon = v2.find(m => m.id === 'gemini-carbon');
  const neon = v2.find(m => m.id === 'gemini-neon');
  assert.equal(carbon?.capabilities?.reasoning, true);
  assert.equal(neon?.capabilities?.reasoning, true);
});

test('pre-verification field 6 steps flush after model verification and preserve clean 429/422 JSON errors before verification', async () => {
  const makeFetcher = (scenario) => createOpenCodeFetch({
    resolveAccessToken: async () => ({ accountEpoch: 1, subscriptionTier: 'ultra', accessToken: 'tok-v18' }),
    keepaliveMs: 0,
    openTurn: () => ({
      cancel() {},
      getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 512, requestBytes: 1024 }),
      events: (async function* () {
        // Pre-verification placeholder thought frame (mode = null, Legacy attribution)
        yield {
          type: 'frame',
          bytes: buildWireFrame({
            cards: [buildStepCard({ title: 'Planning fix', subtitle: 'Checking framing gates' })],
            attribution: 'Used Legacy model',
            mode: null,
            thinkingLevel: null,
          }),
        };
        if (scenario === 'downgrade') {
          yield {
            type: 'frame',
            bytes: buildWireFrame({
              text: 'Downgraded answer',
              attribution: 'Used Fast model',
              mode: 5,
              thinkingLevel: 0,
              complete: true,
            }),
          };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          return;
        }
        if (scenario === 'quota_downgrade') {
          yield {
            type: 'frame',
            bytes: buildWireFrame({
              text: 'Quota fallback answer',
              attribution: 'Used Fast model',
              mode: 5,
              thinkingLevel: 0,
              fallback: 1,
              downgradeReason: 2,
              complete: true,
            }),
          };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          return;
        }
        if (scenario === 'refusal') {
          yield {
            type: 'frame',
            bytes: buildWireFrame({
              refusal: true,
              attribution: 'Used Carbon High model',
              mode: 8,
              complete: true,
            }),
          };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          return;
        }
        // Verified frame with ModelThought prefix deltas before text
        yield {
          type: 'frame',
          bytes: buildWireFrame({
            cards: [buildStepCard({ body: 'Verified Carbon thinking step.' })],
            attribution: 'Used Carbon High model',
            mode: 8,
          }),
        };
        yield {
          type: 'frame',
          bytes: buildWireFrame({
            modelThought: 'Step A. ',
            attribution: 'Used Carbon High model',
            mode: 8,
          }),
        };
        yield {
          type: 'frame',
          bytes: buildWireFrame({
            modelThought: 'Step A. Step B.',
            attribution: 'Used Carbon High model',
            mode: 8,
          }),
        };
        yield {
          type: 'frame',
          bytes: buildWireFrame({
            text: 'Final verified answer.',
            attribution: 'Used Carbon High model',
            mode: 8,
            complete: true,
          }),
        };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });

  const reqInit = {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({ model: 'gemini-carbon', stream: true, messages: [{ role: 'user', content: 'Run check' }] }),
  };

  const downgradeRes = await makeFetcher('downgrade')(`${VIRTUAL_BASE_URL}/chat/completions`, reqInit);
  assert.equal(downgradeRes.status, 412);
  assert.equal(downgradeRes.headers.get('x-should-retry'), 'false');
  const downgradeBody = await downgradeRes.json();
  assert.equal(downgradeBody.error.code, 'MODEL_DOWNGRADE_REJECTED');

  const quotaRes = await makeFetcher('quota_downgrade')(`${VIRTUAL_BASE_URL}/chat/completions`, reqInit);
  assert.equal(quotaRes.status, 429);
  const quotaBody = await quotaRes.json();
  assert.equal(quotaBody.error.code, 'NATIVE_QUOTA_EXHAUSTED');

  const refusalRes = await makeFetcher('refusal')(`${VIRTUAL_BASE_URL}/chat/completions`, reqInit);
  assert.equal(refusalRes.status, 422);

  const okRes = await makeFetcher('ok')(`${VIRTUAL_BASE_URL}/chat/completions`, reqInit);
  assert.equal(okRes.status, 200);
  const sse = parseSse(await okRes.text());
  assert.match(sse.reasoning, /\*\*Planning fix\*\*/);
  assert.match(sse.reasoning, /Verified Carbon thinking step\./);
  assert.match(sse.reasoning, /Step A\. Step B\./);
  assert.equal(sse.content, 'Final verified answer.');
  assert.equal(sse.eventOrder[0], 'reasoning');
  assert.equal(sse.eventOrder.at(-1), 'content');
});

test('in-stream EMPTY_NATIVE_RESPONSE and INVALID_TOOL_JSON recover cleanly after reasoning_content emission', async () => {
  for (const failureKind of ['empty', 'bad_tool']) {
    let attempt = 0;
    const fetcher = createOpenCodeFetch({
      resolveAccessToken: async () => ({ accountEpoch: 1, subscriptionTier: 'ultra', accessToken: 'tok-rec' }),
      keepaliveMs: 0,
      postToolIdleMs: 25,
      openTurn: () => {
        const current = ++attempt;
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 320, requestBytes: 900 }),
          events: (async function* () {
            yield {
              type: 'frame',
              bytes: buildWireFrame({
                cards: [buildStepCard({ body: `Attempt ${current} thinking.` })],
                attribution: 'Used Carbon High model',
                mode: 8,
              }),
            };
            if (current === 1) {
              if (failureKind === 'empty') {
                yield {
                  type: 'frame',
                  bytes: buildWireFrame({
                    modelThought: 'Only internal thoughts on attempt 1',
                    complete: true,
                  }),
                };
              } else {
                yield {
                  type: 'frame',
                  bytes: buildWireFrame({
                    text: '```tool_call\n{"name":"exec_command","arguments":{bad json}}\n```',
                    complete: true,
                  }),
                };
              }
              yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
              return;
            }
            yield {
              type: 'frame',
              bytes: buildWireFrame({
                text: '```tool_call\n{"name":"exec_command","arguments":{"cmd":"ls"}}\n```',
                complete: true,
              }),
            };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })(),
        };
      },
    });

    const res = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: CODEX_HEADERS,
      body: JSON.stringify({ model: 'gemini-carbon', stream: true, tools: TOOL_DECL, messages: [{ role: 'user', content: 'List files' }] }),
    });
    assert.equal(res.status, 200);
    const sse = parseSse(await res.text());
    assert.equal(attempt, 2, `expected automatic retry for ${failureKind}`);
    assert.match(sse.reasoning, /Attempt 1 thinking\./);
    assert.equal(sse.calls.length, 1);
    assert.equal(sse.calls[0].function.name, 'exec_command');
    assert.equal(sse.finishReason, 'tool_calls');
  }
});

test('visible text > 512 bytes streams before completion while < 512 byte pre-tool commentary stays buffered and continuation accepts reasoning_content history', async () => {
  const longFirstSnapshot = '长文首段流式输出验证。'.repeat(24); // > 512 UTF-8 bytes
  const longFinalSnapshot = longFirstSnapshot + '尾部收口段落。';
  let releaseSeal;
  const sealGate = new Promise(r => { releaseSeal = r; });
  const handle1 = { c: 'conv-v18', r: 'req-v18-1', rc: 'rc-v18-1' };
  const observedTurns = [];

  const fetcher = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accountEpoch: 1, subscriptionTier: 'ultra', accessToken: 'tok-stream' }),
    keepaliveMs: 0,
    openTurn: (_token, opts) => {
      const turnIndex = observedTurns.push(opts);
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 1024, requestBytes: opts.continuation ? 480 : 2048 }),
        events: (async function* () {
          if (turnIndex === 1) {
            yield {
              type: 'frame',
              bytes: buildWireFrame({
                cards: [buildStepCard({ title: 'Drafting response', subtitle: 'Streaming visible answer early' })],
              }),
            };
            yield {
              type: 'frame',
              bytes: buildWireFrame({ text: longFirstSnapshot, complete: false }),
            };
            await sealGate;
            yield {
              type: 'frame',
              bytes: buildWireFrame({
                text: longFinalSnapshot,
                cards: [buildStepCard({ title: 'Finished', collapsed: 1 })],
                complete: true,
                handle: handle1,
              }),
            };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          // Turn 2: < 512 byte pre-tool commentary revised on same-ID snapshot into a tool call
          yield {
            type: 'frame',
            bytes: buildWireFrame({ text: '先看一下工作区状态。', responseId: 'resp-t2', complete: false }),
          };
          await sleep(15);
          yield {
            type: 'frame',
            bytes: buildWireFrame({
              text: '检查工作区清洁度。\n```tool_call\n{"name":"exec_command","arguments":{"cmd":"git status -s"}}\n```',
              responseId: 'resp-t2',
              complete: true,
            }),
          };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  const r1 = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({
      model: 'gemini-carbon',
      stream: true,
      tools: TOOL_DECL,
      messages: [{ role: 'user', content: '输出详细诊断报告' }],
    }),
  });
  assert.equal(r1.status, 200);

  const reader = r1.body.getReader();
  const decoder = new TextDecoder();
  let earlyRaw = '';
  while (!earlyRaw.includes(longFirstSnapshot)) {
    const { value, done } = await reader.read();
    assert.equal(done, false, 'long visible text must arrive while stream is still open before sealGate');
    earlyRaw += decoder.decode(value, { stream: true });
  }
  const earlyParsed = parseSse(earlyRaw);
  assert.match(earlyParsed.reasoning, /\*\*Drafting response\*\*/);
  assert.equal(earlyParsed.content, longFirstSnapshot);

  releaseSeal();
  let restRaw = earlyRaw;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    restRaw += decoder.decode(value, { stream: true });
  }
  const full1 = parseSse(restRaw);
  assert.equal(full1.content, longFinalSnapshot);
  assert.doesNotMatch(full1.reasoning, /Finished/, 'collapsed post-answer UI chip must not leak into reasoning_content');

  // Replay Turn 1 with reasoning_content on assistant history -> must match parent continuation and keep < 512B draft buffered
  const r2 = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: CODEX_HEADERS,
    body: JSON.stringify({
      model: 'gemini-carbon',
      stream: true,
      tools: TOOL_DECL,
      messages: [
        { role: 'user', content: '输出详细诊断报告' },
        { role: 'assistant', reasoning_content: full1.reasoning, content: full1.content },
        { role: 'user', content: '继续检查 git 状态' },
      ],
    }),
  });
  assert.equal(r2.status, 200);
  const full2 = parseSse(await r2.text());
  assert.ok(observedTurns[1].continuation, 'historical reasoning_content must not break temporaryTurns parent continuation');
  assert.equal(full2.content.trim(), '检查工作区清洁度。', '< 512B pre-tool draft must stay buffered across same-ID revision');
  assert.equal(full2.calls.length, 1);
});

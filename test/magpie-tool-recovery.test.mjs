import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { parseBoundedJson, createToolCallSplitter, compileToolPolicy } from '../src/tool-protocol.mjs';
import { NativeDirectProvider } from '../src/native-provider.mjs';
import { normalizeChatRequest } from '../src/openai-contract.mjs';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { renderPanel } from '../extensions/opencode/reuse-panel.mjs';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { lengthDelimited as field, varintField as uint } from '../native-wire/protobuf.mjs';

const snapshot = (text, done = false, id = 'r') => ({
  type: 'frame',
  bytes: field(1003, field(1, Buffer.concat([
    field(1, Buffer.concat([field(1, Buffer.from(id)), field(2, field(1, Buffer.from(text)))])),
    uint(9, Number(done)),
    field(30, Buffer.from('Used 4 Neon High model')),
    uint(41, 3),
    uint(42, 2),
  ]))),
});
const end = { type: 'end', httpStatus: 200, grpcStatus: 0 };
const tool = {
  type: 'function',
  function: {
    name: 'write_section',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
};
const basePayload = {
  model: 'gemini-neon',
  stream: true,
  stream_options: { include_usage: true },
  messages: [{ role: 'user', content: 'write the markdown report' }],
  tools: [tool],
};

function parseSse(bodyText) {
  const chunks = bodyText
    .split('\n')
    .filter(line => line.startsWith('data: {'))
    .map(line => JSON.parse(line.slice(6)));
  const content = chunks.map(c => c.choices?.[0]?.delta?.content ?? '').join('');
  const calls = chunks.flatMap(c => c.choices?.[0]?.delta?.tool_calls ?? []);
  const finish = chunks.map(c => c.choices?.[0]?.finish_reason).filter(Boolean).at(-1) ?? null;
  const error = chunks.find(c => c.error)?.error ?? null;
  const usage = chunks.find(c => c.usage)?.usage ?? null;
  const incomplete = chunks.some(c => c.incomplete === true);
  return { chunks, content, calls, finish, error, usage, incomplete };
}

test('parseBoundedJson tolerates non-JSON literal backslash escapes only when opted in, while preserving strict validation', () => {
  const raw = '{"text":"| `uint8_t* \\| nullptr` | \\d+\\s+\\w+\\. \\\' \\$ \\` \\( \\) \\[ \\] \\x1b \\0 | \\\\| | \\"ok\\"\\n\\u4e2d |"}';
  assert.throws(
    () => parseBoundedJson(raw, { status: 400 }),
    err => err.code === 'INVALID_TOOL_JSON' && err.status === 400 && err.toolProtocolReason === 'invalid_escape',
  );
  const parsed = parseBoundedJson(raw, { status: 502, tolerateLiteralBackslash: true });
  assert.equal(
    parsed.text,
    '| `uint8_t* \\| nullptr` | \\d+\\s+\\w+\\. \\\' \\$ \\` \\( \\) \\[ \\] \\x1b \\0 | \\| | "ok"\n中 |',
  );

  // Broken \u, raw newlines, control chars after \, and unescaped quotes remain strictly rejected.
  for (const [badInput, expectedReason] of [
    ['{"text":"\\u12"}', 'invalid_escape'],
    ['{"text":"\\uZZZZ"}', 'invalid_escape'],
    ['{"text":"line1\\\nline2"}', 'invalid_escape'],
    ['{"text":"ctrl\\\x07x"}', 'invalid_escape'],
    ['{"text":"line1\nline2"}', 'raw_newline_in_string'],
    ['{"text":"echo "hi""}', 'unexpected_token_after_string'],
  ]) {
    assert.throws(
      () => parseBoundedJson(badInput, { status: 502, tolerateLiteralBackslash: true }),
      err => err.code === 'INVALID_TOOL_JSON' && err.toolProtocolReason === expectedReason,
      badInput,
    );
  }

  // createToolCallSplitter uses tolerateLiteralBackslash for model-emitted tool_call fences.
  const splitter = createToolCallSplitter({ policy: compileToolPolicy([tool]) });
  const block = '先写入报告。\n```tool_call\n' +
    '{"name":"write_section","arguments":{"text":"| type | `uint8_t* \\| nullptr` | `^\\d+\\.\\d+$` |"}}\n' +
    '```\n';
  const events = [...splitter.push(block), ...splitter.flush()];
  const call = events.find(e => e.type === 'call')?.call;
  assert.ok(call);
  assert.equal(
    JSON.parse(call.function.arguments).text,
    '| type | `uint8_t* \\| nullptr` | `^\\d+\\.\\d+$` |',
  );
});

test('held pre-tool commentary allows automatic recovery on INVALID_TOOL_JSON inside the same SSE stream without leaking orphaned prose', async () => {
  for (const [badArgs, expectedReason] of [
    ['{"name":"write_section","arguments":{"text":"echo "broken""}}', 'unexpected_token_after_string'],
    ['{"name":"write_section","arguments":{"text":"line1\nline2"}}', 'raw_newline_in_string'],
  ]) {
    const requests = [];
    const fetch = createOpenCodeFetch({
      resolveAccessToken: async () => ({ accessToken: 'fixture', accountEpoch: 1, subscriptionTier: 'pro' }),
      openTurn: (_token, opts) => {
        const attempt = requests.push(opts);
        return {
          cancel() {},
          getSafeStatus: () => ({ requestBytes: attempt === 1 ? 4096 : 4608, ended: true, grpcStatus: 0, httpStatus: 200, receivedBytes: 512 }),
          events: (async function* () {
            if (attempt === 1) {
              yield snapshot('先写入主报告第一部分。\n');
              yield snapshot('先写入主报告第一部分。\n```tool_call\n' + badArgs + '\n```\n', true);
              yield end;
            } else {
              yield snapshot('重新写入主报告第一部分。\n');
              yield snapshot('重新写入主报告第一部分。\n```tool_call\n{"name":"write_section","arguments":{"text":"clean payload"}}\n```', true);
              yield end;
            }
          })(),
        };
      },
      keepaliveMs: 30,
    });

    const res = await fetch(VIRTUAL_BASE_URL + '/chat/completions', {
      method: 'POST',
      body: JSON.stringify(basePayload),
    });
    assert.equal(res.status, 200, expectedReason);
    const sse = parseSse(await res.text());
    assert.equal(requests.length, 2, expectedReason);
    assert.match(requests[1].messages[0].content, new RegExp(expectedReason));
    assert.equal(sse.error, null, expectedReason);
    assert.equal(sse.finish, 'tool_calls', expectedReason);
    assert.doesNotMatch(sse.content, /先写入主报告第一部分/, expectedReason);
    assert.equal(sse.content, '重新写入主报告第一部分。\n', expectedReason);
    assert.equal(sse.calls.length, 1, expectedReason);
    assert.equal(JSON.parse(sse.calls[0].function.arguments).text, 'clean payload', expectedReason);
    assert.equal(sse.usage?.magpie_wire_input?.attempts, 2, expectedReason);
  }
});

test('pre-tool commentary plus TRUNCATED_TOOL_CALL with modelComplete=true does not leak commentary and recovers with split-section hint', async () => {
  const requests = [];
  const fetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'fixture', accountEpoch: 1, subscriptionTier: 'pro' }),
    openTurn: (_token, opts) => {
      const attempt = requests.push(opts);
      return {
        cancel() {},
        events: (async function* () {
          if (attempt === 1) {
            yield snapshot('先写入完整报告。\n');
            yield snapshot('先写入完整报告。\n```tool_call\n{"name":"write_section","arguments":{"text":"cut off mid payload', true);
            yield end;
          } else {
            yield snapshot('分段写入第一部分。\n```tool_call\n{"name":"write_section","arguments":{"text":"section 1"}}\n```', true);
            yield end;
          }
        })(),
      };
    },
    keepaliveMs: 30,
  });

  const res = await fetch(VIRTUAL_BASE_URL + '/chat/completions', {
    method: 'POST',
    body: JSON.stringify(basePayload),
  });
  assert.equal(res.status, 200);
  const sse = parseSse(await res.text());
  assert.equal(requests.length, 2);
  assert.match(requests[1].messages[0].content, /cut off before closing the ``` fence/i);
  assert.match(requests[1].messages[0].content, /12 KB/);
  assert.equal(sse.error, null);
  assert.equal(sse.finish, 'tool_calls');
  assert.doesNotMatch(sse.content, /先写入完整报告/);
  assert.equal(sse.content, '分段写入第一部分。\n');
  assert.equal(sse.calls.length, 1);
  assert.equal(JSON.parse(sse.calls[0].function.arguments).text, 'section 1');
});

test('exhausted retries on INVALID_TOOL_JSON and TRUNCATED_TOOL_CALL emit actionable error messages with zero leaked commentary', async () => {
  const oversized = '先写入。\n```tool_call\n{"name":"write_section","arguments":{"text":"' + 'x'.repeat(270 * 1024) + '"}}\n```';
  for (const [mode, badBody, expectedCode, expectedMatch] of [
    ['invalid_json', '先写入。\n```tool_call\n{"name":"write_section","arguments":{"text":"echo "x""}}\n```\n', 'INVALID_TOOL_JSON', /unexpected_token_after_string/],
    ['truncated', '先写入。\n```tool_call\n{"name":"write_section","arguments":{"text":"unterminated', 'TRUNCATED_TOOL_CALL', /truncated a tool_call block.*12 KB/i],
    ['size_limit', oversized, 'TOOL_SIZE_LIMIT', /exceeded the tool_call size/i],
  ]) {
    let attempts = 0;
    const fetch = createOpenCodeFetch({
      resolveAccessToken: async () => ({ accessToken: 'fixture', accountEpoch: 1, subscriptionTier: 'pro' }),
      openTurn: () => {
        attempts++;
        return {
          cancel() {},
          events: (async function* () {
            yield snapshot('先写入。\n');
            yield snapshot(badBody, true);
            yield end;
          })(),
        };
      },
      keepaliveMs: 30,
    });

    const res = await fetch(VIRTUAL_BASE_URL + '/chat/completions', {
      method: 'POST',
      body: JSON.stringify(basePayload),
    });
    assert.equal(res.status, 200, mode);
    const sse = parseSse(await res.text());
    assert.equal(attempts, 3, mode);
    assert.equal(sse.content, '', mode);
    assert.equal(sse.calls.length, 0, mode);
    assert.equal(sse.error?.code, expectedCode, mode);
    assert.match(sse.error?.message ?? '', expectedMatch, mode);
    assert.doesNotMatch(sse.error?.message ?? '', /Native response failed verification/, mode);
  }
});

test('long pure-text reply streams progressively once beyond hold threshold and survives post_output_idle; no-tool chat also survives post_output_idle', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const fetchLong = createOpenCodeFetch({
    resolveAccessToken: async () => 'fixture',
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield snapshot('A'.repeat(40));
        await wait(15);
        yield snapshot('A'.repeat(90));
        await gate;
        yield snapshot('A'.repeat(90) + 'DONE', true);
        yield end;
      })(),
    }),
    preToolTextHoldBytes: 64,
    keepaliveMs: 500,
  });
  const resLong = await fetchLong(VIRTUAL_BASE_URL + '/chat/completions', {
    method: 'POST',
    body: JSON.stringify(basePayload),
  });
  assert.equal(resLong.status, 200);
  const reader = resLong.body.getReader();
  const decode = b => new TextDecoder().decode(b);
  let seenBeforeGate = '';
  while (!seenBeforeGate.includes('A'.repeat(90))) {
    const { done, value } = await reader.read();
    assert.equal(done, false);
    seenBeforeGate += decode(value);
  }
  release();
  let tail = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    tail += decode(value);
  }
  const longSse = parseSse(seenBeforeGate + tail);
  assert.equal(longSse.content, 'A'.repeat(90) + 'DONE');
  assert.equal(longSse.finish, 'stop');

  // Already-streamed long pure-text reply (> hold threshold) and no-tool chat still complete cleanly on post_output_idle.
  for (const [label, payload, text] of [
    ['streamed_long_text_with_tools', basePayload, '长正文输出。'.repeat(12)],
    ['short_text_without_tools', { ...basePayload, tools: undefined }, '已完成全部检查，没有发现异常。'],
  ]) {
    let attempts = 0;
    const fetchIdle = createOpenCodeFetch({
      resolveAccessToken: async () => 'fixture',
      openTurn: () => {
        attempts++;
        return {
          cancel() {},
          events: (async function* () {
            yield snapshot(text, false);
            await wait(300);
          })(),
        };
      },
      preToolTextHoldBytes: 64,
      postOutputIdleMs: 40,
      postOutputToolIdleMs: 40,
      timeoutMs: 1000,
      keepaliveMs: 500,
    });
    const resIdle = await fetchIdle(VIRTUAL_BASE_URL + '/chat/completions', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    assert.equal(resIdle.status, 200, label);
    const sseIdle = parseSse(await resIdle.text());
    assert.equal(attempts, 1, label);
    assert.equal(sseIdle.error, null, label);
    assert.equal(sseIdle.finish, 'stop', label);
    assert.equal(sseIdle.incomplete, true, label);
    assert.equal(sseIdle.content, text, label);
  }
});

test('unpublished pre-tool commentary stalling on post_output_idle retries cleanly instead of stopping with 0 tool calls', async () => {
  for (const preamble of [
    '接下来我先落盘，主要包含以下内容：',
    '先写入主报告（包含第 1 节',
    '我将把完整技术研究报告一次性写入 `/tmp/report.md`。',
    'I am writing Section 0 to `/tmp/report_part',
  ]) {
    const requests = [];
    let attempts = 0;
    const fetch = createOpenCodeFetch({
      resolveAccessToken: async () => ({ accessToken: 'fixture', accountEpoch: 1, subscriptionTier: 'pro' }),
      openTurn: (_token, opts) => {
        requests.push(opts);
        attempts++;
        return {
          cancel() {},
          events: (async function* () {
            if (attempts === 1) {
              yield snapshot(preamble, false);
              await wait(300);
            } else {
              yield snapshot('写入主报告第一部分。\n```tool_call\n{"name":"write_section","arguments":{"text":"recovered"}}\n```', true);
              yield end;
            }
          })(),
        };
      },
      postOutputIdleMs: 40,
      postOutputToolIdleMs: 40,
      timeoutMs: 1000,
      keepaliveMs: 500,
    });

    const res = await fetch(VIRTUAL_BASE_URL + '/chat/completions', {
      method: 'POST',
      body: JSON.stringify(basePayload),
    });
    assert.equal(res.status, 200, preamble);
    const sse = parseSse(await res.text());
    assert.equal(attempts, 2, preamble);
    assert.match(requests[1].messages[0].content, /stalled before completing/i, preamble);
    assert.equal(sse.error, null, preamble);
    assert.equal(sse.finish, 'tool_calls', preamble);
    assert.doesNotMatch(sse.content, /主要包含以下内容|包含第 1 节|一次性写入|Section 0/, preamble);
    assert.equal(sse.content, '写入主报告第一部分。\n', preamble);
    assert.equal(sse.calls.length, 1, preamble);
    assert.equal(JSON.parse(sse.calls[0].function.arguments).text, 'recovered', preamble);
  }
});

test('wireNote records toolProtocolReason and pre_tool_output_idle while staying parseable by reuse-panel', async () => {
  const notes = [];
  const body = normalizeChatRequest({
    model: 'gemini-neon',
    stream: true,
    messages: [{ role: 'user', content: 'write' }],
    tools: [tool],
  });
  const wireNote = (continued, bytes, parent, outcome) => {
    notes.push(`[gemini-app/temporary] ${continued ? 'delta' : 'full'} grpc_request_bytes=${bytes} parent_available=${parent} reason=no_parent outcome=${outcome} session_tag=abcdef012345`);
  };

  const p1 = new NativeDirectProvider({ getValidAccessToken: async () => 'fixture' }, {
    timeoutMs: 1000,
    openTurn: () => ({
      cancel() {},
      getSafeStatus: () => ({ requestBytes: 4096, ended: true, grpcStatus: 0, httpStatus: 200, receivedBytes: 256 }),
      events: (async function* () {
        yield snapshot('先写入。\n```tool_call\n{"name":"write_section","arguments":{"text":"echo "x""}}\n```\n', true);
        yield end;
      })(),
    }),
  });
  await assert.rejects(
    p1.runTurn('test', body, () => {}, { preNormalized: true, incrementalOutput: true, deferToolCalls: true, wireNote }),
    err => err.code === 'INVALID_TOOL_JSON' && err.toolProtocolReason === 'unexpected_token_after_string',
  );

  const p2 = new NativeDirectProvider({ getValidAccessToken: async () => 'fixture' }, {
    timeoutMs: 1000,
    postOutputIdleMs: 40,
    postOutputToolIdleMs: 40,
    openTurn: () => ({
      cancel() {},
      getSafeStatus: () => ({ requestBytes: 4096, ended: false, grpcStatus: null, httpStatus: 200, receivedBytes: 128 }),
      events: (async function* () {
        yield snapshot('先写入报告：', false);
        await wait(300);
      })(),
    }),
  });
  await assert.rejects(
    p2.runTurn('test', body, () => {}, { preNormalized: true, incrementalOutput: true, deferToolCalls: true, wireNote }),
    err => err.code === 'NATIVE_TURN_TIMEOUT' && err.preToolOutputIdleStall === true,
  );

  assert.ok(notes.some(n => n.includes('outcome=failed:INVALID_TOOL_JSON:reason_unexpected_token_after_string:wire_end:')));
  assert.ok(notes.some(n => n.includes('outcome=failed:NATIVE_TURN_TIMEOUT:pre_tool_output_idle:')));
  const html = renderPanel([
    '[gemini-app/temporary] full grpc_request_bytes=4096 parent_available=pending reason=no_parent outcome=attempt session_tag=abcdef012345',
    '[gemini-app/temporary] full grpc_request_bytes=4096 parent_available=true reason=no_parent outcome=wire_end session_tag=abcdef012345',
    ...notes,
  ].join('\n'));
  assert.match(html, /返回可续接状态 1 \/ 3/);
});

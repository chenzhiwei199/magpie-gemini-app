import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { inspectNativeOutput } from '../src/gateway/output-recovery.mjs';
import { lengthDelimited as field, varintField as uint, parse } from '../native-wire/protobuf.mjs';

const tool = {
  type: 'function',
  function: {
    name: 'exec_command',
    parameters: {
      type: 'object',
      properties: { cmd: { type: 'string' } },
      required: ['cmd'],
    },
  },
};

const payload = {
  model: 'gemini-neon',
  stream: true,
  messages: [{ role: 'user', content: 'analyze codebase and write report' }],
  tools: [tool],
};

const end = { type: 'end', httpStatus: 200, grpcStatus: 0 };

const neonVerifyFrame = (done = false) => ({
  type: 'frame',
  bytes: field(1003, field(1, Buffer.concat([
    field(1, Buffer.concat([
      field(1, Buffer.from('r_neon')),
      field(12, uint(2, 2)),
    ])),
    ...(done ? [uint(9, 1)] : []),
    field(30, Buffer.from('Used 4 Neon High model')),
    uint(41, 3),
    uint(42, 2),
  ]))),
});

// Live Gemini 4 Neon odd thinking frame: ClientGenerateResponse.field 6 carries the live step
// summary, field 30 says "Used Legacy model", and field 41 is omitted.
const neonThoughtStepFrame = (summaryText) => ({
  type: 'frame',
  bytes: field(1003, field(1, Buffer.concat([
    field(6, Buffer.from(summaryText)),
    field(30, Buffer.from('Used Legacy model')),
  ]))),
});

const neonTextFrame = (text, done = false, summaryList = []) => ({
  type: 'frame',
  bytes: field(1003, field(1, Buffer.concat([
    field(1, Buffer.concat([
      field(1, Buffer.from('r_neon')),
      field(2, field(1, Buffer.from(text))),
    ])),
    ...summaryList.map(s => field(8, Buffer.from(s))),
    uint(9, Number(done)),
    field(30, Buffer.from('Used 4 Neon High model')),
    uint(41, 3),
    uint(42, 2),
  ]))),
});

function parseSseChunks(raw) {
  return raw
    .split('\n')
    .filter(l => l.startsWith('data: {'))
    .map(l => JSON.parse(l.slice(6)));
}

test('inspectNativeOutput recognizes Gemini 4 Neon field 6 steps and repeated field 8 summaries', () => {
  const f1 = parse(Buffer.concat([
    field(6, Buffer.from('\n1Decoding protobuf varints and checking headers in detail...')),
    field(30, Buffer.from('Used Legacy model')),
  ]));
  const f2Shorter = parse(Buffer.concat([
    field(6, Buffer.from('\n2Verifying cache hit')),
    field(30, Buffer.from('Used Legacy model')),
  ]));
  const f2Dup = parse(Buffer.concat([
    field(6, Buffer.from('\n2Verifying cache hit')),
    field(30, Buffer.from('Used Legacy model')),
  ]));
  const fFinalRepeated8 = parse(Buffer.concat([
    field(8, Buffer.from('Step 1 summary')),
    field(8, Buffer.from('Step 2 summary')),
    uint(9, 1),
    field(30, Buffer.from('Used 4 Neon High model')),
    uint(41, 3),
    uint(42, 2),
  ]));

  const s1 = inspectNativeOutput(f1);
  const s2 = inspectNativeOutput(f2Shorter);
  const s2Dup = inspectNativeOutput(f2Dup);
  const sFinal = inspectNativeOutput(fFinalRepeated8);

  assert.equal(s1.nativeThoughtsPresent, true);
  assert.ok(s1.nativeThoughtBytes > s2.nativeThoughtBytes, 'step 2 is intentionally shorter than step 1');
  assert.equal(s1.modelThoughtBytes, 0);
  assert.ok(typeof s1.thoughtStepKey === 'string' && s1.thoughtStepKey.length === 64);
  assert.notEqual(s1.thoughtStepKey, s2.thoughtStepKey);
  assert.equal(s2.thoughtStepKey, s2Dup.thoughtStepKey);

  assert.equal(sFinal.nativeThoughtsPresent, true);
  assert.equal(sFinal.nativeThoughtBytes, Buffer.byteLength('Step 1 summary') + Buffer.byteLength('Step 2 summary'));
  assert.ok(typeof sFinal.thoughtStepKey === 'string' && sFinal.thoughtStepKey.length === 64);
});

test('verified Gemini 4 Neon field 6 thinking opens SSE early, keeps alive past progressTimeoutMs, and delivers tool call', async () => {
  const steps = [
    '\n1Inspecting a very long initial protobuf structure and tracing all virtual addresses across modules',
    '\n2Short step',
    '\n3Shorter',
    '\n4Comparing control-core boundaries with Codex implementation',
    '\n5Finalizing command payload',
  ];
  const fetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'fixture',
    openTurn: () => ({
      events: (async function* () {
        yield neonThoughtStepFrame(steps[0]);
        yield neonVerifyFrame(false);
        for (let i = 1; i < steps.length; i++) {
          await wait(65);
          yield neonThoughtStepFrame(steps[i]);
          yield neonVerifyFrame(false);
        }
        await wait(65);
        yield neonTextFrame(
          '检查完成后落盘。\n```tool_call\n{"name":"exec_command","arguments":{"cmd":"echo ok"}}\n```',
          true,
          steps,
        );
        yield end;
      })(),
      cancel() {},
    }),
    timeoutMs: 2500,
    progressTimeoutMs: 180,
    keepaliveMs: 30,
  });

  const res = await fetch(VIRTUAL_BASE_URL + '/chat/completions', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decode = b => new TextDecoder().decode(b);

  const first = decode((await reader.read()).value);
  assert.match(first, /"role":"assistant"/);
  assert.doesNotMatch(first, /exec_command|检查完成/);

  let rest = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    rest += decode(value);
  }
  assert.match(rest, /: keepalive/);
  const chunks = parseSseChunks(first + rest);
  const roleChunks = chunks.filter(c => c.choices?.[0]?.delta?.role === 'assistant');
  assert.equal(roleChunks.length, 1);
  const calls = chunks.flatMap(c => c.choices?.[0]?.delta?.tool_calls ?? []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].function.name, 'exec_command');
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { cmd: 'echo ok' });
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls');
});

test('identical repeated field 6 thinking frames do not renew progressTimeoutMs', async () => {
  const fetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'fixture',
    openTurn: () => ({
      events: (async function* () {
        yield neonVerifyFrame(false);
        for (let i = 0; i < 16; i++) {
          yield neonThoughtStepFrame('\n1Stuck repeating the exact same step');
          yield neonVerifyFrame(false);
          await wait(35);
        }
        yield neonTextFrame('too late', true);
        yield end;
      })(),
      cancel() {},
    }),
    timeoutMs: 2000,
    progressTimeoutMs: 160,
    keepaliveMs: 30,
  });

  const res = await fetch(VIRTUAL_BASE_URL + '/chat/completions', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /NATIVE_TURN_TIMEOUT/);
  assert.doesNotMatch(text, /too late/);
});

test('verified identity alone opens the stream without releasing text or draft tools', async () => {
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const fetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken:'fixture', accountEpoch:1, subscriptionTier:'ultra' }),
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield neonVerifyFrame(false);
        await blocked;
        yield neonTextFrame('```tool_call\n{"name":"exec_command","arguments":{"cmd":"echo ok"}}\n```', true);
        yield end;
      })(),
    }),
    timeoutMs: 1200,
    keepaliveMs: 0,
  });
  const pending = fetch(VIRTUAL_BASE_URL + '/chat/completions', {
    method:'POST', body:JSON.stringify(payload),
  });
  let timer;
  try {
    const response = await Promise.race([
      pending,
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('identity did not open stream')), 200); }),
    ]);
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /"role":"assistant"/);
    assert.doesNotMatch(first, /tool_calls|echo ok|"finish_reason":"stop"|\[DONE\]/);
    release();
    let rest = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += new TextDecoder().decode(value);
    }
    assert.match(rest, /echo ok/);
    assert.match(rest, /"finish_reason":"tool_calls"/);
    assert.match(rest, /\[DONE\]/);
  } finally { clearTimeout(timer); release(); }
});

test('identity-only heartbeats do not renew the generation deadline or fabricate completion', async () => {
  const fetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken:'fixture', accountEpoch:1, subscriptionTier:'ultra' }),
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        for (let i = 0; i < 10; i++) {
          yield neonVerifyFrame(false);
          await wait(25);
        }
        yield neonTextFrame('too late', true);
        yield end;
      })(),
    }),
    timeoutMs: 1000,
    progressTimeoutMs: 90,
    keepaliveMs: 0,
    automaticRecoveryKind: () => null,
  });
  const response = await fetch(VIRTUAL_BASE_URL + '/chat/completions', {
    method:'POST', body:JSON.stringify(payload),
  });
  assert.equal(response.status, 200);
  const raw = await response.text();
  assert.match(raw, /NATIVE_TURN_TIMEOUT/);
  assert.doesNotMatch(raw, /too late|"finish_reason":"stop"/);
});

test('pre-verification field 6 followed by quota downgrade or refusal keeps genuine HTTP 429/422 JSON', async () => {
  const quotaFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'fixture',
    openTurn: () => ({
      events: (async function* () {
        yield neonThoughtStepFrame('\n1Thinking before downgrade');
        yield {
          type: 'frame',
          bytes: field(1003, field(1, Buffer.concat([
            uint(11, 1),
            uint(31, 8),
            uint(41, 1),
            field(30, Buffer.from('Used Flash model')),
          ]))),
        };
        yield end;
      })(),
      cancel() {},
    }),
    keepaliveMs: 30,
  });

  const quotaRes = await quotaFetch(VIRTUAL_BASE_URL + '/chat/completions', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  assert.equal(quotaRes.status, 429);
  const quotaJson = await quotaRes.json();
  assert.equal(quotaJson.error.code, 'NATIVE_QUOTA_INSUFFICIENT');

  const refusalFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'fixture',
    openTurn: () => ({
      events: (async function* () {
        yield neonThoughtStepFrame('\n1Thinking before refusal');
        yield {
          type: 'frame',
          bytes: field(1003, field(1, Buffer.concat([
            field(13, Buffer.from('blocked')),
            field(30, Buffer.from('Used 4 Neon High model')),
            uint(41, 3),
            uint(42, 2),
          ]))),
        };
        yield end;
      })(),
      cancel() {},
    }),
    keepaliveMs: 30,
  });

  const refusalRes = await refusalFetch(VIRTUAL_BASE_URL + '/chat/completions', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  assert.equal(refusalRes.status, 422);
  const refusalJson = await refusalRes.json();
  assert.equal(refusalJson.error.code, 'NATIVE_RESPONSE_REFUSED');
});

test('thinking opens SSE, EMPTY_NATIVE_RESPONSE auto-recovers in the same stream without duplicate role or errors', async () => {
  let turnCount = 0;
  const fetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'fixture',
    openTurn: () => {
      const n = ++turnCount;
      return {
        events: (async function* () {
          if (n === 1) {
            yield neonThoughtStepFrame('\n1Deep thinking before empty close');
            yield neonVerifyFrame(false);
            await wait(80);
            yield neonVerifyFrame(true);
            yield end;
            return;
          }
          yield neonThoughtStepFrame('\n1Retry thinking cleanly');
          yield neonVerifyFrame(false);
          await wait(50);
          yield neonTextFrame(
            '开始执行。\n```tool_call\n{"name":"exec_command","arguments":{"cmd":"pwd"}}\n```',
            true,
          );
          yield end;
        })(),
        cancel() {},
      };
    },
    keepaliveMs: 25,
  });

  const res = await fetch(VIRTUAL_BASE_URL + '/chat/completions', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  assert.equal(res.status, 200);
  const raw = await res.text();
  assert.equal(turnCount, 2);
  assert.match(raw, /: keepalive/);
  const chunks = parseSseChunks(raw);
  assert.equal(chunks.some(c => c.error), false);
  assert.equal(chunks.filter(c => c.choices?.[0]?.delta?.role === 'assistant').length, 1);
  const calls = chunks.flatMap(c => c.choices?.[0]?.delta?.tool_calls ?? []);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { cmd: 'pwd' });
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls');
});

test('post-commentary field 6 thinking refreshes postOutputToolIdleMs and avoids false pre_tool_output_idle', async () => {
  let turnCount = 0;
  const fetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'fixture',
    openTurn: () => {
      turnCount++;
      return {
        events: (async function* () {
          const commentary = '先校验边界，再写入脚本。\n';
          yield neonTextFrame(commentary, false);
          await wait(60);
          yield neonThoughtStepFrame('\n1Post-commentary thought step A');
          await wait(60);
          yield neonThoughtStepFrame('\n2Post-commentary thought step B');
          await wait(60);
          yield neonTextFrame(
            commentary + '```tool_call\n{"name":"exec_command","arguments":{"cmd":"ls"}}\n```',
            true,
          );
          yield end;
        })(),
        cancel() {},
      };
    },
    postOutputToolIdleMs: 110,
    keepaliveMs: 25,
  });

  const res = await fetch(VIRTUAL_BASE_URL + '/chat/completions', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  assert.equal(res.status, 200);
  const chunks = parseSseChunks(await res.text());
  assert.equal(turnCount, 1, 'must complete in 1 turn without false pre_tool_output_idle abort');
  const calls = chunks.flatMap(c => c.choices?.[0]?.delta?.tool_calls ?? []);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { cmd: 'ls' });
});

test('distinct recovery kinds (empty_response then pre_tool_output_idle) can recover up to 2 retries, while consecutive empty_response stops after 1', async () => {
  let turnsMixed = 0;
  const mixedFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'fixture',
    openTurn: () => {
      const n = ++turnsMixed;
      return {
        events: (async function* () {
          if (n === 1) {
            yield neonThoughtStepFrame('\n1Empty delta attempt');
            yield neonVerifyFrame(true);
            yield end;
            return;
          }
          if (n === 2) {
            yield neonTextFrame('先检查环境。\n', false);
            await wait(300);
            return;
          }
          yield neonTextFrame(
            '已检查。\n```tool_call\n{"name":"exec_command","arguments":{"cmd":"true"}}\n```',
            true,
          );
          yield end;
        })(),
        cancel() {},
      };
    },
    postOutputToolIdleMs: 90,
    keepaliveMs: 25,
  });

  const mixedRes = await mixedFetch(VIRTUAL_BASE_URL + '/chat/completions', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  assert.equal(mixedRes.status, 200);
  const mixedChunks = parseSseChunks(await mixedRes.text());
  assert.equal(turnsMixed, 3);
  assert.equal(mixedChunks.flatMap(c => c.choices?.[0]?.delta?.tool_calls ?? []).length, 1);

  let turnsEmpty = 0;
  const emptyFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'fixture',
    openTurn: () => {
      turnsEmpty++;
      return {
        events: (async function* () {
          yield neonThoughtStepFrame(`\n${turnsEmpty}Thinking before empty`);
          yield neonVerifyFrame(true);
          yield end;
        })(),
        cancel() {},
      };
    },
    keepaliveMs: 25,
  });

  const emptyRes = await emptyFetch(VIRTUAL_BASE_URL + '/chat/completions', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  assert.equal(emptyRes.status, 200);
  const emptyRaw = await emptyRes.text();
  assert.equal(turnsEmpty, 2, 'consecutive empty_response stays capped at 1 retry');
  assert.match(emptyRaw, /EMPTY_NATIVE_RESPONSE/);
  assert.match(emptyRaw, /without visible text or tool calls/);
});

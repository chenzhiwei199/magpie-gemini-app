import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parse, lengthDelimited as f, varintField as v } from '../native-wire/protobuf.mjs';
import { buildClientGenerate, FEATURE_MODE_JANUS_REMY } from '../native-wire/robin-current.mjs';
import { buildConsumerToolInitial } from '../native-wire/consumer-tool-codec.mjs';
import { openDirectTurn } from '../src/gateway/native-transport.mjs';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';

const bytes = (blob, number) => parse(blob).find(x => x.number === number)?.payload;
const scalar = (blob, number) => {
  const row = parse(blob).find(x => x.number === number);
  return row ? row.payload.reduce((n, b, i) => n + (b & 127) * 2 ** (7 * i), 0) : undefined;
};
const template = initial => bytes(bytes(bytes(initial, 1000), 1001), 1);
const input = { userText:'synthetic', temporaryChat:true, smartModelSelection:false };
const metadata = { clientType:21, clientVersion:'fixed-synthetic', clientInstanceId:'fixed-synthetic' };

test('optional feature mode adds exactly field 26; temporary, native-tool, overage and smart-selection flags stay unchanged', () => {
  const base = buildClientGenerate({ ...input, clientMetadata:metadata });
  const candidate = buildClientGenerate({ ...input, clientMetadata:metadata, featureMode:FEATURE_MODE_JANUS_REMY });
  assert.equal(FEATURE_MODE_JANUS_REMY, 41);
  assert.equal(scalar(base, 26), undefined);
  assert.equal(scalar(candidate, 26), 41);
  assert.deepEqual(Buffer.concat(parse(candidate).filter(x => x.number !== 26).map(x => x.raw)), base);
  const initial = template(buildConsumerToolInitial({ ...input, clientMetadata:metadata, featureMode:41, modeCategory:3 }));
  assert.equal(scalar(initial, 26), 41);
  assert.equal(scalar(initial, 31), 1);
  assert.equal(scalar(initial, 15), 1);
  assert.equal(scalar(initial, 55), 0);
  assert.equal(scalar(initial, 56), 0);
  assert.equal(scalar(initial, 47), 3);
});

test('invalid feature mode fails before a transport connects', () => {
  for (const featureMode of [null, true, -1, 1.5, 256, '41', NaN]) {
    assert.throws(() => buildClientGenerate({ ...input, featureMode }), /Invalid feature mode/);
    assert.throws(() => buildConsumerToolInitial({ ...input, featureMode }), /Invalid feature mode/);
    assert.throws(() => openDirectTurn('synthetic', {
      messages:[{ role:'user', content:'synthetic' }], featureMode,
    }, { connect:() => assert.fail('invalid feature reached transport') }), /Invalid feature mode/);
  }
});

test('transport selects manual Hydrogen, Neon, and Carbon feature mode, leaving Flash-Lite and policy paths unchanged', () => {
  for (const [options, expected] of [
    [{ modeCategory:1 },41], [{ modeCategory:3 },41], [{ modeCategory:8 },41],
    [{ modeCategory:8, featureMode:41 },41], [{ modeCategory:8, featureMode:40 },40],
    [{ modeCategory:6 },undefined],
    [{ modeCategory:8, temporaryChat:false },undefined],
    [{ modeCategory:8, smartModelSelection:true },undefined],
    [{ modeCategory:8, allowNativeTools:true },undefined],
  ]) {
    let wire;
    const turn = openDirectTurn('synthetic', {
      messages:[{ role:'user', content:'synthetic' }], ...options,
    }, { connect:() => Object.assign(new EventEmitter(), {
      request:() => Object.assign(new EventEmitter(), { end(buf) { wire = buf; } }),
    }) });
    try {
      const initial = template(wire.subarray(5, 5 + wire.readUInt32BE(1)));
      assert.equal(scalar(initial, 26), expected);
      assert.equal(scalar(initial, 31), options.temporaryChat === false ? undefined : 1);
      assert.equal(scalar(initial, 15), options.allowNativeTools ? 0 : 1);
      assert.equal(scalar(initial, 55), 0);
      assert.equal(scalar(initial, 56), options.smartModelSelection ? 1 : 0);
      assert.equal(scalar(initial, 47), options.modeCategory);
    } finally { turn.cancel(); }
  }
});

const worker = process.env.GEMINI_DESKTOP_FEATURE_CHILD === 'isolated';
test('fetch does not select transport features by caller or canary status, while identity verification remains strict', { skip:worker }, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'g-feature-home-'));
  await promisify(execFile)(process.execPath, [
    ...(process.versions.bun ? ['test'] : ['--test']), fileURLToPath(new URL(import.meta.url)),
  ], { timeout:30_000, env:{ ...process.env, HOME:scratch, GEMINI_DESKTOP_FEATURE_CHILD:'isolated' } });
});

if (worker) {
  const home = homedir();
  assert.match(home.split('/').pop(), /^g-feature-home-/);
  const dir = join(home, '.local', 'state', 'magpie-gemini-verify-once');
  await mkdir(dir, { recursive:true, mode:0o700 });
  const session = 'd173c7ee-6134-4e67-ad5c-4160880805d1';
  const plainSession = '00000000-0000-4000-a000-000000000089';
  const user = { role:'user', content:'synthetic local canary' };
  const tool = '```tool_call\n{"name":"lookup","arguments":{}}\n```';

  async function run({ arm=true, model='gemini-neon', armModel=model, remote=false,
    target=session, expired=false, mode=3, label='Neon', text=tool } = {}) {
    await rm(join(dir, 'armed.json'), { force:true });
    if (arm) await writeFile(join(dir, 'armed.json'), JSON.stringify({
      session, model:armModel, expires:Date.now() + (expired ? -1 : 240_000),
    }), { mode:0o600 });
    const requests = [];
    const fetch = createOpenCodeFetch({
      resolveAccessToken:async()=>({ accessToken:'synthetic', accountEpoch:1, subscriptionTier:'ultra' }),
      openTurn:(_token, options) => {
        requests.push(options);
        const frame = f(1003, f(1, Buffer.concat([
          f(1, Buffer.concat([f(1, Buffer.from('fixture-response')), f(2, f(1, Buffer.from(text)))])),
          v(9, 1), f(30, Buffer.from(`Used 4 ${label} High model`)), v(41, mode), v(42, 2),
        ])));
        return { cancel() {}, getSafeStatus:()=>({ requestBytes:160 }), events:(async function*() {
          yield { type:'frame', bytes:frame };
          yield { type:'end', httpStatus:200, grpcStatus:0 };
        })() };
      },
    });
    const headers = { 'x-magpie-caller-agent':'codex', 'x-magpie-session':target };
    if (remote) headers['x-magpie-caller-via'] = 'remote';
    const response = await fetch(VIRTUAL_BASE_URL + '/chat/completions', {
      method:'POST', headers, body:JSON.stringify({ model, stream:true, messages:[user],
        tools:[{ type:'function', function:{ name:'lookup', parameters:{ type:'object', properties:{} } } }],
      }),
    });
    return { requests, status:response.status, body:await response.text() };
  }

  for (const args of [{ arm:false }, { remote:true }, { target:plainSession },
    { armModel:'gemini-carbon' }, { expired:true }]) {
    const result = await run(args);
    assert.equal(result.status, 200);
    assert.equal(result.requests.length, 1);
    assert.equal(result.requests[0].featureMode, undefined);
  }
  for (const [model, mode, label] of [['gemini-neon', 3, 'Neon'], ['gemini-carbon', 8, 'Carbon']]) {
    for (const text of [tool, 'synthetic-finish']) {
      const result = await run({ model, mode, label, text });
      assert.equal(result.status, 200);
      assert.equal(result.requests.length, 1);
      assert.equal(result.requests[0].featureMode, undefined);
      assert.equal(result.requests[0].temporaryChat, true);
      assert.notEqual(result.requests[0].allowNativeTools, true);
      assert.notEqual(result.requests[0].smartModelSelection, true);
      assert.ok(result.body.includes(text === tool ? 'lookup' : text));
    }
  }
  for (const [mode, label] of [[6, 'Auto'], [8, 'Carbon'], [3, 'Carbon instead of Neon']]) {
    const result = await run({ mode, label });
    assert.equal(result.status, 412);
    assert.equal(result.requests[0].featureMode, undefined);
    assert.ok(result.body.includes('MODEL_DOWNGRADE_REJECTED'));
    assert.ok(!result.body.includes('lookup'));
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { hasHydrogenAttribution, namedAttribution } from '../src/gateway/native-evidence.mjs';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { lengthDelimited as f, varintField as v } from '../native-wire/protobuf.mjs';

test('exact service labels accept optional generation number, not fallback prose or other models', () => {
  for (const name of ['Neon', 'Carbon']) {
    for (const prefix of ['Used ', 'Used 4 ', 'Used Gemini ', 'Used Gemini 4 ']) {
      for (const suffix of ['', ' model', ' Low model', ' Medium model', ' High model']) {
        assert.equal(namedAttribution(prefix + name + suffix), '4 ' + name);
      }
    }
    assert.equal(namedAttribution(`使用了“4 ${name}”`), '4 ' + name);
    assert.equal(namedAttribution(`使用了 4 ${name} 模型`), '4 ' + name);
  }
  for (const label of [
    'Used Legacy model', 'Used Auto model', 'Used Hydrogen High model',
    'Used Flash model', 'Used 5 Carbon High model', 'Used 4Carbon High model',
    'Used Carbon instead of Neon model', 'Not Used Carbon High model',
    'Used Carbon High model but switched to Flash', 'Used Neon/Carbon model',
    'Used Carbon Ultra model', '', null, {},
  ]) {
    assert.equal(namedAttribution(label), null, String(label));
  }
});

async function response({ model, mode, label, displayName, fallback, reason }) {
  const fetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken:'synthetic', accountEpoch:1, subscriptionTier:'ultra' }),
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type:'frame', bytes:f(1003, f(1, Buffer.concat([
          f(1, Buffer.concat([f(1, Buffer.from('synthetic-response')), f(2, f(1, Buffer.from('synthetic-answer')))])),
          v(9, 1),
          ...(label === undefined || label === null ? [] : [f(30, Buffer.from(label))]),
          v(41, mode), v(42, 2),
          ...(displayName === undefined || displayName === null ? [] : [f(52, Buffer.from(displayName))]),
          ...(fallback === undefined ? [] : [v(11, fallback)]),
          ...(reason === undefined ? [] : [v(31, reason)]),
        ]))) };
        yield { type:'end', httpStatus:200, grpcStatus:0 };
      })(),
    }),
  });
  const result = await fetch(VIRTUAL_BASE_URL + '/chat/completions', {
    method:'POST', body:JSON.stringify({ model, stream:true, messages:[{ role:'user', content:'synthetic' }] }),
  });
  return { status:result.status, body:await result.text() };
}

test('ordinary fetch accepts observed numberless Carbon/Neon/Helium labels and field-52 display names while preserving requested modes', async () => {
  for (const [model, mode, name] of [['gemini-carbon', 8, 'Carbon'], ['gemini-neon', 3, 'Neon']]) {
    for (const label of [`Used ${name} High model`, `Used 4 ${name} High model`]) {
      const result = await response({ model, mode, label, displayName: `${name} High` });
      assert.equal(result.status, 200);
      assert.ok(result.body.includes('synthetic-answer'));
    }
  }
  for (const [label, displayName] of [
    ['Used Helium High model', 'Helium High'],
    ['Used 4 Hydrogen High model', 'Hydrogen High'],
    [null, 'Helium High'],
  ]) {
    assert.equal(hasHydrogenAttribution(label ?? displayName), true);
    const result = await response({ model: 'gemini-hydrogen', mode: 1, label, displayName });
    assert.equal(result.status, 200);
    assert.ok(result.body.includes('synthetic-answer'));
  }
  for (const bad of ['Used Auto model', 'Auto', 'Used Legacy model', 'Helium unavailable, Used Auto model']) {
    assert.equal(hasHydrogenAttribution(bad), false);
  }
  const conflict = await response({ model: 'gemini-hydrogen', mode: 1, label: 'Used Helium High model', displayName: 'Auto' });
  assert.notEqual(conflict.status, 200);
  assert.ok(!conflict.body.includes('synthetic-answer'));
});

test('numberless labels do not bypass wrong mode, wrong model, fallback, or downgrade rejection', async () => {
  for (const extra of [
    { mode:3 }, { label:'Used Neon High model' }, { label:'Used Legacy model' },
    { label:'Used Carbon High model instead of Neon' }, { fallback:1 }, { reason:1 },
  ]) {
    const result = await response({ model:'gemini-carbon', mode:8, label:'Used Carbon High model', ...extra });
    assert.notEqual(result.status, 200);
    assert.ok(!result.body.includes('synthetic-answer'));
  }
});

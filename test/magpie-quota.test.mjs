import test from 'node:test';
import assert from 'node:assert/strict';
import { createOpenCodeAuthHook } from '../extensions/opencode/auth.js';
import { lengthDelimited as field, varintField as uint } from '../native-wire/protobuf.mjs';

const percent = value => { const b = Buffer.alloc(5); b[0] = 21; b.writeFloatLE(value, 1); return b; };
const row = (label, value, stamp) => field(2, Buffer.concat([
  ...(stamp ? [field(1, uint(1, stamp))] : []), ...(value === null ? [] : [percent(value)]), field(3, Buffer.from(label)),
]));
const usage = (...rows) => field(3, Buffer.concat(rows));
const active = { type: 'oauth', refresh: 'r', access: 'a', expires: Date.now() + 3600000 };
const tier = async () => ({ payload: uint(21, 3) });

test('card reads the selected account, keeps exact used percentages, null vs zero, and Google refresh time', async () => {
  const { auth } = createOpenCodeAuthHook({
    fetchGoogleSubscription: tier,
    readQuota: async (token, options) => {
      assert.equal(token, 'a'); assert.equal(options.signal, signal);
      return { payload: usage(row('Current usage', 0, 1700000000), row('Weekly limit', 0.125, null), row('Other', null, null)) };
    },
  });
  const signal = new AbortController().signal;
  const result = await auth.usage(async () => active, {}, { signal });
  assert.equal(result.plan, 'Google AI Ultra');
  assert.deepEqual(result.windows, [
    { name: '当前用量', used: 0, resetsAt: '2023-11-14T22:13:20.000Z' },
    { name: '周额度', used: 12.5, resetsAt: null },
    { name: 'Other', used: null, resetsAt: null },
  ]);
});
test('quota failure propagates; an empty upstream report is not 100% free', async () => {
  const failed = createOpenCodeAuthHook({ fetchGoogleSubscription: tier, readQuota: async () => { throw Error('QUOTA_TIMEOUT'); } }).auth;
  await assert.rejects(failed.usage(async () => active), /QUOTA_TIMEOUT/);
  await assert.rejects(failed.usage(async () => null), /未登录/);
  const empty = createOpenCodeAuthHook({ fetchGoogleSubscription: tier, readQuota: async () => ({payload: Buffer.alloc(0)}) }).auth;
  assert.deepEqual(await empty.usage(async () => active), {plan:'Google AI Ultra',windows:[],error:'Google 未返回额度窗口'});
});
test('expired access goes through existing OAuth refresh, without generation or Terms acceptance', async () => {
  let cred = { ...active, expires: 0 };
  let refreshes = 0;
  const { auth } = createOpenCodeAuthHook({
    fetchGoogleSubscription: tier,
    refreshNativeCredential: async () => { refreshes++; return {accessToken:'new',refreshToken:'r',expiresInSeconds:3600}; },
    client: {auth:{set: async ({ body }) => { cred = body; }}},
    acceptGoogleMainTerms: () => assert.fail('unexpected ToS'),
    openTurn: () => assert.fail('unexpected generation'),
    readQuota: async token => { assert.equal(token, 'new'); return {payload:usage(row('Weekly limit',1,null))}; },
  });
  const got = await auth.usage(async () => cred);
  assert.equal(got.windows[0].used,100); assert.equal(refreshes,1); assert.equal(cred.access,'new');
});

for (const expired of [false, true]) {
  test(`quota starts without waiting for the plan RPC (expired access: ${expired})`, async () => {
    let release, seen;
    const gate = new Promise(resolve => { release = resolve; });
    const cred = { ...active, expires: expired ? 0 : active.expires };
    const { auth } = createOpenCodeAuthHook({
      fetchGoogleSubscription: async () => { await gate; return tier(); },
      refreshNativeCredential: async () => ({accessToken:'renewed', expiresInSeconds:3600}),
      readQuota: async token => { seen = token; return {payload:usage(row('Weekly limit',0,null))}; },
    });
    const pending = auth.usage(async () => cred);
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(seen, expired ? 'renewed' : 'a');
    } finally { release(); await pending; }
    assert.equal((await pending).plan,'Google AI Ultra');
  });
}

test('quota read cannot return the former account’s result after a sign-in switch', async () => {
  let cred = active;
  const { auth } = createOpenCodeAuthHook({
    fetchGoogleSubscription: tier,
    readQuota: async () => { cred = {...active, refresh:'other', access:'other'}; return {payload:usage(row('Weekly limit',0,null))}; },
  });
  await assert.rejects(auth.usage(async () => cred), { code:'OAUTH_ACCOUNT_CHANGED' });
});

test('quota service failure does not lose the rotated refresh token', async () => {
  let cred = {...active, expires:0};
  const { auth } = createOpenCodeAuthHook({
    fetchGoogleSubscription: tier,
    refreshNativeCredential: async () => ({accessToken:'a2',refreshToken:'r2',expiresInSeconds:3600}),
    client:{auth:{set:async ({body})=>{cred=body;}}},
    readQuota:async () => { throw new Error('QUOTA_TIMEOUT'); },
  });
  await assert.rejects(auth.usage(async () => cred), /QUOTA_TIMEOUT/);
  assert.equal(cred.refresh,'r2');
});

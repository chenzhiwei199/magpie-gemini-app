import assert from 'node:assert/strict';
import test from 'node:test';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { lengthDelimited as f, varintField as v } from '../native-wire/protobuf.mjs';

const privateText = 'private-fixture-string-must-not-leak';
function frame(mode, attribution, thinking = false) {
  const content = thinking ? f(6, Buffer.from('A synthetic progress step'))
    : f(1, Buffer.concat([f(1, Buffer.from('fixture-id')), f(2, f(1, Buffer.from(privateText)))]));
  return f(1003, f(1, Buffer.concat([
    content, ...(thinking ? [] : [v(9, 1)]),
    ...(attribution ? [f(30, Buffer.from(attribution))] : []), v(41, mode), v(42, 2),
  ])));
}
async function probe(frames, stream) {
  let opens = 0;
  const fetcher = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accountEpoch: 1, subscriptionTier: 'ultra', accessToken: 'offline-token' }),
    fallbackFetch() { throw Error('No live network'); },
    keepaliveMs: 0,
    openTurn() {
      opens++;
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 256, requestBytes: 91 }),
        events: (async function* () {
          for (const bytes of frames) yield { type: 'frame', bytes };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const res = await fetcher(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST', body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'fixture' }], stream }),
  });
  assert.equal(opens, 1);
  return res;
}
test('model mismatch before stream commitment rejects with terminal HTTP hint and safe categorical evidence', async () => {
  for (const stream of [true, false]) {
    const res = await probe([frame(8, `Carbon ${privateText}`)], stream);
    assert.equal(res.status, 412);
    assert.equal(res.headers.get('x-should-retry'), 'false');
    const {error} = await res.json();
    assert.equal(error.code, 'MODEL_DOWNGRADE_REJECTED');
    assert.match(error.message, /requested mode=3, observed mode=8, attribution=different/);
    assert.ok(!error.message.includes(privateText));
  }
});
test('missing attribution is not reported as proof of a different model', async () => {
  const res = await probe([frame(3, '')], false);
  const {error} = await res.json();
  assert.match(error.message, /observed mode=3, attribution=missing/);
});
test('late model mismatch is an explicit SSE error, not success or leaked output', async () => {
  const res = await probe([frame(3, 'Used 4 Neon', true), frame(8, `Carbon ${privateText}`)], true);
  assert.equal(res.status, 200);
  const text = await res.text();
  const events = text.split('\n').filter(x => x.startsWith('data: {')).map(x => JSON.parse(x.slice(6)));
  const failed = events.find(e => e.error);
  assert.equal(failed.error.code, 'MODEL_DOWNGRADE_REJECTED');
  assert.equal(failed.error.retryable, false);
  assert.equal(failed.incomplete, true);
  assert.ok(!text.includes(privateText));
  assert.ok(!events.some(e => e.choices?.[0]?.finish_reason === 'stop'));
});

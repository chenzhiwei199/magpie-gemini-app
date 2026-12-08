import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  openDirectTurn,
  DEFAULT_HTTP2_PING_INTERVAL_MS,
  DEFAULT_HTTP2_MAX_PINGS_WITHOUT_DATA,
} from '../src/gateway/native-transport.mjs';
import { frameGrpcMessage } from '../native-wire/robin-current.mjs';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { renderPanel } from '../extensions/opencode/reuse-panel.mjs';

function makeFakeClient({ onPing } = {}) {
  const client = new EventEmitter();
  client.closed = false;
  client.destroyed = false;
  client.connecting = false;
  client.socket = null;
  let pingCalls = 0;
  let req = null;

  client.ping = (cb) => {
    pingCalls++;
    return onPing ? onPing(pingCalls, cb, client, req) : true;
  };
  client.request = () => {
    req = new EventEmitter();
    req.rstCode = 0;
    req.end = () => {};
    req.close = () => {};
    return req;
  };
  client.close = () => {
    client.closed = true;
    client.emit('close');
  };
  client.destroy = () => {
    client.destroyed = true;
    client.closed = true;
  };
  return { client, getRequest: () => req, getPingCalls: () => pingCalls };
}

test('default HTTP/2 ping settings stay well below Google GFE 22-ping GOAWAY limit', () => {
  assert.ok(DEFAULT_HTTP2_PING_INTERVAL_MS >= 45_000, `expected >=45s idle interval, got ${DEFAULT_HTTP2_PING_INTERVAL_MS}`);
  assert.ok(DEFAULT_HTTP2_MAX_PINGS_WITHOUT_DATA > 0 && DEFAULT_HTTP2_MAX_PINGS_WITHOUT_DATA <= 18,
    `expected safe ping cap <=18, got ${DEFAULT_HTTP2_MAX_PINGS_WITHOUT_DATA}`);
});

test('active inbound stream sends zero HTTP/2 PINGs across multiple ping intervals', async () => {
  const { client, getRequest, getPingCalls } = makeFakeClient({
    onPing: (_n, cb) => { setTimeout(() => cb(null, 5), 5); return true; },
  });
  const turn = openDirectTurn('tok-active', {
    messages: [{ role: 'user', content: 'hi' }],
    timeoutMs: 5000,
    pingIntervalMs: 45,
    pingTimeoutMs: 40,
  }, { connect: () => client });

  const req = getRequest();
  req.emit('response', { ':status': 200 });
  const frame = frameGrpcMessage(Buffer.concat([v(1, 1), m(6, Buffer.from('step'))]));
  const interval = setInterval(() => {
    req.emit('data', frame);
  }, 15);

  await new Promise((r) => setTimeout(r, 200));
  clearInterval(interval);
  req.emit('trailers', { 'grpc-status': '0' });
  req.emit('end');

  let frameCount = 0;
  for await (const ev of turn.events) {
    if (ev.type === 'frame') frameCount++;
  }
  assert.ok(frameCount >= 5, `expected multiple inbound frames, got ${frameCount}`);
  assert.equal(getPingCalls(), 0, 'actively streaming connection must not emit HTTP/2 PINGs');
});

test('silent dead socket still triggers ping after idle interval and fails on ping timeout', async () => {
  const { client, getRequest, getPingCalls } = makeFakeClient({
    // Never invokes callback: simulates blackholed TCP socket.
    onPing: () => true,
  });
  const turn = openDirectTurn('tok-dead', {
    messages: [{ role: 'user', content: 'hi' }],
    timeoutMs: 5000,
    pingIntervalMs: 40,
    pingTimeoutMs: 45,
  }, { connect: () => client });

  getRequest().emit('response', { ':status': 200 });
  const keepAlive = setInterval(() => {}, 500);
  try {
    await assert.rejects(async () => {
      for await (const _ of turn.events) {}
    }, (err) => err?.code === 'NATIVE_CONNECTION_FAILED');
  } finally {
    clearInterval(keepAlive);
  }
  assert.equal(getPingCalls(), 1);
});

test('silent alive stream caps total PINGs at maxPingsWithoutData', async () => {
  const { client, getRequest, getPingCalls } = makeFakeClient({
    onPing: (_n, cb) => { setTimeout(() => cb(null, 2), 2); return true; },
  });
  const turn = openDirectTurn('tok-cap', {
    messages: [{ role: 'user', content: 'hi' }],
    timeoutMs: 5000,
    pingIntervalMs: 25,
    pingTimeoutMs: 40,
    maxPingsWithoutData: 3,
  }, { connect: () => client });

  const req = getRequest();
  req.emit('response', { ':status': 200 });
  await new Promise((r) => setTimeout(r, 200));
  req.emit('trailers', { 'grpc-status': '0' });
  req.emit('end');
  for await (const _ of turn.events) {}
  assert.equal(getPingCalls(), 3);
});

test('peer GOAWAY(11, too_many_pings) propagates into getSafeStatus, wireNote, panel, and failureMessage', async () => {
  const { client, getRequest } = makeFakeClient();
  const wireLogs = [];
  const turn = openDirectTurn('tok-goaway', {
    messages: [{ role: 'user', content: 'hi' }],
    timeoutMs: 5000,
    pingIntervalMs: 5000,
  }, { connect: () => client });

  const req = getRequest();
  req.emit('response', { ':status': 200 });
  const frame = frameGrpcMessage(Buffer.concat([v(1, 1), m(6, Buffer.from('step'))]));
  req.emit('data', frame);
  setTimeout(() => {
    client.emit('goaway', 11, 0, Buffer.from('too_many_pings'));
    client.emit('error', Object.assign(new Error('Session closed with error code 11'), { code: 'ERR_HTTP2_SESSION_ERROR' }));
  }, 15);

  await assert.rejects(async () => {
    for await (const _ of turn.events) {}
  }, (err) => err?.code === 'NATIVE_CONNECTION_FAILED');

  const st = turn.getSafeStatus();
  assert.equal(st.goawayCode, 11);
  assert.equal(st.goawayDebugData, 'too_many_pings');

  // Verify end-to-end propagation through createOpenCodeFetch + wireNote + panel
  const origError = console.error;
  console.error = (...args) => {
    wireLogs.push(args.map(String).join(' '));
  };
  try {
    const fetchImpl = createOpenCodeFetch({
      resolveAccessToken: async () => ({ accessToken: 'tok-goaway', accountEpoch: 1, subscriptionTier: 'ultra' }),
      timeoutMs: 5000,
      maxTransportRetryElapsedMs: 1,
      minRetryRemainingMs: 1,
      openTurn: (_tok, opts) => {
        const f = makeFakeClient();
        const t = openDirectTurn(_tok, { ...opts, pingIntervalMs: 5000 }, { connect: () => f.client });
        const r = f.getRequest();
        r.emit('response', { ':status': 200 });
        r.emit('data', frame);
        setTimeout(() => {
          f.client.emit('goaway', 11, 0, Buffer.from('too_many_pings'));
          f.client.emit('error', Object.assign(new Error('Session closed'), { code: 'ERR_HTTP2_SESSION_ERROR' }));
        }, 15);
        return t;
      },
    });

    const res = await fetchImpl(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-magpie-caller-agent': 'codex',
        'x-magpie-session': '11111111-1111-4111-8111-111111111111',
      },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.match(body.error.message, /GOAWAY code 11 \(too_many_pings\)/);
    assert.match(body.error.message, /NATIVE_CONNECTION_FAILED/);
    const failLine = wireLogs.find((l) => l.includes('outcome=failed:NATIVE_CONNECTION_FAILED:goaway11:'));
    assert.ok(failLine, `expected :goaway11 in wire log, got: ${wireLogs.join('\n')}`);
    const html = renderPanel(wireLogs.join('\n'));
    assert.match(html, /本地续接尝试率/);
  } finally {
    console.error = origError;
  }
});

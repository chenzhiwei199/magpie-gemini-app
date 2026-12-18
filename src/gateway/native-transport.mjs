import { decodeGrpcMessage } from "./native-evidence.mjs";
/** Product-only native HTTP2 transport. No App, IPC, research ledger or retry.
 * Prompt tools finish one generation; caller results are new checked API turns.
 */
import http2 from "node:http2";
import net from "node:net";
import crypto from "node:crypto";
import { gzipSync } from "node:zlib";
import { buildConsumerToolInitial } from "../../native-wire/consumer-tool-codec.mjs";
import {
  lengthDelimited as m,
  varintField as v,
} from "../../native-wire/protobuf.mjs";
import {
  GrpcMessageReader,
  frameGrpcMessage,
  NATIVE_VERSION,
  GATEWAY_USER_AGENT,
  FEATURE_MODE_JANUS_REMY,
} from "../../native-wire/robin-current.mjs";
import { fault } from "./oauth-client-defaults.mjs";
import { PROMPT_MAX_BYTES } from "../openai-contract.mjs";
import { NATIVE_RESPONSE_LIMITS as RESPONSE_LIMITS } from './native-response-limits.mjs';
import { observeNative } from './native-diagnostic.mjs';
import { connectHttp2 } from './outbound-proxy.mjs';
export const DEFAULT_HTTP2_PING_INTERVAL_MS = 45_000;
export const DEFAULT_HTTP2_PING_TIMEOUT_MS = 30_000;
export const DEFAULT_HTTP2_MAX_PINGS_WITHOUT_DATA = 16;
export const MIN_CONNECT_ATTEMPT_TIMEOUT_MS = 5000;
// Node v22 defaults Happy Eyeballs per-family attempt timeout to 250ms, which aborts
// IPv4 connects over high-RTT VPN tunnels when IPv6 returns immediate EHOSTUNREACH.
export function ensureConnectAttemptTimeout(minMs = MIN_CONNECT_ATTEMPT_TIMEOUT_MS) {
  if (
    typeof net.getDefaultAutoSelectFamilyAttemptTimeout === "function" &&
    typeof net.setDefaultAutoSelectFamilyAttemptTimeout === "function" &&
    net.getDefaultAutoSelectFamilyAttemptTimeout() < minMs
  ) {
    net.setDefaultAutoSelectFamilyAttemptTimeout(minMs);
  }
}
ensureConnectAttemptTimeout();
export const NATIVE_ORIGIN = "https://robinfrontend-pa.googleapis.com";
export const NATIVE_RPC =
  "/assistant.mobile.robin.RobinService/ProcessQuery";
// ProcessQuery compatibility snapshot shared with native-wire/robin-current.mjs.
// A protocol constant, not a runtime App dependency or copied device identity.
export const NATIVE_COMPATIBILITY_VERSION = NATIVE_VERSION;
export function openDirectTurn(
  token,
  {
    messages,
    images = [],
    modeCategory = 3,
    thinkingLevel = 2,
    smartModelSelection = false,
    temporaryChat = true,
    featureMode,
    continuation,
    compressRequest = false,
    singleText = false,
    timeoutMs = 180000,
    pingIntervalMs = DEFAULT_HTTP2_PING_INTERVAL_MS,
    pingTimeoutMs = DEFAULT_HTTP2_PING_TIMEOUT_MS,
    maxPingsWithoutData = DEFAULT_HTTP2_MAX_PINGS_WITHOUT_DATA,
    signal,
    allowNativeTools = false,
    emitHeaders = false,
    diagnostic,
  } = {},
  { connect = connectHttp2 } = {},
) {
  if (
    typeof token !== "string" ||
    !token ||
    token.length > 65536 ||
    /\s/.test(token)
  )
    throw fault("NATIVE_CREDENTIAL_REQUIRED", 503);
  if (
    !Array.isArray(messages) ||
    messages.length !== 1 ||
    messages[0]?.role !== "user" ||
    typeof messages[0].content !== "string" ||
    !messages[0].content
  )
    throw fault("INVALID_NATIVE_INPUT");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000)
    throw fault("INVALID_TIMEOUT");
  if (signal?.aborted) throw fault("REQUEST_CANCELLED", 499);
  const text = messages[0].content;
  if (Buffer.byteLength(text) > PROMPT_MAX_BYTES) throw fault("PROMPT_TOO_LARGE", 413);
  const selectedFeatureMode = featureMode !== undefined ? featureMode
    : temporaryChat && !smartModelSelection && !allowNativeTools && [1, 3, 8].includes(modeCategory)
      ? FEATURE_MODE_JANUS_REMY : undefined;
  const initial = buildConsumerToolInitial({
    // The committed prefetch below carries the full text. An empty draft
    // avoids duplicating it; image references still belong on the initial query.
    userText: singleText ? '' : text,
    images,
    modeCategory,
    thinkingLevel,
    smartModelSelection,
    temporaryChat,
    featureMode: selectedFeatureMode,
    continuation,
    allowNativeTools,
    clientMetadata: {
      clientType: 21,
      languageCode: "en",
      interfaceLanguageCode: "en",
      clientVersion: NATIVE_COMPATIBILITY_VERSION,
      clientInstanceId: crypto.randomUUID(),
      triggerType: 1,
      uiSource: 1,
    },
  }, { maxInputBytes: PROMPT_MAX_BYTES });
  const grpcFrames = [
      initial,
      Buffer.concat([v(1, 1), m(1007, m(1, Buffer.from(text)))]),
      Buffer.concat([v(1, 1), m(1007, m(2, Buffer.alloc(0)))]),
    ];
  const rawRequestBytes = grpcFrames.reduce((n, frame) => n + frame.length + 5, 0);
  if (rawRequestBytes > 16 * 1024 * 1024) throw fault("PROMPT_TOO_LARGE", 413);
  // Standard per-message gRPC compression, not context compression. Length
  // limits apply BEFORE encoding. The user text and all tool IDs stay intact.
  const compress = compressRequest && rawRequestBytes >= 64 * 1024;
  const wire = Buffer.concat(grpcFrames.map(frame => {
    if (!compress || frame.length < 1024) return frameGrpcMessage(frame);
    const bytes = gzipSync(frame,{level:1});
    if (bytes.length >= frame.length) return frameGrpcMessage(frame);
    const out = frameGrpcMessage(bytes);
    out[0] = 1;
    return out;
  }));
  const note = (name, values) => observeNative(diagnostic, 'event', name, values);
  note('transport_open', { mode: modeCategory, thinking: thinkingLevel, timeoutMs, bytes: wire.length });
  let client,
    socket,
    connectionEnd = null,
    streamCloseCode = null,
    request,
    timer,
    pingTimer = null,
    pingAckTimer = null,
    pingInFlight = false,
    pingsSent = 0,
    lastInboundAt = Date.now(),
    closed = false,
    ended = false,
    error = null,
    waiting = null,
    httpStatus = null,
    grpcStatus = null,
    grpcMessage = null,
    http2ResetCode = null,
    goawayCode = null,
    goawayDebugData = null,
    received = 0,
    queued = 0;
  const items = [],
    reader = new GrpcMessageReader({ maxBytes: RESPONSE_LIMITS.frameBytes });
  const detachSocketListeners = () => {
    const current = socket;
    socket = null;
    if (!current) return;
    try { current.removeListener?.('end', socketEnd); } catch {}
    try { current.removeListener?.('close', socketClose); } catch {}
  };
  const connectionEnded = (kind) => {
    if (closed || ended || connectionEnd) return;
    // Node's socketOnClose() locally closes unfinished streams with CANCEL.
    // Capture the code BEFORE that handler so its synthetic 8 is not peer RST evidence.
    const code = request?.rstCode;
    connectionEnd = { rstCode: Number.isInteger(code) ? code : 0 };
    note(`peer_connection_${kind}`, { rstCode: connectionEnd.rstCode });
    if (kind === 'close') detachSocketListeners();
  };
  const socketEnd = () => connectionEnded('end');
  const socketClose = () => connectionEnded('close');
  const stopPing = () => {
    if (pingTimer) {
      clearTimeout(pingTimer);
      pingTimer = null;
    }
    if (pingAckTimer) {
      clearTimeout(pingAckTimer);
      pingAckTimer = null;
    }
    pingInFlight = false;
  };
  const stop = () => {
    clearTimeout(timer);
    stopPing();
    signal?.removeEventListener("abort", abort);
    detachSocketListeners();
    note('local_stream_close', { requestedCode: ended ? 0 : 8, rstCode: request?.rstCode });
    try {
      request?.close(ended ? http2.constants.NGHTTP2_NO_ERROR : http2.constants.NGHTTP2_CANCEL);
    } catch {}
    const session = client;
    const destroy = () => { note('local_session_destroy'); try { session?.destroy(); } catch {} };
    if (typeof session?.close !== "function") { destroy(); return; }
    // Graceful session shutdown flushes RST_STREAM before closing the socket.
    // A hard bound still prevents a peer from holding cleanup open forever.
    const cleanup = setTimeout(destroy, 250); cleanup.unref();
    session.once?.("close", () => clearTimeout(cleanup));
    try { session.close(); } catch { clearTimeout(cleanup); destroy(); }
  };
  const push = (event) => {
    if (closed) return;
    if (waiting) {
      const resolve = waiting.resolve;
      waiting = null;
      resolve({ value: event, done: false });
    } else {
      const size = event.bytes?.length ?? 0;
      if (queued + size > RESPONSE_LIMITS.queuedBytes) return fail("NATIVE_RECEIVE_LIMIT");
      queued += size;
      items.push(event);
    }
  };
  const fail = (code, status = 502) => {
    if (closed) return;
    note('transport_failure', { code });
    error = fault(code, status);
    closed = true;
    if (waiting) {
      waiting.reject(error);
      waiting = null;
    }
    stop();
  };
  const abort = () => { note('local_signal_abort'); fail("REQUEST_CANCELLED", 499); };
  const events = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      if (items.length) {
        const value = items.shift();
        queued -= value.bytes?.length ?? 0;
        return Promise.resolve({ value, done: false });
      }
      if (error) return Promise.reject(error);
      if (ended || closed) return Promise.resolve({ done: true });
      if (waiting) return Promise.reject(fault("NATIVE_READER_BUSY", 502));
      return new Promise((resolve, reject) => {
        waiting = { resolve, reject };
      });
    },
    return() {
      cancel();
      return Promise.resolve({ done: true });
    },
  };
  const cancel = () => {
    if (closed) return;
    note('local_cancel');
    closed = true;
    items.length = 0;
    queued = 0;
    if (waiting) {
      waiting.resolve({ done: true });
      waiting = null;
    }
    stop();
  };
  const rejectPeerReset = () => {
    // Sample before our own stop()/cancel(); local cleanup must not become upstream evidence.
    if (closed) return false;
    const code = request?.rstCode;
    if (!Number.isInteger(code) || code <= 0 || code > 0xffffffff) return false;
    if (connectionEnd?.rstCode === 0) {
      streamCloseCode = code;
      fail("NATIVE_STREAM_CLOSED_EARLY");
      return true;
    }
    http2ResetCode = code;
    note('peer_reset', { rstCode: code });
    fail("NATIVE_STREAM_RESET");
    return true;
  };
  const status = (headers) => {
    if (headers["grpc-message"] !== undefined)
      grpcMessage = decodeGrpcMessage(headers["grpc-message"]);
    if (headers[":status"] !== undefined)
      httpStatus = Number(headers[":status"]);
    if (headers["grpc-status"] !== undefined) {
      const parsed = Number(headers["grpc-status"]);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 16)
        return fail("NATIVE_INVALID_STATUS");
      grpcStatus = parsed;
    }
    if (httpStatus === 429 || grpcStatus === 8)
      return fail("NATIVE_QUOTA_EXHAUSTED", 429);
    if ([401, 403].includes(httpStatus) || [7, 16].includes(grpcStatus))
      return fail(
        "NATIVE_PERMISSION_OR_AUTH",
        [401, 403].includes(httpStatus) ? httpStatus : 403,
      );
    if (httpStatus === 503) {
      if (grpcStatus !== null && grpcStatus !== 0 && grpcStatus !== 14)
        return fail("NATIVE_TURN_FAILED");
      return fail("NATIVE_UPSTREAM_UNAVAILABLE", 503);
    }
    if (httpStatus !== null && httpStatus !== 200)
      return fail("NATIVE_HTTP_REJECTED");
  };
  timer = setTimeout(() => { note('transport_deadline'); fail("NATIVE_TRANSPORT_TIMEOUT"); }, timeoutMs);
  timer.unref();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    client = connect(NATIVE_ORIGIN);
    try {
      socket = client.socket;
      socket?.setKeepAlive?.(true, 15_000);
      socket?.prependOnceListener?.('end', socketEnd);
      socket?.prependOnceListener?.('close', socketClose);
    } catch {
      detachSocketListeners();
    }
    client.on("error", () => fail("NATIVE_CONNECTION_FAILED"));
    client.on('goaway', (code, _lastStreamId, opaqueData) => {
      if (Number.isInteger(code) && code >= 0 && code <= 0xffffffff) goawayCode = code;
      if (opaqueData && opaqueData.length > 0) {
        const cleaned = Buffer.from(opaqueData).subarray(0, 64).toString('utf8').replace(/[^A-Za-z0-9_.: -]/g, '').trim();
        if (cleaned) goawayDebugData = cleaned;
      }
      note('peer_goaway', { ...(goawayCode !== null ? { goawayCode } : {}) });
    });
    if (Number.isInteger(pingIntervalMs) && pingIntervalMs > 0 && typeof client.ping === "function") {
      let pingSeq = 0, activePingSeq = 0;
      const schedulePing = (delayMs) => {
        if (closed || ended || client.closed || client.destroyed) return;
        if (Number.isInteger(maxPingsWithoutData) && maxPingsWithoutData > 0 && pingsSent >= maxPingsWithoutData) return;
        if (pingTimer) clearTimeout(pingTimer);
        pingTimer = setTimeout(() => {
          pingTimer = null;
          if (closed || ended || client.closed || client.destroyed) return;
          if (client.connecting || pingInFlight) {
            schedulePing(Math.min(pingIntervalMs, 5_000));
            return;
          }
          // Only probe when the inbound stream has actually been idle; Google GFE
          // closes half-closed gRPC connections with GOAWAY(11, too_many_pings) after 22 pings.
          const idleSinceInbound = Date.now() - lastInboundAt;
          if (idleSinceInbound < pingIntervalMs) {
            schedulePing(Math.max(1, pingIntervalMs - idleSinceInbound));
            return;
          }
          if (Number.isInteger(maxPingsWithoutData) && maxPingsWithoutData > 0 && pingsSent >= maxPingsWithoutData) return;
          const seq = ++pingSeq;
          activePingSeq = seq;
          const pingStartedAt = Date.now();
          pingInFlight = true;
          pingsSent++;
          let pingQueued = true;
          let sent = false;
          try {
            sent = client.ping((err) => {
              if (!pingQueued || seq !== activePingSeq) return;
              if (pingAckTimer) {
                clearTimeout(pingAckTimer);
                pingAckTimer = null;
              }
              pingInFlight = false;
              if (closed || ended) return;
              if (err) {
                if (err.code === 'ERR_HTTP2_PING_CANCEL') return;
                note('transport_ping_timeout');
                fail('NATIVE_CONNECTION_FAILED');
                return;
              }
              lastInboundAt = Date.now();
              schedulePing(pingIntervalMs);
            });
          } catch {
            pingQueued = false;
            pingsSent--;
            if (activePingSeq === seq) activePingSeq = 0;
            pingInFlight = false;
            schedulePing(pingIntervalMs);
            return;
          }
          if (sent === false) {
            pingQueued = false;
            pingsSent--;
            if (activePingSeq === seq) activePingSeq = 0;
            pingInFlight = false;
            schedulePing(pingIntervalMs);
            return;
          }
          if (Number.isInteger(pingTimeoutMs) && pingTimeoutMs > 0 && !closed && !ended && pingInFlight && activePingSeq === seq) {
            const armAckWatchdog = (ackDelayMs) => {
              pingAckTimer = setTimeout(() => {
                pingAckTimer = null;
                if (closed || ended || !pingInFlight || activePingSeq !== seq) return;
                const idleNow = Date.now() - lastInboundAt;
                if (lastInboundAt >= pingStartedAt && idleNow < pingTimeoutMs) {
                  armAckWatchdog(Math.max(1, pingTimeoutMs - idleNow));
                  return;
                }
                note('transport_ping_timeout');
                fail('NATIVE_CONNECTION_FAILED');
              }, ackDelayMs);
              pingAckTimer.unref();
            };
            armAckWatchdog(pingTimeoutMs);
          }
        }, Math.max(1, delayMs));
        pingTimer.unref();
      };
      schedulePing(pingIntervalMs);
    }
    request = client.request({
      ":method": "POST",
      ":path": NATIVE_RPC,
      authorization: "Bearer " + token,
      "content-type": "application/grpc",
      ...(compress ? { "grpc-encoding": "gzip" } : {}),
      "grpc-timeout": `${timeoutMs}m`,
      te: "trailers",
      "user-agent": GATEWAY_USER_AGENT,
    });
    request.on("response", headers => {
      lastInboundAt = Date.now();
      note('peer_headers', { httpStatus: Number(headers[':status']), grpcStatus: Number(headers['grpc-status']) });
      status(headers);
      if (emitHeaders && !closed && httpStatus === 200) push({ type: 'headers', httpStatus });
    });
    request.on("trailers", headers => { lastInboundAt = Date.now(); note('peer_trailers', { grpcStatus: Number(headers['grpc-status']) }); status(headers); });
    request.on("error", () => {
      note('stream_error', { rstCode: request?.rstCode });
      if (!rejectPeerReset()) fail("NATIVE_STREAM_FAILED");
    });
    request.on("close", () => {
      note('stream_close', { rstCode: request?.rstCode });
      if (!ended && !closed && !rejectPeerReset())
        fail("NATIVE_STREAM_CLOSED_EARLY");
    });
    request.on("data", (chunk) => {
      if (closed) return;
      lastInboundAt = Date.now();
      note('peer_data', { bytes: chunk.length });
      try {
        received += chunk.length;
        if (received > RESPONSE_LIMITS.wireBytes) return fail("NATIVE_RECEIVE_LIMIT");
        for (const bytes of reader.push(chunk)) {
          observeNative(diagnostic, 'frame', bytes);
          push({ type: "frame", bytes });
        }
      } catch {
        fail("NATIVE_FRAME_REJECTED");
      }
    });
    request.on("end", () => {
      lastInboundAt = Date.now();
      note('stream_end', { rstCode: request?.rstCode });
      if (closed) return;
      // Node may emit readable 'end' for RST_STREAM(CANCEL). That is not a successful end.
      if (rejectPeerReset()) return;
      try {
        reader.finish();
        push({ type: "end", httpStatus, grpcStatus });
        ended = true;
        clearTimeout(timer);
        stopPing();
      } catch {
        fail("NATIVE_FRAME_REJECTED");
      }
    });
    note('local_half_close', { bytes: wire.length });
    request.end(wire);
  } catch {
    fail("NATIVE_CONNECTION_FAILED");
  }
  return {
    events,
    cancel,
    getSafeStatus: () => ({
      httpStatus,
      grpcStatus,
      ...(grpcMessage ? { grpcMessage } : {}),
      ...(http2ResetCode !== null ? { http2ResetCode } : {}),
      ...(goawayCode !== null ? { goawayCode } : {}),
      ...(goawayDebugData ? { goawayDebugData } : {}),
      ...(connectionEnd ? { connectionEndObserved: true } : {}),
      ...(streamCloseCode !== null ? { streamCloseCode } : {}),
      ended,
      receivedBytes: received,
      requestBytes: wire.length,
      rawRequestBytes,
    }),
  };
}

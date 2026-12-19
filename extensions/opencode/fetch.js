import crypto from 'node:crypto';
import { NativeDirectProvider } from '../../src/native-provider.mjs';
import { openDirectTurn as defaultOpenDirectTurn } from '../../src/gateway/native-transport.mjs';
import { createImageBlobCache } from '../../src/gateway/image-upload.mjs';
import { TOOL_ERRORS, automaticRecoveryKind as defaultAutomaticRecoveryKind } from '../../src/gateway/automatic-recovery.mjs';
import { canCompleteInterruptedOutput } from '../../src/gateway/output-recovery.mjs';
import { measurePromptImagePayload, estimateUsage } from '../../src/openai-usage.mjs';
import { toChatAnnotations, normalizeChatRequest } from '../../src/openai-contract.mjs';
import { temporaryTurns } from './temporary-turns.mjs';
import { armedWitness } from './named-witness.mjs';
import { schedulePanel } from './reuse-panel.mjs';
import { normalizeOpenCodeModelId, namedModelUnavailable } from './models.js';

const KEEPALIVE_INTERVAL_MS = 15_000;
const DEFAULT_TIMEOUT_MS = 600_000;
const NON_RETRYABLE_CODES = new Set([
  'MODEL_DOWNGRADE_REJECTED',
  'MODEL_UNAVAILABLE_FOR_TIER',
  'NATIVE_TURN_TIMEOUT',
]);

function failureMessage(error) {
  if (error?.code === 'MODEL_DOWNGRADE_REJECTED') {
    const e = error.nativeEvidence;
    const details = [
      ['requested mode', e?.requestedMode], ['observed mode', e?.observedMode],
      ['attribution', e?.modelAttribution], ['fallback', e?.fallback], ['reason', e?.downgradeReason],
    ].filter(([, value]) => value != null).map(([name, value]) => `${name}=${value}`);
    return `[MODEL_DOWNGRADE_REJECTED] Gemini did not confirm the requested model${details.length ? ` (${details.join(', ')})` : ''}. The unverified response was rejected.`;
  }
  if (error?.code === 'NATIVE_QUOTA_INSUFFICIENT') return 'Gemini reports insufficient quota for the requested model.';
  if (error?.code === 'NATIVE_QUOTA_EXHAUSTED' || error?.code === 'NATIVE_RATE_LIMITED') return 'Gemini reported a quota or rate limit for the requested model.';
  if (error?.code === 'NATIVE_TURN_TIMEOUT') return 'Gemini did not finish before the progress or total time limit. Check the last tool result before continuing; split large writes into sections.';
  if (error?.code === 'INVALID_TOOL_JSON') {
    const reason = error?.toolProtocolReason || error?.nativeEvidence?.toolProtocolReason;
    return `Gemini emitted an invalid JSON tool_call block${reason ? ` (${reason})` : ''} after automatic recovery retries. Split large file writes or shell payloads into smaller sections with properly escaped JSON strings.`;
  }
  if (error?.code === 'TRUNCATED_TOOL_CALL') {
    return 'Gemini truncated a tool_call block before closing the fence after automatic recovery retries. Split large writes into smaller self-contained sections (under ~12 KB per call).';
  }
  if (error?.code === 'TOOL_SIZE_LIMIT' && error?.status === 502) {
    return 'Gemini exceeded the tool_call size or call-count limit. Split large file writes into smaller sections and emit fewer calls per turn.';
  }
  if (error?.code === 'EMPTY_NATIVE_RESPONSE') {
    return 'Gemini completed the turn without visible text or tool calls after automatic recovery.';
  }
  if (error?.code === 'NATIVE_SOFT_ERROR_RESPONSE') {
    return 'Gemini returned a generic error message instead of answering after automatic recovery.';
  }
  const ev = error?.nativeEvidence;
  if (error?.code === 'NATIVE_CONNECTION_FAILED') {
    const frames = Number.isInteger(ev?.frameCount) && ev.frameCount > 0 ? ` after ${ev.frameCount} upstream frames` : '';
    const goaway = Number.isInteger(ev?.http2GoawayCode)
      ? ` via HTTP/2 GOAWAY code ${ev.http2GoawayCode}${ev.http2GoawayDebugData ? ` (${ev.http2GoawayDebugData})` : ''}`
      : '';
    return `Gemini HTTP/2 connection dropped${goaway}${frames} (NATIVE_CONNECTION_FAILED).`;
  }
  if (error?.code === 'NATIVE_STREAM_RESET') {
    const rst = Number.isInteger(ev?.http2ResetCode) ? ` (RST_STREAM code ${ev.http2ResetCode})` : '';
    return `Gemini upstream reset the HTTP/2 stream${rst} (NATIVE_STREAM_RESET).`;
  }
  if (error?.code === 'NATIVE_STREAM_CLOSED_EARLY') {
    return 'Gemini upstream closed the HTTP/2 stream before finishing the response (NATIVE_STREAM_CLOSED_EARLY).';
  }
  if (error?.code === 'NATIVE_STREAM_FAILED') {
    return 'Gemini HTTP/2 stream failed during generation (NATIVE_STREAM_FAILED).';
  }
  if (error?.code === 'NATIVE_UPSTREAM_UNAVAILABLE') {
    return 'Gemini upstream service is temporarily unavailable (NATIVE_UPSTREAM_UNAVAILABLE).';
  }
  if (error?.code === 'NATIVE_HTTP_REJECTED') {
    const st = Number.isInteger(ev?.upstreamHttpStatus) ? ` (HTTP ${ev.upstreamHttpStatus})` : '';
    return `Gemini upstream rejected the HTTP/2 request${st} (NATIVE_HTTP_REJECTED).`;
  }
  if (error?.code === 'NATIVE_TURN_FAILED') {
    const grpc = Number.isInteger(ev?.grpcStatus) && ev.grpcStatus !== 0 ? ` (gRPC status ${ev.grpcStatus})` : '';
    const detail = typeof ev?.upstreamMessage === 'string' && ev.upstreamMessage.trim() ? `: ${ev.upstreamMessage.trim().slice(0, 160)}` : '';
    return `Gemini upstream failed the generation turn${grpc}${detail} (NATIVE_TURN_FAILED).`;
  }
  if (error?.code === 'NATIVE_RESPONSE_LIMIT' || error?.code === 'NATIVE_RECEIVE_LIMIT') {
    return `Gemini upstream response exceeded the safety size limit (${error.code}).`;
  }
  if (error?.code === 'INCOMPLETE_NATIVE_RESPONSE') {
    const frames = Number.isInteger(ev?.frameCount) && ev.frameCount > 0 ? ` after ${ev.frameCount} upstream frames` : '';
    return `Gemini upstream closed the stream before marking the response complete${frames} (INCOMPLETE_NATIVE_RESPONSE).`;
  }
  return error?.upstreamMessage ? `${error.code || 'UPSTREAM_ERROR'}: ${error.upstreamMessage}` : error?.message || error?.code || 'Generation failed';
}

function jsonErrorResponse(error) {
  // "Served the named model" is a precondition, not a malformed request.
  // A Codex prompt_cache_key makes Magpie replay a 400/422 without the key.
  // Keep that compatibility retry and 5xx transport recovery off this path.
  const status = error?.code === 'MODEL_DOWNGRADE_REJECTED' ? 412
    : Number.isInteger(error?.status) && error.status >= 400 && error.status < 600
    ? error.status
    : error?.code === 'NATIVE_PERMISSION_OR_AUTH' ||
        error?.code === 'OAUTH_REFRESH_FAILED' ||
        error?.code === 'OAUTH_LOGGED_OUT' ||
        error?.code === 'OAUTH_ACCOUNT_CHANGED'
      ? 401
      : error?.code === 'NATIVE_QUOTA_EXHAUSTED'
        ? 429
        : 502;
  const code = typeof error?.code === 'string' && error.code ? error.code : 'UPSTREAM_ERROR';
  const type = status === 429
    ? 'rate_limit_error'
    : status === 401 || status === 403
      ? 'authentication_error'
      : status >= 500
        ? 'server_error'
        : 'invalid_request_error';
  let message = failureMessage(error);
  if (code === 'NATIVE_PRECONDITION_REQUIRED') {
    const detail = error.nativeEvidence?.upstreamMessage ?? '';
    if (/tos_not_accepted|terms of service/i.test(detail)) message = 'Gemini App requires Terms of Service acceptance in the official app.';
    else if (/requires_advanced|mismatched_bard_mode|invalid_bard_mode/i.test(detail)) message = 'This Gemini App model or mode is not available for the selected account.';
  }
  return new Response(
    JSON.stringify({
      error: {
        message,
        type,
        code,
        param: error?.param ?? null,
      },
    }),
    {
      status,
      headers: {
        'content-type': 'application/json',
        ...(NON_RETRYABLE_CODES.has(code) ? { 'x-should-retry': 'false' } : {}),
      },
    },
  );
}

function measurePromptChars(payload) {
  if (!Array.isArray(payload?.messages)) return 0;
  let total = 0;
  for (const m of payload.messages) {
    if (typeof m?.content === 'string') total += m.content.length;
    else if (Array.isArray(m?.content)) {
      for (const p of m.content) {
        if (typeof p?.text === 'string') total += p.text.length;
      }
    }
    if (Array.isArray(m?.tool_calls)) {
      total += JSON.stringify(m.tool_calls).length;
    }
  }
  if (Array.isArray(payload?.tools) && payload.tools.length) {
    total += JSON.stringify(payload.tools).length;
  }
  return total;
}

async function readRequestJson(input, init) {
  if (typeof init?.body === 'string') return JSON.parse(init.body);
  if (init?.body instanceof Uint8Array) return JSON.parse(Buffer.from(init.body).toString('utf8'));
  if (init?.body instanceof ArrayBuffer) return JSON.parse(Buffer.from(init.body).toString('utf8'));
  if (input instanceof Request) return await input.clone().json();
  throw Object.assign(new Error('Expected JSON request body'), { code: 'INVALID_JSON', status: 400 });
}

function getRequestUrl(input) {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input.url === 'string') return input.url;
  return '';
}

function getRequestSignal(input, init) {
  return init?.signal ?? (input instanceof Request ? input.signal : undefined);
}

export function createOpenCodeFetch({
  resolveAccessToken,
  useContextReferences = () => false,
  getSubscriptionTier = () => 'unknown',
  openTurn = defaultOpenDirectTurn,
  uploadImages,
  automaticRecoveryKind = defaultAutomaticRecoveryKind,
  fallbackFetch = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  progressTimeoutMs = Math.min(300_000,timeoutMs),
  maxTransportRetryElapsedMs = Math.min(45_000, Math.floor(timeoutMs / 2)),
  minRetryRemainingMs = Math.min(30_000, Math.floor(timeoutMs / 4)),
  keepaliveMs = KEEPALIVE_INTERVAL_MS,
  blobCache: initialBlobCache,
  sessions: initialSessions,
  postToolIdleMs,
  maxPostToolThoughtHoldMs,
  postOutputIdleMs,
  postOutputToolIdleMs,
  maxPostOutputThoughtHoldMs,
  preToolTextHoldBytes,
  streamReasoning = true,
} = {}) {
  if (typeof resolveAccessToken !== 'function') {
    throw new TypeError('resolveAccessToken is required');
  }
  const defaultBlobCache = initialBlobCache ?? createImageBlobCache();
  const defaultSessions = initialSessions ?? temporaryTurns();

  async function runWithRetry({ rawBody, headers, requestedModel, signal, onDelta, getOutputCommitState, onModelResolved, measuredInput }) {
    const witness = await armedWitness(headers, requestedModel);
    let attempts = 0;
    const kindRetries = new Map();
    let recoveryCode;
    let recoveryReason;
    let authRefreshed = false;
    let pinnedAccountEpoch;
    const requestDeadline = Date.now() + timeoutMs;

    while (true) {
      const attemptStartedAt = Date.now();
      const timing = { attempt: attempts + 1, stream: Boolean(rawBody.stream), verified_buffer: Boolean(witness) };
      const mark = name => { timing[name] ??= Date.now() - attemptStartedAt; };
      const diagnostic = {
        event(name) {
          const key = {
            upload_ready:'upload_ready_ms', transport_open:'open_ms', peer_headers:'headers_ms',
            model_verified:'verified_ms', first_native_text:'native_text_ms',
            model_complete:'complete_ms', provider_success:'success_ms', provider_failure:'failure_ms',
          }[name];
          if (key) mark(key);
        },
      };
      const remainingMs = requestDeadline - attemptStartedAt;
      if (remainingMs <= 0) {
        throw Object.assign(new Error('Gemini did not finish before the total request time limit.'), {
          code: 'NATIVE_TURN_TIMEOUT',
          status: 504,
        });
      }
      const attemptTimeoutMs = Math.min(timeoutMs, Math.max(1, Math.floor(remainingMs)));
      const attemptProgressTimeoutMs = Math.min(progressTimeoutMs, attemptTimeoutMs);
      let currentToken;
      let currentTier;
      let currentEpoch;
      let currentAccountScope;
      let activeBlobCache = defaultBlobCache;
      let activeSessions = defaultSessions;
      try {
        const resolved = await resolveAccessToken({ signal, forceRefresh: authRefreshed });
        if (typeof resolved === 'string') {
          currentToken = resolved;
          currentTier = getSubscriptionTier();
        } else {
          currentToken = resolved?.accessToken;
          currentTier = resolved?.subscriptionTier ?? getSubscriptionTier();
          currentEpoch = resolved?.accountEpoch;
          if (resolved?.blobCache) activeBlobCache = resolved.blobCache;
          if (resolved?.sessions) activeSessions = resolved.sessions;
          if (typeof resolved?.accountScope === 'string' && resolved.accountScope) {
            currentAccountScope = `${resolved.accountScope}:${currentEpoch ?? 0}`;
          } else if (currentEpoch !== undefined) {
            currentAccountScope = `epoch:${currentEpoch}`;
          }
        }
        if (typeof currentToken !== 'string' || !currentToken) {
          throw Object.assign(new Error('OAuth did not return a valid access token'), {
            code: 'OAUTH_REFRESH_FAILED',
            status: 401,
          });
        }
        // Pin retries strictly to the original request's account epoch so switching accounts
        // between attempt 1 and automatic recovery/auth retry never replays Account A's prompt to Account B.
        if (pinnedAccountEpoch === undefined) {
          pinnedAccountEpoch = currentEpoch;
        } else if (currentEpoch !== undefined && currentEpoch !== pinnedAccountEpoch) {
          throw Object.assign(new Error('Google Gemini account changed before retry; aborting to prevent cross-account replay.'), {
            code: 'OAUTH_ACCOUNT_CHANGED',
            status: 401,
          });
        }
      } catch (err) {
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
          code: err?.code || 'OAUTH_REFRESH_FAILED',
          status: 401,
        });
      }

      // Compute effective model & gemini-auto AFTER resolving the active account's token and tier.
      if (namedModelUnavailable(requestedModel, currentTier)) {
        throw Object.assign(new Error(`${requestedModel} requires an eligible Google AI Pro or Ultra account.`), {
          code: 'MODEL_UNAVAILABLE_FOR_TIER', status: 412,
        });
      }
      const effectiveModel = currentTier === 'free' ? 'gemini-auto' : requestedModel;
      const isAuto = effectiveModel === 'gemini-auto';
      const payload = { ...rawBody, model: effectiveModel };
      if (isAuto) {
        delete payload.thinking_level;
        delete payload.reasoning_effort;
        delete payload.reasoning;
      } else if (
        payload.response_format &&
        payload.thinking_level === undefined &&
        payload.reasoning_effort === undefined &&
        payload.reasoning?.effort === undefined &&
        (!Array.isArray(payload.tools) || payload.tools.length === 0)
      ) {
        payload.thinking_level = 1;
      }
      onModelResolved?.(effectiveModel);
      mark('auth_ms');

      const provider = new NativeDirectProvider(
        { getValidAccessToken: async () => currentToken },
        {
          openTurn,
          ...(uploadImages ? { uploadImages } : {}),
          blobCache: activeBlobCache,
          modelAlias: payload.model,
          allowAutoModel: isAuto,
          timeoutMs: attemptTimeoutMs,
        },
      );

      const body = normalizeChatRequest(payload,{allowAutoModel:isAuto});
      let temporaryReason;
      const sessionId = headers.get('x-magpie-session');
      const referencesAllowed=useContextReferences(sessionId,headers.get('x-magpie-subagent'));
      const temporaryTurn = activeSessions.begin(headers,currentEpoch,body,signal,reason => { temporaryReason = reason; },referencesAllowed);
      const sessionTag = temporaryReason && sessionId ? crypto.createHash('sha256').update(sessionId).digest('hex').slice(0,12) : 'none';
      if (temporaryReason === 'native_search') console.error(`[gemini-app/temporary] bypass reason=native_search session_tag=${sessionTag}`);
      const wireNote = (continued, bytes, parent, outcome, rawBytes, refs) => {
        if (outcome === 'attempt') {
          measuredInput.generate_bytes += bytes;
          measuredInput.document_bytes += refs?.uploaded ?? 0;
          measuredInput.attempts++;
          if (continued) measuredInput.deltas++;
        }
        if (!temporaryReason) return;
        console.error(`[gemini-app/temporary] ${continued ? 'delta' : 'full'} grpc_request_bytes=${bytes} parent_available=${parent} reason=${temporaryReason} outcome=${outcome} session_tag=${sessionTag}${rawBytes ? ' raw_grpc_bytes='+rawBytes : ''}${refs ? ' doc_uploaded_bytes='+refs.uploaded+' doc_reused_bytes='+refs.reused : ''}`);
        if (sessionId && temporaryTurn) schedulePanel();
      };
      try {
        // A deliberately armed acceptance session must not release a tool or text
        // before the final upstream evidence has been checked and recorded.
        const result = await provider.runTurn('opencode-session', body, witness ? () => {} : async event => {
          if (event.modelProgress) mark('role_ms');
          if (event.reasoning) { mark('role_ms'); mark('reasoning_ms'); }
          if (event.content || event.call) mark('output_ms');
          await onDelta(event);
        }, {
          preNormalized:true, temporaryTurn, wireNote, useContextReferences:referencesAllowed,
          nativeDiagnostic: diagnostic,
          incrementalOutput: !witness && Boolean(payload.stream),
          streamReasoning,
          deferToolCalls: true,
          signal,
          recoveryCode,
          recoveryReason,
          getOutputCommitState,
          timeoutMs: attemptTimeoutMs,
          progressTimeoutMs: attemptProgressTimeoutMs,
          ...(currentAccountScope ? { accountScope: currentAccountScope } : {}),
          ...(postToolIdleMs !== undefined ? { postToolIdleMs } : {}),
          ...(maxPostToolThoughtHoldMs !== undefined ? { maxPostToolThoughtHoldMs } : {}),
          ...(postOutputIdleMs !== undefined ? { postOutputIdleMs } : {}),
          ...(postOutputToolIdleMs !== undefined ? { postOutputToolIdleMs } : {}),
          ...(maxPostOutputThoughtHoldMs !== undefined ? { maxPostOutputThoughtHoldMs } : {}),
          ...(preToolTextHoldBytes !== undefined ? { preToolTextHoldBytes } : {}),
        });
        const resEv = result?.nativeEvidence;
        if (Number.isInteger(result?.frames)) timing.frames = result.frames;
        if (Number.isInteger(resEv?.receivedBytes)) timing.rx_bytes = resEv.receivedBytes;
        if (Number.isInteger(resEv?.nativeTextBytes)) timing.raw_text_bytes = resEv.nativeTextBytes;
        if (Number.isInteger(resEv?.nativeThoughtBytes)) timing.thought_bytes = resEv.nativeThoughtBytes;
        if (Number.isInteger(resEv?.nativeCompletenessState)) timing.completeness_state = resEv.nativeCompletenessState;
        if (Array.isArray(result?.calls)) timing.parsed_calls = result.calls.length;
        if (witness) {
          await witness.accepted(result);
          if (result.content) await onDelta({content: result.content});
          for (const call of result.calls) await onDelta({call});
        }
        return result;
      } catch (err) {
        const errEv = err?.nativeEvidence;
        timing.error_code = typeof err?.code === 'string' && err.code ? err.code : 'UPSTREAM_ERROR';
        if (err?.postToolIdleStall) timing.stall = 'post_tool_idle';
        else if (err?.postOutputIdleStall) timing.stall = 'post_output_idle';
        else if (err?.preToolOutputIdleStall) timing.stall = 'pre_tool_output_idle';
        if (Number.isInteger(errEv?.frameCount)) timing.frames = errEv.frameCount;
        if (Number.isInteger(errEv?.receivedBytes)) timing.rx_bytes = errEv.receivedBytes;
        if (Number.isInteger(errEv?.nativeTextBytes)) timing.raw_text_bytes = errEv.nativeTextBytes;
        if (Number.isInteger(errEv?.nativeThoughtBytes)) timing.thought_bytes = errEv.nativeThoughtBytes;
        if (Number.isInteger(errEv?.nativeCompletenessState)) timing.completeness_state = errEv.nativeCompletenessState;
        if (witness && err?.code === 'MODEL_DOWNGRADE_REJECTED') {
          await witness.rejected(err.nativeEvidence);
          throw err;
        }
        const attemptElapsedMs = Date.now() - attemptStartedAt;
        const remainingAfterMs = requestDeadline - Date.now();
        const commitState = getOutputCommitState();
        const committed = commitState.publishedBytes > 0 || commitState.toolCallCount > 0;
        if (!committed && !signal?.aborted) {
          if ((err?.code === 'NATIVE_PERMISSION_OR_AUTH' || err?.code === 'NATIVE_AUTH_REJECTED') && !authRefreshed && remainingAfterMs >= Math.min(1000, minRetryRemainingMs)) {
            timing.retrying = 'auth_refresh';
            authRefreshed = true;
            continue;
          }
          const kind = automaticRecoveryKind(err, payload.model, { allowAutoModel: isAuto });
          const kindLimit = kind === 'tool_protocol' || kind === 'structured_output' ? 2 : 1;
          const usedForKind = kindRetries.get(kind) ?? 0;
          const retryTooLong = (kind === 'transport' || kind === 'incomplete_response') && attemptElapsedMs >= maxTransportRetryElapsedMs;
          if (kind && kind !== 'quota' && !retryTooLong && remainingAfterMs >= minRetryRemainingMs && attempts < 2 && usedForKind < kindLimit) {
            timing.retrying = kind;
            attempts++;
            kindRetries.set(kind, usedForKind + 1);
            recoveryCode = err.code;
            recoveryReason = err.toolProtocolReason ?? err.nativeEvidence?.toolProtocolReason ?? (err.preToolOutputIdleStall ? 'pre_tool_output_idle' : null);
            continue;
          }
        }
        throw err;
      } finally {
        temporaryTurn?.end?.();
        timing.end_ms = Date.now() - attemptStartedAt;
        console.error(`[gemini-app/timing] session_tag=${sessionTag} ${JSON.stringify(timing)}`);
      }
    }
  }

  return async function openCodeGeminiFetch(input, init = {}) {
    const rawUrl = getRequestUrl(input);
    let pathname = '';
    try {
      pathname = new URL(rawUrl).pathname;
    } catch {
      return fallbackFetch(input, init);
    }

    if (!pathname.endsWith('/chat/completions')) {
      return fallbackFetch(input, init);
    }

    const callerSignal = getRequestSignal(input, init);
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    let rawBody;
    try {
      rawBody = await readRequestJson(input, init);
    } catch (err) {
      return jsonErrorResponse(Object.assign(err, { code: 'INVALID_JSON', status: 400 }));
    }

    const requestedModel = normalizeOpenCodeModelId(rawBody?.model);
    let effectiveModel = requestedModel;

    const stream = Boolean(rawBody?.stream);
    const includeUsage = Boolean(rawBody?.stream_options?.include_usage);
    const promptChars = measurePromptChars(rawBody || {});
    const { imageCount } = measurePromptImagePayload(rawBody || {});
    // Private Magpie telemetry for this fetch only. Keep the logical context
    // in prompt_tokens for clients; document bytes exclude existing references.
    const measuredInput = { generate_bytes:0, document_bytes:0, attempts:0, deltas:0 };
    function replyUsage(outputBytes) {
      const usage = estimateUsage({promptChars, imageCount, outputBytes});
      if (measuredInput.attempts) usage.magpie_wire_input = {...measuredInput};
      return usage;
    }
    const created = Math.floor(Date.now() / 1000);
    const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;

    if (!stream) {
      try {
        const result = await runWithRetry({
          rawBody, headers, measuredInput,
          requestedModel,
          signal: callerSignal,
          onDelta: () => {},
          getOutputCommitState: () => ({ publishedBytes: 0, toolCallCount: 0 }),
          onModelResolved: (m) => { effectiveModel = m; },
        });
        const outputBytes = Buffer.byteLength(
          (result.content || '') + (result.calls?.length ? JSON.stringify(result.calls) : ''),
          'utf8',
        );
        const usage = replyUsage(outputBytes);
        const finishReason = result.incomplete ? null : result.calls?.length ? 'tool_calls' : 'stop';
        const message = {
          role: 'assistant',
          content: result.calls?.length && !result.content ? null : (result.content || ''),
          ...(result.calls?.length ? { tool_calls: result.calls } : {}),
          ...(result.annotations?.length ? { annotations: toChatAnnotations(result.annotations) } : {}),
        };
        return new Response(
          JSON.stringify({
            id: result.id || completionId,
            object: 'chat.completion',
            created,
            model: result.model || effectiveModel,
            ...(result.incomplete ? { status: 'incomplete', incomplete_details: result.incompleteDetails ?? { reason: 'interrupted' } } : {}),
            choices: [{ index: 0, message, finish_reason: finishReason }],
            usage,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      } catch (err) {
        return jsonErrorResponse(err);
      }
    }

    // Streaming SSE response: defer HTTP 200 headers until first verified output (or completion)
    // so pre-output validation / auth / upstream errors return genuine 4xx/5xx JSON responses,
    // and link ReadableStream.cancel() to abort the underlying Google HTTP/2 turn.
    const encoder = new TextEncoder();
    const streamAbort = new AbortController();
    const onCallerAbort = () => streamAbort.abort(callerSignal?.reason || new Error('Aborted'));
    if (callerSignal) {
      if (callerSignal.aborted) streamAbort.abort(callerSignal.reason);
      else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }

    let resolveStart;
    let rejectStart;
    let startSettled = false;
    const startGate = new Promise((resolve, reject) => {
      resolveStart = () => {
        if (!startSettled) {
          startSettled = true;
          resolve();
        }
      };
      rejectStart = (err) => {
        if (!startSettled) {
          startSettled = true;
          reject(err);
        }
      };
    });

    const pendingChunks = [];
    let streamController = null;
    let streamEnded = false;
    let streamClosed = false;
    let publishedBytes = 0;
    let toolCallCount = 0;
    let sentRole = false;
    let emittedAny = false;
    let keepaliveTimer = null;

    const cleanup = () => {
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
    };

    const pushSse = (text) => {
      if (streamClosed) return;
      const bytes = encoder.encode(text);
      if (streamController) {
        try {
          streamController.enqueue(bytes);
        } catch {
          streamClosed = true;
          streamAbort.abort(new Error('Stream consumer closed'));
        }
      } else {
        pendingChunks.push(bytes);
      }
    };

    const finishSse = () => {
      cleanup();
      streamEnded = true;
      if (streamController && !streamClosed) {
        streamClosed = true;
        try {
          streamController.close();
        } catch {}
      }
    };

    const sendDeltaChunk = (delta, finishReason = null, extra = {}) => {
      const chunk = {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: effectiveModel,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
        ...(includeUsage ? { usage: null } : {}),
        ...extra,
      };
      pushSse(`data: ${JSON.stringify(chunk)}\n\n`);
    };

    const sendUsageChunk = (usage) => {
      const chunk = {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: effectiveModel,
        choices: [],
        usage,
      };
      pushSse(`data: ${JSON.stringify(chunk)}\n\n`);
    };

    const ensureRoleSent = () => {
      if (!sentRole) {
        sentRole = true;
        sendDeltaChunk({ role: 'assistant' }, null);
        resolveStart();
        if (keepaliveMs > 0 && !keepaliveTimer) {
          keepaliveTimer = setInterval(() => {
            pushSse(': keepalive\n\n');
          }, keepaliveMs);
          keepaliveTimer.unref?.();
        }
      }
    };

    (async () => {
      try {
        const result = await runWithRetry({
          rawBody, headers, measuredInput,
          requestedModel,
          signal: streamAbort.signal,
          getOutputCommitState: () => ({ publishedBytes, toolCallCount }),
          onModelResolved: (m) => { effectiveModel = m; },
          onDelta: async (ev) => {
            if (!ev || typeof ev !== 'object') return;
            if (ev.modelProgress) { ensureRoleSent(); return; }
            if (ev.reset && !emittedAny) return;
            if (typeof ev.reasoning === 'string' && ev.reasoning.length > 0) {
              ensureRoleSent();
              sendDeltaChunk({ reasoning_content: ev.reasoning }, null);
            }
            if (typeof ev.content === 'string' && ev.content.length > 0) {
              ensureRoleSent();
              emittedAny = true;
              publishedBytes += Buffer.byteLength(ev.content, 'utf8');
              sendDeltaChunk({ content: ev.content }, null);
            }
            if (ev.call) {
              ensureRoleSent();
              emittedAny = true;
              const index = toolCallCount++;
              publishedBytes += Buffer.byteLength(JSON.stringify(ev.call), 'utf8');
              sendDeltaChunk({ tool_calls: [{ index, ...ev.call }] }, null);
            }
          },
        });

        ensureRoleSent();
        const finishReason = toolCallCount > 0 || result.calls?.length ? 'tool_calls' : 'stop';
        const annotations = result.annotations?.length ? toChatAnnotations(result.annotations) : null;
        sendDeltaChunk(annotations ? { annotations } : {}, finishReason);
        if (includeUsage) {
          const usage = replyUsage(publishedBytes);
          sendUsageChunk(usage);
        }
        pushSse('data: [DONE]\n\n');
      } catch (err) {
        if (!sentRole) {
          rejectStart(err);
          cleanup();
          streamEnded = true;
          streamClosed = true;
          return;
        }
        if (
          canCompleteInterruptedOutput({
            error: err,
            publishedBytes,
            callCount: toolCallCount,
            hasVisibleText: publishedBytes > 0,
            aborted: streamAbort.signal.aborted === true,
            allowPrefixPartialOnTransport: false,
            salvageToolErrors: true,
            toolErrors: TOOL_ERRORS,
          })
        ) {
          sendDeltaChunk({}, toolCallCount > 0 ? 'tool_calls' : 'stop', { incomplete: true });
          if (includeUsage) {
            const usage = replyUsage(publishedBytes);
            sendUsageChunk(usage);
          }
          pushSse('data: [DONE]\n\n');
        } else {
          pushSse(
            `data: ${JSON.stringify({
              error: {
                code: err?.code || 'UPSTREAM_ERROR',
                message: failureMessage(err),
                ...(NON_RETRYABLE_CODES.has(err?.code) ? { retryable: false } : {}),
              },
              incomplete: true,
            })}\n\n`,
          );
          pushSse('data: [DONE]\n\n');
        }
      } finally {
        finishSse();
      }
    })();

    try {
      await startGate;
    } catch (err) {
      return jsonErrorResponse(err);
    }

    const sseStream = new ReadableStream({
      start(controller) {
        streamController = controller;
        while (pendingChunks.length > 0 && !streamClosed) {
          try {
            controller.enqueue(pendingChunks.shift());
          } catch {
            streamClosed = true;
            streamAbort.abort(new Error('Stream consumer closed'));
            break;
          }
        }
        if (streamEnded && !streamClosed) {
          streamClosed = true;
          try {
            controller.close();
          } catch {}
        }
      },
      cancel(reason) {
        streamClosed = true;
        cleanup();
        streamAbort.abort(reason instanceof Error ? reason : new Error('Stream cancelled by consumer'));
      },
    });

    return new Response(sseStream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      },
    });
  };
}

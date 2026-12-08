# Changelog

All notable changes in this Magpie-focused community fork of `opencode-gemini-app` (`0.1.7`, upstream [`ShawTim/gemini-app2api`](https://github.com/ShawTim/gemini-app2api)) are documented below.

## 0.1.7-magpie.8

- Switched HTTP/2 keepalive PINGs in `src/gateway/native-transport.mjs` to idle-only scheduling (`schedulePing` based on `lastInboundAt`), raised the default idle interval from `15,000 ms` to `45,000 ms`, and added a `maxPingsWithoutData` safety cap (`16`, well below Google GFE's 22-ping `GOAWAY(11, too_many_pings)` cutoff on half-closed gRPC streams). Actively streaming long thinking turns now send zero HTTP/2 PINGs and run past 345 seconds uninterrupted, while dead silent sockets still fail promptly on ping timeout.
- Unconditionally captured HTTP/2 `GOAWAY` error codes and sanitized debug tokens (`goawayCode` / `goawayDebugData`) through `getSafeStatus()`, `nativeEvidence`, `wireNote` (`:goaway<code>`), and `failureMessage()`.

## 0.1.7-magpie.7

- Added a shared request-level deadline (`requestDeadline`) in `extensions/opencode/fetch.js` so retries shrink `timeoutMs` and `progressTimeoutMs` to the remaining budget, stop when remaining time drops below `minRetryRemainingMs` (default 30s), and fail fast on long-attempt transport disconnects (`maxTransportRetryElapsedMs`, default 180s) instead of stacking multi-minute hangs.
- Expanded `failureMessage()` with specific diagnostic codes and upstream context (`frameCount`, `http2ResetCode`, `upstreamHttpStatus`, `grpcStatus`, `upstreamMessage`) for transport, stream-reset, gRPC, and size-limit errors.
- Enabled stateless `response_format` handling in `extensions/opencode/temporary-turns.mjs` (`{ scope, end() {} }`) so structured-output calls keep single-text framing, gzip compression, immutable `context-references` reuse, and thinking-phase keepalive without touching the mutable parent lease, omit `tool_call` instructions when no tools are offered, and default `thinking_level = 1` when tools are absent and reasoning effort is omitted.
- Added `stripLeakedGroundingPrompt` in `src/gateway/output-recovery.mjs` and wired it into `src/native-provider.mjs` to strip verbatim leaked upstream grounding boilerplate while keeping `result.content` aligned with streamed output for subsequent `delta:matched` continuation.

## 0.1.7-magpie.6

- Recognized Gemini 4 Neon live thinking summary frames (`ClientGenerateResponse.field 6` and repeated `field 8`) in `src/gateway/output-recovery.mjs` and `src/native-provider.mjs` with bounded SHA-256 step deduplication (`seenThoughtSteps`), refreshing the progress idle timer and opening SSE keepalive early once model mode and attribution are verified.
- Prevented premature `pre_tool_output_idle` timeouts when post-commentary thinking continues via `field 6` frames.
- Scoped automatic recovery retry budgets per recovery kind (`tool_protocol` / `structured_output` up to 2, other transient kinds up to 1, total cap 2) and added clearer error messages for `EMPTY_NATIVE_RESPONSE` and `NATIVE_SOFT_ERROR_RESPONSE`.

## 0.1.7-magpie.5

- Tolerated non-JSON single-backslash literal escapes (such as `\|`, `\d`, `\s`, `\.`, `\$`) inside model-emitted `tool_call` JSON strings (`tolerateLiteralBackslash: true`) while preserving strict RFC 8259 validation for caller inputs, broken `\u` escapes, and raw control characters.
- Held short pre-tool commentary (up to `8,192 B` by default) until tool validation succeeds so `INVALID_TOOL_JSON` and `TRUNCATED_TOOL_CALL` errors keep `publishedBytes === 0` and trigger in-stream automatic recovery with tailored recovery hints instead of leaking orphaned prose.
- Treated visibly truncated short preambles stalling on `post_output_idle` as recoverable incomplete responses instead of terminating with zero tool calls, and logged `toolProtocolReason` in `wireNote` and `failureMessage()`.

## 0.1.7-magpie.4

- Extended long-output streaming survival for large reports and long tool-call arguments. Verified output growth refreshes the 5-minute progress idle deadline up to a 10-minute total turn ceiling, while identical repeated snapshots do not extend the deadline.
- Preserved strict tool-call safety under timeouts and disconnects. Unclosed tool-call arguments are withheld from downstream clients, and quota or rate-limit downgrades continue to return HTTP 429 with quota-specific errors.
- Kept OpenCode V2 loopback bridge timeout aligned at 10 minutes (`600,000 ms`).

## 0.1.7-magpie.3

- Raised the Magpie per-account default concurrency (`magpie.maxConcurrency`) from `2` to `8`, matching single-account Neon short-request concurrency tests up to 8 simultaneous calls. Existing user-configured provider or account concurrency caps remain untouched on upgrade.

## 0.1.7-magpie.2

- Extended the bounded post-tool idle wait (`postToolIdleMs`) to `15,000 ms` for valid continuation candidates that have already produced parsed deferred tool calls, matching the trailing HTTP/2 status wait so local continuation handles complete reliably.

## 0.1.7-magpie.1

- Added Magpie quota window reporting (`auth.usage`) displaying plan tier, current window usage, weekly limit usage, and Google reset timestamps without blocking quota reads behind plan RPC latency.
- Added local Codex-to-Neon incremental temporary-turn continuation (`temporaryTurns`), one-copy gRPC request framing with lossless gzip compression for large payloads, and safe concurrent overlap isolation so parallel branches never overwrite the active parent handle.
- Added optional `context-references` (off by default) to upload immutable system instructions, tool catalogs, and completed 48 KB history chunks as reusable `text/plain` attachments for local Codex-to-Neon sessions, plus optional `context-reference-thread` scoping to a single Codex thread UUID.
- Added optional `terms-on-login` (off by default) so Gemini main-service Terms of Service acceptance happens only when explicitly authorized by the user during interactive Google login, never on quota refreshes, install, or request errors.
- Added MCP tool-rejection replay handling so an unavailable tool rejection removes only that tool until rediscovered, preserving sibling tools and full conversation history.
- Added private `magpie_wire_input` telemetry and `magpie_cache_unknown: true` markers in usage output alongside the `.usage-panel/` reuse summary panel.

## Upstream Base (`opencode-gemini-app 0.1.7`)

- Zero-dependency native Google Gemini HTTP/2 provider plugin for OpenCode V2 (`./server`) and OpenCode V1 (`.`) from `ShawTim/gemini-app2api`, licensed under MIT.

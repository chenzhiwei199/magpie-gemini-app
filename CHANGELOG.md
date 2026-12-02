# Changelog

All notable changes in this Magpie-focused community fork of `opencode-gemini-app` (`0.1.7`, upstream [`ShawTim/gemini-app2api`](https://github.com/ShawTim/gemini-app2api)) are documented below.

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

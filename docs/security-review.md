# Security Review (Milestone 10)

Scope: whole codebase at `main` 16c8c06 plus this milestone's fixes.
Method: manual review of secret handling, input validation, path/URL
handling, error leakage, prompt-injection surface, approval binding, and
lock/epoch correctness. No live accounts were accessed.

## Findings fixed in this milestone

1. **WordPress credentials could travel over plain HTTP.**
   `validateWordPressCredentials` accepted any `http://` site URL, which
   would send the Application Password (Basic auth) in cleartext.
   Fix: `https` required; `http` allowed only for loopback development
   sites. Regression test added.
2. **Squarespace Commerce client followed redirects with the API key.**
   It was the only HTTP client without `redirect: "error"`; the other
   four adapters already refused redirects. Fix: `redirect: "error"`,
   with a test asserting the fetch option.
3. **Empty gateway token was a valid empty credential.**
   `MCP_GATEWAY_TOKEN=""` (or whitespace) produced a zero-length token
   that an empty `Bearer ` header would match. Fix: empty means not
   configured. Regression test added.
4. **`PORT` was parsed without validation** (`parseInt`), so a bad value
   became `NaN` and failed obscurely at listen time. Fix: validated
   0–65535, fail fast at startup.
5. **`.env.example` contained a real site identifier** and none of the
   newer adapter variables. Fix: placeholders only, all variables
   documented in [configuration.md](configuration.md).
6. **`LOG_LEVEL` was documented but unimplemented.** Fix: `error`
   suppresses info diagnostics; errors always emit. Test added.

## Verified strengths (no change needed)

- **Secrets:** adapter credentials are env-injected, memory-only, bound
  to one connection, and redaction-tested (including base64 forms).
  Connection metadata uses a strict schema with no secret fields,
  atomic rename saves, `0600`/`0700` permissions, and an exclusive
  writer lock whose token is re-verified before load/save.
- **Logging:** structured JSON on stderr only (stdout stays clean for
  MCP), allowlisted field names and value shapes, error messages never
  logged — only sanitized name/code.
- **HTTP clients:** fixed/pinned origins (Wix, Webflow, Shopify
  `*.myshopify.com`, Squarespace Commerce), bounded timeouts combined
  with caller cancellation, `redirect: "error"`, HTTP 429 surfaced as
  a distinct rate-limit error with no blind retry, provider bodies
  never echoed.
- **Identity/approval:** immutable connection context (id + CMS +
  epoch), epoch invalidated on disconnect/reconnect/restart, approval
  fingerprint includes connection binding, cross-connection and
  post-reconnect replay refused, ambiguous selection fails closed.
- **Path handling:** snapshot IDs are UUID-pattern validated before any
  path join; browser profiles must be absolute and outside the project
  directory; per-connection profile directories are isolated.
- **HTTP gateway:** loopback bind, loopback client/host/origin checks,
  timing-safe bearer comparison, body size and session limits.
- **Shutdown:** SIGINT/SIGTERM handlers in both entrypoints drain
  sessions/runtimes and release writer ownership; failure retains
  ownership rather than risking profile corruption.

## Residual risks (documented, not fixed here)

1. **No adapter is live-verified.** All five adapters are mock-tested;
   real provider response shapes, auth flows, and editor behavior may
   differ. This is the largest remaining risk and needs the Milestone 5
   live run plus per-adapter live validation.
2. **Prompt injection from page content.** Inspection tools return page
   text to the host AI as data. The server never executes instructions
   from content, and mutations require human approval bound to the exact
   payload — but a host AI could still be misled by malicious page text
   into *proposing* a bad plan. The approval prompt is the control;
   users must read proposals before approving.
3. **Squarespace principal is not verified.** Validation proves an
   authenticated session exists, not which account it belongs to.
   Mitigation today: explicit site confirmation in the live-test driver
   and connection-scoped results.
4. **Env credentials bind to one connection per CMS.** Multi-site API
   use needs per-connection credential storage design; current behavior
   fails closed rather than sharing.
5. **Commerce reads are env-bound, not connection-bound** (Squarespace
   Commerce API key/site). They are labeled and guarded, but the
   selected connection does not control them.
6. **Snapshot files do not record `connectionId`**, so a snapshot cannot
   be attributed to a connection after the fact.
7. **Disconnect is local-only** for API adapters: tokens are not revoked
   server-side. Revoke unused tokens at the provider.
8. **Response bodies are parsed without a size cap** in adapter
   clients. A hostile or broken endpoint could return a very large JSON
   body; timeouts bound duration but not memory. Consider a streaming
   cap in a future hardening pass.
9. **Tool string inputs mostly lack length caps.** The host AI is the
   caller and payloads are approval-bound, but explicit maxima would
   reduce abuse surface if the server is ever exposed beyond loopback
   (it currently is not).

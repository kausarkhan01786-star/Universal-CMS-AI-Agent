# Changelog

All notable changes to Universal CMS AI Agent. Dates are commit dates.
Nothing here has been published as a package or release; the project is
still pre-1.0 and no adapter is live-verified yet.

## Unreleased — proposed version 0.2.0

Version proposal: bump `0.1.0` → `0.2.0` when Milestone 5 live
validation passes. Do not publish until then; keep `private: true`.

### Design-build Phase 2 — first execution slice (2026-12-31)
- New MCP tool `execute_design_section`: executes ONE Page Blueprint
  section as a new bottom section carrying the first heading's words
  and/or first text block as plain native Text Blocks (fixed white
  theme), reusing only the grounded `add_text_section` editor
  selectors. Approval-bound to connection + site + page + blueprint
  hash + section + exact texts + remainder (elicitation proposal shows
  the exact heading/text, target page, appends-below-existing warning,
  and what will NOT be built); fresh snapshot created and verified
  before any editor mutation (failure aborts); Save verified by
  re-inspecting page sections; never Publish; executed / saved /
  published / verified reported separately.
- Honest grounding limit: no heading-style control and no Button Block
  control exists in code/fixtures, so heading styling is not applied
  (assessment: heading partial, words unstyled) and the button — plus
  image/gallery/spacer/divider/code, extra blocks, non-white themes —
  is returned as explicit remainder, never faked. Declined approval,
  blueprint-hash mismatch, and non-executable sections fail closed.
  Fixture/mock-verified only; not live-verified.

### Design-build Phase 1 — Page Blueprint foundation (2026-12-31)
- New `src/design-build/`: typed Page Blueprint v1 schema + strict
  validator (unknown fields/block kinds rejected, caps, duplicate and
  unresolved-asset checks, credentials/secrets rejected without echoing
  values, canonical SHA-256 blueprint hash), capability assessment
  (per-item supported/partial/unsupported against the current matrix —
  only plain text placement is supported; Squarespace ≤5-color / ≤2-font
  limits flagged), and an ordered design-build planner with
  gaps/remainder and supported-share forecast.
- New MCP tool `plan_design_build`: connection-bound like the discovery
  tools (explicit `connection_id` > session selection > unique connected,
  else fail closed), inspects the target page read-only, returns plan +
  gaps + blueprint hash. Planning only — no mutation, save, or publish,
  no approval needed for planning; no design-build execution tool yet.
  Fixture/mock-tested only; not live-verified.

### Design-build plan (2026-12-31)
- Docs: `docs/design-build-plan.md` defines the phased plan for
  mockup/instruction → ~80% built client site (Squarespace first):
  Page Blueprint, capability assessment, approval-bound section builds,
  screenshot-compare loop, honest limits. Plan only; no code or
  capability changes.

### Milestone 10 — hardening (2026-12-08)
- Security review with fixes: WordPress requires https (loopback
  excepted), Squarespace Commerce client refuses redirects, empty
  gateway token no longer a valid credential, `PORT` validated,
  `LOG_LEVEL=error` implemented, `.env.example` placeholders only.
- Docs: configuration reference, security review, definition-of-done
  audit, Linux CI proposal, README quickstart.

### Milestone 9 — Shopify adapter (2026-12-08, `16c8c06`)
- GraphQL Admin API adapter: store identity, product/collection/page/
  menu discovery and inspection, approval-bound draft product/page
  create/update, separately approved publishing. Mock-verified only.

### Milestone 8 — Wix + Webflow adapters (2026-12-08, `55427e2`)
- Feasibility study with honest capability ceilings. Wix draft-shadow
  collection items; Webflow Data API v2 draft items with separately
  approved publishing. Mock-verified only.

### Milestone 5 — live-test driver (2026-12-08, `459e403`)
- One-command MCP live-test driver (`scripts/live-test.mjs`) with site
  guard, terminal approval, verification, and redacted JSON report.
  Live run on a real Squarespace test site still pending.
- Windows install fixes: paths with spaces, native addon skipped when
  Visual Studio is unavailable, stale writer-lock recovery (`26e9f08`).

### Milestone 7 — WordPress adapter (2026-12-08, `ce8c6c9`)
- REST adapter with Application Password auth, principal verification,
  discovery/inspection, approval-bound drafts, separate publish
  approval, credential redaction. Mock-verified only.

### Milestone 6 — adapter SDK + conformance (2026-12-08, `8d330b5`)
- CMS-neutral SDK contracts, probe-based conformance suite, registry
  distinguishes MCP tools from workflow actions.

### Milestone 5 prep — capability matrix (2026-12-08, `004aaf0`)
- Truthful capability matrix, live test plan, README overclaim fixes.

### Milestone 4 — connection-bound execution (2026-12-08, `c207fe6`)
- Approval fingerprint binds connection + CMS + epoch; mutation,
  workflow, edit-plan, and settings-planning tools execute on the
  selected connection runtime; stale context stops dependent tasks.

### Milestone 3 — identity propagation (2026-12-08, `58c74ab`)
- 45 discovery/inspection tools bound to immutable connection context;
  connection-scoped website-map cache; legacy mutation guard.

### Milestone 2 — connection UX (2026-12-08, `9baffa8`)
- Explicit `cms` on create (fail-closed), remove/reconnect flows,
  MCP lifecycle tests.

### Portability (2026-12-08, `671194c`)
- Install and entrypoint tests work off Windows.

### Milestone 1 — connection foundation (2026-12-01, `a512b70`)
- Squarespace connection lifecycle, epochs, profile isolation, writer
  lock, redacted responses.

### Earlier (2026-11-13 – 2026-12-01)
- Core MCP server, browser profile ownership, HTTP gateway security,
  Windows native single-instance ownership addon + CI, reconnaissance,
  workflow engine, guarded edit plans, hero section workflow.

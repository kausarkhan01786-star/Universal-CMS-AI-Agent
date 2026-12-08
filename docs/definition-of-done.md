# Definition of Done Audit (Blueprint §20)

Status key: **Done** = implemented and test-verified · **Mock-only** =
implemented, verified against mocks/fixtures only · **Live-pending** =
needs real account validation · **Partial** = some paths done, gaps noted.

| # | Blueprint criterion | Status | Evidence / gap |
| --- | --- | --- | --- |
| 1 | Connect multiple authorized CMS accounts without cross-account leakage | Mock-only | Per-connection profiles/runtimes/locks, connection-scoped cache, isolation tests for all five adapters. No live multi-account run yet. |
| 2 | Select website/page unambiguously within a connection | Mock-only | Explicit `connection_id` > selection > unique-connected, ambiguity fails closed; site guard in live-test driver. Live selection unproven. |
| 3 | Inspect and explain current site before proposing changes | Mock-only | 45 bound inspection tools; results carry `connectionId`+`cms`. Live inspection pending Milestone 5 run. |
| 4 | Capabilities accurate, adapter-specific, unsupported reported honestly | Done | Capability registry is source of truth, tool vs workflow-action distinction, [capability matrix](capability-matrix.md), conformance suite checks declaration truth. |
| 5 | Planner creates exact, validated, reviewable operations | Mock-only | Edit-plan/workflow planning with exact targets/payloads; ambiguous targets rejected. |
| 6 | Approval bound to connection, site, target, payload, scope | Mock-only | Fingerprint includes connection id + CMS + epoch; replay across connection/epoch refused in tests. Site binding is via connection + explicit site confirmation, not a separate site field in the fingerprint. |
| 7 | Isolated runtimes/locks, bounded cancellation, safe shutdown | Mock-only | Per-connection operation locks, abort signals, bounded timeouts, SIGINT/SIGTERM drain in both entrypoints. |
| 8 | Snapshots/recovery evidence where supported | Partial | Squarespace page snapshots before mutation; snapshot files do not yet record `connectionId`; API adapters rely on draft state instead of snapshots. |
| 9 | Saved changes verified by re-reading CMS state | Mock-only | Verification re-reads in workflow and API adapters; executed/saved/published/verified reported separately. Live save verification pending. |
| 10 | Responsive/visual QA with honest confidence | Partial | Squarespace responsive inspection tool exists (mock-tested); no live visual QA evidence yet. |
| 11 | Publishing/high-impact actions require explicit authorization | Done | Separate `content.publish` approval; draft-first mutations; delete/price/inventory/checkout refused or unimplemented. |
| 12 | Same workflow across at least two genuinely implemented adapters | Mock-only | Five adapters behind one SDK + conformance suite; none live-verified, so the multi-CMS claim must stay qualified until live runs pass. |
| 13 | Conformance, security, regression, failure-path tests pass | Partial | Conformance suite passes for all adapters (mock probes); full suite green except 35 Playwright-Chromium-missing failures in this Linux environment and 7 skipped native tests. Windows CI runs the full suite. |
| 14 | Docs separate supported/conditional/unsupported/unverified | Done | Capability matrix, feasibility doc, configuration, security review, this audit. |

## Remaining blockers to a full "done"

1. **Milestone 5 live Squarespace run** on Kausar's PC with the
   one-command driver against the test site (trial ends 19 Dec 2026).
2. **Live validation per API adapter** (WordPress, Wix, Webflow,
   Shopify) with test accounts/stores and least-privilege tokens.
3. Snapshot `connectionId` attribution.
4. Per-connection API credential configuration for multi-site use.
5. Response-size caps and tool input length caps (see
   [security review](security-review.md) residual risks).
6. Release decision: version bump, changelog sign-off, and whether the
   package stays private. Nothing is published yet.

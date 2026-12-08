# Universal CMS Adapter SDK

Milestone 6 stabilizes the CMS-neutral surface every adapter implements
against. Squarespace is the first adapter; Milestone 7 added a WordPress
REST adapter (mock-verified, not live-verified) that passes the
conformance suite below. Milestone 8 added Wix/Webflow adapters and
Milestone 9 a Shopify adapter (all mock-verified, not live-verified)
that pass it too.

Code entry point: `src/adapters/sdk.ts` (contract version `1`).
Runnable skeleton: `examples/minimal-adapter.ts` — documentation-by-code
only, **not** registered as a real CMS adapter.

## Architecture in one paragraph

The host AI supplies reasoning and user interaction. The MCP interface
exposes structured tools. The Universal Core owns connections, immutable
session context, capabilities, planning, approvals, workflow orchestration,
audit, snapshots, and verification contracts. Each CMS adapter owns
platform-specific authentication, discovery, content models, API/browser
workflows, and verification. Shared logic stays CMS-neutral; platform logic
stays inside the adapter (blueprint §6–§8).

## The contracts (small pieces, no fake methods)

An adapter implements only the pieces it can really perform. It must never
add a method that returns success for unsupported work; unsupported
operations return an explicit `unsupported` `OperationResult`.

| Contract | Responsibility |
|---|---|
| `AdapterConnectionLifecycle` | Start login, explicitly validate, cancel, disconnect. Auth material stays adapter-owned, resolved privately from the opaque connection ID, never returned. Principal verification must be reported honestly (`verified` / `unavailable`). |
| `AdapterCapabilityProvider` | Truthful capability declaration: descriptors (support/access/mechanism/approval/evidence) plus the registry view the planner uses. |
| `AdapterDiscovery` | Enumerate websites/resources inside one connection. |
| `AdapterInspection` | Read-only page discovery/inspection inside one site. |
| `AdapterExecution` | Perform one approved, exact operation; re-check identity/preconditions before mutating; never publish unless the approved operation explicitly says so. |
| `AdapterVerification` | Re-read CMS state and compare with expected state; evidence-based, not a repeat of the execution claim. |

Granular content contracts (`PageOperations`, `SectionOperations`,
`BlockOperations`, `AssetOperations`, `DesignOperations`, `SEOOperations`,
`PublishingOperations`, `SnapshotOperations`, `SiteInspector`) remain
available from the SDK for adapters that expose those operation groups.
`UniversalCmsAdapter` composes the pieces; only metadata, lifecycle, and
capabilities are mandatory.

## Identity rules (fail closed)

- Every operation receives an immutable `AdapterExecutionContext`
  (connection id + CMS + epoch, resolved once by the Core).
- Ambiguous selection, stale epoch (pre-reconnect), or a context whose CMS
  does not match the adapter must be refused — never silently resolved to
  another account, and never fall back to a legacy/default account.
- IDs are scoped to their parent connection/site; identical page IDs on
  different connections are different targets.
- Approvals bind to connection id + CMS + epoch plus exact operation,
  target, and payload. An approval cannot be replayed under another
  connection or after reconnect. Save and Publish are separate approvals.

## Capability truth

The capability registry is the source of truth for planning.

- `toolNames` lists **registered MCP tools only** — every name must be
  callable exactly as written.
- `workflowActionNames` lists workflow / edit-plan actions (for example
  Squarespace `create_page`, `add_text_block`, `edit_text_block`). These are
  **not** MCP tools and must never appear in `toolNames`.
- Each workflow operation carries `invocationKind`:
  `mcp_tool` | `workflow_action` | `none`, so no reader has to guess.
- Support vocabulary: implemented-and-tested, implemented-but-unverified,
  partially implemented, not implemented, unsupported/restricted, unknown.
  A design goal is never presented as a working feature, and nothing is
  live-verified until it has been validated against a real account.

## Results, errors, redaction

- Return `OperationResult<T>`: `success` with a value, `unsupported` with an
  explicit unsupported-operation error, or `error` with a normalized
  provider error code and a safe public message.
- Use `operationSuccess` / `unsupportedOperation` / `operationError` and
  `serializeOperationResult` at transport boundaries.
- No credentials, cookies, tokens, session contents, or browser-profile
  filesystem paths may appear in outputs, errors, logs, or metadata.
- Execution evidence distinguishes executed / saved / published / verified;
  a successful click is never reported as a saved change.

## Conformance suite (required before claiming support)

`src/adapters/conformance/conformance.ts` exports
`runAdapterConformance(subject)`. The adapter supplies its capability
declarations, its actually-registered MCP tool names, and small probes
(mocks/fakes where live access would be needed). It checks:

1. Capability truth — declared tools are registered; workflow actions are
   not listed as tools; implemented operations have a real surface;
   unsupported operations are not executable.
2. Unsupported honesty — explicit `unsupported`, never fake success.
3. Fail-closed identity — ambiguous and stale contexts are refused.
4. Approval binding — no cross-connection or stale-epoch replay.
5. Redaction — sample outputs contain no secrets or profile paths.
6. Normalized results/errors — safe public messages, known statuses.

`src/adapters/conformance/conformance.test.ts` runs the suite against the
Squarespace adapter (mocked, **not** live-verified), the minimal example
skeleton, and a deliberately broken fake adapter that must fail every
check category. A new adapter adds its own subject there (or in its own
test file) and must pass before any support claim, README wording, or
capability-matrix row says otherwise.

## Adding a new adapter (checklist)

1. Feasibility first: auth model, API/browser surface, permissions, rate
   limits, platform policy. Record what cannot be done safely.
2. Implement lifecycle + capability declaration truthfully (unknown /
   not-verified where unaudited).
3. Implement discovery/inspection behind immutable connection context.
4. Add execution only with approval binding, snapshot/recovery where
   supported, save-without-publish by default, and verification by re-read.
5. Pass the conformance suite; add fixture/unit/MCP-integration tests.
6. Validate on a real test account/site before claiming live support, and
   update `docs/capability-matrix.md` from the code, discrepancies included.

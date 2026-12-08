# Live Test Plan — Squarespace (Milestone 5)

Step-by-step live validation for when Kausar provides a Squarespace **test**
site/account. Until this plan is executed and recorded, every capability in
[capability-matrix.md](capability-matrix.md) remains **not live-verified**,
regardless of test-suite results.

## 1. Prerequisites

- [ ] Kausar explicitly authorizes live access to one named test
      account/site for this session (blueprint §21: exact target and action).
- [ ] A disposable Squarespace test site (trial site is fine) containing at
      least: a Home page with 2+ sections (one native Text Block), one
      additional page in Main Navigation, and one Not Linked page. No real
      client content, no custom domain, no commerce data that matters.
- [ ] The site is **not published** to a real audience, or Kausar accepts in
      writing that a Save on this test site may be publicly visible (see
      §2: draft-only Save behavior is unverified).
- [ ] Machine setup: Node.js 20+, `npm install`, `npm run build`,
      `npx playwright install chromium` (browser download must succeed —
      it failed in the current Linux environment, which is why 35 tests
      fail there; resolve this first or use Kausar's Windows machine).
- [ ] An MCP host that supports form elicitation for approval prompts
      (verify first with `test_human_approval_prompt`; if the host cannot
      elicit, mutation tests fail closed by design — record that as an
      environment blocker, not a product failure).
- [ ] Optional, only for commerce read cases: read-only
      `SQUARESPACE_API_KEY` + matching `SQUARESPACE_SITE_ID` for the test
      site in the server environment. Never commit these.
- [ ] A second Squarespace account/site (or second connection to a
      different site) for the cross-connection guard cases. If unavailable,
      mark those cases **blocked**, do not fake them.
- [ ] Evidence folder ready (outside the repo or git-ignored) for tool
      outputs, snapshot IDs, and screenshots. Redact emails/tokens before
      sharing anything.

## 2. Safety rules (non-negotiable)

1. **Test site only.** Before every mutation, confirm the website ID/name
   returned by `list_websites` is the authorized test site. If identity is
   ambiguous or unexpected, stop.
2. **No Publish, ever.** No tool should click Publish; if any flow appears
   to publish, abort and record a critical failure.
3. **Save may be live.** Squarespace Save has not been verified to preserve
   a draft on a published page. Treat every Save as potentially public;
   that is why the site must be disposable.
4. **Snapshot first.** `create_page_snapshot` (or the built-in verified
   backup inside `add_text_section`) must succeed before any mutation.
   Snapshots are inspection records, **not** a restorable export — rollback
   is manual (see §5).
5. **Approval is exact.** Approve only proposals showing the expected
   connection, site, page, text, and scope. Decline anything unexpected
   and record it.
6. **One mutation at a time.** Verify each saved change by re-inspection
   before the next mutation. Never blindly retry a mutation whose outcome
   is uncertain — re-inspect first.
7. **Credentials stay manual.** Login happens by Kausar in the visible
   browser. The server must never receive, log, or store the password,
   cookies, or tokens; check tool outputs for leaks and record any leak as
   a critical failure.
8. **Stop conditions:** wrong account/site, approval prompt showing wrong
   target, unexpected publish, data appearing from another connection, or
   any secret in output/logs → stop immediately, disconnect, record.

## 3. Ordered test cases

Record for every case: date/time, connection ID, website ID, page ID, exact
tool inputs, full tool output (redacted), screenshots where produced, and a
pass/fail/partial verdict per §4. Execution, persistence, and QA statuses
are recorded separately (blueprint §16).

### Phase A — Connection lifecycle (no site changes)

| # | Case | Steps | Expected evidence |
|---|---|---|---|
| A1 | Create connection | `create_connection` with `cms: "squarespace"` | New connection ID, status `created` |
| A2 | Unsupported CMS fails closed | `create_connection` with `cms: "wix"` | `CONNECTION_ADAPTER_UNAVAILABLE`, no record created (`list_connections` unchanged) |
| A3 | Connect + manual login | `connect_connection`, Kausar signs in manually in the visible browser | Status `connecting`; login completed by human only |
| A4 | Validate | `validate_connection` | Status `connected`, `sessionAuthenticated: true`, `principalVerification: "unavailable"` (expected limitation, not a failure) |
| A5 | Select | `select_connection`, then `list_connections` | Selected flag on this connection for this session only |
| A6 | Validate before login fails safely | On a fresh connection, `validate_connection` without signing in | `pending`/not-connected result, no epoch issued, inspection tools refuse |
| A7 | Cancel login | Start connect on a second connection, `cancel_connection` | Status `cancelled`, browser context closed, profile preserved |
| A8 | Disconnect | `disconnect_connection` on the main connection | Status `disconnected`, selection cleared, inspection tools refuse with a clear error; no claim of server-side logout |
| A9 | Reconnect | `reconnect_connection`, sign in again if prompted, `validate_connection`, `select_connection` | New epoch (old approvals/selections invalid), status `connected` |
| A10 | Remove connection | Create a throwaway connection, disconnect it, `remove_connection` | Metadata gone from `list_connections`; profile directory still exists on disk (`profileDeleted: false`); removing a connected or legacy connection is refused |

### Phase B — Discovery and inspection (read-only)

| # | Case | Steps | Expected evidence |
|---|---|---|---|
| B1 | List websites | `list_websites` | Test site present with correct ID/name; result carries `connectionId` + `cms` |
| B2 | List pages | `list_pages` for the test site | Home + second page + Not Linked page with correct titles/slugs/groups |
| B3 | Page details/URL | `get_page_details`, `get_page_url` for Home | Matches Squarespace UI values |
| B4 | Navigation structure | `get_navigation_structure`, `list_main_navigation`, `list_not_linked_pages` | Hierarchy matches the Pages panel; folder expansion state restored afterwards |
| B5 | Sections/blocks | `list_page_sections`, `inspect_section`, `inspect_page_sections`, `list_content_blocks` | Section/block IDs and visible text match the editor; raw block types preserved |
| B6 | SEO inspection | `inspect_page_seo`, `get_page_meta_title`, `get_page_meta_description`, `inspect_page_slug`, `inspect_page_indexing_settings` | Values match page settings, each labeled by source |
| B7 | Design inspection | `inspect_typography`, `inspect_color_themes`, `inspect_button_styles`, `inspect_site_styles` | Rendered values plausible vs. editor; explicit error (not invented values) where UI exposes nothing |
| B8 | Settings inspection | `inspect_website_settings`, `inspect_site_information`, `inspect_language_settings`, `inspect_timezone_settings`, `inspect_domain_settings` | Values match; sensitive/masked values absent |
| B9 | Reconnaissance + understanding | `inspect_entire_website`, `get_website_map`, `understand_website`, `get_capability_report` | Website map covers all test pages; capability report matches capability-matrix.md |
| B10 | Responsive inspection | `inspect_mobile_responsive` on Home | Desktop vs 390x844 comparison; overflow findings match manual check (overflow-only scope noted) |
| B11 | Snapshot | `create_page_snapshot`, `list_snapshots`, `get_snapshot` | Snapshot ID, JSON + screenshots saved locally; no credentials/emails/tokens in files; page unchanged |
| B12 | Commerce reads (optional) | `get_commerce_capabilities`, `list_products`, `list_inventory`, `list_orders`, `list_discounts` with env API key | Read-only data for the test site only; customer PII omitted; without env config, clear configuration error |
| B13 | Settings planning (dry-run) | `analyze_settings_change_request`, `preview_settings_changes`, `get_settings_execution_status` | Plan produced, nothing applied; execution status honestly reports disabled |

### Phase C — Planning and approval (no mutation yet)

| # | Case | Steps | Expected evidence |
|---|---|---|---|
| C1 | Generate edit plan | `generate_edit_plan` for "add a text section saying <unique marker> to Home" | Plan names exact connection/site/page/target, approval requirement, verification step |
| C2 | Approval prompt accuracy | Start `add_text_section` with the unique marker text; read the elicitation prompt carefully, then **decline** | Prompt shows exact connection/site/page/text/scope; decline → no change on re-inspection |
| C3 | Approval expiry/single-use | Let an approval expire (2 minutes) or reuse a consumed approval via workflow retry | Refused; no mutation |
| C4 | Workflow planning | `analyze_client_requirements`, `plan_website_workflow` with one supported + one unsupported task | Supported task planned; unsupported task marked unsupported, not faked |

### Phase D — Mutation, save, verify (test site only)

| # | Case | Steps | Expected evidence |
|---|---|---|---|
| D1 | Add text section | `add_text_section` with unique marker text on Home; approve the exact proposal | Verified backup snapshot created first; Save confirmation evidence; new section/block ID returned; **no Publish** |
| D2 | Persistence re-inspection | `inspect_page_sections` / `list_content_blocks` fresh; also reload the page in a normal browser | Marker text present exactly once, in the new bottom section; unrelated sections unchanged (regression check) |
| D3 | Edit text block via workflow | `plan_website_workflow` + `approve_workflow_tasks` + `execute_website_workflow` for `edit_text_block` changing the marker text | Approval bound to connection/site; save verified; re-inspection shows new text, old text gone |
| D4 | Create page via workflow | Workflow `create_page` with an explicit test title | New page row + saved title verified by `list_pages`; page not published to navigation unless planned |
| D5 | Add text block to existing section | Workflow `add_text_block` into an inspected section | Block ID returned; re-inspection confirms placement |
| D6 | Execute edit plan | `generate_edit_plan` then `execute_edit_plan` for a small supported change | Same approval/save/verify evidence as D1–D3 |
| D7 | Responsive QA after edit | `inspect_mobile_responsive` + manual mobile-width check | No new horizontal overflow/clipping from the added content |
| D8 | QA report honesty | `get_workflow_qa_report`, `get_workflow_status` | Only evidence-backed checks claimed; visual comparison marked unverified unless measured |

### Phase E — Cross-connection and failure paths

| # | Case | Steps | Expected evidence |
|---|---|---|---|
| E1 | Cross-connection guard | Select connection B (different site); attempt a legacy/unbound tool (e.g. commerce read without matching env site) | Refused with `CONNECTION_CONTEXT_MISMATCH` before any action |
| E2 | Approval replay across connections | Obtain approval under connection A, switch selection to B, attempt execution | Refused; no mutation on either site |
| E3 | Approval replay after reconnect | Disconnect/reconnect A (new epoch), attempt to use a pre-disconnect approval | Refused |
| E4 | Ambiguous selection fails closed | Two connected connections, no selection, call `list_pages` without `connection_id` | `CONNECTION_AMBIGUOUS` (or explicit-selection guidance), no data from either account |
| E5 | Explicit connection_id | With B selected, call `list_pages` with A's `connection_id` | A's pages returned, scoped `connectionId` = A; selection still B afterwards |
| E6 | Identical IDs stay scoped | If both sites expose the same page ID (or via cached maps), inspect under each connection | Each result scoped to its own connection; cached map never crosses connections |
| E7 | Disconnect mid-work | Start a long inspection/workflow, disconnect the connection | Operation aborts/stops at a checkpoint; no partial mutation; status honest |
| E8 | Session expiry | Sign out in the browser / let session expire, then `validate_connection` + inspection | Not-connected result; tools refuse; reconnect path works (A9) |
| E9 | Wrong-target refusal | Request a mutation with a page ID from the other site | Refused before approval; no change |

### Phase F — Cleanup

| # | Case | Steps | Expected evidence |
|---|---|---|---|
| F1 | Remove test content manually | Kausar deletes marker section/page in the Squarespace editor (no delete tool exists) | Test site back to baseline, confirmed by `list_pages`/`inspect_page_sections` |
| F2 | Disconnect all | `disconnect_connection` for every test connection | All `disconnected`; selections cleared |
| F3 | Evidence review | Review outputs/snapshots/logs for secrets, PII, profile paths | None present; anything found is a critical failure to fix before any real-site use |
| F4 | Matrix update | Update capability-matrix.md live-verified column **only** for cases that passed with evidence | Matrix, README, and GOAL notes agree; partial results stay partial |

## 4. Pass / fail / partial (blueprint §16)

Report three separate statuses per mutation case: **execution** (tool ran),
**persistence** (change still present after save + fresh re-inspection), and
**QA** (structural/content/responsive/regression checks).

- **Pass:** expected evidence captured; identity (connection/site/page)
  correct throughout; approval exact; saved state re-inspected and matching;
  unrelated content unchanged; no publish; no secret leakage.
- **Partial:** execution succeeded but persistence or QA could only be
  partially verified (e.g. Save confirmed but mobile QA inconclusive;
  inspection correct but one settings category errored explicitly).
  Partial is recorded as partial — never rounded up to pass.
- **Fail:** wrong account/site/page touched, approval bypassed or replayed,
  publish occurred, change not persisted but reported as saved, data leaked
  across connections, secrets in output, or a tool claimed success without
  evidence. Any fail in Phase D/E blocks real-site use until fixed and
  re-tested.
- **Blocked:** prerequisite missing (no second account, host without
  elicitation, Playwright browser unavailable). Blocked ≠ passed.

Milestone 5 exit criteria: Phases A–D pass (E1–E5 at minimum pass or
explicitly blocked with a follow-up date), evidence recorded, matrix updated
truthfully, and every failure either fixed + re-tested or carried as a known
limitation with Kausar's explicit acceptance.

## 5. Abort and rollback

- **Abort:** decline the approval prompt, `cancel_website_workflow`, or
  `disconnect_connection`. Disconnect closes the local browser context; it
  does not log out server-side — sign out manually in the browser if needed.
- **Rollback of content:** there is no restore tool and snapshots are not a
  restorable export. Roll back manually in the Squarespace editor using the
  pre-mutation snapshot (JSON + screenshots) as the reference for what the
  page looked like. Verify rollback by re-inspection.
- **Rollback of a created page:** delete it manually in the editor (no
  delete tool), then confirm via `list_pages`.
- **If Save published something unexpectedly:** unpublish/hide the page
  manually in Squarespace immediately, record the incident as a critical
  failure, and stop the session.
- **Profile/lock problems:** never delete profile ownership markers or
  writer locks to force recovery; verify the owning process/browser is
  stopped first, per existing recovery rules.

## 6. Known blockers before live testing

1. **Playwright Chromium download** failed in the current Linux
   environment; browser tools need `npx playwright install chromium` to
   succeed on the test machine (or run on Kausar's Windows machine).
2. **Approval elicitation** depends on the MCP host; verify with
   `test_human_approval_prompt` before Phase C/D.
3. **Principal verification unavailable:** the plan compensates by
   manually confirming site identity in `list_websites` before mutations.
4. **Snapshot files lack `connectionId`:** record which connection each
   snapshot belongs to in the evidence notes manually.
5. **Commerce reads are env-bound, not connection-bound:** only run B12
   when the env API key/site ID match the authorized test site.
6. **No delete/restore tools:** cleanup and rollback are manual (Phase F).

## 7. One-command driver (Windows)

`scripts/live-test.mjs` runs the core Phase A–D flow **through the MCP
service itself**, exactly as a real user/host would: it starts the built
server over stdio, speaks MCP JSON-RPC, answers human-approval elicitation
in the terminal, and writes `live-test-report.json` (no secrets) with
executed/saved/published/verified reported separately. It never publishes
and aborts if the confirmed site does not match `--site`.

On Kausar's Windows PC, in PowerShell, from the repo folder:

```powershell
npm install
npm run build
npx playwright install chromium
node scripts/live-test.mjs --site seahorse-burgundy-zkbt.squarespace.com --dry-run
node scripts/live-test.mjs --site seahorse-burgundy-zkbt.squarespace.com
```

Or via npm: `npm run live-test -- --site <domain> [--dry-run]`.

Flow: list/create/reuse Squarespace connection → connect (visible browser,
manual login, press Enter) → validate (retry loop) → select →
`list_websites` with exact `--site` guard + manual confirmation →
`list_pages` → inspect Home sections → (dry-run stops here) →
`create_page_snapshot` → `generate_edit_plan` if available →
`add_text_section` with the fixed live-test heading/paragraph (terminal
approval prompt) → verify by re-inspection. Exit code: 0 pass, 3 partial
(including dry-run), 1 fail/abort, 2 usage error.

Prerequisites: Node.js 20+, a disposable test site (§1), and the
Playwright Chromium download succeeding on that machine. The driver does
not replace Phases E–F or manual evidence review.

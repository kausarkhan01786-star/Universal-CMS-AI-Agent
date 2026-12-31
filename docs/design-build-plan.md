# Design-Build Plan: Mockup/Instruction → ~80% Built Client Site

Status: **Phases 1-2 implemented** (2026-12-31): Phase 1 blueprint/
assessment/planner (`plan_design_build`) and the Phase 2 first execution
slice (`execute_design_section`, heading words + text as plain Text
Blocks in a new bottom section; heading styling and button unsupported
remainder — no verified editor control exists for either). Later phases
remain plan only. Where this plan and
[capability-matrix.md](capability-matrix.md) disagree about what exists today,
the matrix and the code win.

Owner instruction (Kausar, 2026-12-31): build the agent so it can do
everything per instruction/mockup; at least ~80% of a client website project
completed by the agent, Kausar polishes the rest. Squarespace first.

Standing rules that govern every phase below:

- **Capability truth** — never fake an unsupported operation. Unsupported
  blueprint items are reported as unsupported before building, not silently
  dropped or approximated without saying so.
- **Plan → approve → execute → verify** for every mutation.
- **Fail-closed identity** — connection/site/page identity is resolved
  unambiguously or the operation refuses to run.
- **No publish, delete, or live mutation without explicit approval.**
  Save and Publish are separate approval scopes; this plan never adds a
  publish step.
- **Honest verification language** — executed / saved / published / verified
  are reported separately, and nothing is called live-verified on the basis
  of fixture or mock tests. The Squarespace test-site trial expired
  2026-12-19; until a new live test site exists, all editor automation in
  this plan is fixture-grounded only.

## 1. What "~80%" means concretely

The target workload is a typical client marketing site built from a mockup
(image/Figma export/screenshot) and/or written instruction, on Squarespace
first:

- **Home page**: hero (heading, subtext, CTA button(s), image), about/intro,
  services/features, gallery or portfolio strip, testimonials, CTA band,
  contact section.
- **Inner pages**: About, Services, Gallery/Portfolio, Contact (and similar
  simple pages) reusing the same section patterns.
- **Site-wide**: color palette and font pairing applied, header/footer
  content present, navigation pointing at the built pages.

"80% done by the agent" is measured against the approved Page Blueprint
(§3), not against pixel similarity to the mockup. A build counts as reaching
the ~80% bar when, at handover to Kausar:

1. At least ~80% of blueprint sections exist on the correct pages, in the
   correct order, with the approved copy, CTA labels/links, and supplied
   images placed.
2. The approved palette (≤5 colors) and font pairing (≤2 fonts) are applied
   through native site styles, and section themes are consistent with the
   mockup's light/dark rhythm.
3. Every built page is **saved** (never published by the agent) and
   re-inspected after save; desktop and mobile widths show no horizontal
   overflow or overlapping blocks in the verification screenshots.
4. Everything not done is enumerated in the verify report as an explicit
   remainder list (unsupported item, missing asset, ambiguous instruction,
   or polish item) — nothing is silently missing.

The remaining ~20% is Kausar's polish (§7). 80% is a floor for a *typical*
marketing site, not a guarantee for arbitrary designs: a mockup that depends
on effects Squarespace cannot express natively will score lower, and the
capability assessment (§3, step 3) must say so **before** building starts.

## 2. Current truth (verified in code, 2026-12-31)

### What exists

- **Rich read/inspect.** Pages, sections, and content blocks
  (`list_pages`, `list_page_sections`, `inspect_section`,
  `inspect_page_sections`, `list_content_blocks`, `inspect_content_block`),
  rendered typography/color-theme/button-style samples from computed styles
  (`inspect_typography`, `inspect_color_themes`, `inspect_button_styles` in
  `src/browser/squarespace-design.service.ts`), navigation/SEO/settings
  inspection, reconnaissance (`inspect_entire_website`, `get_website_map`),
  and semantic understanding/planning (`understand_website`,
  `generate_edit_plan`, `get_capability_report`). Limits inside the read
  layer itself: `inspect_design_settings` / `inspect_site_styles` open Site
  Styles but throw `DESIGN_PANEL_NOT_AVAILABLE` (no verified controls), and
  `get_block_edit_schema` throws `BLOCK_EDITOR_NOT_AVAILABLE`.
  `list_available_block_types` reports only block types observed on the
  current page (`complete: false`), not an add-block catalog.
- **One content-mutation MCP tool: `add_text_section`**
  (`src/browser/squarespace-content.service.ts`). It adds one native Text
  Block in a new bottom section of an identified page: approval-bound
  (connection + site + page + payload fingerprint), fresh page snapshot
  created and verified before the editor is touched, Save verified by
  re-inspection, Publish never clicked. Its color inputs are not general
  styling: the flow applies fixed black text on the white ("Aa Light 1")
  section theme.
- **Workflow-only mutations** (no standalone MCP tools, executed through
  `execute_website_workflow` / `execute_edit_plan`): `create_page`,
  `add_text_block` and `edit_text_block` (native Text Block create/edit in an
  existing, inspected section, exact block IDs, baseline-fingerprint check).
- **Hero planning only**: `plan_squarespace_hero` and
  `plan_squarespace_hero_operator` (`src/tools/hero-tools.ts`,
  `src/workflow/squarespace-hero-builder.ts`,
  `src/workflow/squarespace-operator-engine.ts`) validate a hero spec and
  produce staged plans, including a Text/Button/Image block plan. Neither
  controls a browser, saves, or publishes; unverified operations are marked
  unsupported in the plan output.
- **Safety infrastructure to reuse**: connection-bound approval with
  epoch-scoped fingerprints (`src/approval/mutation-approval.ts`), the
  design-mutation guard requiring a matching pre-change snapshot
  (`src/browser/design-mutation-guard.ts`), page snapshots with full-page
  and per-section screenshots (`src/backups/page-backup.service.ts`,
  `create_page_snapshot` / `list_snapshots` / `get_snapshot`), the
  capability registry (`src/capabilities/`), and bounded execution with
  telemetry (`src/execution/`).

### What does not exist (unsupported today, fail-closed)

- Creating a section at a chosen position, reordering or deleting sections.
- Generic block create/edit/move/style; image or button block editing
  (button/image appear only in hero *plans*).
- Section theme/style mutation beyond the fixed white theme inside
  `add_text_section`; global design mutation (palette, fonts, button
  styles); custom CSS, code blocks, code injection.
- Mockup input of any kind; a screenshot-compare/fix loop.
- **Snapshot restore.** Snapshots are evidence and a manual-recovery
  reference (JSON + screenshots); there is no automated rollback that
  replays a snapshot into the editor. Any phase below that needs rollback
  must either build inverse operations or state that recovery is manual.
- Live verification of any of the above. Everything is fixture/unit/mock
  tested; the test-site trial expired 2026-12-19.

## 3. Architecture

The host AI (the model driving this MCP server) does the seeing and
judging; this server does the structured planning, capability checking, and
guarded editor execution. The server never receives a mockup image and
never guesses design intent.

```
mockup / instruction
        │  (host AI analyzes: layout, copy, colors, fonts, assets)
        ▼
Page Blueprint (structured JSON, §3.1)
        │  validate_blueprint → schema + consistency errors
        ▼
Capability assessment vs Squarespace limits (§3.2)
        │  per-item: supported / conditional / unsupported / needs-input
        ▼
plan_design_build → ordered operation list + remainder list
        │  Kausar approves the exact plan (approval bound to
        │  connection + site + pages + blueprint hash)
        ▼
Execute via editor automation (per section/page, snapshot-first,
save-verified, never publish)
        │
        ▼
Screenshot compare vs mockup (host AI vision) → bounded fix loop
        │  each fix is a new approved operation, not a silent retry
        ▼
Verify report: executed / saved / published / verified, per item,
plus the explicit remainder list for Kausar's polish
```

### 3.1 Page Blueprint

A versioned, CMS-neutral JSON document (Squarespace is the first target,
not baked into the schema). Sketch:

```jsonc
{
  "blueprintVersion": 1,
  "site": { "name": "…", "palette": ["#0B1F3A", "#F5A623"], "fonts": { "heading": "…", "body": "…" } },
  "pages": [{
    "slug": "/", "title": "Home", "role": "home",
    "sections": [{
      "id": "hero", "kind": "hero", "theme": "dark",
      "blocks": [
        { "kind": "heading", "level": 1, "text": "…", "source": "client" },
        { "kind": "text", "text": "…", "source": "client" },
        { "kind": "button", "label": "Book now", "href": "/contact", "style": "primary" },
        { "kind": "image", "assetRef": "hero.jpg", "alt": "…" }
      ]
    }]
  }],
  "assets": [{ "ref": "hero.jpg", "origin": "client-supplied" }],
  "notes": ["Anything ambiguous stays here, not invented into blocks."]
}
```

Rules carried over from client-work practice:

- **Exact client copy stays exact.** Every text block records its source
  (`client` vs `ai-proposed`); AI-proposed copy is labelled in the plan and
  never presented as client content. Missing content is `Not Provided`,
  unclear content is `Needs Clarification` — placeholders are explicit
  blueprint items, not invented text.
- **Assets are references, not fabrications.** An image block names a
  supplied asset or an explicit placeholder; the agent never substitutes a
  stock/AI image silently.
- The blueprint is hashed; approval binds to that hash, so editing the
  blueprint after approval invalidates the approval.

### 3.2 Capability check against Squarespace limits

Each blueprint item is classified before any building:

- **Palette ≤ 5 colors, fonts ≤ 2** (Squarespace site-styles model). A
  mockup with more colors/fonts gets a proposed reduction in the plan for
  Kausar to approve, not a silent truncation.
- **Fluid Engine block system**: layout is a grid of native blocks
  (text, button, image, gallery, spacer, divider, form, …). Free-form
  absolute positioning, overlapping elements, and custom animations from a
  mockup map to *approximations* and are labelled as such per item.
- **Section themes** come from the palette; arbitrary per-section hex
  backgrounds are conditional at best.
- **Escape hatch — code block / custom CSS**: available as an explicit,
  separately approved option for items native blocks cannot express, with
  the trade-offs stated in the plan every time: may require a higher
  Squarespace plan tier (verify against the client's actual plan before
  promising it; JavaScript in code blocks and code injection are
  plan-gated), the result is harder for the client to edit, selectors can
  break when Squarespace changes markup, and custom code needs a security
  review (no third-party scripts without approval). Native blocks are
  always the default; the escape hatch is never used silently to make a
  capability look supported.

Assessment output per item: `supported`, `conditional` (with the
condition), `unsupported` (with the reason), or `needs-input` (missing
copy/asset/decision). The plan's headline number is the supported share of
the blueprint — the honest forecast of the §1 percentage.

### 3.3 Execution and verification discipline

- One approved plan, executed section by section (later page by page),
  each step: fresh snapshot → editor mutation → Save → re-inspect →
  screenshot. A step that fails stops the build at that step with a
  pinpointable error; it does not skip ahead and does not retry blindly.
- Approval binds connection + site + target pages + blueprint hash +
  operation scopes. Reconnect (new epoch), a different site, or an edited
  blueprint requires fresh approval. Delete and publish are never in scope
  for a design build; a build that needs to remove existing content stops
  and asks.
- The verify report keeps four states separate per item — **executed**
  (editor actions ran), **saved** (Save confirmed), **published** (always
  `false` from this agent), **verified** (re-inspection/screenshot shows
  the intended result) — plus the remainder list.

## 4. Phases

Each phase ships only when its tools are fixture-tested, registered in the
capability registry with truthful status, and reflected in
capability-matrix.md. "New" below means new code; nothing is renamed into
existence.

### Phase 1 — Blueprint schema, validator, capability assessment, planner (no mutation)

Goal: turn a mockup analysis into an approved, honest build plan. Zero
browser mutation; safe to build and test entirely offline.

- New: `src/design-build/` — blueprint schema (zod, versioned), validator
  (structure, palette/font limits, asset references resolve, copy-source
  labelling, duplicate section IDs), capability assessor (blueprint item →
  registry-backed classification, Squarespace limits from §3.2), planner
  (ordered operation list + remainder list + supported-share forecast).
- New tools: `validate_page_blueprint`, `assess_blueprint_capability`,
  `plan_design_build` (all read-only, no approval needed, no browser).
- Reuses: capability registry (`src/capabilities/`), hero spec/planning
  patterns (`src/workflow/hero-specification.ts`,
  `squarespace-hero-builder.ts`) generalized from one hero to a full page.
- Exit criteria: fixture blueprints for a typical marketing site produce a
  plan whose unsupported items match the matrix; invalid blueprints fail
  with item-level errors; test count reported honestly.

### Phase 2 — First execution slice: one section (heading + text + button)

Goal: prove the full loop on the smallest useful unit — one new section
containing a heading, a paragraph, and one CTA button, built from an
approved blueprint section.

- New tool: `build_section_from_blueprint` (one section per call;
  approval-bound to connection/site/page/blueprint-hash/section;
  snapshot-first via `PageBackupService`; save-verified by re-inspection;
  never publishes).
- New service work in `SquarespaceContentService`: generalize the
  `addTextSection` flow (Add Section → Add Blank → Add Block) to add a
  heading-styled text block, a body text block, and a native Button Block
  with label + link. Button-block selectors must be fixture-grounded from
  observed editor markup — never invented; until observed, the button step
  stays `unsupported` in the registry and the slice ships heading+text
  only, saying so.
- Reuses: `mutateNativeTextBlock` patterns (exact IDs, baseline
  fingerprint), `design-mutation-guard`, mutation-approval proposals
  (`src/approval/squarespace-mutation-proposals.ts` gains a design-build
  proposal type), execution controller/telemetry.
- Exit criteria: fixture-editor tests cover success, ambiguous-control
  refusal, snapshot mismatch refusal, save-not-confirmed, and
  approval-replay refusal; verify report separates
  executed/saved/published/verified.

### Phase 3 — More native block types and block editing

- Typed, allowlisted block operations, each its own registry entry:
  heading levels, spacer, divider, quote, list-style text; edit text of an
  identified block (extends `edit_text_block` beyond plain text);
  block alignment where a verified control exists.
- Still unsupported until separately proven: drag-and-drop block move,
  arbitrary block styling. Layout comes from insertion order + Fluid
  Engine defaults, labelled as approximation in the plan.

### Phase 4 — Section order, theme, and spacing

- Create section at a chosen position (not only bottom), reorder sections,
  set section theme from the palette (generalizing the fixed "Aa Light 1"
  step), section spacing/height controls where verified.
- Section/block **delete** only behind its own explicit approval scope,
  never bundled into a build approval.

### Phase 5 — Images and gallery

- Add image block with a client-supplied asset (upload or media-library
  selection), alt text, and focal/crop only where verified; gallery
  section from supplied assets.
- Asset provenance recorded in the blueprint; no silent stock/AI
  substitution; oversized/unlicensed assets flagged in the plan.

### Phase 6 — Site styles: palette, fonts, buttons

- Apply the approved ≤5-color palette and ≤2-font pairing and button
  styles through native Site Styles. This first requires verified
  Site Styles controls — today `inspectSiteStyles` throws
  `DESIGN_PANEL_NOT_AVAILABLE`, so inspection must be proven before
  mutation is designed.
- Global change = higher approval bar: snapshot every affected page first,
  show before/after screenshots, one site per approval.

### Phase 7 — Multi-page build orchestration

- `build_site_from_blueprint`: resumable, checkpointed execution of an
  approved multi-page blueprint — create missing pages (reusing workflow
  `create_page`), build sections page by page, stop-and-report on first
  failure with exact resume point. Navigation updates only if a verified
  navigation mutation exists by then; otherwise nav is a remainder item.
- Per-page snapshots; progress and remainder tracked against the §1
  checklist so the 80% claim is computed, not asserted.

### Phase 8 — Screenshot-compare fix loop

- Capture desktop + mobile screenshots per built page (extending
  `PageBackupService` screenshot capture), hand them to the host AI to
  compare against the mockup, and turn differences into proposed fix
  operations. Each fix batch needs approval; iterations are bounded
  (e.g. ≤3 rounds) and every round re-verifies. The loop proposes; it
  never silently tweaks.
- Overflow/overlap checks reuse `inspect_mobile_responsive` signals plus
  screenshot evidence; visual judgement stays with the host AI/Kausar, and
  confidence is reported honestly.

### Phase 9 — Other CMS adapters

- The blueprint and planner are CMS-neutral; each adapter gets its own
  capability assessment mapping. Honest ceilings from the current matrix:
  WordPress (draft page/post create/update via REST — layout depends on
  theme/blocks, no editor automation), Wix/Webflow/Shopify (draft
  content items only; no page-layout API). A design build on those
  platforms is therefore a different, smaller promise, stated per adapter
  before building — Squarespace remains the reference implementation.

## 5. Risks and mitigations

- **Editor selector fragility.** All Squarespace mutation is browser
  automation over an undocumented editor UI. Mitigation: selectors are
  fixture-grounded from observed markup only, never invented; controls
  must resolve to exactly one visible enabled element or the step refuses
  (existing `resolveVisibleEnabledControl` pattern); ambiguous or missing
  controls fail closed with a named error.
- **Squarespace UI changes.** A redesign can break any phase overnight.
  Mitigation: capability registry status is downgraded the moment a flow
  stops matching fixtures/observation; plans re-assess capability at build
  time, not from stale documentation.
- **Slow config SPA.** The Squarespace config app loads slowly and
  unevenly; `PAGES_PANEL_NOT_FOUND` and progressive-recovery logic in
  `squarespace-pages.service.ts` are the known history here. Mitigation:
  bounded waits with recovery attempts, execution-controller timeouts and
  action budgets, and stop-and-report instead of infinite retry. Builds
  will be slow (minutes per page); the plan says so up front.
- **Approval binding.** A long multi-step build must not drift from what
  Kausar approved. Mitigation: blueprint-hash + connection-epoch binding,
  baseline fingerprints before mutation, fresh approval after any edit,
  reconnect, or scope change; delete/publish never inside build scope.
- **Rollback limits.** Snapshots are evidence, not restore (§2). Until
  inverse operations exist (Phase 4 delete/reorder), recovery from a bad
  build step is manual, guided by the snapshot JSON/screenshots — the
  verify report must say this plainly instead of implying one-click undo.
  Building on a duplicate/draft page first is the preferred safety valve
  where the client site allows it.
- **Partial builds.** A failure mid-site leaves some pages built, some
  not. Mitigation: checkpointed orchestration (Phase 7), exact remainder
  list, resume only from the recorded point after re-inspection.
- **Copy/asset mistakes.** Wrong copy placed confidently is worse than a
  gap. Mitigation: copy-source labelling, exact-copy rule, explicit
  placeholders, asset provenance (§3.1).

## 6. Non-goals and honesty

- **No same-to-same guarantee.** The agent builds the closest native-block
  approximation of a mockup; pixel-identical reproduction is not promised
  to Kausar or to any client.
- **Limits are stated before building.** The Phase 1 assessment is the
  contract: unsupported/conditional/needs-input items and the supported
  share are shown before approval, and the build does not quietly expand
  scope afterward.
- No publishing, no deleting, no domain/billing/settings mutation, no
  commerce writes — out of scope for design builds entirely.
- No custom CSS/code-block use by default (§3.2 escape hatch only, with
  plan-tier and editability trade-offs stated).
- No claim of live verification until a real test site run passes; fixture
  success is reported as fixture success, with honest test counts.
- No other-CMS design-build promise beyond each adapter's assessed ceiling
  (Phase 9).

## 7. The human-polish 20% (Kausar)

What remains Kausar's, by design:

- **Pixel/spacing tweaks** — Fluid Engine fine positioning, section
  heights, mobile-specific adjustments the agent labelled as approximations.
- **Image choices** — final selection, cropping/focal points, replacing
  placeholders, judging whether a photo actually works in the layout.
- **Copy final pass** — tone, client revisions, approving or rewriting
  every AI-proposed text item.
- **Design judgement calls** — anything the assessment marked conditional:
  palette reductions, font substitutions, escape-hatch decisions.
- **Client-facing steps** — showing the client, collecting feedback, and
  the **publish decision**, which is always Kausar's (or the client's),
  never the agent's.

The agent's job is to make that 20% small, visible, and listed — a build
that hands over with an exact remainder list, saved-but-unpublished pages,
and before/after screenshots, so polish starts from evidence instead of
from scratch.

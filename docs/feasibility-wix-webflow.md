# Wix and Webflow Adapter Feasibility (Milestone 8)

Researched against official Wix and Webflow developer documentation on
8 December 2026. This document records what each platform's official API
genuinely allows, what it does not, and the honest capability ceiling of
the adapters implemented in this milestone. **Neither adapter is
live-verified**; both are mock-tested only.

## Wix

### Official API surface

- REST APIs at `https://www.wixapis.com`, organized per business domain
  (Sites, CMS/Data, Stores, Blog, Bookings, …). There is no single
  "edit the website" API: editor pages, sections, and layout are **not**
  exposed for programmatic editing.
- Sites API (account level): query/list sites in the account with name,
  URL, publish status, premium status, editor type.
  <https://dev.wix.com/docs/api-reference/account-level/sites/sites/introduction>
  <https://dev.wix.com/docs/api-reference/account-level/sites/sites/query-sites>
- CMS Data APIs (site level): list/get data collections (schema), query /
  get / insert / update / patch / remove data items, bulk variants,
  aggregations. Collections must already exist (created in the CMS panel
  or via the Data Collections API); the site's code editor/CMS must be
  enabled.
  <https://dev.wix.com/docs/api-reference/business-solutions/cms/data-items/introduction>
  <https://dev.wix.com/docs/api-reference/business-solutions/cms/collection-management/data-collections/list-data-collections>

### Authentication model

- Server-to-server admin operations use a long-lived **API key** created
  by an account owner/co-owner in the API Keys Manager, with per-key
  permission scopes and optional restriction to specific sites. The key
  goes in the `Authorization` header (raw, no `Bearer` prefix) plus
  exactly one target header: `wix-account-id` for account-level calls or
  `wix-site-id` for site-level calls, never both.
  <https://dev.wix.com/docs/go-headless/authentication/admin/generate-an-api-key>
  <https://dev.wix.com/docs/develop-websites-sdk/code-your-site/authorization/make-rest-api-calls-with-an-api-key>
  <https://dev.wix.com/docs/api-reference/articles/rest-authentication/rest-api-authentication>
- API keys are not available to third-party Wix apps (those use OAuth);
  they fit the self-managed, single-owner model of this project: the
  user generates a key for their own account.
- There is no "who am I" principal endpoint for an API key. Site identity
  can be verified by querying sites at account level and matching the
  configured site ID; without an account ID, a successful site-level
  call proves the key can act on that site but does not independently
  verify the account principal.

### Draft vs publish semantics

- Plain data-item insert/update writes to the live collection: content
  can become visible on the site immediately. There is no general
  draft state for arbitrary items.
- Collections with the **draft-items plugin** enabled support an editorial
  lifecycle: each published item can have one pending draft revision in a
  drafts shadow collection (`<collectionId>__drafts`), with explicit
  create-draft / publish-draft / unpublish lifecycle methods. This is
  opt-in per collection, not a platform-wide guarantee.
  <https://dev.wix.com/docs/api-reference/business-solutions/cms/data-items/introduction>

### Limits and restrictions

- Item size max 500 KB; updating the same item more than once per second
  is discouraged; reads after writes are eventually consistent unless
  `consistentRead` is requested.
- Data quotas exist per site/plan and writes hard-fail when reached.
- Patch does not work on Wix app collections (e.g. Stores products);
  update replaces the whole item (omitted fields lose values).

### Chosen integration and capability ceiling

- Env-injected API key + site ID (+ optional account ID), bound to one
  connection, fail-closed sharing, memory-only, redacted.
- Supported: site identity (account-level query when account ID is
  configured; otherwise site-level reachability), list/inspect
  collections, query/inspect items.
- Mutation is **draft-only**: create/update write exclusively into the
  `<collectionId>__drafts` shadow collection, so a collection without
  the draft-items plugin fails instead of writing live content. There is
  no publish tool in this version because the draft-publish lifecycle
  endpoint could not be verified against official docs with enough
  confidence; publishing a draft remains a manual CMS-panel step.
- Not possible via API (explicitly unsupported): editing editor pages,
  sections, layout, design, navigation; creating pages; site publish.
  Those would require browser automation of the Wix editor, which is
  out of scope until separately designed and approved.

## Webflow

### Official API surface

- Data API v2 at `https://api.webflow.com/v2`: sites, pages (list/get,
  update page settings/SEO), CMS collections and items (staged and live
  variants), assets, forms, ecommerce, site publish, webhooks.
  <https://developers.webflow.com/data/docs/working-with-the-cms/publishing>
  <https://developers.webflow.com/data/reference/cms/collection-items/staged-items/update-items>
- Static page **layout/content blocks are not editable** through the
  Data API; pages expose metadata/SEO settings only. (Webflow's separate
  Designer/MCP tooling is a different surface and is not used here.)

### Authentication model

- Bearer token: either a **site token** (single site, generated in Site
  settings → Apps & integrations → API access, scoped e.g. `sites:read`,
  `pages:read`, `cms:read`, `cms:write`; max 5 per site; expires after
  365 days of inactivity) or OAuth/workspace tokens for multi-site apps.
  This adapter targets the site-token model, matching the project's
  single-owner, env-injected credential pattern.
- `GET /v2/sites` lists sites the token can reach, which lets the
  adapter verify that the configured site ID is exactly the token's
  site and fail closed on ambiguity.

### Draft vs publish semantics

- CMS items have a real staging model: items created via the staged
  endpoints are drafts (`isDraft: true`); `isDraft: false` queues for
  the next site publish; explicit item publish
  (`POST /collections/{id}/items/publish`) and site publish
  (`POST /sites/{id}/publish`) are separate operations. Updating a
  published item with `isDraft: true` holds changes as "changes in
  draft" while the live item stays published.
  <https://developers.webflow.com/data/docs/working-with-the-cms/publishing>
- This maps cleanly onto the project's draft-first, approval-bound
  publish rule.

### Limits and restrictions

- Per-minute rate limit depends on site plan; `429` with `Retry-After`
  on excess. Bulk item operations cap at 100 items per request.
- CMS item/collection quotas depend on plan; API access and some
  features are plan-gated.
- Page settings update affects staged site state; a site publish is
  still required to go live (not implemented here).

### Chosen integration and capability ceiling

- Env-injected site token (+ optional site ID; resolved unambiguously
  from `GET /v2/sites` or fail closed), bound to one connection.
- Supported: site identity, list/inspect pages, list/inspect
  collections and items, create draft item, update draft item (refuses
  already-published items), publish one item under its own
  connection-bound approval, verify by re-read.
- Not possible via Data API (explicitly unsupported): editing static
  page layout/sections/blocks, creating pages with designed content,
  design/style editing. Page SEO/settings update and site-wide publish
  are possible via API but deliberately not implemented in this version
  (site publish is high-impact and needs its own approval design).

## Summary

| Aspect | Wix | Webflow |
| --- | --- | --- |
| Auth | API key + site/account header | Bearer site token |
| Site identity | Account query (needs account ID) | `GET /v2/sites` match |
| Pages discovery | No pages API (collections only) | List/inspect pages (metadata) |
| Content model | CMS data collections/items | CMS collections/items |
| Draft safety | Only via opt-in draft-items plugin shadow collection | Native staged/draft items |
| Publish via API | Draft lifecycle exists; not implemented (unverified endpoint) | Item publish implemented, approval-bound |
| Editor layout editing | Not possible via API | Not possible via Data API |
| Live-verified | No | No |

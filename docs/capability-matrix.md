# Capability Matrix

Generated from the actual code, updated in Milestone 9 (Shopify adapter): the capability
registry (`src/capabilities/capability-registry.ts`,
`src/capabilities/providers/squarespace.ts`) and the MCP tool registrations in
`src/tools/`. Where this document, the README, or the blueprint disagree, the
code wins and the discrepancy is listed at the end.

## How to read this matrix

- **Support** uses the blueprint §13 vocabulary (supported / conditional /
  unsupported), with the registry's raw status in parentheses.
- **Nothing in this project is live-verified.** Live Squarespace login,
  inspection, editing, and saving have never been validated against a real
  account with the current code. "Implemented and tested" means fixture,
  unit, and MCP-integration tests only. Every row therefore reads
  *Conditional* at best, and the **Live-verified** column is `No` throughout.
- **Approval** is the registry's `humanApproval` value. Mutations additionally
  bind approval to the exact connection, site, target, and payload
  (Milestone 4); an approval cannot be replayed under another connection or
  after reconnect.
- **Connection-bound** tools resolve an immutable connection context
  (explicit `connection_id` > session selection > unique connected connection,
  otherwise fail closed) and run on that connection's isolated browser
  runtime. Legacy/unbound tools are labeled in their tool descriptions and
  are refused while a non-legacy connection is selected
  (`CONNECTION_CONTEXT_MISMATCH`).

## Squarespace capabilities (from the capability registry)

| Capability | Operation | Support | Execution mode | Approval | Tools / workflow actions | Verification method | Live-verified | Limitations |
|---|---|---|---|---|---|---|---|---|
| `website.pages` | read | Conditional (implemented + fixture/unit-tested; not live-verified) (`IMPLEMENTED_AND_TESTED`) | Browser | never | `list_websites`, `list_pages`, `get_page_details`, `get_page_url`, `get_navigation_structure`, `list_not_linked_pages`, `list_page_sections`, `inspect_section`, `inspect_page_sections`, `inspect_mobile_responsive` | verify selected website and returned page identity | No | Reads depend on observed Squarespace UI controls and selectors. |
| `website.pages` | create | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | Browser | required | workflow action `create_page` (no MCP tool) | exact website identity; new page row and saved page title | No | Page creation is fixture-tested but has not been validated against a live Squarespace account. |
| `website.pages` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | — |
| `website.pages` | delete | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `website.content` | read | Conditional (implemented + fixture/unit-tested; not live-verified) (`IMPLEMENTED_AND_TESTED`) | Browser | never | `inspect_page_sections`, `list_content_blocks`, `inspect_content_block` | verify selected website and inspect returned data | No | Rendered text and block identifiers are partial views of stored content. |
| `website.content` | create | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | Browser | required | tools `add_text_section`, `execute_design_section`; workflow action `add_text_block` | exact inspected page and section IDs; native Text Block ID returned by editor; verified Save confirmation and fresh page inspection | No | Native editor selectors have fixture coverage only and have not been verified against a live Squarespace account. `execute_design_section` builds ONE blueprint section as plain Text Blocks (heading words + text) in a new bottom section; heading styling and button blocks are unsupported remainder, never faked. |
| `website.content` | update | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | Browser | required | workflow action `edit_text_block` (no MCP tool) | exact inspected native Text Block ID; verified Save confirmation and fresh page inspection | No | Only native Text Blocks with stable observed IDs are supported; live Squarespace editor behavior remains unverified. |
| `website.content` | delete | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | — |
| `editor.sections` | read | Conditional (implemented + fixture/unit-tested; not live-verified) (`IMPLEMENTED_AND_TESTED`) | Browser | never | `list_page_sections`, `inspect_section`, `inspect_section_settings` | verify selected website and inspect returned data | No | — |
| `editor.sections` | create | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | Browser | required | tools `add_text_section`, `execute_design_section`; workflow action `add_text_block` | exact inspected section ID; native Text Block insertion; Save confirmation and fresh section inspection | No | Only a new BOTTOM section carrying plain Text Blocks can be created (fixed white theme); section position/reorder, heading styling, and button blocks are unsupported. |
| `editor.sections` | update | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | Browser | required | workflow action `edit_text_block` (no MCP tool) | exact inspected section and native Text Block IDs; Save confirmation and fresh section inspection | No | The supported editor selectors have fixture coverage but no live Squarespace validation. |
| `editor.sections` | delete | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `design.custom_css` | read | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `design.custom_css` | create | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `design.custom_css` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `design.custom_css` | delete | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `developer.code_injection` | read | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `developer.code_injection` | create | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `developer.code_injection` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | — |
| `developer.code_injection` | delete | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `developer.custom_html` | read | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `developer.custom_html` | create | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `developer.custom_html` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `developer.custom_html` | delete | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `developer.custom_javascript` | read | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `developer.custom_javascript` | create | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `developer.custom_javascript` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `developer.custom_javascript` | delete | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `settings.website` | read | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | Browser | never | `inspect_settings_category`, `inspect_website_settings`, `inspect_site_information`, `inspect_language_settings`, `inspect_timezone_settings`, `inspect_favicon`, `inspect_social_links`, `inspect_social_sharing_settings` | verify selected website and inspect returned data | No | Some values and uploaded asset details are not exposed by the observed UI. |
| `settings.website` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `settings.domains` | read | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | Browser | never | `inspect_settings_category`, `inspect_domain_settings` | verify selected website and inspect returned data | No | Inspects the Domains & Email overview, not configured domain records. |
| `settings.domains` | create | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `settings.domains` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `settings.domains` | delete | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `settings.customer_notifications` | read | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | Browser | never | `inspect_settings_category` | verify selected website and inspect returned data | No | The inspector reads only visible, labeled, non-sensitive control values and metadata supported by the current inspector. Fixture behavior is tested; compatibility with live Squarespace settings UI remains unverified. Hidden, masked, private, billing-sensitive, and developer-code values are excluded or redacted. |
| `settings.customer_notifications` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `commerce.management` | read | Conditional (implemented + fixture/unit-tested; not live-verified) (`IMPLEMENTED_AND_TESTED`) | API | never | `inspect_settings_category`, `get_commerce_capabilities`, `list_products`, `get_product_details`, `list_inventory`, `list_orders`, `list_discounts` | verify selected website and inspect returned data | No | Writes and some API semantics remain unavailable or unverified. |
| `commerce.management` | create | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | — |
| `commerce.management` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | — |
| `commerce.management` | delete | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `brand.management` | read | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | Browser | never | `inspect_settings_category`, `inspect_typography`, `inspect_color_themes`, `inspect_button_styles`, `inspect_favicon`, `inspect_social_links`, `inspect_social_sharing_settings` | verify selected website and inspect returned data | No | Rendered styles and visible controls are not a complete brand settings catalog. |
| `brand.management` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `marketing.management` | read | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | Hybrid API/browser | never | `inspect_settings_category`, `inspect_page_seo`, `get_page_meta_title`, `get_page_meta_description`, `inspect_page_indexing_settings`, `inspect_social_sharing_settings`, `list_discounts` | verify selected website and inspect returned data | No | Only selected SEO, sharing, and discount inspection is covered. |
| `marketing.management` | create | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `marketing.management` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `marketing.management` | delete | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `extensions.management` | read | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | Browser | never | `inspect_settings_category` | verify selected website and inspect returned data | No | The inspector reads only visible, labeled, non-sensitive control values and metadata supported by the current inspector. Fixture behavior is tested; compatibility with live Squarespace settings UI remains unverified. Hidden, masked, private, billing-sensitive, and developer-code values are excluded or redacted. |
| `extensions.management` | create | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `extensions.management` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `extensions.management` | delete | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `integrations.third_party` | read | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | Browser | never | `inspect_settings_category` | verify selected website and inspect returned data | No | The inspector reads only visible, labeled, non-sensitive control values and metadata supported by the current inspector. Fixture behavior is tested; compatibility with live Squarespace settings UI remains unverified. Hidden, masked, private, billing-sensitive, and developer-code values are excluded or redacted. |
| `integrations.third_party` | create | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `integrations.third_party` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `integrations.third_party` | delete | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `account.permissions` | read | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | Browser | never | `inspect_settings_category` | verify selected website and inspect returned data | No | The inspector reads only visible, labeled, non-sensitive control values and metadata supported by the current inspector. Fixture behavior is tested; compatibility with live Squarespace settings UI remains unverified. Hidden, masked, private, billing-sensitive, and developer-code values are excluded or redacted. |
| `account.permissions` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `account.billing` | read | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | Browser | never | `inspect_settings_category` | verify selected website and inspect returned data | No | The inspector reads only visible, labeled, non-sensitive control values and metadata supported by the current inspector. Fixture behavior is tested; compatibility with live Squarespace settings UI remains unverified. Hidden, masked, private, billing-sensitive, and developer-code values are excluded or redacted. |
| `account.billing` | create | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `account.billing` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `account.billing` | delete | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `developer.tools` | read | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | Browser | never | `inspect_settings_category` | verify selected website and inspect returned data | No | The inspector reads only visible, labeled, non-sensitive control values and metadata supported by the current inspector. Fixture behavior is tested; compatibility with live Squarespace settings UI remains unverified. Hidden, masked, private, billing-sensitive, and developer-code values are excluded or redacted. |
| `developer.tools` | create | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `developer.tools` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `developer.tools` | delete | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `seo.management` | read | Conditional (implemented + fixture/unit-tested; not live-verified) (`IMPLEMENTED_AND_TESTED`) | Browser | never | `inspect_settings_category`, `inspect_page_seo`, `get_page_meta_title`, `get_page_meta_description`, `inspect_page_slug`, `inspect_page_indexing_settings` | verify selected website and inspect returned data | No | — |
| `seo.management` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `navigation.management` | read | Conditional (implemented + fixture/unit-tested; not live-verified) (`IMPLEMENTED_AND_TESTED`) | Browser | never | `inspect_settings_category`, `get_navigation_structure`, `list_main_navigation`, `list_footer_navigation`, `list_not_linked_pages`, `inspect_navigation_item`, `inspect_navigation_links` | verify selected website and inspect returned data | No | — |
| `navigation.management` | create | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |
| `navigation.management` | update | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | — |
| `navigation.management` | delete | Unsupported (`NOT_IMPLEMENTED`) | — | unavailable | — | — | No | No verified MCP operation is registered. |


## Squarespace workflow operations (from the capability registry)

These are workflow/edit-plan actions, not necessarily standalone MCP tools.
`create_page`, `add_text_block`, and `edit_text_block` exist only as workflow
actions executed through `execute_website_workflow` / `execute_edit_plan`;
there is no standalone MCP tool with those names.

| Capability | Operation | Workflow action | Support | Executable | Tool | Approval | Verification | Live verification | Limitations |
|---|---|---|---|---|---|---|---|---|---|
| `website.pages` | read | `inspect_pages` | Conditional (implemented + fixture/unit-tested; not live-verified) (`IMPLEMENTED_AND_TESTED`) | yes | `list_pages` | not required | website_identity | not_live_verified | — |
| `website.pages` | read | `inspect_page` | Conditional (implemented + fixture/unit-tested; not live-verified) (`IMPLEMENTED_AND_TESTED`) | yes | `get_page_details` | not required | page_inspection | not_live_verified | — |
| `website.pages` | read | `inspect_responsive` | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | yes | `inspect_mobile_responsive` | not required | responsive_inspection | not_live_verified | Checks horizontal overflow only; it is not a full responsive visual review. |
| `website.pages` | create | `create_page` | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | yes | workflow action only (no MCP tool) | required | page_created_and_reinspected | not_live_verified | Requires an explicit page title; no placeholder title is supplied. |
| `website.pages` | update | `publish_site` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Publishing is not available in the workflow adapter. |
| `website.pages` | update | `set_site_design` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Global design changes are not connected to a verified mutation. |
| `website.content` | read | `inspect_page_sections` | Conditional (implemented + fixture/unit-tested; not live-verified) (`IMPLEMENTED_AND_TESTED`) | yes | `inspect_page_sections` | not required | section_inspection | not_live_verified | — |
| `website.content` | read | `backup_page` | Conditional (implemented + fixture/unit-tested; not live-verified) (`IMPLEMENTED_AND_TESTED`) | yes | `create_page_snapshot` | not required | snapshot_created | not_live_verified | — |
| `website.content` | create | `add_text_section` | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | yes | `add_text_section` | required | content_saved_and_reinspected | not_live_verified | Adds one native Text Block in a new bottom section; it does not create a complete hero or apply custom styling. |
| `website.content` | create | `add_text_block` | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | yes | workflow action only (no MCP tool) | required | content_saved_and_reinspected | not_live_verified | Creates only a native Text Block in an existing, inspected section. |
| `website.content` | create | `create_section` | Unsupported (`NOT_IMPLEMENTED`) | no | — | not required | none | not_applicable | Use add_text_section only through the supported, approval-guarded operation. |
| `website.content` | create | `add_block` | Unsupported (`NOT_IMPLEMENTED`) | no | — | not required | none | not_applicable | Generic block types are unsupported; only native Text Block creation is available. |
| `website.content` | update | `edit_text_block` | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | yes | workflow action only (no MCP tool) | required | content_saved_and_reinspected | not_live_verified | Only an identified native Text Block can be edited. |
| `website.content` | update | `edit_content_block` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Generic block editing is not supported; use the native Text Block operation with an inspected block ID. |
| `website.content` | update | `edit_text` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Generic edit_text workflow actions are not executable; the edit-plan bridge maps only verified native Text Block edits. |
| `website.content` | update | `edit_button` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Button editing is not connected to a native Button Block editor. |
| `website.content` | update | `style_section` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Section styling is not connected to a verified section theme control. |
| `website.content` | update | `move_block` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Block movement is not connected to a verified editor operation. |
| `website.content` | update | `edit_button` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Button editing is not connected to a verified native Button Block editor. |
| `website.content` | update | `style_section` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Section styling is not connected to a verified section theme control. |
| `website.content` | update | `edit_image` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Image replacement, alt text, and cropping are not verified. |
| `website.content` | update | `move_block` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Drag-and-drop block movement is not verified. |
| `website.content` | update | `style_block` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Block styling is not connected to verified editor controls. |
| `website.content` | delete | `delete_block` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Block deletion is not connected to a verified native editor operation. |
| `website.content` | delete | `delete_block` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Block deletion is not connected to a verified native editor operation. |
| `developer.code_injection` | update | `configure_custom_code` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Custom code changes are not connected to a verified workflow operation. |
| `commerce.management` | read | `inspect_products` | Conditional (implemented + fixture/unit-tested; not live-verified) (`IMPLEMENTED_AND_TESTED`) | yes | `list_products` | not required | commerce_response | not_live_verified | Read-only Commerce API operation; requires the matching API credentials and site ID. |
| `commerce.management` | read | `inspect_product` | Conditional (implemented + fixture/unit-tested; not live-verified) (`IMPLEMENTED_AND_TESTED`) | yes | `get_product_details` | not required | commerce_response | not_live_verified | Read-only Commerce API operation; requires the matching API credentials and site ID. |
| `commerce.management` | read | `inspect_inventory` | Conditional (implemented + fixture/unit-tested; not live-verified) (`IMPLEMENTED_AND_TESTED`) | yes | `list_inventory` | not required | commerce_response | not_live_verified | Read-only Commerce API operation; requires the matching API credentials and site ID. |
| `commerce.management` | read | `inspect_orders` | Conditional (implemented + fixture/unit-tested; not live-verified) (`IMPLEMENTED_AND_TESTED`) | yes | `list_orders` | not required | commerce_response | not_live_verified | Read-only Commerce API operation; requires the matching API credentials and site ID. |
| `commerce.management` | read | `inspect_discounts` | Conditional (implemented + fixture/unit-tested; not live-verified) (`IMPLEMENTED_AND_TESTED`) | yes | `list_discounts` | not required | commerce_response | not_live_verified | Read-only Commerce API operation; requires the matching API credentials and site ID. |
| `commerce.management` | update | `manage_orders` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Commerce write operations are not supported. |
| `commerce.management` | update | `manage_products` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Commerce write operations are not supported. |
| `commerce.management` | update | `manage_inventory` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Commerce write operations are not supported. |
| `commerce.management` | update | `manage_discounts` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Commerce write operations are not supported. |
| `brand.management` | read | `inspect_design` | Conditional (implemented, unverified) (`IMPLEMENTED_BUT_UNVERIFIED`) | yes | `inspect_color_themes` | not required | design_inspection | not_live_verified | — |
| `seo.management` | read | `inspect_page_seo` | Conditional (implemented + fixture/unit-tested; not live-verified) (`IMPLEMENTED_AND_TESTED`) | yes | `inspect_page_seo` | not required | seo_inspection | not_live_verified | — |
| `navigation.management` | update | `manage_navigation` | Unsupported (`UNSUPPORTED_OR_RESTRICTED`) | no | — | not required | none | not_applicable | Navigation mutations are not connected to a verified workflow operation. |

## MCP tool inventory (82 registered tools)

Connection binding below is what the code does when the production session
wiring supplies a connection adapter. Without an adapter (legacy/direct
registration), bound tools fall back to the legacy shared browser and legacy
result shape.

| Group | Tools | Connection-bound | Approval | Live-verified |
|---|---|---|---|---|
| Connection management (10) | `list_connections`, `create_connection`, `connect_connection`, `validate_connection`, `cancel_connection`, `disconnect_connection`, `reconnect_connection`, `remove_connection`, `select_connection`, `clear_connection_selection` | n/a (manages connections; per-session selection, process-local epochs) | Manual login by the user in the visible browser; no credential handling by the server | No |
| Pages discovery/inspection (11) | `list_websites`, `list_pages`, `get_page_details`, `get_page_url`, `get_navigation_structure`, `list_not_linked_pages`, `list_page_sections`, `inspect_section`, `inspect_mobile_responsive`, `inspect_page_sections`, `create_page_snapshot` | Yes | Never (read-only; snapshot writes local files only) | No |
| Local snapshots (2) | `list_snapshots`, `get_snapshot` | No (local files only; snapshot files do not yet record `connectionId`, so they cannot be filtered by connection) | Never | n/a |
| Design inspection (10) | `inspect_design_settings`, `inspect_site_styles`, `inspect_typography`, `inspect_color_themes`, `inspect_button_styles`, `inspect_section_settings`, `list_content_blocks`, `inspect_content_block`, `get_block_edit_schema`, `list_available_block_types` | Yes | Never (read-only) | No |
| Navigation/SEO/settings inspection (18) | `inspect_settings_category`, `list_main_navigation`, `list_footer_navigation`, `inspect_navigation_item`, `inspect_navigation_links`, `inspect_page_seo`, `get_page_meta_title`, `get_page_meta_description`, `inspect_page_slug`, `inspect_social_sharing_settings`, `inspect_page_indexing_settings`, `inspect_website_settings`, `inspect_domain_settings`, `inspect_site_information`, `inspect_favicon`, `inspect_social_links`, `inspect_language_settings`, `inspect_timezone_settings` | Yes | Never (read-only; sensitive/masked values excluded or redacted) | No |
| Reconnaissance (2) | `inspect_entire_website`, `get_website_map` | Yes (cached website map is connection-scoped) | Never (read-only) | No |
| Understanding/planning (4) | `understand_website`, `select_target`, `generate_edit_plan`, `get_capability_report` | Yes (reads the selected connection's cached map) | Never (planning only) | No |
| Content mutation (2) | `add_text_section`, `execute_design_section` | Yes | Required: trusted MCP elicitation approval bound to connection/site/page and exact payload (for `execute_design_section` also blueprint hash + section + remainder); snapshot created and verified before editor mutation; Save verified by re-inspection; never clicks Publish | No |
| Edit-plan execution (1) | `execute_edit_plan` | Yes | Required (human approval inside the workflow) | No |
| Workflow (8) | `analyze_client_requirements`, `plan_website_workflow`, `approve_workflow_tasks`, `execute_website_workflow`, `cancel_website_workflow`, `get_workflow_status`, `get_workflow_qa_report`, `list_workflow_adapters` | Yes for plan/approve/execute; status/QA/cancel intentionally usable regardless of selection so running work can be inspected/stopped | Required for approve/execute (task-scope authorization bound to site and connection) | No |
| Settings planning (3) | `analyze_settings_change_request`, `preview_settings_changes`, `get_settings_change_plan` | Yes (dry-run only) | Never (cannot apply changes) | No |
| Settings execution status (1) | `get_settings_execution_status` | n/a (read-only report) | n/a — settings mutation execution is **disabled** in code ("Atomic provider execution is not integrated") | n/a |
| Commerce reads (6) | `get_commerce_capabilities`, `list_products`, `get_product_details`, `list_inventory`, `list_orders`, `list_discounts` | **No — legacy/env-configured**: uses `SQUARESPACE_API_KEY` + `SQUARESPACE_SITE_ID` from the process environment, not the selected connection; refused while a non-legacy connection is selected | Never (read-only API) | No |
| Hero planning (2) | `plan_squarespace_hero`, `plan_squarespace_hero_operator` | n/a (planning only, no browser/account access) | Never | n/a |
| Design-build planning + execution (2) | `plan_design_build`, `execute_design_section` | Yes (result carries connectionId and cms) | Never for planning (read-only); required for execution (approval bound to connection/site/page/blueprint hash/section/exact texts/remainder, snapshot-first, Save verified, never Publish) | No |
| Diagnostic (1) | `test_human_approval_prompt` | n/a (host elicitation diagnostic; issues no approval) | n/a | n/a |

`plan_design_build` (design-build Phase 1, 2026-12-31; see
[design-build-plan.md](design-build-plan.md)) is **planning only**: it
validates a Page Blueprint (strict schema, secret rejection), inspects the
target page read-only, and returns an ordered plan with per-item
supported/partial/unsupported assessment, gaps/remainder, supported-share
forecast, and the blueprint hash. It mutates nothing.

`execute_design_section` (design-build Phase 2, 2026-12-31) executes
**one** blueprint section per call: a new bottom section (appended below
existing content, fixed white "Aa Light 1" theme, black text) carrying
the first heading's words and/or the first text block as plain native
Text Blocks, reusing only the grounded `add_text_section` editor
selectors. Approval (elicitation) binds connection + site + page +
blueprint hash + section + exact texts + remainder; a fresh snapshot is
created and verified before any editor mutation (failure aborts); Save
is verified by re-inspecting page sections; Publish is never clicked;
executed/saved/published/verified are reported separately. **Grounding
limit, stated plainly:** no heading-style control and no Button Block
control exists in the editor automation or fixtures, so heading level/
styling is not applied (heading = partial, words placed unstyled) and
the button — like image/gallery/spacer/divider/code, extra blocks, and
non-white themes — is returned as explicit remainder, never faked.
Declined approval, blueprint-hash mismatch, snapshot failure, and
sections with no executable heading/text fail closed. Its assessment
stays honest against this matrix: only plain text placement is
supported; Squarespace ≤5-color / ≤2-font limits are flagged in
planning. Fixture/mock-verified only; live-verified = No.

## Other CMS platforms

| CMS | Support | Notes |
|---|---|---|
| WordPress | Conditional (mock-verified, **not live-verified**) | REST API (wp-json) adapter with Application Password auth from `WORDPRESS_SITE_URL` / `WORDPRESS_USERNAME` / `WORDPRESS_APPLICATION_PASSWORD` environment config, bound to a single connection (a second WordPress connection fails closed). Tools: `wordpress_site_identity`, `wordpress_list_pages`, `wordpress_list_posts`, `wordpress_list_media`, `wordpress_inspect_page`, `wordpress_inspect_post` (read-only, connection-bound); `wordpress_create_draft_page`, `wordpress_create_draft_post`, `wordpress_update_draft` (draft-only, connection-bound approval, re-read verified, never publish); `wordpress_publish_content` (separate `content.publish` approval only). `website.pages`/`website.content` are `PARTIALLY_IMPLEMENTED`; delete is `NOT_IMPLEMENTED`; all other capabilities remain `UNKNOWN_NEEDS_INVESTIGATION`. Verified against a local mock WordPress REST server + conformance suite only — no real WordPress site has been tested. |
| Wix | Conditional (mock-verified, **not live-verified**) | REST adapter (wixapis.com) with API-key auth from `WIX_API_KEY` / `WIX_SITE_ID` / optional `WIX_ACCOUNT_ID` environment config, bound to a single connection. Tools: `wix_site_identity`, `wix_list_collections`, `wix_inspect_collection`, `wix_list_items`, `wix_inspect_item` (read-only, connection-bound); `wix_create_draft_item`, `wix_update_draft_item` (write only into the `<collectionId>__drafts` shadow collection, connection-bound approval, re-read verified, never publish; requires the collection's draft-items plugin). No publish tool, no editor/page/layout editing (no such API). `website.pages`/`website.content` are `PARTIALLY_IMPLEMENTED`; delete is `NOT_IMPLEMENTED`; all other capabilities remain `UNKNOWN_NEEDS_INVESTIGATION`. See [feasibility-wix-webflow.md](feasibility-wix-webflow.md). |
| Webflow | Conditional (mock-verified, **not live-verified**) | Data API v2 adapter with site-token auth from `WEBFLOW_API_TOKEN` / optional `WEBFLOW_SITE_ID` environment config, bound to a single connection; configured site must match the token's site list or fail closed. Tools: `webflow_site_identity`, `webflow_list_pages`, `webflow_inspect_page`, `webflow_list_collections`, `webflow_inspect_collection`, `webflow_list_items`, `webflow_inspect_item` (read-only, connection-bound); `webflow_create_draft_item`, `webflow_update_draft_item` (draft-only, approval, re-read verified); `webflow_publish_item` (separate `content.publish` approval only). No static-page layout editing (not in Data API), no site-wide publish. `website.pages`/`website.content` are `PARTIALLY_IMPLEMENTED`; delete is `NOT_IMPLEMENTED`; all other capabilities remain `UNKNOWN_NEEDS_INVESTIGATION`. See [feasibility-wix-webflow.md](feasibility-wix-webflow.md). |
| Shopify | Conditional (mock-verified, **not live-verified**) | GraphQL Admin API adapter (2025-10) with Admin API access-token auth from `SHOPIFY_STORE_DOMAIN` / `SHOPIFY_ADMIN_API_ACCESS_TOKEN` environment config (optional `SHOPIFY_API_VERSION`), bound to a single connection; store identity verified by myshopifyDomain match. Required scopes: `read_products`/`write_products`, `read_content`/`write_content`, `read_online_store_navigation`. Tools: `shopify_store_identity`, `shopify_list_products`, `shopify_inspect_product`, `shopify_list_collections`, `shopify_inspect_collection`, `shopify_list_pages`, `shopify_inspect_page`, `shopify_list_menus` (read-only, connection-bound); `shopify_create_draft_product`, `shopify_update_draft_product`, `shopify_create_draft_page`, `shopify_update_draft_page` (draft/unpublished only, connection-bound approval, re-read verified, never publish, never price/inventory); `shopify_publish_content` (separate `content.publish` approval only, one product or page). `commerce.management`/`website.pages`/`website.content` are `PARTIALLY_IMPLEMENTED`; delete, price, inventory, checkout, theme-file, order, and discount operations are not implemented; all other capabilities remain `UNKNOWN_NEEDS_INVESTIGATION`. Verified against a mock Shopify GraphQL fetch + conformance suite only — no real Shopify store has been tested. |
| Others | Unsupported | No adapter, no tools. |

## Explicitly unsupported (fail closed, never faked)

- Publishing / going live (no publish tool; workflow `publish_site` is
  `UNSUPPORTED_OR_RESTRICTED`). Save and Publish are separate approval scopes.
- Page update/delete/move as standalone operations; section delete/reorder;
  generic block create/edit/delete/move/style; button/image editing.
- Custom CSS, code injection, custom HTML/JavaScript.
- Settings mutation execution (planning is dry-run; execution disabled).
- Navigation, SEO, domain, billing, permissions, marketing, extensions, and
  integrations mutations (inspection only, where listed above).
- Commerce writes (products, inventory, orders, discounts).
- Account principal verification: `validate_connection` reports an
  authenticated session only (`principalVerification: "unavailable"`).
- Server-side logout/token revocation: disconnect closes the local browser
  context only.

## Discrepancies found (code wins)

1. **README overclaims multi-CMS and completeness.** It called the product a
   "multi-CMS website automation platform" and Squarespace "the first and
   only fully implemented integration". In code, Squarespace is the only
   adapter, it is partially implemented per the registry, and nothing is
   live-verified. README wording corrected alongside this matrix.
2. ~~**Registry names non-existent tools.**~~ **Fixed in Milestone 6.**
   The registry previously listed `create_page`, `add_text_block`, and
   `edit_text_block` in `toolNames` although no MCP tool is registered
   under those names. Bindings now separate `toolNames` (registered MCP
   tools only) from `workflowActionNames`, and each workflow operation
   carries `invocationKind` (`mcp_tool` / `workflow_action` / `none`).
   The adapter conformance suite checks this against the actually
   registered tool list.
3. **README `add_text_section` scope is stale.** README said the workflow
   "is restricted to the Kausar Mia site and Home page"; the current code
   has no such restriction — it targets any page on the selected
   connection, guarded by snapshot + connection-bound approval. The
   README's historical UI observations (e.g. observed DOM markers on a
   specific page) are past observations, not live verification of the
   current code.
4. **Blueprint §18.3 is outdated in the project's favor.** It said editing
   tools were not bound to the selected connection; Milestones 3–4 bound
   inspection, mutation, approval, workflow, and verification to connection
   identity. Its other limitations (no live verification, no principal
   verification, no other CMS adapter, not production-proven) still hold.
5. **Commerce reads are not connection-bound**, despite sitting next to
   bound tools: they use env-configured API credentials for one site. This
   is labeled in tool descriptions and guarded, but it means "selected
   connection" does not govern commerce data.
6. **Snapshot files carry no `connectionId`** (only the tool result does),
   so local snapshots cannot be attributed to a connection after the fact.

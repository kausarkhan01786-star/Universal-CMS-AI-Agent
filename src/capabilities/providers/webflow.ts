import type {
  CapabilityOperationBinding,
  CapabilityWorkflowOperation,
  CmsCapabilityBinding,
} from "../capability-types.js";

/**
 * Webflow capability declaration (first version).
 *
 * Truth rules: only operations with a real registered MCP tool are
 * declared implemented; every toolName below is callable exactly as
 * written. Everything is mock-verified against a fake Webflow Data API
 * v2 fetch — nothing here is live-verified against a real Webflow site.
 * Static pages are read-only metadata through the Data API (layout and
 * content blocks are not editable there); CMS collections/items carry
 * the content operations. Draft creation/update never publishes;
 * publishing one item is a separate, explicitly approved operation.
 */

const LIMITATIONS = [
  "Mock-verified only; not live-verified against a real Webflow site.",
  "Requires WEBFLOW_API_TOKEN in the server environment (Data API v2 site token); WEBFLOW_SITE_ID is optional and, when set, must be a site the token can reach.",
  "Without WEBFLOW_SITE_ID the token must reach exactly one site; zero or multiple sites fail closed instead of guessing.",
  "Environment credentials bind to a single connection; a second Webflow connection fails closed instead of silently sharing the site/token.",
  "A site token has no user principal, so connection validation proves site reachability only (principal verification unavailable).",
] as const;

function workflowOperation(
  input: Pick<CapabilityWorkflowOperation, "status" | "targetType" | "toolName"> &
    Partial<CapabilityWorkflowOperation>,
): CapabilityWorkflowOperation {
  return {
    status: input.status,
    executable: input.executable ?? true,
    targetType: input.targetType,
    requiredInputs: input.requiredInputs ?? [],
    toolName: input.toolName,
    invocationKind: "mcp_tool",
    readOnly: input.readOnly ?? false,
    approvalRequired: input.approvalRequired ?? false,
    approvalScopes: input.approvalScopes ?? [],
    requiredPermissions: input.requiredPermissions ?? [
      "Webflow Data API site token",
    ],
    retrySafe: input.retrySafe ?? false,
    verificationStrategy: input.verificationStrategy ?? "page_inspection",
    recoveryStrategy: input.recoveryStrategy ?? "manual_recovery",
    liveVerification: "not_live_verified",
    configurationRequirements: input.configurationRequirements ?? [
      "webflow_api_token",
    ],
    limitations: input.limitations ?? [...LIMITATIONS],
  };
}

function readBinding(
  toolNames: readonly string[],
  workflowOperations: readonly CapabilityWorkflowOperation[],
): CapabilityOperationBinding {
  return {
    status: "IMPLEMENTED_AND_TESTED",
    toolNames,
    workflowActionNames: [],
    mechanism: "official_api",
    permissions: ["Webflow Data API site token with read scopes"],
    humanApproval: "never",
    verificationRequirements: [
      "verify connection identity and inspect returned data",
    ],
    recoveryStrategy: "none",
    limitations: [...LIMITATIONS],
    workflowOperations,
  };
}

function mutationBinding(
  toolNames: readonly string[],
  approvalScopes: readonly string[],
  workflowOperations: readonly CapabilityWorkflowOperation[],
): CapabilityOperationBinding {
  void approvalScopes;
  return {
    status: "IMPLEMENTED_AND_TESTED",
    toolNames,
    workflowActionNames: [],
    mechanism: "official_api",
    permissions: ["Webflow Data API site token with CMS write scope"],
    humanApproval: "required",
    verificationRequirements: [
      "re-read the saved CMS item through the Data API and compare draft state and field data",
    ],
    recoveryStrategy: "manual_recovery",
    limitations: [
      ...LIMITATIONS,
      "Human approval is bound to the exact connection and epoch; publishing requires its own separate approval.",
      "Field data must match the collection schema; inspect the collection first.",
    ],
    workflowOperations,
  };
}

const notImplemented: CapabilityOperationBinding = {
  status: "NOT_IMPLEMENTED",
  toolNames: [],
  workflowActionNames: [],
  mechanism: "unknown",
  permissions: [],
  humanApproval: "unavailable",
  verificationRequirements: [],
  recoveryStrategy: "none",
  limitations: ["Not implemented in the first Webflow adapter version."],
};

const evidence = [
  {
    kind: "test" as const,
    source: "src/adapters/webflow/webflow.adapter.test.ts",
    note: "Mock Webflow Data API v2 fetch tests: lifecycle, site resolution ambiguity/mismatch, page/collection/item discovery, draft create/update, publish refusal/approval, cross-connection isolation, credential redaction, conformance suite. Not live-verified.",
  },
];

export const webflowCapabilityBindings: readonly CmsCapabilityBinding[] = [
  {
    cms: "webflow",
    capabilityId: "website.pages",
    status: "PARTIALLY_IMPLEMENTED",
    operations: {
      read: readBinding(
        ["webflow_site_identity", "webflow_list_pages", "webflow_inspect_page"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "website",
            toolName: "webflow_site_identity",
            readOnly: true,
            retrySafe: true,
            verificationStrategy: "website_identity",
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "webflow_list_pages",
            readOnly: true,
            retrySafe: true,
            limitations: [
              ...LIMITATIONS,
              "Page metadata/SEO only; static page layout and content blocks are not editable through the Data API.",
            ],
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "webflow_inspect_page",
            readOnly: true,
            retrySafe: true,
            requiredInputs: ["page_id"],
            limitations: [
              ...LIMITATIONS,
              "Refused when the page belongs to a different site than the resolved connection site.",
            ],
          }),
        ],
      ),
      create: notImplemented,
      update: notImplemented,
      delete: notImplemented,
    },
    evidence,
  },
  {
    cms: "webflow",
    capabilityId: "website.content",
    status: "PARTIALLY_IMPLEMENTED",
    operations: {
      read: readBinding(
        [
          "webflow_list_collections",
          "webflow_inspect_collection",
          "webflow_list_items",
          "webflow_inspect_item",
        ],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "site",
            toolName: "webflow_list_collections",
            readOnly: true,
            retrySafe: true,
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "site",
            toolName: "webflow_inspect_collection",
            readOnly: true,
            retrySafe: true,
            requiredInputs: ["collection_id"],
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "webflow_list_items",
            readOnly: true,
            retrySafe: true,
            requiredInputs: ["collection_id"],
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "webflow_inspect_item",
            readOnly: true,
            retrySafe: true,
            requiredInputs: ["collection_id", "item_id"],
          }),
        ],
      ),
      create: mutationBinding(
        ["webflow_create_draft_item"],
        ["content.block.create"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "webflow_create_draft_item",
            approvalRequired: true,
            approvalScopes: ["content.block.create"],
            requiredInputs: ["collection_id", "field_data"],
            verificationStrategy: "content_saved_and_reinspected",
            limitations: [
              ...LIMITATIONS,
              "Always creates a staged draft item (isDraft true, not archived); never publishes.",
            ],
          }),
        ],
      ),
      update: mutationBinding(
        ["webflow_update_draft_item", "webflow_publish_item"],
        ["content.block.edit", "content.publish"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "webflow_update_draft_item",
            approvalRequired: true,
            approvalScopes: ["content.block.edit"],
            requiredInputs: ["collection_id", "item_id", "field_data"],
            verificationStrategy: "content_saved_and_reinspected",
            limitations: [
              ...LIMITATIONS,
              "Draft or never-published items only; refuses already-published items and never publishes.",
            ],
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "webflow_publish_item",
            approvalRequired: true,
            approvalScopes: ["content.publish"],
            requiredInputs: ["collection_id", "item_id"],
            verificationStrategy: "content_saved_and_reinspected",
            limitations: [
              ...LIMITATIONS,
              "Separate publish approval for exactly one item; refused without it. Site-wide publish is not implemented.",
            ],
          }),
        ],
      ),
      delete: notImplemented,
    },
    evidence,
  },
];

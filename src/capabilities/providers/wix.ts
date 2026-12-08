import type {
  CapabilityOperationBinding,
  CapabilityWorkflowOperation,
  CmsCapabilityBinding,
} from "../capability-types.js";

/**
 * Wix capability declaration (first version).
 *
 * Truth rules: only operations with a real registered MCP tool are
 * declared implemented; every toolName below is callable exactly as
 * written. Everything is mock-verified against a fake Wix REST fetch —
 * nothing here is live-verified against a real Wix site.
 *
 * Scope honesty: this adapter covers Wix CMS data collections/items
 * only. `website.pages` read means site identity plus collection
 * discovery/inspection; Wix site pages and design are not read or
 * edited, and collections are not pages. Draft create/update write only
 * to the `{collectionId}__drafts` shadow collection (the collection
 * must have the draft-items plugin enabled) and never publish.
 * Publishing a draft is not implemented in this version.
 */

const LIMITATIONS = [
  "Mock-verified only; not live-verified against a real Wix site.",
  "Requires WIX_API_KEY and WIX_SITE_ID in the server environment (API-key auth); WIX_ACCOUNT_ID is optional and enables account-level identity verification.",
  "Environment credentials bind to a single connection; a second Wix connection fails closed instead of silently sharing the site.",
  "Wix CMS data collections/items only; Wix site pages and design are not read or edited.",
] as const;

const DRAFT_LIMITATIONS = [
  ...LIMITATIONS,
  "Writes only to the {collectionId}__drafts shadow collection; the collection must have the draft-items plugin enabled. Never publishes; publishing a draft is not implemented in this version.",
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
    requiredPermissions: input.requiredPermissions ?? ["authenticated Wix API key access"],
    retrySafe: input.retrySafe ?? false,
    verificationStrategy: input.verificationStrategy ?? "page_inspection",
    recoveryStrategy: input.recoveryStrategy ?? "manual_recovery",
    liveVerification: "not_live_verified",
    configurationRequirements: input.configurationRequirements ?? [
      "wix_api_key",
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
    permissions: ["authenticated Wix API key access"],
    humanApproval: "never",
    verificationRequirements: ["verify connection identity and inspect returned data"],
    recoveryStrategy: "none",
    limitations: [...LIMITATIONS],
    workflowOperations,
  };
}

function mutationBinding(
  toolNames: readonly string[],
  workflowOperations: readonly CapabilityWorkflowOperation[],
): CapabilityOperationBinding {
  return {
    status: "IMPLEMENTED_AND_TESTED",
    toolNames,
    workflowActionNames: [],
    mechanism: "official_api",
    permissions: ["Wix API key with data-items write permission for the site"],
    humanApproval: "required",
    verificationRequirements: [
      "re-read the saved draft item from the __drafts shadow collection and compare field values",
    ],
    recoveryStrategy: "manual_recovery",
    limitations: [
      ...DRAFT_LIMITATIONS,
      "Human approval is bound to the exact connection and epoch.",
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
  limitations: ["Not implemented in the first Wix adapter version."],
};

const evidence = [
  {
    kind: "test" as const,
    source: "src/adapters/wix/wix.adapter.test.ts",
    note: "Mock Wix REST fetch tests: auth headers, identity verification, collection/item discovery, draft insert/update into __drafts only, cross-connection isolation, credential redaction, conformance suite. Not live-verified.",
  },
];

export const wixCapabilityBindings: readonly CmsCapabilityBinding[] = [
  {
    cms: "wix",
    capabilityId: "website.pages",
    status: "PARTIALLY_IMPLEMENTED",
    operations: {
      read: readBinding(
        ["wix_site_identity", "wix_list_collections", "wix_inspect_collection"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "website",
            toolName: "wix_site_identity",
            readOnly: true,
            retrySafe: true,
            verificationStrategy: "website_identity",
            limitations: [
              ...LIMITATIONS,
              "Name/URL and principal verification require WIX_ACCOUNT_ID; without it only the configured site ID is reported after a site-level auth check.",
            ],
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "site",
            toolName: "wix_list_collections",
            readOnly: true,
            retrySafe: true,
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "site",
            toolName: "wix_inspect_collection",
            readOnly: true,
            retrySafe: true,
            requiredInputs: ["collection_id"],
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
    cms: "wix",
    capabilityId: "website.content",
    status: "PARTIALLY_IMPLEMENTED",
    operations: {
      read: readBinding(
        ["wix_list_items", "wix_inspect_item"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "block",
            toolName: "wix_list_items",
            readOnly: true,
            retrySafe: true,
            requiredInputs: ["collection_id"],
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "block",
            toolName: "wix_inspect_item",
            readOnly: true,
            retrySafe: true,
            requiredInputs: ["collection_id", "item_id"],
          }),
        ],
      ),
      create: mutationBinding(
        ["wix_create_draft_item"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "block",
            toolName: "wix_create_draft_item",
            approvalRequired: true,
            approvalScopes: ["content.block.create"],
            requiredInputs: ["collection_id", "data"],
            verificationStrategy: "content_saved_and_reinspected",
            limitations: [...DRAFT_LIMITATIONS],
          }),
        ],
      ),
      update: mutationBinding(
        ["wix_update_draft_item"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "block",
            toolName: "wix_update_draft_item",
            approvalRequired: true,
            approvalScopes: ["content.block.edit"],
            requiredInputs: ["collection_id", "item_id", "data"],
            verificationStrategy: "content_saved_and_reinspected",
            limitations: [...DRAFT_LIMITATIONS],
          }),
        ],
      ),
      delete: notImplemented,
    },
    evidence,
  },
];

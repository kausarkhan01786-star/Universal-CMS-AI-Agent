import type {
  CapabilityOperationBinding,
  CapabilityWorkflowOperation,
  CmsCapabilityBinding,
} from "../capability-types.js";

/**
 * Shopify capability declaration (first version).
 *
 * Truth rules: only operations with a real registered MCP tool are
 * declared implemented; every toolName below is callable exactly as
 * written. Everything is mock-verified against a fake Shopify GraphQL
 * Admin API fetch — nothing here is live-verified against a real store.
 * Products/pages are draft-first; publishing is a separate, explicitly
 * approved operation. Price, inventory, checkout, theme-file, order,
 * and delete operations are not implemented and are never faked.
 */

const LIMITATIONS = [
  "Mock-verified only; not live-verified against a real Shopify store.",
  "Requires SHOPIFY_STORE_DOMAIN (permanent myshopify.com domain) and SHOPIFY_ADMIN_API_ACCESS_TOKEN in the server environment; SHOPIFY_API_VERSION is optional (default 2025-10).",
  "Required Admin API scopes: read_products/write_products, read_content/write_content, read_online_store_navigation (menus read-only). No inventory, order, customer, checkout, or theme scopes are requested or used.",
  "Environment credentials bind to a single connection; a second Shopify connection fails closed instead of silently sharing the store/token.",
  "An Admin API token has no user principal, so connection validation proves store identity (myshopifyDomain match) only (principal verification unavailable).",
  "Price, inventory, variant, checkout, theme-file, order, discount, and delete operations are not implemented in this version.",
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
      "Shopify Admin API access token",
    ],
    retrySafe: input.retrySafe ?? false,
    verificationStrategy: input.verificationStrategy ?? "page_inspection",
    recoveryStrategy: input.recoveryStrategy ?? "manual_recovery",
    liveVerification: "not_live_verified",
    configurationRequirements: input.configurationRequirements ?? [
      "shopify_store_domain",
      "shopify_admin_api_access_token",
    ],
    limitations: input.limitations ?? [...LIMITATIONS],
  };
}

function readBinding(
  toolNames: readonly string[],
  permissions: readonly string[],
  workflowOperations: readonly CapabilityWorkflowOperation[],
): CapabilityOperationBinding {
  return {
    status: "IMPLEMENTED_AND_TESTED",
    toolNames,
    workflowActionNames: [],
    mechanism: "official_api",
    permissions,
    humanApproval: "never",
    verificationRequirements: [
      "verify store identity and inspect returned data",
    ],
    recoveryStrategy: "none",
    limitations: [...LIMITATIONS],
    workflowOperations,
  };
}

function mutationBinding(
  toolNames: readonly string[],
  permissions: readonly string[],
  workflowOperations: readonly CapabilityWorkflowOperation[],
): CapabilityOperationBinding {
  return {
    status: "IMPLEMENTED_AND_TESTED",
    toolNames,
    workflowActionNames: [],
    mechanism: "official_api",
    permissions,
    humanApproval: "required",
    verificationRequirements: [
      "re-read the saved product/page through the Admin API and compare draft/published state",
    ],
    recoveryStrategy: "manual_recovery",
    limitations: [
      ...LIMITATIONS,
      "Human approval is bound to the exact connection and epoch; publishing requires its own separate approval.",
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
  limitations: ["Not implemented in the first Shopify adapter version."],
};

const evidence = [
  {
    kind: "test" as const,
    source: "src/adapters/shopify/shopify.adapter.test.ts",
    note: "Mock Shopify GraphQL Admin API fetch tests: lifecycle/store identity, product/collection/page/menu discovery, draft product/page create/update, publish refusal/approval, cross-connection isolation, credential redaction, conformance suite. Not live-verified.",
  },
];

export const shopifyCapabilityBindings: readonly CmsCapabilityBinding[] = [
  {
    cms: "shopify",
    capabilityId: "commerce.management",
    status: "PARTIALLY_IMPLEMENTED",
    operations: {
      read: readBinding(
        [
          "shopify_store_identity",
          "shopify_list_products",
          "shopify_inspect_product",
          "shopify_list_collections",
          "shopify_inspect_collection",
        ],
        ["read_products"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "website",
            toolName: "shopify_store_identity",
            readOnly: true,
            retrySafe: true,
            verificationStrategy: "website_identity",
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "product",
            toolName: "shopify_list_products",
            readOnly: true,
            retrySafe: true,
            verificationStrategy: "commerce_response",
            limitations: [
              ...LIMITATIONS,
              "Prices and inventory are not read or changed by this adapter.",
            ],
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "product",
            toolName: "shopify_inspect_product",
            readOnly: true,
            retrySafe: true,
            requiredInputs: ["product_id"],
            verificationStrategy: "commerce_response",
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "site",
            toolName: "shopify_list_collections",
            readOnly: true,
            retrySafe: true,
            verificationStrategy: "commerce_response",
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "site",
            toolName: "shopify_inspect_collection",
            readOnly: true,
            retrySafe: true,
            requiredInputs: ["collection_id"],
            verificationStrategy: "commerce_response",
          }),
        ],
      ),
      create: mutationBinding(
        ["shopify_create_draft_product"],
        ["write_products"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "product",
            toolName: "shopify_create_draft_product",
            approvalRequired: true,
            approvalScopes: ["content.block.create"],
            requiredInputs: ["title"],
            verificationStrategy: "content_saved_and_reinspected",
            limitations: [
              ...LIMITATIONS,
              "Always creates a DRAFT product; never activates/publishes and never sets price or inventory.",
            ],
          }),
        ],
      ),
      update: mutationBinding(
        ["shopify_update_draft_product", "shopify_publish_content"],
        ["write_products"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "product",
            toolName: "shopify_update_draft_product",
            approvalRequired: true,
            approvalScopes: ["content.block.edit"],
            requiredInputs: ["product_id"],
            verificationStrategy: "content_saved_and_reinspected",
            limitations: [
              ...LIMITATIONS,
              "DRAFT products only (title/description/vendor/type/tags); refuses ACTIVE/ARCHIVED and never changes price or inventory.",
            ],
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "product",
            toolName: "shopify_publish_content",
            approvalRequired: true,
            approvalScopes: ["content.publish"],
            requiredInputs: ["kind", "content_id"],
            verificationStrategy: "content_saved_and_reinspected",
            limitations: [
              ...LIMITATIONS,
              "Separate publish approval for exactly one product or page; refused without it.",
            ],
          }),
        ],
      ),
      delete: notImplemented,
    },
    evidence,
  },
  {
    cms: "shopify",
    capabilityId: "website.pages",
    status: "PARTIALLY_IMPLEMENTED",
    operations: {
      read: readBinding(
        ["shopify_list_pages", "shopify_inspect_page", "shopify_list_menus"],
        ["read_content", "read_online_store_navigation"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "shopify_list_pages",
            readOnly: true,
            retrySafe: true,
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "shopify_inspect_page",
            readOnly: true,
            retrySafe: true,
            requiredInputs: ["page_id"],
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "site",
            toolName: "shopify_list_menus",
            readOnly: true,
            retrySafe: true,
            requiredPermissions: ["read_online_store_navigation"],
            limitations: [
              ...LIMITATIONS,
              "Menus are read-only; menu editing is not implemented.",
            ],
          }),
        ],
      ),
      create: mutationBinding(
        ["shopify_create_draft_page"],
        ["write_content"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "shopify_create_draft_page",
            approvalRequired: true,
            approvalScopes: ["page.create"],
            requiredInputs: ["title"],
            verificationStrategy: "page_created_and_reinspected",
            limitations: [
              ...LIMITATIONS,
              "Always creates an unpublished page (isPublished false); never publishes.",
            ],
          }),
        ],
      ),
      update: mutationBinding(
        ["shopify_update_draft_page", "shopify_publish_content"],
        ["write_content"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "shopify_update_draft_page",
            approvalRequired: true,
            approvalScopes: ["page.update"],
            requiredInputs: ["page_id"],
            verificationStrategy: "content_saved_and_reinspected",
            limitations: [
              ...LIMITATIONS,
              "Unpublished pages only; refuses already-published pages and never publishes.",
            ],
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "shopify_publish_content",
            approvalRequired: true,
            approvalScopes: ["content.publish"],
            requiredInputs: ["kind", "content_id"],
            verificationStrategy: "content_saved_and_reinspected",
            limitations: [
              ...LIMITATIONS,
              "Separate publish approval for exactly one product or page; refused without it.",
            ],
          }),
        ],
      ),
      delete: notImplemented,
    },
    evidence,
  },
  {
    cms: "shopify",
    capabilityId: "website.content",
    status: "PARTIALLY_IMPLEMENTED",
    operations: {
      read: readBinding(
        ["shopify_inspect_page"],
        ["read_content"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "shopify_inspect_page",
            readOnly: true,
            retrySafe: true,
            requiredInputs: ["page_id"],
            limitations: [
              ...LIMITATIONS,
              "Page body is read as stored HTML; theme sections/blocks are not inspected or edited.",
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
];

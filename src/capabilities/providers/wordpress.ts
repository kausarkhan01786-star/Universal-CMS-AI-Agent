import type {
  CapabilityOperationBinding,
  CapabilityWorkflowOperation,
  CmsCapabilityBinding,
} from "../capability-types.js";

/**
 * WordPress capability declaration (Milestone 7, first version).
 *
 * Truth rules: only operations with a real registered MCP tool are
 * declared implemented; every toolName below is callable exactly as
 * written. Everything is mock-verified against a local WordPress REST
 * fixture — nothing here is live-verified against a real WordPress site.
 * Publishing is a separate, explicitly approved operation; draft
 * creation/update never publishes.
 */

const LIMITATIONS = [
  "Mock-verified only; not live-verified against a real WordPress site.",
  "Requires WORDPRESS_SITE_URL, WORDPRESS_USERNAME, and WORDPRESS_APPLICATION_PASSWORD in the server environment (Application Password auth).",
  "Environment credentials bind to a single connection; a second WordPress connection fails closed instead of silently sharing the site.",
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
    requiredPermissions: input.requiredPermissions ?? ["authenticated WordPress REST access"],
    retrySafe: input.retrySafe ?? false,
    verificationStrategy: input.verificationStrategy ?? "page_inspection",
    recoveryStrategy: input.recoveryStrategy ?? "manual_recovery",
    liveVerification: "not_live_verified",
    configurationRequirements: input.configurationRequirements ?? [
      "wordpress_application_password",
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
    permissions: ["authenticated WordPress REST access"],
    humanApproval: "never",
    verificationRequirements: ["verify connection identity and inspect returned data"],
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
  return {
    status: "IMPLEMENTED_AND_TESTED",
    toolNames,
    workflowActionNames: [],
    mechanism: "official_api",
    permissions: ["WordPress user with edit_posts/edit_pages capability"],
    humanApproval: "required",
    verificationRequirements: [
      "re-read the saved content through the REST API and compare title/content/status",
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
  limitations: ["Not implemented in the first WordPress adapter version."],
};

const evidence = [
  {
    kind: "test" as const,
    source: "src/adapters/wordpress/wordpress.adapter.test.ts",
    note: "Mock WordPress REST server tests: auth, discovery, inspection, draft create/update, publish refusal/approval, cross-connection isolation, credential redaction, conformance suite. Not live-verified.",
  },
];

export const wordpressCapabilityBindings: readonly CmsCapabilityBinding[] = [
  {
    cms: "wordpress",
    capabilityId: "website.pages",
    status: "PARTIALLY_IMPLEMENTED",
    operations: {
      read: readBinding(
        ["wordpress_site_identity", "wordpress_list_pages", "wordpress_inspect_page"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "website",
            toolName: "wordpress_site_identity",
            readOnly: true,
            retrySafe: true,
            verificationStrategy: "website_identity",
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "wordpress_list_pages",
            readOnly: true,
            retrySafe: true,
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "wordpress_inspect_page",
            readOnly: true,
            retrySafe: true,
            requiredInputs: ["page_id"],
          }),
        ],
      ),
      create: mutationBinding(
        ["wordpress_create_draft_page"],
        ["page.create"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "wordpress_create_draft_page",
            approvalRequired: true,
            approvalScopes: ["page.create"],
            requiredInputs: ["title"],
            verificationStrategy: "page_created_and_reinspected",
            limitations: [
              ...LIMITATIONS,
              "Always creates a draft; never publishes.",
            ],
          }),
        ],
      ),
      update: mutationBinding(
        ["wordpress_update_draft", "wordpress_publish_content"],
        ["page.update", "content.publish"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "wordpress_update_draft",
            approvalRequired: true,
            approvalScopes: ["page.update"],
            requiredInputs: ["content_type", "content_id"],
            verificationStrategy: "content_saved_and_reinspected",
            limitations: [
              ...LIMITATIONS,
              "Drafts only; refuses non-draft content and never changes status.",
            ],
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "wordpress_publish_content",
            approvalRequired: true,
            approvalScopes: ["content.publish"],
            requiredInputs: ["content_type", "content_id"],
            verificationStrategy: "content_saved_and_reinspected",
            limitations: [
              ...LIMITATIONS,
              "Separate publish approval; refused without it.",
            ],
          }),
        ],
      ),
      delete: notImplemented,
    },
    evidence,
  },
  {
    cms: "wordpress",
    capabilityId: "website.content",
    status: "PARTIALLY_IMPLEMENTED",
    operations: {
      read: readBinding(
        ["wordpress_list_posts", "wordpress_inspect_post", "wordpress_list_media"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "wordpress_list_posts",
            readOnly: true,
            retrySafe: true,
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "wordpress_inspect_post",
            readOnly: true,
            retrySafe: true,
            requiredInputs: ["post_id"],
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "site",
            toolName: "wordpress_list_media",
            readOnly: true,
            retrySafe: true,
          }),
        ],
      ),
      create: mutationBinding(
        ["wordpress_create_draft_post"],
        ["content.block.create"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "wordpress_create_draft_post",
            approvalRequired: true,
            approvalScopes: ["content.block.create"],
            requiredInputs: ["title"],
            verificationStrategy: "content_saved_and_reinspected",
            limitations: [
              ...LIMITATIONS,
              "Always creates a draft; never publishes.",
            ],
          }),
        ],
      ),
      update: mutationBinding(
        ["wordpress_update_draft", "wordpress_publish_content"],
        ["content.block.edit", "content.publish"],
        [
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "wordpress_update_draft",
            approvalRequired: true,
            approvalScopes: ["content.block.edit"],
            requiredInputs: ["content_type", "content_id"],
            verificationStrategy: "content_saved_and_reinspected",
          }),
          workflowOperation({
            status: "IMPLEMENTED_AND_TESTED",
            targetType: "page",
            toolName: "wordpress_publish_content",
            approvalRequired: true,
            approvalScopes: ["content.publish"],
            requiredInputs: ["content_type", "content_id"],
            verificationStrategy: "content_saved_and_reinspected",
          }),
        ],
      ),
      delete: notImplemented,
    },
    evidence,
  },
];

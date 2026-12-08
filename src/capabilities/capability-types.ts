export const CMS_IDS = ["squarespace", "wordpress", "wix", "webflow", "shopify"] as const;
export type CmsId = typeof CMS_IDS[number];

export const CAPABILITY_STATUSES = [
  "IMPLEMENTED_AND_TESTED",
  "IMPLEMENTED_BUT_UNVERIFIED",
  "PARTIALLY_IMPLEMENTED",
  "NOT_IMPLEMENTED",
  "UNSUPPORTED_OR_RESTRICTED",
  "UNKNOWN_NEEDS_INVESTIGATION",
  "REQUIRES_CONFIGURATION",
] as const;
export type CapabilityStatus = typeof CAPABILITY_STATUSES[number];

export const CAPABILITY_OPERATIONS = ["read", "create", "update", "delete"] as const;
export type CapabilityOperation = typeof CAPABILITY_OPERATIONS[number];

export type ExecutionMechanism =
  | "official_api"
  | "browser_ui"
  | "hybrid"
  | "custom_code"
  | "manual"
  | "unknown";

export type HumanApprovalRequirement =
  | "never"
  | "required"
  | "policy_based"
  | "unavailable";

export type RecoveryStrategy =
  | "none"
  | "snapshot_restore"
  | "provider_rollback"
  | "manual_recovery";

export type OperationTargetType =
  | "website"
  | "home_page"
  | "page"
  | "section"
  | "block"
  | "button_block"
  | "image_block"
  | "site"
  | "native_text_block"
  | "product"
  | "inventory"
  | "order"
  | "discount";

export type OperationVerificationStrategy =
  | "none"
  | "website_identity"
  | "page_inspection"
  | "section_inspection"
  | "responsive_inspection"
  | "seo_inspection"
  | "design_inspection"
  | "snapshot_created"
  | "commerce_response"
  | "content_saved_and_reinspected"
  | "page_created_and_reinspected";

/**
 * How an operation can actually be invoked. `mcp_tool` means a registered MCP
 * tool exists under that exact name and can be called directly.
 * `workflow_action` means the name is only an action inside a workflow /
 * edit-plan execution (e.g. `execute_website_workflow`) and must never be
 * presented as a callable tool. `none` means there is no invocation surface.
 */
export type CapabilityInvocationKind = "mcp_tool" | "workflow_action" | "none";

export interface CapabilityWorkflowOperation {
  readonly workflowAction?: string;
  readonly editPlanAction?: string;
  readonly status: CapabilityStatus;
  readonly executable: boolean;
  readonly targetType: OperationTargetType;
  readonly requiredInputs: readonly string[];
  /** Invocation name; interpret it only together with `invocationKind`. */
  readonly toolName: string | null;
  readonly invocationKind: CapabilityInvocationKind;
  readonly readOnly: boolean;
  readonly approvalRequired: boolean;
  readonly approvalScopes: readonly string[];
  readonly requiredPermissions: readonly string[];
  readonly retrySafe: boolean;
  readonly verificationStrategy: OperationVerificationStrategy;
  readonly recoveryStrategy: RecoveryStrategy;
  readonly liveVerification: "verified" | "not_live_verified" | "not_applicable";
  readonly configurationRequirements: readonly string[];
  readonly limitations: readonly string[];
}

export type CapabilityPermissionRequirement =
  | { readonly kind: "required"; readonly permissions: readonly string[] }
  | { readonly kind: "permissionless" }
  | { readonly kind: "unknown" };

export interface CapabilityDefinition {
  readonly id: string;
  readonly category: string;
  readonly description: string;
  readonly operations: readonly CapabilityOperation[];
}

export interface CapabilityOperationBinding {
  readonly status: CapabilityStatus;
  /** Registered MCP tool names only — every name here must be callable. */
  readonly toolNames: readonly string[];
  /**
   * Workflow / edit-plan action names for this operation. These are NOT MCP
   * tools and must never be listed in `toolNames`.
   */
  readonly workflowActionNames: readonly string[];
  readonly mechanism: ExecutionMechanism;
  readonly permissions: readonly string[];
  readonly permissionRequirement?: CapabilityPermissionRequirement;
  readonly humanApproval: HumanApprovalRequirement;
  readonly verificationRequirements: readonly string[];
  readonly recoveryStrategy: RecoveryStrategy;
  readonly limitations: readonly string[];
  readonly workflowOperations?: readonly CapabilityWorkflowOperation[];
}

export interface CapabilityEvidence {
  readonly kind: "implementation" | "test" | "audit" | "documentation";
  readonly source: string;
  readonly note: string;
}

export interface CmsCapabilityBinding {
  readonly cms: CmsId;
  readonly capabilityId: string;
  readonly status: CapabilityStatus;
  readonly operations: Readonly<Partial<Record<
    CapabilityOperation,
    CapabilityOperationBinding
  >>>;
  readonly evidence: readonly CapabilityEvidence[];
}

export interface RegisteredCapability {
  readonly cms: CmsId;
  readonly id: string;
  readonly category: string;
  readonly description: string;
  readonly status: CapabilityStatus;
  readonly operations: Readonly<Partial<Record<
    CapabilityOperation,
    CapabilityOperationBinding
  >>>;
  readonly evidence: readonly CapabilityEvidence[];
}

export interface RegisteredWorkflowOperation extends CapabilityWorkflowOperation {
  readonly cms: CmsId;
  readonly capabilityId: string;
  readonly capabilityOperation: CapabilityOperation;
  readonly mechanism: ExecutionMechanism;
}

export interface OperationEligibilityContext {
  readonly grantedPermissions?: readonly string[];
  readonly humanApprovalGranted?: boolean;
  readonly policyAuthorized?: boolean;
  readonly verificationCompleted?: boolean;
  readonly workflowAction?: string;
  readonly configuredRequirements?: readonly string[];
}

export interface OperationEligibility {
  readonly eligible: boolean;
  readonly reason: string | null;
}

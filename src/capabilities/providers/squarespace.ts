import type {
  CapabilityOperation,
  CapabilityOperationBinding,
  CapabilityStatus,
  CmsCapabilityBinding,
  CapabilityWorkflowOperation,
  OperationTargetType,
} from "../capability-types.js";

type WorkflowOperationInput =
  Pick<CapabilityWorkflowOperation, "status" | "targetType"> &
  Partial<Omit<CapabilityWorkflowOperation, "status" | "targetType">>;

/** Action names with no registered MCP tool; workflow/edit-plan only. */
const WORKFLOW_ONLY_ACTIONS = new Set(["create_page", "add_text_block", "edit_text_block"]);

function workflowOperation(input: WorkflowOperationInput): CapabilityWorkflowOperation {
  const toolName = input.toolName ?? null;
  return {
    ...(input.workflowAction ? { workflowAction: input.workflowAction } : {}),
    ...(input.editPlanAction ? { editPlanAction: input.editPlanAction } : {}),
    status: input.status,
    executable: input.executable ?? false,
    targetType: input.targetType,
    requiredInputs: input.requiredInputs ?? [],
    toolName,
    invocationKind: input.invocationKind ??
      (toolName === null
        ? "none"
        : WORKFLOW_ONLY_ACTIONS.has(toolName)
          ? "workflow_action"
          : "mcp_tool"),
    readOnly: input.readOnly ?? false,
    approvalRequired: input.approvalRequired ?? false,
    approvalScopes: input.approvalScopes ?? [],
    requiredPermissions: input.requiredPermissions ?? input.approvalScopes ?? [],
    retrySafe: input.retrySafe ?? false,
    verificationStrategy: input.verificationStrategy ?? "none",
    recoveryStrategy: input.recoveryStrategy ?? "none",
    liveVerification: input.liveVerification ?? "not_applicable",
    configurationRequirements: input.configurationRequirements ?? [],
    limitations: input.limitations ?? [],
  };
}

function unsupportedWorkflowAction(
  workflowAction: string,
  targetType: OperationTargetType,
  limitation: string,
): CapabilityWorkflowOperation {
  return workflowOperation({
    workflowAction,
    status: "UNSUPPORTED_OR_RESTRICTED",
    executable: false,
    targetType,
    toolName: null,
    limitations: [limitation],
  });
}

const unavailable: Record<CapabilityOperation, CapabilityOperationBinding> = {
  read: {
    status: "NOT_IMPLEMENTED",
    toolNames: [],
    workflowActionNames: [],
    mechanism: "unknown",
    permissions: [],
    humanApproval: "unavailable",
    verificationRequirements: [],
    recoveryStrategy: "none",
    limitations: ["No verified MCP operation is registered."],
  },
  create: {
    status: "NOT_IMPLEMENTED",
    toolNames: [],
    workflowActionNames: [],
    mechanism: "unknown",
    permissions: [],
    humanApproval: "unavailable",
    verificationRequirements: [],
    recoveryStrategy: "none",
    limitations: ["No verified MCP operation is registered."],
  },
  update: {
    status: "NOT_IMPLEMENTED",
    toolNames: [],
    workflowActionNames: [],
    mechanism: "unknown",
    permissions: [],
    humanApproval: "unavailable",
    verificationRequirements: [],
    recoveryStrategy: "none",
    limitations: ["No verified MCP operation is registered."],
  },
  delete: {
    status: "NOT_IMPLEMENTED",
    toolNames: [],
    workflowActionNames: [],
    mechanism: "unknown",
    permissions: [],
    humanApproval: "unavailable",
    verificationRequirements: [],
    recoveryStrategy: "none",
    limitations: ["No verified MCP operation is registered."],
  },
};

function operation(
  status: CapabilityStatus,
  toolNames: readonly string[],
  mechanism: CapabilityOperationBinding["mechanism"],
  permissions: readonly string[],
  humanApproval: CapabilityOperationBinding["humanApproval"],
  verificationRequirements: readonly string[],
  recoveryStrategy: CapabilityOperationBinding["recoveryStrategy"],
  limitations: readonly string[] = [],
  workflowOperations: readonly CapabilityWorkflowOperation[] = [],
  workflowActionNames: readonly string[] = workflowOperations
    .filter((candidate) => candidate.executable)
    .flatMap((candidate) => [
      ...(candidate.workflowAction ? [candidate.workflowAction] : []),
      ...(candidate.editPlanAction ? [candidate.editPlanAction] : []),
    ]),
): CapabilityOperationBinding {
  return {
    status,
    toolNames,
    workflowActionNames: [...new Set(workflowActionNames)],
    mechanism,
    permissions,
    humanApproval,
    verificationRequirements,
    recoveryStrategy,
    limitations,
    ...(workflowOperations.length > 0 ? { workflowOperations } : {}),
  };
}

function read(
  toolNames: readonly string[],
  mechanism: CapabilityOperationBinding["mechanism"] = "browser_ui",
  permissions: readonly string[] = ["authenticated Squarespace website access"],
  status: CapabilityStatus = "IMPLEMENTED_AND_TESTED",
  limitations: readonly string[] = [],
  workflowOperations: readonly CapabilityWorkflowOperation[] = [],
): CapabilityOperationBinding {
  return operation(
    status,
    toolNames,
    mechanism,
    permissions,
    "never",
    ["verify selected website and inspect returned data"],
    "none",
    limitations,
    workflowOperations,
  );
}

function settingsCategoryRead(): CapabilityOperationBinding {
  return read(
    ["inspect_settings_category"],
    "browser_ui",
    ["authenticated Squarespace website access"],
    "IMPLEMENTED_BUT_UNVERIFIED",
    [
      "The inspector reads only visible, labeled, non-sensitive control values and metadata supported by the current inspector.",
      "Fixture behavior is tested; compatibility with live Squarespace settings UI remains unverified.",
      "Hidden, masked, private, billing-sensitive, and developer-code values are excluded or redacted.",
    ],
  );
}

function mutationNotImplemented(): CapabilityOperationBinding {
  return { ...unavailable.create };
}

function entry(
  capabilityId: string,
  status: CapabilityStatus,
  operations: Partial<Record<CapabilityOperation, CapabilityOperationBinding>>,
  evidence: CmsCapabilityBinding["evidence"],
): CmsCapabilityBinding {
  return { cms: "squarespace", capabilityId, status, operations, evidence };
}

const workflowReadOperations: CapabilityWorkflowOperation[] = [
  workflowOperation({
    workflowAction: "inspect_pages",
    status: "IMPLEMENTED_AND_TESTED",
    executable: true,
    targetType: "website",
    toolName: "list_pages",
    readOnly: true,
    requiredPermissions: ["authenticated Squarespace website access"],
    retrySafe: true,
    verificationStrategy: "website_identity",
    liveVerification: "not_live_verified",
  }),
  workflowOperation({
    workflowAction: "inspect_page",
    status: "IMPLEMENTED_AND_TESTED",
    executable: true,
    targetType: "page",
    requiredInputs: ["page_id"],
    toolName: "get_page_details",
    readOnly: true,
    requiredPermissions: ["authenticated Squarespace website access"],
    retrySafe: true,
    verificationStrategy: "page_inspection",
    liveVerification: "not_live_verified",
  }),
  workflowOperation({
    workflowAction: "inspect_responsive",
    status: "IMPLEMENTED_BUT_UNVERIFIED",
    executable: true,
    targetType: "page",
    requiredInputs: ["page_id"],
    toolName: "inspect_mobile_responsive",
    readOnly: true,
    requiredPermissions: ["authenticated Squarespace website access"],
    retrySafe: true,
    verificationStrategy: "responsive_inspection",
    liveVerification: "not_live_verified",
    limitations: ["Checks horizontal overflow only; it is not a full responsive visual review."],
  }),
];

const readPages: CapabilityOperationBinding = {
  status: "IMPLEMENTED_AND_TESTED",
  toolNames: [
    "list_websites",
    "list_pages",
    "get_page_details",
    "get_page_url",
    "get_navigation_structure",
    "list_not_linked_pages",
    "list_page_sections",
    "inspect_section",
    "inspect_page_sections",
    "inspect_mobile_responsive",
  ],
  workflowActionNames: ["inspect_pages", "inspect_page", "inspect_responsive"],
  mechanism: "browser_ui",
  permissions: ["authenticated Squarespace website access"],
  humanApproval: "never",
  verificationRequirements: ["verify selected website and returned page identity"],
  recoveryStrategy: "none",
  limitations: ["Reads depend on observed Squarespace UI controls and selectors."],
  workflowOperations: workflowReadOperations,
};

const unsupportedContentActions = [
  unsupportedWorkflowAction("edit_content_block", "block", "Generic block editing is not supported; use the native Text Block operation with an inspected block ID."),
  unsupportedWorkflowAction("edit_text", "native_text_block", "Generic edit_text workflow actions are not executable; the edit-plan bridge maps only verified native Text Block edits."),
  unsupportedWorkflowAction("edit_button", "button_block", "Button editing is not connected to a native Button Block editor."),
  unsupportedWorkflowAction("style_section", "section", "Section styling is not connected to a verified section theme control."),
  unsupportedWorkflowAction("move_block", "block", "Block movement is not connected to a verified editor operation."),
  workflowOperation({
    workflowAction: "create_section",
    status: "NOT_IMPLEMENTED",
    targetType: "page",
    limitations: ["Use add_text_section only through the supported, approval-guarded operation."],
  }),
  workflowOperation({
    workflowAction: "add_block",
    status: "NOT_IMPLEMENTED",
    targetType: "section",
    limitations: ["Generic block types are unsupported; only native Text Block creation is available."],
  }),
];

const unsupportedPageActions = [
  unsupportedWorkflowAction("publish_site", "website", "Publishing is not available in the workflow adapter."),
  unsupportedWorkflowAction("set_site_design", "website", "Global design changes are not connected to a verified mutation."),
];

const unsupportedOtherActions = [
  unsupportedWorkflowAction("manage_navigation", "page", "Navigation mutations are not connected to a verified workflow operation."),
  unsupportedWorkflowAction("configure_custom_code", "website", "Custom code changes are not connected to a verified workflow operation."),
  unsupportedWorkflowAction("manage_orders", "order", "Commerce write operations are not supported."),
  unsupportedWorkflowAction("manage_products", "product", "Commerce write operations are not supported."),
  unsupportedWorkflowAction("manage_inventory", "inventory", "Commerce write operations are not supported."),
  unsupportedWorkflowAction("manage_discounts", "discount", "Commerce write operations are not supported."),
];

const unsupportedEditPlanOperations = [
  workflowOperation({
    editPlanAction: "edit_button",
    status: "UNSUPPORTED_OR_RESTRICTED",
    targetType: "button_block",
    limitations: ["Button editing is not connected to a verified native Button Block editor."],
  }),
  workflowOperation({
    editPlanAction: "style_section",
    status: "UNSUPPORTED_OR_RESTRICTED",
    targetType: "section",
    limitations: ["Section styling is not connected to a verified section theme control."],
  }),
  workflowOperation({
    editPlanAction: "edit_image",
    status: "UNSUPPORTED_OR_RESTRICTED",
    targetType: "image_block",
    limitations: ["Image replacement, alt text, and cropping are not verified."],
  }),
  workflowOperation({
    editPlanAction: "delete_block",
    status: "UNSUPPORTED_OR_RESTRICTED",
    targetType: "block",
    limitations: ["Block deletion is not connected to a verified native editor operation."],
  }),
  workflowOperation({
    editPlanAction: "move_block",
    status: "UNSUPPORTED_OR_RESTRICTED",
    targetType: "block",
    limitations: ["Drag-and-drop block movement is not verified."],
  }),
  workflowOperation({
    editPlanAction: "style_block",
    status: "UNSUPPORTED_OR_RESTRICTED",
    targetType: "block",
    limitations: ["Block styling is not connected to verified editor controls."],
  }),
];

const commerceReadOperations: CapabilityWorkflowOperation[] = [
  workflowOperation({
    workflowAction: "inspect_products",
    status: "IMPLEMENTED_AND_TESTED",
    executable: true,
    targetType: "product",
    toolName: "list_products",
    retrySafe: true,
    verificationStrategy: "commerce_response",
    liveVerification: "not_live_verified",
    configurationRequirements: ["SQUARESPACE_API_KEY", "SQUARESPACE_SITE_ID"],
    requiredPermissions: ["SQUARESPACE_API_KEY", "SQUARESPACE_SITE_ID"],
    readOnly: true,
    limitations: ["Read-only Commerce API operation; requires the matching API credentials and site ID."],
  }),
  workflowOperation({
    workflowAction: "inspect_product",
    status: "IMPLEMENTED_AND_TESTED",
    executable: true,
    targetType: "product",
    requiredInputs: ["product_id"],
    toolName: "get_product_details",
    retrySafe: true,
    verificationStrategy: "commerce_response",
    liveVerification: "not_live_verified",
    configurationRequirements: ["SQUARESPACE_API_KEY", "SQUARESPACE_SITE_ID"],
    requiredPermissions: ["SQUARESPACE_API_KEY", "SQUARESPACE_SITE_ID"],
    readOnly: true,
    limitations: ["Read-only Commerce API operation; requires the matching API credentials and site ID."],
  }),
  workflowOperation({
    workflowAction: "inspect_inventory",
    status: "IMPLEMENTED_AND_TESTED",
    executable: true,
    targetType: "inventory",
    toolName: "list_inventory",
    retrySafe: true,
    verificationStrategy: "commerce_response",
    liveVerification: "not_live_verified",
    configurationRequirements: ["SQUARESPACE_API_KEY", "SQUARESPACE_SITE_ID"],
    requiredPermissions: ["SQUARESPACE_API_KEY", "SQUARESPACE_SITE_ID"],
    readOnly: true,
    limitations: ["Read-only Commerce API operation; requires the matching API credentials and site ID."],
  }),
  workflowOperation({
    workflowAction: "inspect_orders",
    status: "IMPLEMENTED_AND_TESTED",
    executable: true,
    targetType: "order",
    toolName: "list_orders",
    retrySafe: true,
    verificationStrategy: "commerce_response",
    liveVerification: "not_live_verified",
    configurationRequirements: ["SQUARESPACE_API_KEY", "SQUARESPACE_SITE_ID"],
    requiredPermissions: ["SQUARESPACE_API_KEY", "SQUARESPACE_SITE_ID"],
    readOnly: true,
    limitations: ["Read-only Commerce API operation; requires the matching API credentials and site ID."],
  }),
  workflowOperation({
    workflowAction: "inspect_discounts",
    status: "IMPLEMENTED_AND_TESTED",
    executable: true,
    targetType: "discount",
    toolName: "list_discounts",
    retrySafe: true,
    verificationStrategy: "commerce_response",
    liveVerification: "not_live_verified",
    configurationRequirements: ["SQUARESPACE_API_KEY", "SQUARESPACE_SITE_ID"],
    requiredPermissions: ["SQUARESPACE_API_KEY", "SQUARESPACE_SITE_ID"],
    readOnly: true,
    limitations: ["Read-only Commerce API operation; requires the matching API credentials and site ID."],
  }),
];

const auditEvidence: CmsCapabilityBinding["evidence"] = [
  {
    kind: "audit",
    source: "repository capability audit",
    note: "Read-only source and test inspection; no live Squarespace session was accessed.",
  },
];

export const squarespaceCapabilityBindings: readonly CmsCapabilityBinding[] = [
  entry("website.pages", "PARTIALLY_IMPLEMENTED", {
    read: readPages,
    create: operation(
      "IMPLEMENTED_BUT_UNVERIFIED",
      [],
      "browser_ui",
      ["page.create"],
      "required",
      ["exact website identity", "new page row and saved page title"],
      "manual_recovery",
      ["Page creation is fixture-tested but has not been validated against a live Squarespace account."],
      [workflowOperation({
        workflowAction: "create_page",
        status: "IMPLEMENTED_BUT_UNVERIFIED",
        executable: true,
        targetType: "website",
        requiredInputs: ["text"],
        toolName: "create_page",
        approvalRequired: true,
        approvalScopes: ["page.create"],
        verificationStrategy: "page_created_and_reinspected",
        recoveryStrategy: "manual_recovery",
        liveVerification: "not_live_verified",
        limitations: ["Requires an explicit page title; no placeholder title is supplied."],
      })],
    ),
    update: operation(
      "NOT_IMPLEMENTED",
      [],
      "unknown",
      [],
      "unavailable",
      [],
      "none",
      [],
      unsupportedPageActions,
    ),
    delete: mutationNotImplemented(),
  }, [
    ...auditEvidence,
    { kind: "implementation", source: "src/tools/pages-tools.ts", note: "Registers page and section inspection tools." },
    { kind: "test", source: "src/browser/squarespace-pages.service.test.ts", note: "Exercises page service behavior with fixtures." },
  ]),
  entry("website.content", "PARTIALLY_IMPLEMENTED", {
    read: read(
      ["inspect_page_sections", "list_content_blocks", "inspect_content_block"],
      "browser_ui",
      ["authenticated Squarespace website access"],
      "IMPLEMENTED_AND_TESTED",
      ["Rendered text and block identifiers are partial views of stored content."],
      [
        workflowOperation({
          workflowAction: "inspect_page_sections",
          status: "IMPLEMENTED_AND_TESTED",
          executable: true,
          targetType: "page",
          requiredInputs: ["page_id"],
          toolName: "inspect_page_sections",
          readOnly: true,
          requiredPermissions: ["authenticated Squarespace website access"],
          retrySafe: true,
          verificationStrategy: "section_inspection",
          liveVerification: "not_live_verified",
        }),
        workflowOperation({
          workflowAction: "backup_page",
          status: "IMPLEMENTED_AND_TESTED",
          executable: true,
          targetType: "page",
          requiredInputs: ["page_id"],
          toolName: "create_page_snapshot",
          readOnly: true,
          requiredPermissions: ["authenticated Squarespace website access"],
          retrySafe: false,
          verificationStrategy: "snapshot_created",
          liveVerification: "not_live_verified",
        }),
      ],
    ),
    create: operation(
      "IMPLEMENTED_BUT_UNVERIFIED",
      ["add_text_section", "execute_design_section"],
      "browser_ui",
      ["content.section.create", "content.block.create", "content.save"],
      "required",
      ["exact inspected page and section IDs", "native Text Block ID returned by editor", "verified Save confirmation and fresh page inspection"],
      "manual_recovery",
      ["Native editor selectors have fixture coverage only and have not been verified against a live Squarespace account.", "execute_design_section builds one blueprint section as plain Text Blocks in a new bottom section; heading styling and button blocks are unsupported remainder, never faked."],
      [
        workflowOperation({
          workflowAction: "add_text_section",
          editPlanAction: "create_section",
          status: "IMPLEMENTED_BUT_UNVERIFIED",
          executable: true,
          targetType: "home_page",
          requiredInputs: ["page_id", "text"],
          toolName: "add_text_section",
          approvalRequired: true,
          approvalScopes: ["content.section.create", "content.save"],
          verificationStrategy: "content_saved_and_reinspected",
          recoveryStrategy: "manual_recovery",
          liveVerification: "not_live_verified",
          limitations: ["Adds one native Text Block in a new bottom section; it does not create a complete hero or apply custom styling."],
        }),
        workflowOperation({
          workflowAction: "add_text_block",
          editPlanAction: "add_block",
          status: "IMPLEMENTED_BUT_UNVERIFIED",
          executable: true,
          targetType: "section",
          requiredInputs: ["page_id", "section_id", "text"],
          toolName: "add_text_block",
          approvalRequired: true,
          approvalScopes: ["content.block.create", "content.save"],
          verificationStrategy: "content_saved_and_reinspected",
          recoveryStrategy: "manual_recovery",
          liveVerification: "not_live_verified",
          limitations: ["Creates only a native Text Block in an existing, inspected section."],
        }),
        ...unsupportedContentActions.filter((candidate) =>
          candidate.workflowAction === "create_section" ||
          candidate.workflowAction === "add_block"),
      ],
    ),
    update: operation(
      "IMPLEMENTED_BUT_UNVERIFIED",
      [],
      "browser_ui",
      ["content.block.edit", "content.save"],
      "required",
      ["exact inspected native Text Block ID", "verified Save confirmation and fresh page inspection"],
      "manual_recovery",
      ["Only native Text Blocks with stable observed IDs are supported; live Squarespace editor behavior remains unverified."],
      [
        workflowOperation({
          workflowAction: "edit_text_block",
          editPlanAction: "edit_text",
          status: "IMPLEMENTED_BUT_UNVERIFIED",
          executable: true,
          targetType: "native_text_block",
          requiredInputs: ["page_id", "section_id", "block_id", "text"],
          toolName: "edit_text_block",
          approvalRequired: true,
          approvalScopes: ["content.block.edit", "content.save"],
          verificationStrategy: "content_saved_and_reinspected",
          recoveryStrategy: "manual_recovery",
          liveVerification: "not_live_verified",
          limitations: ["Only an identified native Text Block can be edited."],
        }),
        ...unsupportedContentActions.filter((candidate) =>
          candidate.workflowAction !== "create_section" &&
          candidate.workflowAction !== "add_block"),
        ...unsupportedEditPlanOperations.filter((candidate) =>
          candidate.editPlanAction !== "delete_block"),
      ],
    ),
    delete: operation(
      "NOT_IMPLEMENTED",
      [],
      "unknown",
      [],
      "unavailable",
      [],
      "none",
      [],
      [
        workflowOperation({
          editPlanAction: "delete_block",
          status: "UNSUPPORTED_OR_RESTRICTED",
          targetType: "native_text_block",
          limitations: ["Block deletion is not connected to a verified native editor operation."],
        }),
        unsupportedWorkflowAction("delete_block", "native_text_block", "Block deletion is not connected to a verified native editor operation."),
      ],
    ),
  }, [
    ...auditEvidence,
    { kind: "implementation", source: "src/browser/squarespace-content.service.ts", note: "Contains the narrowly scoped, approval-guarded text-section workflow." },
    { kind: "test", source: "src/tools/content-tools.test.ts", note: "Tests approval and tool behavior with mocks." },
  ]),
  entry("editor.sections", "PARTIALLY_IMPLEMENTED", {
    read: read(
      ["list_page_sections", "inspect_section", "inspect_section_settings"],
      "browser_ui",
    ),
    create: operation(
      "IMPLEMENTED_BUT_UNVERIFIED",
      ["add_text_section", "execute_design_section"],
      "browser_ui",
      ["content.section.create", "content.block.create", "content.save"],
      "required",
      ["exact inspected section ID", "native Text Block insertion", "Save confirmation and fresh section inspection"],
      "manual_recovery",
      ["Only a new bottom section carrying plain Text Blocks can be created; section position/reorder, heading styling, and button blocks are unsupported."],
      [],
      ["add_text_section", "add_text_block"],
    ),
    update: operation(
      "IMPLEMENTED_BUT_UNVERIFIED",
      [],
      "browser_ui",
      ["content.block.edit", "content.save"],
      "required",
      ["exact inspected section and native Text Block IDs", "Save confirmation and fresh section inspection"],
      "manual_recovery",
      ["The supported editor selectors have fixture coverage but no live Squarespace validation."],
      [],
      ["edit_text_block"],
    ),
    delete: mutationNotImplemented(),
  }, auditEvidence),
  entry("design.custom_css", "NOT_IMPLEMENTED", {
    read: mutationNotImplemented(),
    create: mutationNotImplemented(),
    update: mutationNotImplemented(),
    delete: mutationNotImplemented(),
  }, auditEvidence),
  entry("developer.code_injection", "NOT_IMPLEMENTED", {
    read: mutationNotImplemented(),
    create: mutationNotImplemented(),
    update: operation(
      "NOT_IMPLEMENTED",
      [],
      "unknown",
      [],
      "unavailable",
      [],
      "none",
      [],
      unsupportedOtherActions.filter((candidate) =>
        candidate.workflowAction === "configure_custom_code"),
    ),
    delete: mutationNotImplemented(),
  }, auditEvidence),
  entry("developer.custom_html", "NOT_IMPLEMENTED", {
    read: mutationNotImplemented(),
    create: mutationNotImplemented(),
    update: mutationNotImplemented(),
    delete: mutationNotImplemented(),
  }, auditEvidence),
  entry("developer.custom_javascript", "NOT_IMPLEMENTED", {
    read: mutationNotImplemented(),
    create: mutationNotImplemented(),
    update: mutationNotImplemented(),
    delete: mutationNotImplemented(),
  }, auditEvidence),
  entry("settings.website", "PARTIALLY_IMPLEMENTED", {
    read: read(
      [
        "inspect_settings_category",
        "inspect_website_settings",
        "inspect_site_information",
        "inspect_language_settings",
        "inspect_timezone_settings",
        "inspect_favicon",
        "inspect_social_links",
        "inspect_social_sharing_settings",
      ],
      "browser_ui",
      ["authenticated Squarespace website access"],
      "IMPLEMENTED_BUT_UNVERIFIED",
      ["Some values and uploaded asset details are not exposed by the observed UI."],
    ),
    update: mutationNotImplemented(),
  }, [
    ...auditEvidence,
    {
      kind: "test",
      source: "src/browser/squarespace-settings-inspection.test.ts",
      note: "Exercises settings category summaries using isolated UI fixtures.",
    },
  ]),
  entry("settings.domains", "PARTIALLY_IMPLEMENTED", {
    read: read(
      ["inspect_settings_category", "inspect_domain_settings"],
      "browser_ui",
      ["authenticated Squarespace website access"],
      "IMPLEMENTED_BUT_UNVERIFIED",
      ["Inspects the Domains & Email overview, not configured domain records."],
    ),
    create: mutationNotImplemented(),
    update: mutationNotImplemented(),
    delete: mutationNotImplemented(),
  }, [
    ...auditEvidence,
    {
      kind: "test",
      source: "src/browser/squarespace-settings-inspection.test.ts",
      note: "Exercises the Domains & Email overview using an isolated UI fixture.",
    },
  ]),
  entry("settings.customer_notifications", "PARTIALLY_IMPLEMENTED", {
    read: settingsCategoryRead(),
    update: mutationNotImplemented(),
  }, auditEvidence),
  entry("commerce.management", "PARTIALLY_IMPLEMENTED", {
    read: read(
      [
        "inspect_settings_category",
        "get_commerce_capabilities",
        "list_products",
        "get_product_details",
        "list_inventory",
        "list_orders",
        "list_discounts",
      ],
      "official_api",
      ["Squarespace Commerce Products read", "Inventory read", "Orders read", "Discounts read"],
      "IMPLEMENTED_AND_TESTED",
      ["Writes and some API semantics remain unavailable or unverified."],
      commerceReadOperations,
    ),
    create: operation("NOT_IMPLEMENTED", [], "unknown", [], "unavailable", [], "none"),
    update: operation(
      "NOT_IMPLEMENTED",
      [],
      "unknown",
      [],
      "unavailable",
      [],
      "none",
      [],
      unsupportedOtherActions.filter((candidate) =>
        candidate.workflowAction !== "manage_navigation" &&
        candidate.workflowAction !== "configure_custom_code"),
    ),
    delete: mutationNotImplemented(),
  }, [
    ...auditEvidence,
    { kind: "implementation", source: "src/commerce/squarespace-commerce.provider.ts", note: "Commerce provider issues read-only API requests and reports write availability separately." },
    { kind: "test", source: "src/commerce/squarespace-commerce.provider.test.ts", note: "Tests provider parsing and requests with mocked fetch." },
  ]),
  entry("brand.management", "PARTIALLY_IMPLEMENTED", {
    read: read(
      [
        "inspect_settings_category",
        "inspect_typography",
        "inspect_color_themes",
        "inspect_button_styles",
        "inspect_favicon",
        "inspect_social_links",
        "inspect_social_sharing_settings",
      ],
      "browser_ui",
      ["authenticated Squarespace website access"],
      "IMPLEMENTED_BUT_UNVERIFIED",
      ["Rendered styles and visible controls are not a complete brand settings catalog."],
      [
        workflowOperation({
          workflowAction: "inspect_design",
          status: "IMPLEMENTED_BUT_UNVERIFIED",
          executable: true,
          targetType: "page",
          requiredInputs: ["page_id"],
          toolName: "inspect_color_themes",
          readOnly: true,
          requiredPermissions: ["authenticated Squarespace website access"],
          retrySafe: true,
          verificationStrategy: "design_inspection",
          liveVerification: "not_live_verified",
        }),
      ],
    ),
    update: mutationNotImplemented(),
  }, auditEvidence),
  entry("marketing.management", "PARTIALLY_IMPLEMENTED", {
    read: read(
      [
        "inspect_settings_category",
        "inspect_page_seo",
        "get_page_meta_title",
        "get_page_meta_description",
        "inspect_page_indexing_settings",
        "inspect_social_sharing_settings",
        "list_discounts",
      ],
      "hybrid",
      ["authenticated Squarespace website access", "Squarespace Commerce Discounts read"],
      "IMPLEMENTED_BUT_UNVERIFIED",
      ["Only selected SEO, sharing, and discount inspection is covered."],
    ),
    create: mutationNotImplemented(),
    update: mutationNotImplemented(),
    delete: mutationNotImplemented(),
  }, auditEvidence),
  entry("extensions.management", "PARTIALLY_IMPLEMENTED", {
    read: settingsCategoryRead(),
    create: mutationNotImplemented(),
    update: mutationNotImplemented(),
    delete: mutationNotImplemented(),
  }, auditEvidence),
  entry("integrations.third_party", "PARTIALLY_IMPLEMENTED", {
    read: settingsCategoryRead(),
    create: mutationNotImplemented(),
    update: mutationNotImplemented(),
    delete: mutationNotImplemented(),
  }, auditEvidence),
  entry("account.permissions", "PARTIALLY_IMPLEMENTED", {
    read: settingsCategoryRead(),
    update: mutationNotImplemented(),
  }, auditEvidence),
  entry("account.billing", "PARTIALLY_IMPLEMENTED", {
    read: settingsCategoryRead(),
    create: mutationNotImplemented(),
    update: mutationNotImplemented(),
    delete: mutationNotImplemented(),
  }, auditEvidence),
  entry("developer.tools", "PARTIALLY_IMPLEMENTED", {
    read: settingsCategoryRead(),
    create: mutationNotImplemented(),
    update: mutationNotImplemented(),
    delete: mutationNotImplemented(),
  }, auditEvidence),
  entry("seo.management", "PARTIALLY_IMPLEMENTED", {
    read: read(
      [
        "inspect_settings_category",
        "inspect_page_seo",
        "get_page_meta_title",
        "get_page_meta_description",
        "inspect_page_slug",
        "inspect_page_indexing_settings",
      ],
      "browser_ui",
      ["authenticated Squarespace website access"],
      "IMPLEMENTED_AND_TESTED",
      [],
      [
        workflowOperation({
          workflowAction: "inspect_page_seo",
          status: "IMPLEMENTED_AND_TESTED",
          executable: true,
          targetType: "page",
          requiredInputs: ["page_id"],
          toolName: "inspect_page_seo",
          readOnly: true,
          requiredPermissions: ["authenticated Squarespace website access"],
          retrySafe: true,
          verificationStrategy: "seo_inspection",
          liveVerification: "not_live_verified",
        }),
      ],
    ),
    update: mutationNotImplemented(),
  }, auditEvidence),
  entry("navigation.management", "PARTIALLY_IMPLEMENTED", {
    read: read(
      [
        "inspect_settings_category",
        "get_navigation_structure",
        "list_main_navigation",
        "list_footer_navigation",
        "list_not_linked_pages",
        "inspect_navigation_item",
        "inspect_navigation_links",
      ],
      "browser_ui",
    ),
    create: mutationNotImplemented(),
    update: operation(
      "NOT_IMPLEMENTED",
      [],
      "unknown",
      [],
      "unavailable",
      [],
      "none",
      [],
      unsupportedOtherActions.filter((candidate) =>
        candidate.workflowAction === "manage_navigation"),
    ),
    delete: mutationNotImplemented(),
  }, auditEvidence),
];

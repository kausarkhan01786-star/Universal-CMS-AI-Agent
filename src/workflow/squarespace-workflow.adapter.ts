import { createHash } from "node:crypto";
import { SquarespaceBrowserError } from "../browser/browser-errors.js";
import { BrowserOperationLock } from "../browser/browser-operation-lock.js";
import { isSquarespaceNativeTextBlock } from "../browser/squarespace-content-targets.js";
import type { BrowserProvider } from "../browser/browser-provider.js";
import type { PageBackupService } from "../backups/page-backup.service.js";
import type { SquarespaceCommerceService } from "../commerce/squarespace-commerce.service.js";
import type { SquarespaceContentService } from "../browser/squarespace-content.service.js";
import type { SquarespaceDesignService } from "../browser/squarespace-design.service.js";
import type { SquarespaceNavigationSeoSettingsService } from "../browser/squarespace-navigation-seo-settings.service.js";
import type { SquarespacePagesService } from "../browser/squarespace-pages.service.js";
import { capabilityRegistry } from "../capabilities/capability-registry.js";
import { WORKFLOW_ACTIONS } from "./workflow-types.js";
import type {
  PlannedTaskInput,
  WorkflowAction,
  WorkflowAdapter,
  WorkflowCapability,
  WorkflowExecutionContext,
} from "./workflow-types.js";

type WorkflowServices = {
  browserProvider: BrowserProvider;
  pages: SquarespacePagesService;
  design: SquarespaceDesignService;
  settings: SquarespaceNavigationSeoSettingsService;
  backups: PageBackupService;
  content: SquarespaceContentService;
  commerce: SquarespaceCommerceService;
};

const ACTIONS: WorkflowAction[] = [...WORKFLOW_ACTIONS];

export class SquarespaceWorkflowAdapter implements WorkflowAdapter {
  readonly cms = "squarespace";

  constructor(
    private readonly services: WorkflowServices,
    private readonly browserOperationLock: BrowserOperationLock,
    private readonly options: {
      /** False when running for a non-legacy connection: the env-configured
       * Commerce API key is bound to one site and must not serve another
       * connection, so commerce actions fail closed as unconfigured. */
      readonly commerceConnectionBound?: boolean;
    } = {},
  ) {}

  getCapabilities(): WorkflowCapability[] {
    const commerceAvailability = new Map(
      this.services.commerce.getCapabilities().capabilities.map((capability) => [
        capability.operation,
        capability.toolAvailable,
      ]),
    );
    return ACTIONS.map((action) => {
      const contract = capabilityRegistry.getWorkflowOperation(
        "squarespace",
        action,
        "workflowAction",
      );
      if (!contract) {
        return {
          action,
          supported: false,
          status: "UNKNOWN_NEEDS_INVESTIGATION",
          executable: false,
          targetType: "website",
          requiredInputs: [],
          mechanism: "unknown",
          toolName: null,
          invocationKind: "none",
          readOnly: false,
          approvalRequired: false,
          approvalScopes: [],
          retrySafe: false,
          verificationStrategy: "none",
          recoveryStrategy: "none",
          liveVerification: "not_applicable",
          configurationRequirements: [],
          limitation: `No capability contract is declared for workflow action "${action}".`,
        };
      }

      const commerceOperation = contract.configurationRequirements.length > 0
        ? commerceOperationForAction(action)
        : null;
      const configurationAvailable = commerceOperation === null ||
        (this.options.commerceConnectionBound !== false &&
          commerceAvailability.get(commerceOperation) === true);
      const status = configurationAvailable
        ? contract.status
        : "REQUIRES_CONFIGURATION";
      const supported = contract.executable &&
        (status === "IMPLEMENTED_AND_TESTED" || status === "IMPLEMENTED_BUT_UNVERIFIED");
      const limitation = !configurationAvailable
        ? commerceOperation !== null &&
            this.options.commerceConnectionBound === false
          ? "Commerce API credentials are environment-configured for one site and are not bound to this connection; commerce actions are refused for non-legacy connections."
          : `Additional configuration required: ${contract.configurationRequirements.join(", ")}.`
        : contract.limitations[0] ??
          (contract.liveVerification === "not_live_verified"
            ? "Implemented and fixture-tested; live CMS behavior has not been verified."
            : null);
      return {
        action,
        supported,
        status,
        executable: supported,
        targetType: contract.targetType,
        requiredInputs: contract.requiredInputs,
        mechanism: contract.mechanism,
        toolName: contract.toolName,
        invocationKind: contract.invocationKind,
        readOnly: contract.readOnly,
        approvalRequired: contract.approvalRequired,
        approvalScopes: contract.approvalScopes,
        retrySafe: contract.retrySafe,
        verificationStrategy: contract.verificationStrategy,
        recoveryStrategy: contract.recoveryStrategy,
        liveVerification: contract.liveVerification,
        configurationRequirements: contract.configurationRequirements,
        limitation,
      };
    });
  }

  async validateTask(
    action: WorkflowAction,
    websiteId: string,
    args: PlannedTaskInput,
  ): Promise<string | null> {
    const sectionActions = new Set<WorkflowAction>([
      "add_text_block",
      "edit_text_block",
    ]);
    if (sectionActions.has(action)) {
      const pageId = required(args.page_id, action);
      const sectionId = required(args.section_id, action);
      const inspection = await this.services.pages.inspectPageSections(websiteId, pageId);
      if (inspection.sectionsTruncated || inspection.sections.some((section) =>
        section.blocksTruncated || section.textTruncated || section.blocks.some((block) => block.textTruncated))) {
        throw new SquarespaceBrowserError(
          "WORKFLOW_BASELINE_UNAVAILABLE",
          "The target page inspection is truncated; the Text Block target cannot be established safely.",
        );
      }
      const matchingSections = inspection.sections.filter((section) => section.id === sectionId);
      if (matchingSections.length !== 1) {
        throw new SquarespaceBrowserError(
          matchingSections.length ? "SECTION_NOT_FOUND" : "SECTION_NOT_FOUND",
          "The supplied section ID does not identify exactly one section on the selected page.",
        );
      }
      const section = matchingSections[0]!;
      if (action === "edit_text_block") {
        const matches = section.blocks.filter((block) => block.id === args.block_id);
        if (matches.length !== 1) {
          throw new SquarespaceBrowserError(
            matches.length ? "CONTENT_BLOCK_AMBIGUOUS" : "CONTENT_BLOCK_NOT_FOUND",
            "The supplied block ID does not identify exactly one block in the selected section.",
          );
        }
        if (!isSquarespaceNativeTextBlock(matches[0]!)) {
          throw new SquarespaceBrowserError(
            "BLOCK_EDITOR_NOT_AVAILABLE",
            "Only an identified native Text Block can be edited by this workflow.",
          );
        }
      }
      return null;
    }
    if (action !== "add_text_section") return null;
    try {
      await this.services.content.verifyHomePageTarget(
        websiteId,
        required(args.page_id, action),
      );
      return null;
    } catch (error) {
      if (
        error instanceof SquarespaceBrowserError &&
        (error.code === "TEXT_SECTION_TARGET_MISMATCH" ||
          error.code === "PAGE_NOT_FOUND")
      ) {
        return error.message;
      }
      throw error;
    }
  }

  async captureBaseline(
    action: WorkflowAction,
    websiteId: string,
    args: PlannedTaskInput,
  ): Promise<{ resourceKey: string; fingerprint: string } | null> {
    if (action === "create_page") {
      const pages = await this.services.pages.listPages(websiteId);
      return {
        resourceKey: `website:${websiteId}:page-list`,
        fingerprint: hashBaseline(pages.map((page) => ({
          id: page.id,
          name: page.name,
          url: page.url,
          type: page.type,
          group: page.group,
          parentId: page.parentId,
        }))),
      };
    }
    if (action === "add_text_block" || action === "edit_text_block") {
      const pageId = required(args.page_id, action);
      const sectionId = required(args.section_id, action);
      const inspection = await this.services.pages.inspectPageSections(websiteId, pageId);
      const section = inspection.sections.find((candidate) => candidate.id === sectionId);
      if (!section || inspection.sectionsTruncated || inspection.sections.some((candidate) =>
        candidate.blocksTruncated || candidate.textTruncated || candidate.blocks.some((block) => block.textTruncated))) {
        throw new SquarespaceBrowserError(
          "WORKFLOW_BASELINE_UNAVAILABLE",
          "The target section is missing or truncated; refusing to authorize a content mutation.",
        );
      }
      return {
        resourceKey: `page:${pageId}:section:${sectionId}`,
        fingerprint: hashBaseline({ websiteId, pageId, url: inspection.url, sections: inspection.sections }),
      };
    }
    if (action !== "add_text_section") return null;
    const pageId = required(args.page_id, action);
    const page = await this.services.pages.getPageDetails(websiteId, pageId);
    if (page.websiteId !== websiteId || !page.url || page.type !== "page") {
      throw new SquarespaceBrowserError(
        "WORKFLOW_BASELINE_UNAVAILABLE",
        "The requested page cannot be safely baselined on the selected website.",
      );
    }
    const inspection = await this.services.pages.inspectPageSections(websiteId, pageId);
    if (
      inspection.sectionsTruncated ||
      inspection.sections.some((section) =>
        section.textTruncated || section.blocksTruncated || section.blocks.some((block) => block.textTruncated))
    ) {
      throw new SquarespaceBrowserError(
        "WORKFLOW_BASELINE_UNAVAILABLE",
        "The page is too large or truncated to establish a safe content baseline.",
      );
    }
    return {
      resourceKey: `page:${pageId}`,
      fingerprint: hashBaseline({
        websiteId,
        pageId,
        url: inspection.url,
        sections: inspection.sections,
      }),
    };
  }

  async verifyWebsite(
    websiteId: string,
    execution?: WorkflowExecutionContext,
  ): Promise<{
    id: string;
    name: string;
    url: string;
    sessionContextId?: string;
  }> {
    let result: Awaited<ReturnType<BrowserProvider["verifyWebsite"]>>;
    try {
      execution?.browser.checkpoint();
      result = await this.services.browserProvider.verifyWebsite(
        websiteId,
        execution?.browser,
      );
    } catch (error) {
      if (error instanceof SquarespaceBrowserError && error.code === "INVALID_URL") {
        throw new SquarespaceBrowserError(
          "WORKFLOW_CMS_UNAVAILABLE",
          "The selected website URL is not an allowed Squarespace website. No platform switching is permitted.",
          { cause: error },
        );
      }
      throw error;
    }
    if (result.status === "unsupported") {
      throw new SquarespaceBrowserError(
        "BROWSER_CAPABILITY_UNAVAILABLE",
        `Cannot verify the selected website: ${result.reason}`,
      );
    }
    return {
      id: result.data.id,
      name: result.data.name,
      url: result.data.url,
      ...(result.data.sessionContextId
        ? { sessionContextId: result.data.sessionContextId }
        : {}),
    };
  }

  async execute(
    action: WorkflowAction,
    websiteId: string,
    args: PlannedTaskInput,
    execution?: WorkflowExecutionContext,
  ): Promise<unknown> {
    const capability = this.getCapabilities().find((candidate) =>
      candidate.action === action);
    if (!capability?.supported) {
      throw new SquarespaceBrowserError(
        "WORKFLOW_CMS_UNAVAILABLE",
        capability?.limitation ??
          `Squarespace workflow action "${action}" is not declared as executable.`,
      );
    }
    const operation = () => this.executeTask(action, websiteId, args, execution);
    if (!execution) return operation();
    if (capability.mechanism !== "browser_ui" && capability.mechanism !== "hybrid") {
      return operation();
    }
    return this.browserOperationLock.runExclusive(operation, {
      signal: execution.signal,
      deadlineAt: execution.deadlineAt,
      executionContext: execution.browser,
      onAbort: () => this.services.browserProvider.cancelActiveOperation?.(),
    });
  }

  private async executeTask(
    action: WorkflowAction,
    websiteId: string,
    args: PlannedTaskInput,
    execution?: WorkflowExecutionContext,
  ): Promise<unknown> {
    execution?.browser.checkpoint();
    const website = await this.verifyWebsite(websiteId, execution);
    const pageId = args.page_id;
    switch (action) {
      case "inspect_pages":
        return this.services.pages.listPages(website.id);
      case "inspect_page":
        return this.services.pages.getPageDetails(website.id, required(pageId, action));
      case "inspect_page_sections":
        return this.services.pages.inspectPageSections(website.id, required(pageId, action));
      case "inspect_responsive":
        return this.services.pages.inspectMobileResponsive(website.id, required(pageId, action));
      case "inspect_page_seo":
        return this.services.settings.inspectPageSeo(website.id, required(pageId, action));
      case "inspect_design":
        return this.services.design.inspectColorThemes(website.id, required(pageId, action));
      case "backup_page":
        return this.services.backups.createPageSnapshot(website.id, required(pageId, action));
      case "inspect_products":
        return this.services.commerce.listProducts(website.id, args.cursor, execution?.browser);
      case "inspect_product":
        return this.services.commerce.getProductDetails(
          website.id,
          required(args.product_id, action),
          execution?.browser,
        );
      case "inspect_inventory":
        return this.services.commerce.listInventory(website.id, args.cursor, execution?.browser);
      case "inspect_orders":
        return this.services.commerce.listOrders(website.id, args.cursor, execution?.browser);
      case "inspect_discounts":
        return this.services.commerce.listDiscounts(
          website.id,
          args.offset ?? 0,
          args.limit ?? 50,
          execution?.browser,
        );
      case "create_page": {
        const title = required(args.text, action).trim();
        return this.services.pages.createPage(
          website.id,
          title,
          "page",
          "main_navigation",
        );
      }
      case "add_text_section":
        if (!args.text) {
          throw new SquarespaceBrowserError(
            "WORKFLOW_EXECUTION_FAILED",
            "The add_text_section task requires text.",
          );
        }
        return this.services.content.addTextSection({
          website_id: website.id,
          page_id: required(pageId, action),
          text: args.text,
          background_color: args.background_color ?? "#FFFFFF",
          text_color: args.text_color ?? "#000000",
          confirm_potentially_live_save: args.confirm_potentially_live_save,
        }, execution?.browser, execution?.taskAuthorization);
      case "add_text_block":
      case "edit_text_block":
        return this.services.content.mutateNativeTextBlock({
          website_id: website.id,
          page_id: required(pageId, action),
          section_id: required(args.section_id, action),
          ...(action === "edit_text_block" ? { block_id: required(args.block_id, action) } : {}),
          mode: action === "add_text_block" ? "create" : "edit",
          text: required(args.text, action),
        }, execution?.browser, execution?.taskAuthorization);
      default:
        throw new SquarespaceBrowserError(
          "WORKFLOW_CMS_UNAVAILABLE",
          `Squarespace workflow action "${action}" is not supported by this adapter.`,
        );
    }
  }
}

function required(value: string | undefined, action: WorkflowAction): string {
  if (value) return value;
  throw new SquarespaceBrowserError(
    "WORKFLOW_EXECUTION_FAILED",
    `The ${action} task is missing a required identifier.`,
  );
}

function hashBaseline(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function commerceOperationForAction(action: WorkflowAction):
  | "list_products"
  | "get_product_details"
  | "list_inventory"
  | "list_orders"
  | "list_discounts" {
  switch (action) {
    case "inspect_products":
      return "list_products";
    case "inspect_product":
      return "get_product_details";
    case "inspect_inventory":
      return "list_inventory";
    case "inspect_orders":
      return "list_orders";
    case "inspect_discounts":
      return "list_discounts";
    default:
      throw new SquarespaceBrowserError(
        "WORKFLOW_CMS_UNAVAILABLE",
        `No commerce operation is mapped for ${action}.`,
      );
  }
}

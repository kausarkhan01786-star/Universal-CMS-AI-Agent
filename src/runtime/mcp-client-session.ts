import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import { MutationApprovalGuard } from "../approval/mutation-approval.js";
import { McpHumanApprovalPrompt } from "../approval/mcp-human-approval.js";
import { PageBackupService } from "../backups/page-backup.service.js";
import { BrowserOperationLock } from "../browser/browser-operation-lock.js";
import { PlaywrightBrowserProvider } from "../browser/playwright-browser.provider.js";
import { SquarespaceBrowserService } from "../browser/squarespace-browser.service.js";
import { SquarespaceContentService } from "../browser/squarespace-content.service.js";
import { SquarespaceDesignService } from "../browser/squarespace-design.service.js";
import { SquarespaceNavigationSeoSettingsService } from "../browser/squarespace-navigation-seo-settings.service.js";
import { SquarespacePagesService } from "../browser/squarespace-pages.service.js";
import { SquarespaceCommerceProvider } from "../commerce/squarespace-commerce.provider.js";
import { SquarespaceCommerceService } from "../commerce/squarespace-commerce.service.js";
import { SettingsExecutionService } from "../execution/settings-execution-service.js";
import { EditPlanExecutionService } from "../execution/edit-plan-execution.service.js";
import { SettingsChangePlanner } from "../planning/settings-change-planner.js";
import { SquarespaceSettingsPlanningProvider } from "../planning/providers/squarespace-settings-planning-provider.js";
import { registerCommerceTools } from "../tools/commerce-tools.js";
import { registerContentTools } from "../tools/content-tools.js";
import { registerDesignTools } from "../tools/design-tools.js";
import { registerEditPlanExecutionTools } from "../tools/edit-plan-execution-tools.js";
import { registerDesignBuildTools } from "../tools/design-build-tools.js";
import { DesignSectionExecutor } from "../design-build/design-section-execution.js";
import { registerHeroTools } from "../tools/hero-tools.js";
import { registerNavigationSeoSettingsTools } from "../tools/navigation-seo-settings-tools.js";
import { registerPagesTools } from "../tools/pages-tools.js";
import {
  makeReconnaissanceService,
  registerReconnaissanceTools,
} from "../tools/reconnaissance-tools.js";
import { ConnectionBoundRunner } from "../tools/connection-bound.js";
import { WebsiteMapCache } from "../reconnaissance/website-map-cache.js";
import { WebsiteUnderstandingService } from "../understanding/website-understanding.service.js";
import { registerSettingsChangePlanningTools } from "../tools/settings-change-planning-tools.js";
import { registerSettingsExecutionTools } from "../tools/settings-execution-tools.js";
import { registerUnderstandingTools } from "../tools/understanding-tools.js";
import { registerWorkflowTools } from "../tools/workflow-tools.js";
import { SquarespaceWorkflowAdapter } from "../workflow/squarespace-workflow.adapter.js";
import { WebsiteWorkflowService } from "../workflow/website-workflow.service.js";
import { WebsiteReconnaissanceService } from "../reconnaissance/website-reconnaissance.service.js";
import { SquarespaceConnectionAdapter } from "../adapters/squarespace/squarespace-connection.adapter.js";
import { registerConnectionTools } from "../tools/connection-tools.js";
import { WordPressConnectionAdapter } from "../adapters/wordpress/wordpress-connection.adapter.js";
import { registerWordPressTools } from "../tools/wordpress-tools.js";
import { WixConnectionAdapter } from "../adapters/wix/wix-connection.adapter.js";
import { registerWixTools } from "../tools/wix-tools.js";
import { WebflowConnectionAdapter } from "../adapters/webflow/webflow-connection.adapter.js";
import { registerWebflowTools } from "../tools/webflow-tools.js";
import { ShopifyConnectionAdapter } from "../adapters/shopify/shopify-connection.adapter.js";
import { registerShopifyTools } from "../tools/shopify-tools.js";
import {
  ConnectionRegistry,
  ConnectionSelection,
} from "../connections/connection-registry.js";
import type { SharedBrowserRuntime } from "./shared-browser-runtime.js";
import {
  outputSchema,
  runTool,
} from "../tools/tool-helpers.js";

export interface McpClientSessionOptions {
  sessionId?: string | undefined;
  sharedRuntime: SharedBrowserRuntime;
  operationLock: BrowserOperationLock;
  connectionRegistry?: ConnectionRegistry | undefined;
  squarespaceConnectionAdapter?: SquarespaceConnectionAdapter | undefined;
  wordpressConnectionAdapter?: WordPressConnectionAdapter | undefined;
  wixConnectionAdapter?: WixConnectionAdapter | undefined;
  webflowConnectionAdapter?: WebflowConnectionAdapter | undefined;
  shopifyConnectionAdapter?: ShopifyConnectionAdapter | undefined;
  serverName?: string | undefined;
  serverVersion?: string | undefined;
}

export class McpClientSession {
  public readonly sessionId: string;
  public readonly server: McpServer;
  public readonly mutationApproval: MutationApprovalGuard;
  public readonly workflow: WebsiteWorkflowService;
  public readonly browserOperationLock: BrowserOperationLock;
  public readonly connectionRegistry: ConnectionRegistry;
  public readonly connectionSelection: ConnectionSelection;
  public isClosed = false;

  constructor(options: McpClientSessionOptions) {
    this.sessionId = options.sessionId ?? randomUUID();
    this.browserOperationLock = options.operationLock;
    this.connectionRegistry = options.connectionRegistry ?? ConnectionRegistry.inMemory();
    this.connectionSelection = new ConnectionSelection(this.connectionRegistry);
    const serverName = options.serverName ?? "squarespace-mcp-server";
    const serverVersion = options.serverVersion ?? "0.1.0";

    this.server = new McpServer({
      name: serverName,
      version: serverVersion,
    });

    // Approval guard is isolated per MCP session
    this.mutationApproval = new MutationApprovalGuard(
      new McpHumanApprovalPrompt(this.server.server),
    );

    const browser = options.sharedRuntime.browserService;
    const lock = this.browserOperationLock;

    const pages = new SquarespacePagesService(browser, this.mutationApproval);
    const browserProvider = new PlaywrightBrowserProvider(browser, pages);
    const design = new SquarespaceDesignService(browser, pages);
    const navigationSeoSettings = new SquarespaceNavigationSeoSettingsService(browser, pages);

    const settingsChangePlanner = new SettingsChangePlanner(
      new Map([
        ["squarespace", new SquarespaceSettingsPlanningProvider(browser, navigationSeoSettings)],
      ]),
    );

    const settingsExecution = new SettingsExecutionService({
      planner: settingsChangePlanner,
      providers: new Map(),
    });

    const backups = new PageBackupService(pages, browser);
    const content = new SquarespaceContentService(
      browser,
      pages,
      backups,
      this.mutationApproval,
    );

    const commerceProvider = new SquarespaceCommerceProvider({
      ...(process.env.SQUARESPACE_API_KEY
        ? { apiKey: process.env.SQUARESPACE_API_KEY }
        : {}),
      ...(process.env.SQUARESPACE_SITE_ID
        ? { expectedSiteId: process.env.SQUARESPACE_SITE_ID }
        : {}),
    });
    const commerce = new SquarespaceCommerceService(browser, commerceProvider);

    // Workflow state is isolated per MCP session
    this.workflow = new WebsiteWorkflowService(
      new Map([
        [
          "squarespace",
          new SquarespaceWorkflowAdapter(
            {
              browserProvider,
              pages,
              design,
              settings: navigationSeoSettings,
              backups,
              content,
              commerce,
            },
            lock,
          ),
        ],
      ]),
      this.mutationApproval,
    );

    const editPlanExecution = new EditPlanExecutionService(this.workflow, lock);

    // Milestones 3-4: discovery/inspection and mutation tools are
    // connection-bound when a connection adapter is present. Each bound
    // call resolves an immutable ConnectionContext (explicit id > session
    // selection > unique connected, else fail closed) and runs on that
    // connection's isolated browser runtime. Commerce API reads stay
    // legacy/guarded: env credentials belong to one site.
    const boundRunner = options.squarespaceConnectionAdapter
      ? new ConnectionBoundRunner(
          this.connectionRegistry,
          this.connectionSelection,
          options.squarespaceConnectionAdapter,
        )
      : undefined;
    const websiteMapCache = new WebsiteMapCache();
    const makePages = (boundBrowser: SquarespaceBrowserService) =>
      new SquarespacePagesService(boundBrowser, this.mutationApproval);
    const makeDesign = (boundBrowser: SquarespaceBrowserService) =>
      new SquarespaceDesignService(boundBrowser, makePages(boundBrowser));
    const makeReconnaissance = (
      boundBrowser: SquarespaceBrowserService,
      connectionId: string,
    ) =>
      makeReconnaissanceService(
        boundBrowser,
        makePages(boundBrowser),
        makeDesign(boundBrowser),
        websiteMapCache,
        connectionId,
      );

    // Milestone 4: mutation services are created per connection context
    // (connectionId + epoch) on that connection's browser runtime and
    // cached for the epoch's lifetime, so plans/approvals/execution/
    // verification stay bound to one immutable context. A reconnect
    // (new epoch) gets fresh services; old plans cannot execute.
    interface BoundServices {
      context: import("../connections/connection-types.js").ConnectionContext;
      workflow: WebsiteWorkflowService;
      editPlanExecution: EditPlanExecutionService;
      settingsPlanner: SettingsChangePlanner;
    }
    const boundServices = new Map<string, BoundServices>();
    const makeContent = (boundBrowser: SquarespaceBrowserService) => {
      const boundPages = makePages(boundBrowser);
      return new SquarespaceContentService(
        boundBrowser,
        boundPages,
        new PageBackupService(boundPages, boundBrowser),
        this.mutationApproval,
      );
    };
    const forContext = (
      boundBrowser: SquarespaceBrowserService,
      context: import("../connections/connection-types.js").ConnectionContext,
    ): BoundServices => {
      const key = `${context.connectionId}:${context.epoch}`;
      const existing = boundServices.get(key);
      if (existing) return existing;
      const boundPages = makePages(boundBrowser);
      const boundContent = makeContent(boundBrowser);
      const isLegacy = boundRunner?.legacyConnectionId === context.connectionId;
      const boundWorkflow = new WebsiteWorkflowService(
        new Map([
          [
            "squarespace",
            new SquarespaceWorkflowAdapter(
              {
                browserProvider: new PlaywrightBrowserProvider(
                  boundBrowser,
                  boundPages,
                ),
                pages: boundPages,
                design: makeDesign(boundBrowser),
                settings: new SquarespaceNavigationSeoSettingsService(
                  boundBrowser,
                  boundPages,
                ),
                backups: new PageBackupService(boundPages, boundBrowser),
                content: boundContent,
                commerce: new SquarespaceCommerceService(
                  boundBrowser,
                  commerceProvider,
                ),
              },
              lock,
              { commerceConnectionBound: isLegacy },
            ),
          ],
        ]),
        this.mutationApproval,
        undefined,
        undefined,
        {
          connection: {
            connectionId: context.connectionId,
            cms: context.cms,
            epoch: context.epoch,
          },
          assertContextCurrent: () =>
            boundRunner!.assertCurrent(context),
        },
      );
      const services: BoundServices = {
        context,
        workflow: boundWorkflow,
        editPlanExecution: new EditPlanExecutionService(boundWorkflow, lock),
        settingsPlanner: new SettingsChangePlanner(
          new Map([
            [
              "squarespace",
              new SquarespaceSettingsPlanningProvider(
                boundBrowser,
                new SquarespaceNavigationSeoSettingsService(
                  boundBrowser,
                  boundPages,
                ),
              ),
            ],
          ]),
        ),
      };
      boundServices.set(key, services);
      return services;
    };

    // Register all production tool groups onto this session's McpServer
    registerPagesTools(
      this.server,
      pages,
      backups,
      lock,
      boundRunner
        ? {
            runner: boundRunner,
            makePages,
            makeBackups: (boundBrowser, boundPages) =>
              new PageBackupService(boundPages, boundBrowser),
          }
        : undefined,
    );
    registerReconnaissanceTools(
      this.server,
      browser,
      pages,
      design,
      lock,
      boundRunner
        ? { runner: boundRunner, cache: websiteMapCache, makeReconnaissance }
        : undefined,
    );
    registerDesignTools(
      this.server,
      design,
      lock,
      boundRunner ? { runner: boundRunner, makeDesign } : undefined,
    );
    registerContentTools(
      this.server,
      content,
      lock,
      boundRunner ? { runner: boundRunner, makeContent } : undefined,
    );
    registerCommerceTools(this.server, commerce, lock, boundRunner);
    registerNavigationSeoSettingsTools(
      this.server,
      navigationSeoSettings,
      lock,
      boundRunner
        ? {
            runner: boundRunner,
            makeInspection: (boundBrowser) =>
              new SquarespaceNavigationSeoSettingsService(
                boundBrowser,
                makePages(boundBrowser),
              ),
          }
        : undefined,
    );
    registerSettingsChangePlanningTools(
      this.server,
      settingsChangePlanner,
      lock,
      boundRunner
        ? {
            runner: boundRunner,
            forContext: (boundBrowser, context) =>
              forContext(boundBrowser, context).settingsPlanner,
            findPlan: (planId) => {
              for (const services of boundServices.values()) {
                if (services.settingsPlanner.getSettingsChangePlan(planId)) {
                  return {
                    planner: services.settingsPlanner,
                    context: services.context,
                  };
                }
              }
              return undefined;
            },
          }
        : undefined,
    );
    registerSettingsExecutionTools(this.server, settingsExecution, lock);
    registerWorkflowTools(
      this.server,
      this.workflow,
      lock,
      boundRunner
        ? {
            runner: boundRunner,
            forContext: (boundBrowser, context) =>
              forContext(boundBrowser, context).workflow,
            find: (workflowId) => {
              for (const services of boundServices.values()) {
                if (services.workflow.hasWorkflow(workflowId)) {
                  return { service: services.workflow, context: services.context };
                }
              }
              return undefined;
            },
          }
        : undefined,
    );
    registerEditPlanExecutionTools(
      this.server,
      editPlanExecution,
      boundRunner
        ? {
            runner: boundRunner,
            forContext: (boundBrowser, context) =>
              forContext(boundBrowser, context).editPlanExecution,
          }
        : undefined,
    );
    registerHeroTools(this.server);
    registerDesignBuildTools(
      this.server,
      pages,
      lock,
      boundRunner
        ? {
            runner: boundRunner,
            makePages,
            makeExecutor: (boundBrowser) => {
              const boundPages = makePages(boundBrowser);
              const boundContent = makeContent(boundBrowser);
              return new DesignSectionExecutor({
                approval: this.mutationApproval,
                backups: new PageBackupService(boundPages, boundBrowser),
                editor: boundContent,
                pages: boundPages,
                verifyTarget: (websiteId, pageId) =>
                  boundContent.verifyHomePageTarget(websiteId, pageId),
              });
            },
          }
        : undefined,
      new DesignSectionExecutor({
        approval: this.mutationApproval,
        backups,
        editor: content,
        pages,
        verifyTarget: (websiteId, pageId) =>
          content.verifyHomePageTarget(websiteId, pageId),
      }),
    );
    registerUnderstandingTools(
      this.server,
      browser,
      pages,
      design,
      lock,
      boundRunner
        ? {
            runner: boundRunner,
            makeUnderstanding: (boundBrowser, connectionId) =>
              new WebsiteUnderstandingService({
                reconnaissance: makeReconnaissance(boundBrowser, connectionId),
                cache: websiteMapCache,
                cacheScope: connectionId,
              }),
            cachedUnderstanding: (connectionId) =>
              new WebsiteUnderstandingService({
                // Cache-only paths never call reconnaissance; the legacy
                // service is only a placeholder while cache reads are
                // scoped to the resolved connection.
                reconnaissance: makeReconnaissanceService(browser, pages, design),
                cache: websiteMapCache,
                cacheScope: connectionId,
              }),
          }
        : undefined,
    );
    if (options.squarespaceConnectionAdapter || options.wordpressConnectionAdapter || options.wixConnectionAdapter || options.webflowConnectionAdapter || options.shopifyConnectionAdapter) {
      registerConnectionTools(
        this.server,
        this.connectionRegistry,
        this.connectionSelection,
        options.squarespaceConnectionAdapter,
      );
    }
    if (options.wordpressConnectionAdapter) {
      registerWordPressTools(
        this.server,
        this.connectionRegistry,
        this.connectionSelection,
        options.wordpressConnectionAdapter,
        this.mutationApproval,
      );
    }
    if (options.wixConnectionAdapter) {
      registerWixTools(
        this.server,
        this.connectionRegistry,
        this.connectionSelection,
        options.wixConnectionAdapter,
        this.mutationApproval,
      );
    }
    if (options.webflowConnectionAdapter) {
      registerWebflowTools(
        this.server,
        this.connectionRegistry,
        this.connectionSelection,
        options.webflowConnectionAdapter,
        this.mutationApproval,
      );
    }
    if (options.shopifyConnectionAdapter) {
      registerShopifyTools(
        this.server,
        this.connectionRegistry,
        this.connectionSelection,
        options.shopifyConnectionAdapter,
        this.mutationApproval,
      );
    }
  }

  async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    this.connectionSelection.clear();
    try {
      await this.server.close();
    } catch {
      // Ignore cleanup error on session close
    }
  }
}

/**
 * Creates an isolated MCP client session over a shared browser runtime.
 * A default operation lock is created when none is supplied, so callers
 * that only need a runtime + transport (e.g. stdio composition) can omit it.
 */
export function createMcpClientSession(
  runtime: SharedBrowserRuntime,
  transport: Transport,
  options: {
    serverName?: string | undefined;
    serverVersion?: string | undefined;
    operationLock?: BrowserOperationLock | undefined;
    connectionRegistry?: ConnectionRegistry | undefined;
    squarespaceConnectionAdapter?: SquarespaceConnectionAdapter | undefined;
    wordpressConnectionAdapter?: WordPressConnectionAdapter | undefined;
    wixConnectionAdapter?: WixConnectionAdapter | undefined;
    webflowConnectionAdapter?: WebflowConnectionAdapter | undefined;
    shopifyConnectionAdapter?: ShopifyConnectionAdapter | undefined;
  } = {},
): McpClientSession {
  void transport; // transport is bound by the caller via session.server.connect(transport)
  return new McpClientSession({
    sharedRuntime: runtime,
    operationLock: options.operationLock ?? new BrowserOperationLock(),
    connectionRegistry: options.connectionRegistry,
    squarespaceConnectionAdapter: options.squarespaceConnectionAdapter,
    wordpressConnectionAdapter: options.wordpressConnectionAdapter,
    wixConnectionAdapter: options.wixConnectionAdapter,
    webflowConnectionAdapter: options.webflowConnectionAdapter,
    shopifyConnectionAdapter: options.shopifyConnectionAdapter,
    serverName: options.serverName,
    serverVersion: options.serverVersion,
  });
}

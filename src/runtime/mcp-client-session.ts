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

    // Milestone 3: discovery/inspection tools are connection-bound when a
    // connection adapter is present. Each bound call resolves an immutable
    // ConnectionContext (explicit id > session selection > unique
    // connected, else fail closed) and runs on that connection's isolated
    // browser runtime. Mutation/unbound tools receive the same runner as
    // a guard: they are refused while a non-legacy connection is selected
    // instead of silently acting on the legacy account.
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
    registerContentTools(this.server, content, lock, boundRunner);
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
      boundRunner,
    );
    registerSettingsExecutionTools(this.server, settingsExecution, lock);
    registerWorkflowTools(this.server, this.workflow, lock, boundRunner);
    registerEditPlanExecutionTools(this.server, editPlanExecution, boundRunner);
    registerHeroTools(this.server);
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
    if (options.squarespaceConnectionAdapter) {
      registerConnectionTools(
        this.server,
        this.connectionRegistry,
        this.connectionSelection,
        options.squarespaceConnectionAdapter,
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
  } = {},
): McpClientSession {
  void transport; // transport is bound by the caller via session.server.connect(transport)
  return new McpClientSession({
    sharedRuntime: runtime,
    operationLock: options.operationLock ?? new BrowserOperationLock(),
    connectionRegistry: options.connectionRegistry,
    squarespaceConnectionAdapter: options.squarespaceConnectionAdapter,
    serverName: options.serverName,
    serverVersion: options.serverVersion,
  });
}

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebsiteReconnaissanceService } from "../reconnaissance/website-reconnaissance.service.js";
import { WebsiteMapCache } from "../reconnaissance/website-map-cache.js";
import { BrowserOperationLock } from "../browser/browser-operation-lock.js";
import { SquarespaceBrowserService } from "../browser/squarespace-browser.service.js";
import { SquarespacePagesService } from "../browser/squarespace-pages.service.js";
import { SquarespaceDesignService } from "../browser/squarespace-design.service.js";
import {
  optionalConnectionIdField,
  scopedResult,
  type BoundConnectionRunner,
} from "./connection-bound.js";
import {
  outputSchema,
  readOnlyAnnotations,
  runTool,
} from "./tool-helpers.js";

const websiteIdSchema = z.object({
  website_id: z.string().trim().min(1).describe("ID returned by list_websites."),
  ...optionalConnectionIdField,
});

const inspectEntireWebsiteSchema = websiteIdSchema.extend({
  page_filter: z.array(z.string().trim().min(1)).optional().describe("Optional list of page IDs to inspect. If omitted, all pages are inspected."),
  include_screenshots: z.boolean().default(false).describe("Whether to include screenshot references in the website map."),
});

export interface ReconnaissanceToolsBinding {
  readonly runner: BoundConnectionRunner;
  readonly cache: WebsiteMapCache;
  readonly makeReconnaissance: (
    browser: SquarespaceBrowserService,
    connectionId: string,
  ) => WebsiteReconnaissanceService;
}

export function makeReconnaissanceService(
  browser: SquarespaceBrowserService,
  pages: SquarespacePagesService,
  design: SquarespaceDesignService,
  cache?: WebsiteMapCache,
  cacheScope?: string,
): WebsiteReconnaissanceService {
  return new WebsiteReconnaissanceService(
    {
      browser: {
        getWebsite: (id) => browser.getWebsite(id),
        listWebsites: () => browser.listWebsites(),
        verifyWebsiteInAuthenticatedAccount: (id) =>
          browser.verifyWebsiteInAuthenticatedAccount(id),
      },
      pages: {
        listPages: (id) => pages.listPages(id),
        getPageDetails: (id, pageId) => pages.getPageDetails(id, pageId),
        inspectPageSections: (id, pageId) => pages.inspectPageSections(id, pageId),
        inspectMobileResponsive: (id, pageId) =>
          pages.inspectMobileResponsive(id, pageId),
        getNavigationStructure: (id) => pages.getNavigationStructure(id),
      },
      design: {
        inspectColorThemes: (id, pageId) => design.inspectColorThemes(id, pageId),
      },
    },
    { ...(cache ? { cache } : {}), ...(cacheScope ? { cacheScope } : {}) },
  );
}

export function registerReconnaissanceTools(
  server: McpServer,
  browser: SquarespaceBrowserService,
  pages: SquarespacePagesService,
  design: SquarespaceDesignService,
  browserOperationLock: BrowserOperationLock,
  binding?: ReconnaissanceToolsBinding,
): void {
  const reconnaissance = makeReconnaissanceService(browser, pages, design);

  server.registerTool(
    "inspect_entire_website",
    {
      description: "Perform comprehensive read-only reconnaissance of an entire Squarespace website. Returns a structured Website Map including all pages, sections, content blocks, navigation, design observations, and responsive behavior. Does not modify or publish anything. Connection-bound: runs on the selected connection; result carries connectionId and cms, and the cached map is scoped to that connection.",
      inputSchema: inspectEntireWebsiteSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_filter, connection_id }) =>
      binding
        ? runTool("inspect_entire_website", async () =>
            scopedResult(
              await binding.runner.run(connection_id, (boundBrowser, context) =>
                binding
                  .makeReconnaissance(boundBrowser, context.connectionId)
                  .inspectWebsite({
                    websiteId: website_id,
                    ...(page_filter ? { pageFilter: page_filter } : {}),
                  }),
              ),
            ),
          )
        : runTool(
            "inspect_entire_website",
            () =>
              reconnaissance.inspectWebsite({
                websiteId: website_id,
                ...(page_filter ? { pageFilter: page_filter } : {}),
              }),
            browserOperationLock,
          ),
  );

  server.registerTool(
    "get_website_map",
    {
      description: "Retrieve the most recently cached Website Map for a Squarespace website, scoped to the selected connection. Returns null if no map has been generated yet for that connection. Use inspect_entire_website to generate a map first.",
      inputSchema: websiteIdSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, connection_id }) =>
      runTool("get_website_map", async () => {
        if (binding) {
          const context = await binding.runner.resolve(connection_id);
          const cached = binding.cache.get(website_id, context.connectionId);
          return {
            connectionId: context.connectionId,
            cms: context.cms,
            ...(cached
              ? {
                  cached: true,
                  cachedAt: cached.cachedAt,
                  isPartial: cached.isPartial,
                  map: cached.map,
                }
              : {
                  cached: false,
                  map: null,
                  message:
                    "No cached Website Map exists for this connection. Run inspect_entire_website first.",
                }),
          };
        }
        const cached = reconnaissance.cache.get(website_id);
        if (!cached) {
          return { cached: false, map: null, message: "No cached Website Map exists. Run inspect_entire_website first." };
        }
        return {
          cached: true,
          cachedAt: cached.cachedAt,
          isPartial: cached.isPartial,
          map: cached.map,
        };
      }),
  );
}

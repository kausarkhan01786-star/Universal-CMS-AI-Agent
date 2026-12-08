import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BrowserOperationLock } from "../browser/browser-operation-lock.js";
import type { SquarespaceBrowserService } from "../browser/squarespace-browser.service.js";
import type { SquarespaceSettingsInspection } from "../browser/squarespace-navigation-seo-settings.service.js";
import { SETTINGS_CATEGORY_IDS } from "../browser/squarespace-navigation-seo-settings.service.js";
import {
  optionalConnectionIdField,
  scopedResult,
  type BoundConnectionRunner,
} from "./connection-bound.js";
import {
  outputSchema,
  readOnlyAnnotations,
  runTool as executeTool,
} from "./tool-helpers.js";

const websiteInput = z.object({
  website_id: z.string().trim().min(1).describe("ID returned by list_websites."),
  ...optionalConnectionIdField,
});
const pageInput = websiteInput.extend({
  page_id: z.string().trim().min(1).describe("ID returned by list_pages."),
});
const optionalPageInput = websiteInput.extend({
  page_id: z.string().trim().min(1).optional().describe("Optional page ID returned by list_pages."),
});

export interface NavigationSeoToolsBinding {
  readonly runner: BoundConnectionRunner;
  readonly makeInspection: (
    browser: SquarespaceBrowserService,
  ) => SquarespaceSettingsInspection;
}

export function registerNavigationSeoSettingsTools(
  server: McpServer,
  inspection: SquarespaceSettingsInspection,
  browserOperationLock: BrowserOperationLock,
  binding?: NavigationSeoToolsBinding,
): void {
  const runBoundInspectionTool = (
    toolName: string,
    connectionId: string | undefined,
    action: (svc: SquarespaceSettingsInspection) => Promise<unknown>,
  ) =>
    binding
      ? executeTool(toolName, async () =>
          scopedResult(
            await binding.runner.run(connectionId, (browser) =>
              action(binding.makeInspection(browser)),
            ),
          ),
        )
      : executeTool(toolName, () => action(inspection), browserOperationLock);

  server.registerTool(
    "inspect_settings_category",
    {
      description: "Inspect safely readable, visible Squarespace settings values for one category. Sensitive, masked, hidden, and unsupported values are excluded; no settings are changed. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: websiteInput.extend({
        category_id: z.enum(SETTINGS_CATEGORY_IDS),
      }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, category_id, connection_id }) =>
      runBoundInspectionTool("inspect_settings_category", connection_id, (svc) => svc.inspectSettingsCategory(website_id, category_id)),
  );

  server.registerTool(
    "list_main_navigation",
    {
      description: "List the hierarchical Main Navigation items and their observed page metadata. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: websiteInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, connection_id }) =>
      runBoundInspectionTool("list_main_navigation", connection_id, (svc) => svc.listMainNavigation(website_id)),
  );

  server.registerTool(
    "list_footer_navigation",
    {
      description: "List the hierarchical Footer Navigation items and their observed page metadata. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: websiteInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, connection_id }) =>
      runBoundInspectionTool("list_footer_navigation", connection_id, (svc) => svc.listFooterNavigation(website_id)),
  );

  server.registerTool(
    "inspect_navigation_item",
    {
      description: "Inspect one Pages-panel item, including its type, hierarchy, sibling order, URL, and visibility metadata. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: pageInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundInspectionTool("inspect_navigation_item", connection_id, (svc) => svc.inspectNavigationItem(website_id, page_id)),
  );

  server.registerTool(
    "inspect_navigation_links",
    {
      description: "Inspect rendered header navigation and footer links for a page. Defaults to the website homepage; Squarespace Pages-panel hierarchy remains the authoritative ordering source. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: optionalPageInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundInspectionTool("inspect_navigation_links", connection_id, (svc) => svc.inspectNavigationLinks(website_id, page_id)),
  );

  server.registerTool(
    "inspect_page_seo",
    {
      description: "Inspect page SEO settings and rendered HTML metadata, labeling each value by its source. Homepage values may inherit from website Search Appearance. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: pageInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundInspectionTool("inspect_page_seo", connection_id, (svc) => svc.inspectPageSeo(website_id, page_id)),
  );

  server.registerTool(
    "get_page_meta_title",
    {
      description: "Return the page-specific SEO title, website title format where applicable, and rendered HTML title with source labels. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: pageInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundInspectionTool("get_page_meta_title", connection_id, (svc) => svc.getPageMetaTitle(website_id, page_id)),
  );

  server.registerTool(
    "get_page_meta_description",
    {
      description: "Return the page-specific SEO description, website description where applicable, and rendered HTML description with source labels. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: pageInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundInspectionTool("get_page_meta_description", connection_id, (svc) => svc.getPageMetaDescription(website_id, page_id)),
  );

  server.registerTool(
    "inspect_page_slug",
    {
      description: "Read the visible URL Slug field and resolved page URL from Squarespace page settings. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: pageInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundInspectionTool("inspect_page_slug", connection_id, (svc) => svc.inspectPageSlug(website_id, page_id)),
  );

  server.registerTool(
    "inspect_social_sharing_settings",
    {
      description: "Inspect observed site-wide and optional page-specific social image settings without reading or changing image uploads. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: optionalPageInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundInspectionTool("inspect_social_sharing_settings", connection_id, (svc) => svc.inspectSocialSharingSettings(website_id, page_id)),
  );

  server.registerTool(
    "inspect_page_indexing_settings",
    {
      description: "Read the page's Hide from Search Results setting, page enabled status, and rendered robots metadata. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: pageInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundInspectionTool("inspect_page_indexing_settings", connection_id, (svc) => svc.inspectPageIndexingSettings(website_id, page_id)),
  );

  server.registerTool(
    "inspect_website_settings",
    {
      description: "List observed Squarespace Website settings categories and settings cards without opening edit forms. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: websiteInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, connection_id }) =>
      runBoundInspectionTool("inspect_website_settings", connection_id, (svc) => svc.inspectWebsiteSettings(website_id)),
  );

  server.registerTool(
    "inspect_domain_settings",
    {
      description: "Inspect the Domains & Email settings overview. Returns an explicit unavailable status when Squarespace does not expose configured domain records. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: websiteInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, connection_id }) =>
      runBoundInspectionTool("inspect_domain_settings", connection_id, (svc) => svc.inspectDomainSettings(website_id)),
  );

  server.registerTool(
    "inspect_site_information",
    {
      description: "Read the site name and website URL from the authenticated Squarespace website listing; does not return account-owner information. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: websiteInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, connection_id }) =>
      runBoundInspectionTool("inspect_site_information", connection_id, (svc) => svc.inspectSiteInformation(website_id)),
  );

  server.registerTool(
    "inspect_favicon",
    {
      description: "Inspect observed favicon upload controls and visible preview count without accessing account or upload data. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: websiteInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, connection_id }) =>
      runBoundInspectionTool("inspect_favicon", connection_id, (svc) => svc.inspectFavicon(website_id)),
  );

  server.registerTool(
    "inspect_social_links",
    {
      description: "Inspect configured public social links and omit email links and private account information. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: websiteInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, connection_id }) =>
      runBoundInspectionTool("inspect_social_links", connection_id, (svc) => svc.inspectSocialLinks(website_id)),
  );

  server.registerTool(
    "inspect_language_settings",
    {
      description: "Inspect the visible Site Languages setting and explicitly identify a language value that Squarespace does not expose. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: websiteInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, connection_id }) =>
      runBoundInspectionTool("inspect_language_settings", connection_id, (svc) => svc.inspectLanguageSettings(website_id)),
  );

  server.registerTool(
    "inspect_timezone_settings",
    {
      description: "Read the visible country, time zone, and measurement standard from Squarespace Regional Settings. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: websiteInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, connection_id }) =>
      runBoundInspectionTool("inspect_timezone_settings", connection_id, (svc) => svc.inspectTimezoneSettings(website_id)),
  );
}

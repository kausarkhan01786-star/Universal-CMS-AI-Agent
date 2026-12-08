import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PageBackupService } from "../backups/page-backup.service.js";
import { BrowserOperationLock } from "../browser/browser-operation-lock.js";
import type { SquarespaceBrowserService } from "../browser/squarespace-browser.service.js";
import { SquarespacePagesService } from "../browser/squarespace-pages.service.js";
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

const connectionOnlySchema = z.object({ ...optionalConnectionIdField });
const websiteIdSchema = z.object({
  website_id: z.string().trim().min(1).describe("ID returned by list_websites."),
  ...optionalConnectionIdField,
});
const pageInputSchema = websiteIdSchema.extend({
  page_id: z.string().trim().min(1).describe("ID returned by list_pages."),
});
const sectionInputSchema = pageInputSchema.extend({
  section_id: z.string().trim().min(1).describe("Section ID returned by list_page_sections."),
});
const snapshotInputSchema = pageInputSchema;
const snapshotIdSchema = z.object({
  snapshot_id: z.string().uuid().describe("Snapshot UUID returned by create_page_snapshot or list_snapshots."),
});
const listPagesSchema = websiteIdSchema.extend({
  group: z.enum(["main_navigation", "footer_navigation", "not_linked", "other"]).optional(),
});

export interface PagesToolsBinding {
  readonly runner: BoundConnectionRunner;
  readonly makePages: (browser: SquarespaceBrowserService) => SquarespacePagesService;
  readonly makeBackups: (
    browser: SquarespaceBrowserService,
    pages: SquarespacePagesService,
  ) => PageBackupService;
}

export function registerPagesTools(
  server: McpServer,
  pages: SquarespacePagesService,
  backups: PageBackupService,
  browserOperationLock: BrowserOperationLock,
  binding?: PagesToolsBinding,
): void {
  const runBoundPagesTool = (
    toolName: string,
    connectionId: string | undefined,
    action: (svc: SquarespacePagesService) => Promise<unknown>,
  ) =>
    binding
      ? runTool(toolName, async () =>
          scopedResult(
            await binding.runner.run(connectionId, (browser) =>
              action(binding.makePages(browser)),
            ),
          ),
        )
      : runTool(toolName, () => action(pages), browserOperationLock);

  server.registerTool(
    "list_websites",
    {
      description: "List Squarespace websites available in the selected connection's authenticated browser session. Connection-bound: runs on the selected connection and the result carries connectionId and cms.",
      inputSchema: connectionOnlySchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id }) =>
      runBoundPagesTool("list_websites", connection_id, (svc) => svc.listWebsites()),
  );

  server.registerTool(
    "list_pages",
    {
      description: "Read page names, URLs, types, navigation groups, nesting, and enabled status for a Squarespace website. Connection-bound: runs on the selected connection and the result carries connectionId and cms.",
      inputSchema: listPagesSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, group, connection_id }) =>
      runBoundPagesTool("list_pages", connection_id, (svc) => svc.listPages(website_id, group)),
  );

  server.registerTool(
    "get_page_details",
    {
      description: "Read the visible settings and navigation details for one Squarespace page. Connection-bound: runs on the selected connection and the result carries connectionId and cms.",
      inputSchema: pageInputSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundPagesTool("get_page_details", connection_id, (svc) => svc.getPageDetails(website_id, page_id)),
  );

  server.registerTool(
    "get_page_url",
    {
      description: "Return the internal Squarespace URL slug resolved for one page. Connection-bound: runs on the selected connection and the result carries connectionId and cms.",
      inputSchema: pageInputSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundPagesTool("get_page_url", connection_id, (svc) => svc.getPageUrl(website_id, page_id)),
  );

  server.registerTool(
    "get_navigation_structure",
    {
      description: "Return Main Navigation, Footer Navigation, and Not Linked pages as a nested tree. Connection-bound: runs on the selected connection and the result carries connectionId and cms.",
      inputSchema: websiteIdSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, connection_id }) =>
      runBoundPagesTool("get_navigation_structure", connection_id, (svc) => svc.getNavigationStructure(website_id)),
  );

  server.registerTool(
    "list_not_linked_pages",
    {
      description: "List pages in Squarespace's Not Linked group, including nested pages. Connection-bound: runs on the selected connection and the result carries connectionId and cms.",
      inputSchema: websiteIdSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, connection_id }) =>
      runBoundPagesTool("list_not_linked_pages", connection_id, (svc) => svc.listNotLinkedPages(website_id)),
  );

  server.registerTool(
    "list_page_sections",
    {
      description: "List visible section IDs, themes, layouts, headings, and observed block identifiers for one page. Connection-bound: runs on the selected connection and the result carries connectionId and cms.",
      inputSchema: pageInputSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundPagesTool("list_page_sections", connection_id, (svc) => svc.listPageSections(website_id, page_id)),
  );

  server.registerTool(
    "inspect_section",
    {
      description: "Inspect one visible Squarespace section and its observed blocks without editing or publishing it. Connection-bound: runs on the selected connection and the result carries connectionId and cms.",
      inputSchema: sectionInputSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, section_id, connection_id }) =>
      runBoundPagesTool("inspect_section", connection_id, (svc) => svc.inspectSection(website_id, page_id, section_id)),
  );

  server.registerTool(
    "inspect_mobile_responsive",
    {
      description: "Compare rendered section widths and horizontal overflow at the current desktop size and a 390x844 mobile viewport. Connection-bound: runs on the selected connection and the result carries connectionId and cms.",
      inputSchema: pageInputSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundPagesTool("inspect_mobile_responsive", connection_id, (svc) => svc.inspectMobileResponsive(website_id, page_id)),
  );

  server.registerTool(
    "inspect_page_sections",
    {
      description: "Inspect visible content sections on one Squarespace page without editing or publishing it. Connection-bound: runs on the selected connection and the result carries connectionId and cms.",
      inputSchema: pageInputSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundPagesTool("inspect_page_sections", connection_id, (svc) => svc.inspectPageSections(website_id, page_id)),
  );

  server.registerTool(
    "create_page_snapshot",
    {
      description: "Save a local JSON snapshot of the inspected page and capture a full-page screenshot plus individual section screenshots where available. Does not modify or publish the Squarespace website. Connection-bound: inspection runs on the selected connection and the result carries connectionId and cms.",
      inputSchema: snapshotInputSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      binding
        ? runTool("create_page_snapshot", async () =>
            scopedResult(
              await binding.runner.run(connection_id, (browser) => {
                const boundPages = binding.makePages(browser);
                return binding
                  .makeBackups(browser, boundPages)
                  .createPageSnapshot(website_id, page_id);
              }),
            ),
          )
        : runTool(
            "create_page_snapshot",
            () => backups.createPageSnapshot(website_id, page_id),
            browserOperationLock,
          ),
  );

  server.registerTool(
    "list_snapshots",
    {
      description: "List locally saved page snapshots and their captured screenshot counts. Local files only; not connection-bound.",
      inputSchema: z.object({}),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async () => runTool("list_snapshots", () => backups.listSnapshots()),
  );

  server.registerTool(
    "get_snapshot",
    {
      description: "Read a validated local page snapshot by UUID. Local files only; not connection-bound.",
      inputSchema: snapshotIdSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ snapshot_id }) =>
      runTool("get_snapshot", () => backups.getSnapshot(snapshot_id)),
  );
}

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BrowserOperationLock } from "../browser/browser-operation-lock.js";
import type { SquarespaceBrowserService } from "../browser/squarespace-browser.service.js";
import { SquarespaceDesignService } from "../browser/squarespace-design.service.js";
import {
  optionalConnectionIdField,
  scopedResult,
  type BoundConnectionRunner,
} from "./connection-bound.js";
import { outputSchema, readOnlyAnnotations, runTool } from "./tool-helpers.js";

const websiteInput = z.object({
  website_id: z.string().trim().min(1).describe("ID returned by list_websites."),
  ...optionalConnectionIdField,
});
const pageInput = websiteInput.extend({
  page_id: z.string().trim().min(1).describe("ID returned by list_pages."),
});
const sectionInput = pageInput.extend({
  section_id: z.string().trim().min(1).describe("Section ID returned by list_page_sections."),
});
const blockInput = pageInput.extend({
  block_id: z.string().trim().min(1).describe("Block ID returned by list_content_blocks."),
});

export interface DesignToolsBinding {
  readonly runner: BoundConnectionRunner;
  readonly makeDesign: (
    browser: SquarespaceBrowserService,
  ) => SquarespaceDesignService;
}

export function registerDesignTools(
  server: McpServer,
  design: SquarespaceDesignService,
  browserOperationLock: BrowserOperationLock,
  binding?: DesignToolsBinding,
): void {
  const runBoundDesignTool = (
    toolName: string,
    connectionId: string | undefined,
    action: (svc: SquarespaceDesignService) => Promise<unknown>,
  ) =>
    binding
      ? runTool(toolName, async () =>
          scopedResult(
            await binding.runner.run(connectionId, (browser) =>
              action(binding.makeDesign(browser)),
            ),
          ),
        )
      : runTool(toolName, () => action(design), browserOperationLock);

  server.registerTool(
    "inspect_design_settings",
    {
      description: "Inspect the Squarespace Site Styles settings screen without changing or saving settings. Returns a structured error if the UI does not expose inspectable controls. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: websiteInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, connection_id }) =>
      runBoundDesignTool("inspect_design_settings", connection_id, (svc) => svc.inspectDesignSettings(website_id)),
  );

  server.registerTool(
    "inspect_site_styles",
    {
      description: "Inspect visible Squarespace Site Styles controls. This does not save design changes. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: websiteInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, connection_id }) =>
      runBoundDesignTool("inspect_site_styles", connection_id, (svc) => svc.inspectSiteStyles(website_id)),
  );

  server.registerTool(
    "inspect_typography",
    {
      description: "Read computed typography from visible headings and text on the selected rendered page; these are page styles, not a complete site-wide font preset catalog. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: pageInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundDesignTool("inspect_typography", connection_id, (svc) => svc.inspectTypography(website_id, page_id)),
  );

  server.registerTool(
    "inspect_color_themes",
    {
      description: "Read observed section theme IDs and computed rendered colors for the selected page, not the full site-wide palette editor. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: pageInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundDesignTool("inspect_color_themes", connection_id, (svc) => svc.inspectColorThemes(website_id, page_id)),
  );

  server.registerTool(
    "inspect_button_styles",
    {
      description: "Read computed styles for visible semantic buttons on the rendered page; styled links and site-wide button presets are not inferred. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: pageInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundDesignTool("inspect_button_styles", connection_id, (svc) => svc.inspectButtonStyles(website_id, page_id)),
  );

  server.registerTool(
    "inspect_section_settings",
    {
      description: "Inspect rendered section theme, layout, dimensions, and computed colors without opening editing controls. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: sectionInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, section_id, connection_id }) =>
      runBoundDesignTool("inspect_section_settings", connection_id, (svc) => svc.inspectSectionSettings(website_id, page_id, section_id)),
  );

  server.registerTool(
    "list_content_blocks",
    {
      description: "List blocks observed on the selected rendered page, preserving raw Squarespace block types and definition names. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: pageInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundDesignTool("list_content_blocks", connection_id, (svc) => svc.listContentBlocks(website_id, page_id)),
  );

  server.registerTool(
    "inspect_content_block",
    {
      description: "Inspect a block's observed ID, raw type, definition name, containing section, and visible text without opening its editor. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: blockInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, block_id, connection_id }) =>
      runBoundDesignTool("inspect_content_block", connection_id, (svc) => svc.inspectContentBlock(website_id, page_id, block_id)),
  );

  server.registerTool(
    "get_block_edit_schema",
    {
      description: "Request the observed edit form schema for a block. Returns an explicit error when Squarespace does not expose a verified editor schema. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: blockInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, block_id, connection_id }) =>
      runBoundDesignTool("get_block_edit_schema", connection_id, (svc) => svc.getBlockEditSchema(website_id, page_id, block_id)),
  );

  server.registerTool(
    "list_available_block_types",
    {
      description: "List block type identifiers observed on the selected rendered page. This is not an exhaustive add-block catalog. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: pageInput,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, connection_id }) =>
      runBoundDesignTool("list_available_block_types", connection_id, (svc) => svc.listAvailableBlockTypes(website_id, page_id)),
  );
}

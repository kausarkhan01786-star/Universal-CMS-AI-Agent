import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebsiteUnderstandingService } from "../understanding/website-understanding.service.js";
import type { TargetResolutionRequest } from "../understanding/semantic-types.js";
import { BrowserOperationLock } from "../browser/browser-operation-lock.js";
import { SquarespaceBrowserService } from "../browser/squarespace-browser.service.js";
import { SquarespacePagesService } from "../browser/squarespace-pages.service.js";
import { SquarespaceDesignService } from "../browser/squarespace-design.service.js";
import {
  optionalConnectionIdField,
  scopedResult,
  type BoundConnectionRunner,
} from "./connection-bound.js";
import { makeReconnaissanceService } from "./reconnaissance-tools.js";
import {
  outputSchema,
  readOnlyAnnotations,
  runTool,
} from "./tool-helpers.js";

const websiteIdSchema = z.object({
  website_id: z.string().trim().min(1).describe("ID returned by list_websites."),
  ...optionalConnectionIdField,
});

const understandWebsiteSchema = websiteIdSchema.extend({
  page_filter: z.array(z.string().trim().min(1)).optional().describe("Optional list of page IDs to inspect. If omitted, all pages are inspected."),
  include_screenshots: z.boolean().default(false).describe("Whether to include screenshot references in the website map."),
});

const selectTargetSchema = websiteIdSchema.extend({
  query: z.string().min(1).max(500).describe("Natural language request describing what to edit (e.g., 'redesign my homepage hero section', 'change the contact form button text')."),
  context_page_id: z.string().trim().min(1).optional().describe("Optional current page ID for context."),
  context_section_id: z.string().trim().min(1).optional().describe("Optional current section ID for context."),
  user_intent: z.enum(["create", "edit", "delete", "move", "style", "inspect"]).optional().describe("Optional hint about the intended action type."),
});

const generateEditPlanSchema = websiteIdSchema.extend({
  request: z.string().min(1).max(1000).describe("Natural language description of the desired edit (e.g., 'Redesign my homepage hero section and make it look more professional')."),
  context_page_id: z.string().trim().min(1).optional().describe("Optional current page ID for context."),
  context_section_id: z.string().trim().min(1).optional().describe("Optional current section ID for context."),
  user_intent: z.enum(["create", "edit", "delete", "move", "style", "inspect"]).optional().describe("Optional hint about the intended action type."),
});

const capabilityReportSchema = websiteIdSchema;

export interface UnderstandingToolsBinding {
  readonly runner: BoundConnectionRunner;
  /** Full service bound to one connection's browser runtime. */
  readonly makeUnderstanding: (
    browser: SquarespaceBrowserService,
    connectionId: string,
  ) => WebsiteUnderstandingService;
  /**
   * Cache-only service scoped to one connection, for target/plan/report
   * reads that must never reuse another connection's cached website map.
   */
  readonly cachedUnderstanding: (
    connectionId: string,
  ) => WebsiteUnderstandingService;
}

function targetContext(
  contextPageId: string | undefined,
  contextSectionId: string | undefined,
  userIntent: string | undefined,
): NonNullable<TargetResolutionRequest["context"]> {
  const context: NonNullable<TargetResolutionRequest["context"]> = {
    currentPageId: contextPageId ?? undefined,
    currentSectionId: contextSectionId ?? undefined,
  };
  if (userIntent) {
    context.userIntent = userIntent as "create" | "style" | "edit" | "delete" | "move" | "inspect";
  }
  return context;
}

export function registerUnderstandingTools(
  server: McpServer,
  browser: SquarespaceBrowserService,
  pages: SquarespacePagesService,
  design: SquarespaceDesignService,
  browserOperationLock: BrowserOperationLock,
  binding?: UnderstandingToolsBinding,
): void {
  const reconnaissance = makeReconnaissanceService(browser, pages, design);
  const understandingService = new WebsiteUnderstandingService({
    reconnaissance,
    cache: reconnaissance.cache,
  });

  server.registerTool(
    "understand_website",
    {
      description: "Perform comprehensive semantic analysis of a Squarespace website. Builds on inspect_entire_website to classify pages, sections, and blocks by their purpose (hero, features, testimonials, contact_form, etc.), identify editable elements, and provide a structured Website Understanding with confidence scores. Does not modify or publish anything. Connection-bound: runs on the selected connection; result carries connectionId and cms.",
      inputSchema: understandWebsiteSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_filter, connection_id }) => {
      const run = async (service: WebsiteUnderstandingService) => {
        const result = await service.understandWebsite({
          websiteId: website_id,
          ...(page_filter ? { pageFilter: page_filter } : {}),
        });
        return {
          understanding: result.understanding,
          reconnaissance: {
            pagesInspected: result.reconnaissanceResult.pagesInspected,
            pagesFailed: result.reconnaissanceResult.pagesFailed,
            pagesTruncated: result.reconnaissanceResult.pagesTruncated,
            durationMs: result.reconnaissanceResult.durationMs,
          },
        };
      };
      return binding
        ? runTool("understand_website", async () =>
            scopedResult(
              await binding.runner.run(connection_id, (boundBrowser, context) =>
                run(binding.makeUnderstanding(boundBrowser, context.connectionId)),
              ),
            ),
          )
        : runTool("understand_website", () => run(understandingService), browserOperationLock);
    },
  );

  server.registerTool(
    "select_target",
    {
      description: "Resolve a natural language request to specific page, section, and block targets using the selected connection's cached website map. Returns ranked candidates with confidence scores, evidence, and ambiguity detection. Use before generating an edit plan.",
      inputSchema: selectTargetSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, query, context_page_id, context_section_id, user_intent, connection_id }) =>
      runTool("select_target", async () => {
        const context = targetContext(context_page_id, context_section_id, user_intent);
        if (binding) {
          const bound = await binding.runner.resolve(connection_id);
          const result = await binding
            .cachedUnderstanding(bound.connectionId)
            .selectTarget({ websiteId: website_id, naturalLanguageQuery: query, context });
          return { connectionId: bound.connectionId, cms: bound.cms, ...result };
        }
        return understandingService.selectTarget({
          websiteId: website_id,
          naturalLanguageQuery: query,
          context,
        });
      }),
  );

  server.registerTool(
    "generate_edit_plan",
    {
      description: "Generate a structured, actionable editing plan from a natural language request using the selected connection's cached website map. Resolves the target, identifies supported operations, estimates browser actions, lists required approvals, and reports unsupported operations honestly. Does not execute any changes. Plan execution binding arrives in Milestone 4.",
      inputSchema: generateEditPlanSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, request, context_page_id, context_section_id, user_intent, connection_id }) =>
      runTool("generate_edit_plan", async () => {
        const context = targetContext(context_page_id, context_section_id, user_intent);
        if (binding) {
          const bound = await binding.runner.resolve(connection_id);
          const plan = await binding
            .cachedUnderstanding(bound.connectionId)
            .generateEditPlan(website_id, request, context);
          return { connectionId: bound.connectionId, cms: bound.cms, ...plan };
        }
        return understandingService.generateEditPlan(website_id, request, context);
      }),
  );

  server.registerTool(
    "get_capability_report",
    {
      description: "Report the honest editing capabilities for a website based on the selected connection's cached website map. Lists supported operations with their required scopes and limitations, unsupported operations with reasons, and counts of editable elements.",
      inputSchema: capabilityReportSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, connection_id }) =>
      runTool("get_capability_report", async () => {
        if (binding) {
          const bound = await binding.runner.resolve(connection_id);
          const report = await binding
            .cachedUnderstanding(bound.connectionId)
            .getCapabilityReport(website_id);
          if (!report) {
            return {
              connectionId: bound.connectionId,
              cms: bound.cms,
              error: "No cached website map for this connection. Run understand_website or inspect_entire_website first.",
            };
          }
          return { connectionId: bound.connectionId, cms: bound.cms, ...report };
        }
        const report = await understandingService.getCapabilityReport(website_id);
        if (!report) {
          return { error: "No cached website map. Run understand_website or inspect_entire_website first." };
        }
        return report;
      }),
  );
}

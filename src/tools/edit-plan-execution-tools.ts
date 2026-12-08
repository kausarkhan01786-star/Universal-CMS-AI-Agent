import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { EditPlanExecutionService } from "../execution/edit-plan-execution.service.js";
import { clientBriefSchema } from "../workflow/workflow-types.js";
import { outputSchema, runTool as executeTool } from "./tool-helpers.js";
import type { SquarespaceBrowserService } from "../browser/squarespace-browser.service.js";
import type { ConnectionContext } from "../connections/connection-types.js";
import {
  LEGACY_UNBOUND_NOTE,
  optionalConnectionIdField,
  scopedResult,
  type BoundConnectionRunner,
} from "./connection-bound.js";

export interface EditPlanToolBinding {
  readonly runner: BoundConnectionRunner;
  readonly forContext: (
    browser: SquarespaceBrowserService,
    context: ConnectionContext,
  ) => EditPlanExecutionService;
}


const pagePurposeSchema = z.enum([
  "homepage", "about", "services", "portfolio", "projects", "blog", "contact",
  "pricing", "team", "testimonials", "faq", "privacy_policy", "terms_of_service",
  "404", "search", "custom",
]);
const sectionPurposeSchema = z.enum([
  "hero", "features", "benefits", "testimonials", "pricing_table", "contact_form",
  "newsletter_signup", "team_members", "portfolio_grid", "logo_bar", "stats_counter",
  "cta_banner", "video_embed", "image_gallery", "text_content", "divider", "spacer",
  "custom",
]);
const blockPurposeSchema = z.enum([
  "heading", "subheading", "body_text", "button_primary", "button_secondary", "image",
  "video", "icon", "form_field", "form_submit", "social_link", "navigation_link", "logo",
  "stat_number", "stat_label", "testimonial_quote", "testimonial_author", "custom",
]);

const targetCandidateSchema = z.object({
  pageId: z.string().min(1),
  pageName: z.string().min(1),
  pagePurpose: pagePurposeSchema,
  sectionId: z.string().min(1).optional(),
  sectionPurpose: sectionPurposeSchema.optional(),
  blockId: z.string().min(1).optional(),
  blockPurpose: blockPurposeSchema.optional(),
  blockPurposeConfidence: z.number().min(0).max(1).optional(),
  confidence: z.number().min(0).max(1),
  evidence: z.array(z.string()),
  reason: z.string(),
}).strict();

export const editPlanInputSchema = z.object({
  planId: z.string().min(1),
  websiteId: z.string().min(1),
  naturalLanguageRequest: z.string().min(1),
  targetResolution: z.object({
    query: z.string(),
    candidates: z.array(targetCandidateSchema),
    primaryTarget: targetCandidateSchema.nullable(),
    isAmbiguous: z.boolean(),
    ambiguityReason: z.string().optional(),
    requiresClarification: z.boolean(),
    clarificationQuestions: z.array(z.string()).optional(),
  }).strict(),
  steps: z.array(z.object({
    id: z.string().min(1),
    order: z.number().int().positive(),
    action: z.enum([
      "create_section", "edit_text", "edit_button", "edit_image", "add_block",
      "delete_block", "move_block", "style_section", "style_block",
    ]),
    target: z.object({
      pageId: z.string().min(1),
      sectionId: z.string().min(1).optional(),
      blockId: z.string().min(1).optional(),
    }).strict(),
    description: z.string(),
    payload: z.record(z.string(), z.unknown()),
    requiredScopes: z.array(z.string()),
    estimatedBrowserActions: z.number().int().nonnegative(),
    supported: z.boolean(),
    limitation: z.string().optional(),
    dependsOn: z.array(z.string()).optional(),
  }).strict()).max(10),
  totalEstimatedBrowserActions: z.number().int().nonnegative(),
  requiredApprovals: z.array(z.object({
    scope: z.string(),
    description: z.string(),
  }).strict()),
  warnings: z.array(z.string()),
  unsupportedOperations: z.array(z.string()),
  createdAt: z.string().datetime(),
}).strict();

export const executeEditPlanInputSchema = z.object({
  website_id: z.string().trim().min(1),
  edit_plan: editPlanInputSchema,
  brief: clientBriefSchema,
  timeout_ms: z.number().int().min(1_000).max(600_000).default(180_000),
  max_browser_actions: z.number().int().min(1).max(500).default(100),
}).strict();

export function registerEditPlanExecutionTools(
  server: McpServer,
  execution: EditPlanExecutionService,
  binding?: BoundConnectionRunner | EditPlanToolBinding,
): void {
  const bound =
    binding !== undefined && "forContext" in binding ? binding : undefined;
  const guard = bound?.runner ??
    (binding as BoundConnectionRunner | undefined);
  const runTool = (toolName: string, action: () => Promise<unknown>) =>
    executeTool(toolName, async () => {
      if (!bound) guard?.assertLegacyToolAllowed(toolName);
      return action();
    });
  server.registerTool(
    "execute_edit_plan",
    {
      description:
        "Execute a generated edit plan through the existing Squarespace workflow, page backup, Save verification, and explicit human approval. Only native text section/block operations are connected; unsupported steps fail closed. Publish is never performed. " +
        (bound
          ? "Connection-bound: planning, approval, execution, and verification all run under the selected connection and cannot be replayed under another."
          : LEGACY_UNBOUND_NOTE),
      inputSchema: bound
        ? executeEditPlanInputSchema.extend(optionalConnectionIdField)
        : executeEditPlanInputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      const { website_id, edit_plan, brief, timeout_ms, max_browser_actions } =
        input;
      const connectionId = (input as { connection_id?: string }).connection_id;
      return runTool("execute_edit_plan", async () => {
        const options = {
          websiteId: website_id,
          cms: "squarespace",
          brief,
          timeoutMs: timeout_ms,
          maxBrowserActions: max_browser_actions,
        };
        if (!bound) return execution.executeEditPlan(edit_plan, options);
        return scopedResult(
          await bound.runner.run(connectionId, (browser, context) =>
            bound.forContext(browser, context).executeEditPlan(edit_plan, options),
          ),
        );
      });
    },
  );
}

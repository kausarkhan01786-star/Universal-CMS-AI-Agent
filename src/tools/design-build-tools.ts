import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { BrowserOperationLock } from "../browser/browser-operation-lock.js";
import type { SquarespaceBrowserService } from "../browser/squarespace-browser.service.js";
import type { SquarespacePagesService } from "../browser/squarespace-pages.service.js";
import { validatePageBlueprint } from "../design-build/page-blueprint.js";
import {
  DesignBuildPlanError,
  planDesignBuild,
  selectBlueprintPage,
  type CurrentPageSummary,
} from "../design-build/design-build-planner.js";
import type { DesignSectionExecutor } from "../design-build/design-section-execution.js";
import {
  LEGACY_UNBOUND_NOTE,
  optionalConnectionIdField,
  scopedResult,
  type BoundConnectionRunner,
} from "./connection-bound.js";
import {
  outputSchema,
  readOnlyAnnotations,
  runTool,
} from "./tool-helpers.js";

/**
 * Design-build tools (docs/design-build-plan.md Phases 1-2):
 *
 * - plan_design_build: validate a Page Blueprint, inspect the target
 *   page read-only, return an ordered execution plan + capability gaps
 *   + blueprint hash. Planning only; never mutates; no approval.
 * - execute_design_section: execute ONE blueprint section (first
 *   heading words and/or first text block as plain native Text Blocks
 *   in a new bottom section). Approval-bound to connection + site +
 *   page + blueprint hash + section, snapshot-first, Save verified by
 *   re-inspection, never Publish. Heading styling and button blocks
 *   have no verified editor control and are returned as remainder,
 *   never faked. Fixture/mock-verified only; not live-verified.
 *
 * Connection-bound exactly like the discovery/mutation tools: explicit
 * connection_id, then this session's selection, then the unique
 * connected connection; anything ambiguous fails closed. Blueprint
 * validation, hash check, and page selection run before any browser
 * access, so an invalid blueprint never touches a site.
 */

export interface DesignBuildToolsBinding {
  readonly runner: BoundConnectionRunner;
  readonly makePages: (
    browser: SquarespaceBrowserService,
  ) => SquarespacePagesService;
  /** Executor bound to one connection's browser runtime. */
  readonly makeExecutor?: (
    browser: SquarespaceBrowserService,
  ) => DesignSectionExecutor;
}

const planDesignBuildInputSchema = z
  .object({
    website_id: z.string().trim().min(1).describe("ID returned by list_websites."),
    page_id: z.string().trim().min(1).describe("ID returned by list_pages."),
    blueprint: z
      .unknown()
      .describe(
        "Page Blueprint v1 object: { blueprintVersion: 1, site: { name?, palette?: ['#RRGGBB'], fonts?: { heading?, body?, additional? } }, pages: [{ slug, title, role?, sections: [{ id, kind?, theme?: 'light'|'dark'|'accent', background?: '#RRGGBB', blocks: [...] }] }], assets?: [{ ref, origin: 'client-supplied'|'placeholder'|'stock'|'ai-generated' }], notes? }. Blocks are discriminated by kind: heading {level 1-4, text, source}, text {text, source}, image {assetRef, alt?}, button {label, href, style?}, spacer {size?}, divider {style?}, gallery {assetRefs}, code {language, content}. Heading/text source is 'client' | 'ai-proposed' | 'placeholder'. Unknown fields/kinds and credentials/secrets are rejected.",
      ),
    blueprint_page_slug: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Slug of the blueprint page to plan. Required when the blueprint contains more than one page; the planner never guesses the target page.",
      ),
    ...optionalConnectionIdField,
  })
  .strict();

const executeDesignSectionInputSchema = z
  .object({
    website_id: z.string().trim().min(1).describe("ID returned by list_websites."),
    page_id: z.string().trim().min(1).describe("ID returned by list_pages."),
    blueprint: z
      .unknown()
      .describe(
        "Page Blueprint v1 object (same shape as plan_design_build). Validated strictly before any browser access; credentials/secrets are rejected.",
      ),
    blueprint_page_slug: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Slug of the blueprint page containing the section. Required when the blueprint contains more than one page; the target page is never guessed.",
      ),
    section_id: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .describe("Blueprint section id to execute (one section per call)."),
    expected_blueprint_hash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional()
      .describe(
        "Blueprint hash returned by plan_design_build. If the supplied blueprint no longer hashes to this value, execution fails closed before approval.",
      ),
    ...optionalConnectionIdField,
  })
  .strict();

const MAX_EXISTING_HEADINGS = 20;

async function inspectCurrentPage(
  pages: SquarespacePagesService,
  websiteId: string,
  pageId: string,
): Promise<CurrentPageSummary> {
  const inspection = await pages.inspectPageSections(websiteId, pageId);
  return {
    websiteId: inspection.websiteId,
    pageId: inspection.pageId,
    url: inspection.url,
    sectionCount: inspection.sections.length,
    sectionsTruncated: inspection.sectionsTruncated,
    existingHeadings: inspection.sections
      .flatMap((section) => section.headings)
      .slice(0, MAX_EXISTING_HEADINGS),
  };
}

export function registerDesignBuildTools(
  server: McpServer,
  pages: SquarespacePagesService,
  browserOperationLock: BrowserOperationLock,
  binding?: DesignBuildToolsBinding,
  legacyExecutor?: DesignSectionExecutor,
): void {
  server.registerTool(
    "plan_design_build",
    {
      description:
        "Validate a Page Blueprint (mockup/instruction design), inspect the target Squarespace page read-only, and return an ordered design-build execution plan with per-item capability assessment (supported/partial/unsupported against the current capability matrix), gaps/remainder list, supported-share forecast, and the blueprint hash for later approval binding. Planning only: it does not create, edit, save, or publish anything, and needs no approval. Today only plain text placement is supported (execute_design_section builds one section: heading words + text as plain Text Blocks); heading styling, button/image/gallery/spacer/divider/code blocks, section themes/positions, and site palette/fonts are reported unsupported or partial, never faked. " +
        (binding
          ? "Connection-bound: runs on the selected connection and the result carries connectionId and cms."
          : LEGACY_UNBOUND_NOTE),
      inputSchema: planDesignBuildInputSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ website_id, page_id, blueprint, blueprint_page_slug, connection_id }) => {
      // Validate and select the blueprint page before any browser access:
      // an invalid or ambiguous blueprint never touches a site.
      const validation = validatePageBlueprint(blueprint);
      if (!validation.valid) {
        return runTool("plan_design_build", async () => ({
          planned: false,
          valid: false,
          errors: validation.errors,
          executed: false,
          saved: false,
          published: false,
          mutated: false,
          liveVerified: false,
          note: "Blueprint validation failed; the target page was not inspected and nothing was mutated. Fix the item-level errors and plan again.",
        }));
      }
      try {
        selectBlueprintPage(validation.blueprint, blueprint_page_slug);
      } catch (error) {
        if (error instanceof DesignBuildPlanError) {
          return runTool("plan_design_build", async () => ({
            planned: false,
            valid: true,
            blueprintHash: validation.blueprintHash,
            error: { code: error.code, message: error.message },
            executed: false,
            saved: false,
            published: false,
            mutated: false,
            liveVerified: false,
            note: "Blueprint page selection failed closed; the target page was not inspected and nothing was mutated.",
          }));
        }
        throw error;
      }

      const plan = async (svc: SquarespacePagesService) => {
        const currentPage = await inspectCurrentPage(svc, website_id, page_id);
        return {
          planned: true,
          valid: true,
          ...planDesignBuild({
            blueprint: validation.blueprint,
            blueprintHash: validation.blueprintHash,
            ...(blueprint_page_slug !== undefined
              ? { pageSlug: blueprint_page_slug }
              : {}),
            currentPage,
          }),
        };
      };

      return binding
        ? runTool("plan_design_build", async () =>
            scopedResult(
              await binding.runner.run(connection_id, (browser) =>
                plan(binding.makePages(browser)),
              ),
            ),
          )
        : runTool(
            "plan_design_build",
            () => plan(pages),
            browserOperationLock,
          );
    },
  );

  server.registerTool(
    "execute_design_section",
    {
      description:
        "Execute ONE Page Blueprint section on a Squarespace page: appends a NEW bottom section (below existing content, which is never moved/edited/deleted) carrying the section's first heading words and/or first text block as plain native Text Blocks on the fixed white theme. Requires trusted human approval (elicitation) bound to the exact connection, website, page, blueprint hash, section, exact texts, and remainder; a fresh page snapshot is created and verified before any editor mutation (snapshot failure aborts); Save is verified by re-inspecting page sections; Publish is never clicked. Heading level/styling and button blocks have NO verified editor control, so they are not built or faked: the button and every other unsupported item are returned in the remainder list, named in the approval proposal. Declined approval, blueprint-hash mismatch, and sections with no executable heading/text fail closed with no mutation. Result separates executed/saved/published(false)/verified. Fixture/mock-verified only; not live-verified. " +
        (binding
          ? "Connection-bound: runs on the selected connection and the result carries connectionId and cms."
          : LEGACY_UNBOUND_NOTE),
      inputSchema: executeDesignSectionInputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({
      website_id,
      page_id,
      blueprint,
      blueprint_page_slug,
      section_id,
      expected_blueprint_hash,
      connection_id,
    }) => {
      // Validate + hash-check before any browser/connection access: an
      // invalid or changed blueprint never touches a site.
      const validation = validatePageBlueprint(blueprint);
      if (!validation.valid) {
        return runTool("execute_design_section", async () => ({
          status: "invalid_blueprint",
          valid: false,
          errors: validation.errors,
          executed: false,
          saved: false,
          published: false,
          verified: false,
          liveVerified: false,
          remainder: [],
          note: "Blueprint validation failed; nothing was inspected, approved, or mutated.",
        }));
      }
      if (
        expected_blueprint_hash !== undefined &&
        expected_blueprint_hash !== validation.blueprintHash
      ) {
        return runTool("execute_design_section", async () => ({
          status: "blueprint_hash_mismatch",
          valid: true,
          blueprintHash: validation.blueprintHash,
          expectedBlueprintHash: expected_blueprint_hash,
          executed: false,
          saved: false,
          published: false,
          verified: false,
          liveVerified: false,
          remainder: [],
          error: {
            code: "BLUEPRINT_HASH_MISMATCH",
            message:
              "The blueprint changed since the plan hash was issued; re-plan and approve the exact new blueprint.",
          },
          note: "Failed closed before approval: nothing was inspected, approved, or mutated.",
        }));
      }

      const executeInput = {
        websiteId: website_id,
        pageId: page_id,
        blueprint: validation.blueprint,
        blueprintHash: validation.blueprintHash,
        ...(expected_blueprint_hash !== undefined
          ? { expectedBlueprintHash: expected_blueprint_hash }
          : {}),
        ...(blueprint_page_slug !== undefined
          ? { blueprintPageSlug: blueprint_page_slug }
          : {}),
        sectionId: section_id,
      };

      if (binding) {
        if (!binding.makeExecutor) {
          return runTool("execute_design_section", async () => ({
            status: "executor_unavailable",
            blueprintHash: validation.blueprintHash,
            executed: false,
            saved: false,
            published: false,
            verified: false,
            liveVerified: false,
            remainder: [],
            note: "No connection-bound design-section executor is wired in this session; execution fails closed and never falls back to the legacy account.",
          }));
        }
        const makeExecutor = binding.makeExecutor;
        return runTool("execute_design_section", async () => {
          const context = await binding.runner.resolve(connection_id);
          return scopedResult(
            await binding.runner.runContext(context, (browser) =>
              makeExecutor(browser).execute(executeInput),
            ),
          );
        });
      }
      if (!legacyExecutor) {
        return runTool("execute_design_section", async () => ({
          status: "executor_unavailable",
          blueprintHash: validation.blueprintHash,
          executed: false,
          saved: false,
          published: false,
          verified: false,
          liveVerified: false,
          remainder: [],
          note: "No design-section executor is wired in this session; nothing was approved or mutated.",
        }));
      }
      return runTool(
        "execute_design_section",
        () => legacyExecutor.execute(executeInput),
        browserOperationLock,
      );
    },
  );
}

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
 * plan_design_build (docs/design-build-plan.md Phase 1): validate a Page
 * Blueprint, inspect the target page read-only, and return an ordered
 * execution plan + capability gaps + blueprint hash. Planning only: it
 * never mutates, saves, or publishes, and needs no approval. Execution
 * is a later phase; every future mutation step needs approval bound to
 * connection + site + page + blueprint hash.
 *
 * Connection-bound exactly like the discovery tools: explicit
 * connection_id, then this session's selection, then the unique
 * connected connection; anything ambiguous fails closed. Blueprint
 * validation and page selection run before any browser access, so an
 * invalid blueprint never touches a site.
 */

export interface DesignBuildToolsBinding {
  readonly runner: BoundConnectionRunner;
  readonly makePages: (
    browser: SquarespaceBrowserService,
  ) => SquarespacePagesService;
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
): void {
  server.registerTool(
    "plan_design_build",
    {
      description:
        "Validate a Page Blueprint (mockup/instruction design), inspect the target Squarespace page read-only, and return an ordered design-build execution plan with per-item capability assessment (supported/partial/unsupported against the current capability matrix), gaps/remainder list, supported-share forecast, and the blueprint hash for later approval binding. Planning only: it does not create, edit, save, or publish anything, and needs no approval. Today only plain text placement is supported; heading/button/image/gallery/spacer/divider/code blocks, section themes/positions, and site palette/fonts are reported unsupported, never faked. " +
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
}

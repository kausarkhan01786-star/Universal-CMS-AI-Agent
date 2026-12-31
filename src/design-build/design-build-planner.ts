import {
  assessBlueprintCapability,
  type AssessmentItem,
  type CapabilityAssessment,
  type SupportStatus,
} from "./capability-assessment.js";
import type { BlueprintPage, PageBlueprint } from "./page-blueprint.js";

/**
 * Design-build planner (docs/design-build-plan.md Phase 1): turns a
 * validated blueprint plus a read-only inspection of the target page
 * into an ordered execution plan, an explicit remainder list, and the
 * supported-share forecast. Planning mutates nothing; execution is a
 * later phase and every mutation step still needs its own approval
 * bound to connection + site + page + blueprint hash.
 */

export class DesignBuildPlanError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "DesignBuildPlanError";
    this.code = code;
  }
}

/** Read-only summary of the inspected target page. */
export interface CurrentPageSummary {
  readonly websiteId: string;
  readonly pageId: string;
  readonly url?: string;
  readonly sectionCount: number;
  readonly sectionsTruncated: boolean;
  readonly existingHeadings: readonly string[];
}

export interface DesignBuildStep {
  readonly order: number;
  readonly itemId: string;
  readonly action: string;
  readonly status: SupportStatus;
  readonly summary: string;
  readonly via: AssessmentItem["via"];
  readonly approvalRequired: boolean;
  readonly reasons: readonly string[];
}

export interface DesignBuildPlan {
  readonly blueprintHash: string;
  readonly blueprintPage: { readonly slug: string; readonly title: string };
  readonly target: { readonly websiteId: string; readonly pageId: string };
  readonly currentPage: CurrentPageSummary;
  readonly assessment: CapabilityAssessment;
  readonly steps: readonly DesignBuildStep[];
  /** Everything not fully supported, plus standing remainder notes. */
  readonly remainder: readonly string[];
  readonly supportedShare: number;
  readonly approval: {
    readonly requiredForPlanning: false;
    readonly requiredBeforeExecution: true;
    readonly boundTo: readonly string[];
    readonly note: string;
  };
  readonly executed: false;
  readonly saved: false;
  readonly published: false;
  readonly mutated: false;
  readonly liveVerified: false;
  readonly notes: readonly string[];
}

/**
 * Select the blueprint page to plan. Fail closed: with multiple pages an
 * explicit slug is required, and an unknown slug is an error — the
 * planner never guesses which page a build targets.
 */
export function selectBlueprintPage(
  blueprint: PageBlueprint,
  pageSlug?: string,
): BlueprintPage {
  if (pageSlug !== undefined) {
    const page = blueprint.pages.find((candidate) => candidate.slug === pageSlug);
    if (!page) {
      throw new DesignBuildPlanError(
        "BLUEPRINT_PAGE_NOT_FOUND",
        `Blueprint has no page with slug "${pageSlug}". Available slugs: ${blueprint.pages
          .map((candidate) => candidate.slug)
          .join(", ")}.`,
      );
    }
    return page;
  }
  if (blueprint.pages.length === 1) {
    return blueprint.pages[0] as BlueprintPage;
  }
  throw new DesignBuildPlanError(
    "BLUEPRINT_PAGE_AMBIGUOUS",
    `Blueprint contains ${blueprint.pages.length} pages (${blueprint.pages
      .map((candidate) => candidate.slug)
      .join(", ")}); pass blueprint_page_slug to choose the page to plan. The planner never guesses the target page.`,
  );
}

function stepAction(item: AssessmentItem): string {
  switch (item.kind) {
    case "site-palette":
      return "apply_site_palette";
    case "site-fonts":
      return "apply_site_fonts";
    case "page":
      return item.via === "inspection" ? "use_existing_page" : "create_page";
    case "section":
      return "create_section";
    case "section-theme":
      return "set_section_theme";
    case "asset":
      return "resolve_asset";
    case "block":
      return `add_${item.blockKind ?? "unknown"}_block`;
  }
}

export function planDesignBuild(input: {
  readonly blueprint: PageBlueprint;
  readonly blueprintHash: string;
  readonly pageSlug?: string;
  readonly currentPage: CurrentPageSummary;
}): DesignBuildPlan {
  const page = selectBlueprintPage(input.blueprint, input.pageSlug);
  const assessment = assessBlueprintCapability(input.blueprint, {
    pageSlug: page.slug,
    existingTargetPage: true,
  });

  const steps: DesignBuildStep[] = assessment.items.map((item, index) => ({
    order: index + 1,
    itemId: item.id,
    action: stepAction(item),
    status: item.status,
    summary: item.summary,
    via: item.via,
    approvalRequired: item.approvalRequired,
    reasons: item.reasons,
  }));

  const remainder: string[] = assessment.gaps.map(
    (gap) => `[${gap.status}] ${gap.summary} — ${gap.reasons.join(" ")}`,
  );
  if (input.currentPage.sectionCount > 0) {
    remainder.push(
      `Target page already has ${input.currentPage.sectionCount} section(s). Existing content is never deleted, moved, or reordered by a design build (those operations are unsupported); new sections append below existing content, so the built page will not match the blueprint order until Kausar polishes it.`,
    );
  }
  remainder.push(
    "Publishing is never done by the agent: a later build saves only, and Kausar (or the client) makes the publish decision.",
  );

  return {
    blueprintHash: input.blueprintHash,
    blueprintPage: { slug: page.slug, title: page.title },
    target: {
      websiteId: input.currentPage.websiteId,
      pageId: input.currentPage.pageId,
    },
    currentPage: input.currentPage,
    assessment,
    steps,
    remainder,
    supportedShare: assessment.summary.supportedShare,
    approval: {
      requiredForPlanning: false,
      requiredBeforeExecution: true,
      boundTo: [
        "connection",
        "website_id",
        "page_id",
        `blueprintHash:${input.blueprintHash}`,
      ],
      note: "This plan executed nothing. Any later build step needs explicit approval bound to the connection, site, page, and this exact blueprint hash; editing the blueprint changes the hash and invalidates approval. execute_design_section (Phase 2) executes ONE section per call — first heading words and/or first text block as plain Text Blocks in a new bottom section, snapshot-first, Save verified, never Publish; heading styling and buttons remain remainder. Other supported steps run through add_text_section / workflow actions, each with its own approval and snapshot.",
    },
    executed: false,
    saved: false,
    published: false,
    mutated: false,
    liveVerified: false,
    notes: [
      "Planning only: the target page was inspected read-only; nothing was created, edited, saved, or published.",
      "Capability assessment reflects the current capability matrix: only plain text placement (execute_design_section / add_text_section / workflow add_text_block) is supported; heading words are partial (placed unstyled, heading styling unsupported), and button, image, gallery, spacer, divider, and code blocks, section themes/positions, and site palette/fonts are unsupported today.",
      "Supported share counts fully supported items only (partial items do not count) and is a forecast, not a guarantee. Nothing here is live-verified.",
      ...assessment.warnings,
    ],
  };
}

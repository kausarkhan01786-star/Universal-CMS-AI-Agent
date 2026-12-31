import type {
  BlueprintBlock,
  BlueprintPage,
  BlueprintSection,
  PageBlueprint,
} from "./page-blueprint.js";

/**
 * Capability assessment for a Page Blueprint (docs/design-build-plan.md
 * §3.2, Phase 1): every blueprint item is classified against what the
 * code can actually do today (docs/capability-matrix.md). Nothing is
 * marked supported unless a real operation exists:
 *
 * - `add_text_section` (MCP tool): one native Text Block (max 500 chars)
 *   in a NEW BOTTOM section, fixed black text on the white "Aa Light 1"
 *   theme, approval-bound, snapshot-first, Save verified, never Publish.
 * - `execute_design_section` (MCP tool, Phase 2): ONE blueprint section
 *   as a new bottom section carrying the first heading's words and/or
 *   first text block as plain native Text Blocks, approval-bound to
 *   connection+site+page+blueprint hash, snapshot-first, Save verified
 *   by re-inspection, never Publish. Heading level/styling and button
 *   blocks have no verified editor control in code/fixtures, so heading
 *   is only partial (words placed unstyled) and button stays
 *   unsupported remainder — never faked.
 * - Workflow-only actions (no standalone MCP tool, executed through
 *   `execute_website_workflow` / `execute_edit_plan`, approval required):
 *   `create_page`, `add_text_block` (native Text Block in an existing
 *   inspected section), `edit_text_block`.
 * - Everything else — heading/button/image/gallery/spacer/divider/code
 *   blocks, section position/reorder/theme, site palette/fonts — is
 *   unsupported today and reported as such, never approximated silently.
 *
 * Squarespace site-styles limits (palette ≤ 5 colors, fonts ≤ 2) are
 * flagged when a blueprint exceeds them; the reduction is a decision for
 * Kausar, never a silent truncation.
 */

export const SQUARESPACE_PALETTE_LIMIT = 5;
export const SQUARESPACE_FONT_LIMIT = 2;
/** Character cap of the only text mutations (`add_text_section`, native text block). */
export const TEXT_MUTATION_MAX_LENGTH = 500;

export type SupportStatus = "supported" | "partial" | "unsupported";

export type AssessmentVia =
  | "execute_design_section"
  | "add_text_section"
  | "workflow:add_text_block"
  | "workflow:create_page"
  | "inspection"
  | "none";

export interface AssessmentItem {
  readonly id: string;
  readonly kind:
    | "site-palette"
    | "site-fonts"
    | "page"
    | "section"
    | "section-theme"
    | "block"
    | "asset";
  readonly blockKind?: BlueprintBlock["kind"];
  readonly status: SupportStatus;
  readonly summary: string;
  readonly reasons: readonly string[];
  readonly via: AssessmentVia;
  /** True when executing this item later requires explicit approval. */
  readonly approvalRequired: boolean;
}

export interface AssessmentGap {
  readonly itemId: string;
  readonly status: Exclude<SupportStatus, "supported">;
  readonly summary: string;
  readonly reasons: readonly string[];
}

export interface CapabilityAssessment {
  readonly items: readonly AssessmentItem[];
  /** Every item that is not fully supported, with reasons. */
  readonly gaps: readonly AssessmentGap[];
  /** Non-blocking honesty notes (e.g. AI-proposed copy needs approval). */
  readonly warnings: readonly string[];
  readonly summary: {
    readonly total: number;
    readonly supported: number;
    readonly partial: number;
    readonly unsupported: number;
    /**
     * Fully-supported share of assessed items (partial does not count).
     * This is the honest forecast against the plan's ~80% bar, not a
     * promise: today only plain text placement is supported.
     */
    readonly supportedShare: number;
  };
}

export interface AssessOptions {
  /** Assess only this page (plus site items); other pages are noted. */
  readonly pageSlug?: string;
  /**
   * True when the target page already exists on the site (verified by
   * inspection), so no page creation is needed for it.
   */
  readonly existingTargetPage?: boolean;
}

export function assessBlueprintCapability(
  blueprint: PageBlueprint,
  options: AssessOptions = {},
): CapabilityAssessment {
  const items: AssessmentItem[] = [];
  const warnings: string[] = [];

  assessSite(blueprint, items);
  assessAssets(blueprint, items, warnings);

  const pages =
    options.pageSlug === undefined
      ? blueprint.pages
      : blueprint.pages.filter((page) => page.slug === options.pageSlug);
  for (const page of pages) {
    assessPage(page, items, warnings, options.existingTargetPage === true);
  }
  if (options.pageSlug !== undefined) {
    const otherPages = blueprint.pages.filter(
      (page) => page.slug !== options.pageSlug,
    );
    if (otherPages.length > 0) {
      warnings.push(
        `Blueprint also contains ${otherPages.length} other page(s) (${otherPages
          .map((page) => page.slug)
          .join(", ")}). Multi-page build orchestration is not implemented (Phase 7); plan and build each page separately.`,
      );
    }
  }

  const supported = items.filter((item) => item.status === "supported").length;
  const partial = items.filter((item) => item.status === "partial").length;
  const unsupported = items.filter(
    (item) => item.status === "unsupported",
  ).length;
  return {
    items,
    gaps: items
      .filter(
        (item): item is AssessmentItem & { status: "partial" | "unsupported" } =>
          item.status !== "supported",
      )
      .map((item) => ({
        itemId: item.id,
        status: item.status,
        summary: item.summary,
        reasons: item.reasons,
      })),
    warnings,
    summary: {
      total: items.length,
      supported,
      partial,
      unsupported,
      supportedShare:
        items.length === 0
          ? 0
          : Math.round((supported / items.length) * 1000) / 1000,
    },
  };
}

function assessSite(blueprint: PageBlueprint, items: AssessmentItem[]): void {
  const palette = blueprint.site.palette;
  if (palette !== undefined && palette.length > 0) {
    const reasons = [
      "Applying a site palette is unsupported: there is no verified Site Styles mutation (brand.management update is NOT_IMPLEMENTED).",
    ];
    if (palette.length > SQUARESPACE_PALETTE_LIMIT) {
      reasons.push(
        `Palette has ${palette.length} colors, exceeding the Squarespace limit of ${SQUARESPACE_PALETTE_LIMIT}. A reduction to ${SQUARESPACE_PALETTE_LIMIT} must be proposed and approved; colors are never silently truncated.`,
      );
    }
    items.push({
      id: "site.palette",
      kind: "site-palette",
      status: "unsupported",
      summary: `Apply site palette (${palette.length} color(s): ${palette.join(", ")})`,
      reasons,
      via: "none",
      approvalRequired: false,
    });
  }

  const fonts = blueprint.site.fonts;
  if (fonts !== undefined) {
    const families = [
      fonts.heading,
      fonts.body,
      ...(fonts.additional ?? []),
    ].filter((family): family is string => family !== undefined);
    if (families.length > 0) {
      const distinct = new Set(families.map((family) => family.toLowerCase()));
      const reasons = [
        "Applying site fonts is unsupported: there is no verified Site Styles mutation (brand.management update is NOT_IMPLEMENTED).",
      ];
      if (distinct.size > SQUARESPACE_FONT_LIMIT) {
        reasons.push(
          `Blueprint uses ${distinct.size} distinct fonts, exceeding the Squarespace limit of ${SQUARESPACE_FONT_LIMIT} (one heading font, one body font). A reduction must be proposed and approved; fonts are never silently dropped.`,
        );
      }
      items.push({
        id: "site.fonts",
        kind: "site-fonts",
        status: "unsupported",
        summary: `Apply site fonts (${families.join(", ")})`,
        reasons,
        via: "none",
        approvalRequired: false,
      });
    }
  }
}

function assessAssets(
  blueprint: PageBlueprint,
  items: AssessmentItem[],
  warnings: string[],
): void {
  for (const asset of blueprint.assets ?? []) {
    if (asset.origin === "client-supplied") continue;
    if (asset.origin === "placeholder") {
      items.push({
        id: `asset:${asset.ref}`,
        kind: "asset",
        status: "partial",
        summary: `Asset "${asset.ref}" is a placeholder`,
        reasons: [
          "Needs input: the real client asset has not been provided (Not Provided). A placeholder must never be replaced with a stock/AI image silently.",
        ],
        via: "none",
        approvalRequired: false,
      });
    } else {
      items.push({
        id: `asset:${asset.ref}`,
        kind: "asset",
        status: "partial",
        summary: `Asset "${asset.ref}" origin is ${asset.origin}`,
        reasons: [
          `Needs approval: ${asset.origin} assets are used only when Kausar explicitly approves them; provenance must stay recorded in the blueprint.`,
        ],
        via: "none",
        approvalRequired: true,
      });
      warnings.push(
        `Asset "${asset.ref}" is ${asset.origin}, not client-supplied; confirm licensing/approval before any build.`,
      );
    }
  }
}

function assessPage(
  page: BlueprintPage,
  items: AssessmentItem[],
  warnings: string[],
  existingTargetPage: boolean,
): void {
  if (existingTargetPage) {
    items.push({
      id: `page:${page.slug}`,
      kind: "page",
      status: "supported",
      summary: `Use existing target page "${page.title}" (${page.slug})`,
      reasons: [
        "Target page identity was verified by read-only inspection; no page creation is needed for this plan.",
      ],
      via: "inspection",
      approvalRequired: false,
    });
  } else {
    items.push({
      id: `page:${page.slug}`,
      kind: "page",
      status: "partial",
      summary: `Create page "${page.title}" (${page.slug})`,
      reasons: [
        "Page creation exists only as the workflow action create_page (no standalone MCP tool), requires approval, and creates the page by title; slug/role placement and navigation placement are not guaranteed by that operation.",
      ],
      via: "workflow:create_page",
      approvalRequired: true,
    });
  }

  for (const section of page.sections) {
    assessSection(page, section, items, warnings);
  }
}

/**
 * A section can be created today only in the narrow design-build sense:
 * a new bottom section (execute_design_section) carrying the first
 * heading's words and/or the first plain text block (max 500 chars) as
 * plain native Text Blocks. Position, ordering relative to existing
 * content beyond "bottom", heading styling, and theme choice are not
 * controllable.
 */
function sectionCarrierText(section: BlueprintSection): number {
  return section.blocks.findIndex(
    (block) =>
      block.kind === "text" &&
      block.source !== "placeholder" &&
      block.text.length <= TEXT_MUTATION_MAX_LENGTH,
  );
}

function sectionCarrierHeading(section: BlueprintSection): number {
  return section.blocks.findIndex(
    (block) => block.kind === "heading" && block.source !== "placeholder",
  );
}

function assessSection(
  page: BlueprintPage,
  section: BlueprintSection,
  items: AssessmentItem[],
  warnings: string[],
): void {
  const carrierIndex = sectionCarrierText(section);
  const headingIndex = sectionCarrierHeading(section);
  const sectionId = `page:${page.slug}/section:${section.id}`;
  if (carrierIndex >= 0 || headingIndex >= 0) {
    items.push({
      id: sectionId,
      kind: "section",
      status: "partial",
      summary: `Create section "${section.id}"${section.kind ? ` (${section.kind})` : ""} on ${page.slug}`,
      reasons: [
        "Only a new BOTTOM section can be created, via execute_design_section carrying the first heading's words and/or first plain text block as plain native Text Blocks. Section position/reorder and layout are unsupported; the section lands below existing page content.",
      ],
      via: "execute_design_section",
      approvalRequired: true,
    });
  } else {
    items.push({
      id: sectionId,
      kind: "section",
      status: "unsupported",
      summary: `Create section "${section.id}"${section.kind ? ` (${section.kind})` : ""} on ${page.slug}`,
      reasons: [
        "Section creation is unsupported without a real heading or plain text block (max 500 chars, real copy) to carry it: execute_design_section/add_text_section are the only section-creating operations. Generic section creation (create_section) is NOT_IMPLEMENTED.",
      ],
      via: "none",
      approvalRequired: false,
    });
  }

  if (section.theme !== undefined || section.background !== undefined) {
    const matchesFixedTheme =
      (section.theme === undefined || section.theme === "light") &&
      (section.background === undefined ||
        section.background.toUpperCase() === "#FFFFFF");
    if (matchesFixedTheme && (carrierIndex >= 0 || headingIndex >= 0)) {
      items.push({
        id: `${sectionId}/theme`,
        kind: "section-theme",
        status: "partial",
        summary: `Section "${section.id}" light/white theme`,
        reasons: [
          "execute_design_section always applies the fixed white \"Aa Light 1\" theme with black text, which happens to match this request; the theme is not selectable, and section theme mutation (style_section) is otherwise unsupported.",
        ],
        via: "execute_design_section",
        approvalRequired: true,
      });
    } else {
      items.push({
        id: `${sectionId}/theme`,
        kind: "section-theme",
        status: "unsupported",
        summary: `Section "${section.id}" theme${section.theme ? ` "${section.theme}"` : ""}${section.background ? ` background ${section.background}` : ""}`,
        reasons: [
          "Section theme/background mutation is unsupported (style_section is UNSUPPORTED_OR_RESTRICTED). The section-creating operations apply a fixed white theme; arbitrary per-section backgrounds are not available.",
        ],
        via: "none",
        approvalRequired: false,
      });
    }
  }

  section.blocks.forEach((block, blockIndex) => {
    assessBlock(page, section, block, blockIndex, carrierIndex, headingIndex, items, warnings);
  });
}

function assessBlock(
  page: BlueprintPage,
  section: BlueprintSection,
  block: BlueprintBlock,
  blockIndex: number,
  carrierIndex: number,
  headingIndex: number,
  items: AssessmentItem[],
  warnings: string[],
): void {
  const id = `page:${page.slug}/section:${section.id}/block:${block.id ?? blockIndex}`;
  const base = { id, kind: "block" as const, blockKind: block.kind };
  switch (block.kind) {
    case "text": {
      if (block.source === "placeholder") {
        items.push({
          ...base,
          status: "partial",
          summary: `Text block in section "${section.id}" (placeholder copy)`,
          reasons: [
            "Needs input: copy is marked placeholder (Not Provided / Needs Clarification). Placeholder text must not be built as final client content.",
          ],
          via: "none",
          approvalRequired: false,
        });
        return;
      }
      if (block.source === "ai-proposed") {
        warnings.push(
          `Text block ${id} is AI-proposed copy, not client copy; it needs Kausar's approval before any build.`,
        );
      }
      if (block.text.length > TEXT_MUTATION_MAX_LENGTH) {
        items.push({
          ...base,
          status: "partial",
          summary: `Text block in section "${section.id}" (${block.text.length} chars)`,
          reasons: [
            `Text exceeds the ${TEXT_MUTATION_MAX_LENGTH}-character limit of the only text mutations (add_text_section / workflow add_text_block). Splitting it into multiple blocks is a content decision for Kausar, never done silently.`,
          ],
          via: "none",
          approvalRequired: false,
        });
        return;
      }
      if (blockIndex === carrierIndex) {
        items.push({
          ...base,
          status: "supported",
          summary: `Text block in section "${section.id}"`,
          reasons: [
            "Placeable via execute_design_section as a plain native Text Block in a new bottom section (approval-bound to blueprint hash, snapshot-first, Save verified by re-inspection, never Publish).",
          ],
          via: "execute_design_section",
          approvalRequired: true,
        });
      } else if (carrierIndex >= 0 || headingIndex >= 0) {
        items.push({
          ...base,
          status: "supported",
          summary: `Text block in section "${section.id}"`,
          reasons: [
            "Placeable via the workflow action add_text_block into the section after it exists and is re-inspected (workflow-only, no standalone MCP tool, approval required, exact section ID).",
            ...(blockIndex < carrierIndex
              ? [
                  "Block order will differ from the blueprint: the section-creating text block is placed first, so this earlier blueprint block would appear after it.",
                ]
              : []),
          ],
          via: "workflow:add_text_block",
          approvalRequired: true,
        });
      } else {
        items.push({
          ...base,
          status: "partial",
          summary: `Text block in section "${section.id}"`,
          reasons: [
            "Text placement needs an existing inspected section (workflow add_text_block) or a new bottom section (add_text_section); this blueprint section has no carrier text block that can create it, so the target section must exist first.",
          ],
          via: "workflow:add_text_block",
          approvalRequired: true,
        });
      }
      return;
    }
    case "heading": {
      if (block.source === "ai-proposed") {
        warnings.push(
          `Heading block ${id} is AI-proposed copy, not client copy; it needs Kausar's approval before any build.`,
        );
      }
      if (block.source === "placeholder") {
        items.push({
          ...base,
          status: "partial",
          summary: `Heading (level ${block.level}) in section "${section.id}" (placeholder copy)`,
          reasons: [
            "Needs input: heading copy is marked placeholder (Not Provided / Needs Clarification). Heading styling is also unsupported: no verified heading style control exists.",
          ],
          via: "none",
          approvalRequired: false,
        });
        return;
      }
      if (blockIndex === headingIndex) {
        items.push({
          ...base,
          status: "partial",
          summary: `Heading (level ${block.level}) in section "${section.id}"`,
          reasons: [
            "Partial: execute_design_section places the heading words as an unstyled plain native Text Block in a new bottom section (approval-bound, snapshot-first, Save verified, never Publish). Heading level/styling is unsupported — no verified heading style control exists in the editor automation or fixtures — so this is not counted as supported; Kausar applies the heading style during polish.",
          ],
          via: "execute_design_section",
          approvalRequired: true,
        });
        return;
      }
      items.push({
        ...base,
        status: "partial",
        summary: `Heading (level ${block.level}) in section "${section.id}"`,
        reasons: [
          "Partial: only the first heading of a section is executed per execute_design_section call, and heading styling is unsupported (no verified heading style control). Its words could be added later as plain text via the workflow action add_text_block into an existing inspected section.",
        ],
        via: "workflow:add_text_block",
        approvalRequired: true,
      });
      return;
    }
    case "button":
      items.push({
        ...base,
        status: "unsupported",
        summary: `Button "${block.label}" in section "${section.id}"`,
        reasons: [
          "Button block creation/editing is unsupported (edit_button is UNSUPPORTED_OR_RESTRICTED; buttons appear only in hero plans). No native Button Block editor operation or selector is verified in code/fixtures; execute_design_section returns the button as remainder and never fakes it as text.",
        ],
        via: "none",
        approvalRequired: false,
      });
      return;
    case "image":
      items.push({
        ...base,
        status: "unsupported",
        summary: `Image "${block.assetRef}" in section "${section.id}"`,
        reasons: [
          "Image block creation, upload, alt text, and cropping are unsupported (edit_image is UNSUPPORTED_OR_RESTRICTED). No verified image operation exists.",
        ],
        via: "none",
        approvalRequired: false,
      });
      return;
    case "gallery":
      items.push({
        ...base,
        status: "unsupported",
        summary: `Gallery (${block.assetRefs.length} asset(s)) in section "${section.id}"`,
        reasons: [
          "Gallery block/section creation is unsupported: generic block creation (add_block) is NOT_IMPLEMENTED and no image operation is verified.",
        ],
        via: "none",
        approvalRequired: false,
      });
      return;
    case "spacer":
    case "divider":
      items.push({
        ...base,
        status: "unsupported",
        summary: `${block.kind === "spacer" ? "Spacer" : "Divider"} in section "${section.id}"`,
        reasons: [
          `${block.kind === "spacer" ? "Spacer" : "Divider"} block creation is unsupported: generic block creation (add_block) is NOT_IMPLEMENTED; only native Text Block creation exists.`,
        ],
        via: "none",
        approvalRequired: false,
      });
      return;
    case "code":
      items.push({
        ...base,
        status: "unsupported",
        summary: `Code block (${block.language}) in section "${section.id}"`,
        reasons: [
          "Code blocks, custom CSS, and code injection are unsupported (developer.custom_html / custom_css / code_injection are NOT_IMPLEMENTED). The design-build plan's code escape hatch is not implemented and would need separate explicit approval plus plan-tier and security review.",
        ],
        via: "none",
        approvalRequired: false,
      });
      return;
  }
}

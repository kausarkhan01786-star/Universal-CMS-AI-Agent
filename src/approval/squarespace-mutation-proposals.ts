import type { MutationProposalInput } from "./mutation-approval.js";

export function textSectionMutationProposal(input: {
  websiteId: string;
  pageId: string;
  text: string;
  backgroundColor?: string | undefined;
  textColor?: string | undefined;
}): MutationProposalInput {
  const targetResource = `page:${input.pageId}:bottom-section`;
  return {
    provider: "squarespace",
    websiteId: input.websiteId,
    pageId: input.pageId,
    action: "content.add_text_section",
    targetResource,
    payload: textSectionMutationPayload(input.text, input.backgroundColor, input.textColor),
    permissionScopes: ["content.section.create", "content.save"],
  };
}

export function textSectionMutationPayload(
  text: string,
  backgroundColor: string | undefined = "#FFFFFF",
  textColor: string | undefined = "#000000",
): Record<string, unknown> {
  return {
    sectionPosition: "bottom",
    block: { type: "Text", text },
    sectionBackground: backgroundColor ?? "#FFFFFF",
    textColor: textColor ?? "#000000",
    save: true,
    publish: false,
  };
}

export function nativeTextBlockMutationProposal(input: {
  websiteId: string;
  pageId: string;
  sectionId: string;
  blockId?: string;
  text: string;
  mode: "create" | "edit";
}): MutationProposalInput {
  const scope = input.mode === "create" ? "content.block.create" : "content.block.edit";
  return {
    provider: "squarespace",
    websiteId: input.websiteId,
    pageId: input.pageId,
    action: input.mode === "create" ? "content.create_text_block" : "content.edit_text_block",
    targetResource: input.blockId
      ? `page:${input.pageId}:section:${input.sectionId}:block:${input.blockId}`
      : `page:${input.pageId}:section:${input.sectionId}:new-text-block`,
    payload: {
      sectionId: input.sectionId,
      ...(input.blockId ? { blockId: input.blockId } : {}),
      blockType: "Text",
      text: input.text,
      save: true,
      publish: false,
    },
    permissionScopes: [scope, "content.save"],
  };
}

export interface DesignSectionProposalBlock {
  readonly kind: "heading" | "text";
  readonly level?: number;
  readonly text: string;
  readonly source: string;
}

/**
 * Design-build Phase 2 proposal (execute_design_section): ONE blueprint
 * section appended as a new BOTTOM section carrying the heading words
 * and/or body text as plain native Text Blocks. Heading level/styling
 * and button blocks have no verified editor control in code/fixtures,
 * so they are named in the payload as unsupported remainder — the
 * approver sees exactly what will NOT be built before approving.
 * Approval binds connection (via the active binding) + website + page +
 * blueprint hash + section + exact texts + remainder.
 */
export function designSectionMutationProposal(input: {
  websiteId: string;
  pageId: string;
  blueprintHash: string;
  blueprintPageSlug: string;
  sectionId: string;
  blocks: readonly DesignSectionProposalBlock[];
  remainder: readonly string[];
}): MutationProposalInput {
  return {
    provider: "squarespace",
    websiteId: input.websiteId,
    pageId: input.pageId,
    action: "content.execute_design_section",
    targetResource: `page:${input.pageId}:bottom-section:blueprint:${input.blueprintPageSlug}:${input.sectionId}`,
    payload: designSectionMutationPayload(input),
    permissionScopes: [
      "content.section.create",
      "content.block.create",
      "content.save",
    ],
  };
}

export function designSectionMutationPayload(input: {
  websiteId: string;
  pageId: string;
  blueprintHash: string;
  blueprintPageSlug: string;
  sectionId: string;
  blocks: readonly DesignSectionProposalBlock[];
  remainder: readonly string[];
}): Record<string, unknown> {
  return {
    operation: "execute_design_section",
    blueprintHash: input.blueprintHash,
    blueprintPageSlug: input.blueprintPageSlug,
    blueprintSectionId: input.sectionId,
    target: { websiteId: input.websiteId, pageId: input.pageId },
    sectionPosition: "bottom",
    warning:
      "Appends a NEW section BELOW existing page content; existing content is not moved, edited, reordered, or deleted. The new section uses the fixed white \"Aa Light 1\" theme with black text (theme is not selectable).",
    blocks: input.blocks.map((block) => ({
      kind: block.kind,
      ...(block.level === undefined ? {} : { level: block.level }),
      text: block.text,
      source: block.source,
      renderedAs: "plain-native-text-block",
      ...(block.kind === "heading"
        ? {
            headingStyling:
              "unsupported: no verified heading style control exists, so the heading words are placed as unstyled plain text, not as a heading",
          }
        : {}),
    })),
    remainderNotBuilt: [...input.remainder],
    snapshotBeforeMutation: true,
    save: true,
    publish: false,
  };
}

import {
  MutationApprovalError,
  type MutationApprovalGuard,
} from "../approval/mutation-approval.js";
import { designSectionMutationProposal } from "../approval/squarespace-mutation-proposals.js";
import type {
  PageBackupService,
  PageSnapshot,
} from "../backups/page-backup.service.js";
import { SquarespaceBrowserError } from "../browser/browser-errors.js";
import type { SquarespacePagesService } from "../browser/squarespace-pages.service.js";
import { TEXT_MUTATION_MAX_LENGTH } from "./capability-assessment.js";
import {
  DesignBuildPlanError,
  selectBlueprintPage,
} from "./design-build-planner.js";
import type {
  BlueprintPage,
  BlueprintSection,
  PageBlueprint,
} from "./page-blueprint.js";

/**
 * Design-build Phase 2 execution slice (docs/design-build-plan.md §4):
 * execute ONE blueprint section via `execute_design_section`.
 *
 * Grounding verdict (checked in code/fixtures, 2026-12-31): the only
 * verified editor operations are the `add_text_section` flow (Add
 * Section → Add Blank → Add Block → Text, fixed white "Aa Light 1"
 * theme, black text, Save, re-inspection) and native Text Block
 * insertion into an existing section (`mutateNativeTextBlock`). There
 * is NO verified heading-style control and NO verified Button Block
 * control anywhere in src/browser or its fixtures — heading/button
 * appear only in hero plans and read-only inspection. This slice
 * therefore executes only what is groundable:
 *
 * - a new BOTTOM section (appended below existing content), carrying
 * - the first heading's words and/or the first text block, each as a
 *   plain native Text Block (heading level/styling NOT applied), and
 * - everything else (button, image, gallery, spacer, divider, code,
 *   extra heading/text blocks, non-white theme, placeholder or
 *   over-long copy) is returned as an explicit remainder, named in the
 *   approval proposal before anything runs. Nothing is faked.
 *
 * Discipline: plan → approve (elicitation, bound to connection + site
 * + page + blueprint hash + section + exact texts + remainder) →
 * snapshot-first (fresh snapshot created and verified; failure aborts
 * before mutation) → editor execution → Save (never Publish) →
 * verify by re-inspecting page sections. Executed / saved / published
 * / verified are reported separately; success is claimed only with
 * re-inspection evidence. Fixture/mock-verified only, never
 * live-verified.
 */

export interface ExecutableDesignBlock {
  readonly kind: "heading" | "text";
  readonly level?: number;
  readonly text: string;
  readonly source: "client" | "ai-proposed";
}

export interface DesignSectionRemainderItem {
  readonly kind: string;
  readonly summary: string;
  readonly reason: string;
}

export interface DesignSectionExecutionPlan {
  readonly page: BlueprintPage;
  readonly section: BlueprintSection;
  /** 1–2 plain-text blocks, in blueprint order. */
  readonly blocks: readonly ExecutableDesignBlock[];
  readonly remainder: readonly DesignSectionRemainderItem[];
  readonly warnings: readonly string[];
}

export class DesignSectionExecutionError extends DesignBuildPlanError {
  readonly remainder: readonly DesignSectionRemainderItem[];
  constructor(
    code: string,
    message: string,
    remainder: readonly DesignSectionRemainderItem[] = [],
  ) {
    super(code, message);
    this.name = "DesignSectionExecutionError";
    this.remainder = remainder;
  }
}

function remainderSummary(item: DesignSectionRemainderItem): string {
  return `[${item.kind}] ${item.summary} — ${item.reason}`;
}

/**
 * Select what one execute_design_section call can truthfully build from
 * a blueprint section. Fail-closed: unknown page/section, or a section
 * with no executable heading/text block, is an error carrying the
 * remainder — never a silent partial guess.
 */
export function planDesignSectionExecution(
  blueprint: PageBlueprint,
  pageSlug: string | undefined,
  sectionId: string,
): DesignSectionExecutionPlan {
  const page = selectBlueprintPage(blueprint, pageSlug);
  const section = page.sections.find((candidate) => candidate.id === sectionId);
  if (!section) {
    throw new DesignSectionExecutionError(
      "BLUEPRINT_SECTION_NOT_FOUND",
      `Blueprint page "${page.slug}" has no section with id "${sectionId}". Available section ids: ${page.sections
        .map((candidate) => candidate.id)
        .join(", ")}.`,
    );
  }

  const blocks: ExecutableDesignBlock[] = [];
  const remainder: DesignSectionRemainderItem[] = [];
  const warnings: string[] = [
    "Appends a NEW section BELOW existing page content; existing content is not moved, edited, reordered, or deleted.",
    "The new section uses the fixed white \"Aa Light 1\" theme with black text; section theme/background is not selectable.",
  ];
  let headingSeen = false;
  let textSeen = false;

  for (const block of section.blocks) {
    switch (block.kind) {
      case "heading": {
        if (headingSeen) {
          remainder.push({
            kind: "heading",
            summary: `Additional heading (level ${block.level}) "${block.text}"`,
            reason:
              "Only the first heading of a section is executed per call; additional headings are not placed into the same new section by this slice.",
          });
          break;
        }
        headingSeen = true;
        if (block.source === "placeholder") {
          remainder.push({
            kind: "heading",
            summary: `Heading (level ${block.level}) placeholder copy`,
            reason:
              "Needs input: heading copy is marked placeholder (Not Provided / Needs Clarification) and must not be built as final client content.",
          });
          break;
        }
        if (block.source === "ai-proposed") {
          warnings.push(
            "Heading copy is AI-proposed, not client copy; approving this proposal approves that exact wording.",
          );
        }
        blocks.push({
          kind: "heading",
          level: block.level,
          text: block.text,
          source: block.source,
        });
        remainder.push({
          kind: "heading-style",
          summary: `Heading level ${block.level} styling for "${block.text}"`,
          reason:
            "Unsupported: no verified heading style control exists in the editor automation or fixtures, so the heading words are placed as an unstyled plain native Text Block, not as a heading. Kausar applies the heading style during polish.",
        });
        break;
      }
      case "text": {
        if (textSeen) {
          remainder.push({
            kind: "text",
            summary: `Additional text block "${truncate(block.text)}"`,
            reason:
              "Only the first text block of a section is executed per call; additional text blocks are not placed into the same new section by this slice (workflow add_text_block can add plain text to an existing inspected section later).",
          });
          break;
        }
        textSeen = true;
        if (block.source === "placeholder") {
          remainder.push({
            kind: "text",
            summary: "Text block placeholder copy",
            reason:
              "Needs input: copy is marked placeholder (Not Provided / Needs Clarification) and must not be built as final client content.",
          });
          break;
        }
        if (block.text.length > TEXT_MUTATION_MAX_LENGTH) {
          remainder.push({
            kind: "text",
            summary: `Text block (${block.text.length} chars)`,
            reason: `Exceeds the ${TEXT_MUTATION_MAX_LENGTH}-character limit of the native Text Block mutations. Splitting it is a content decision for Kausar, never done silently.`,
          });
          break;
        }
        if (block.source === "ai-proposed") {
          warnings.push(
            "Text copy is AI-proposed, not client copy; approving this proposal approves that exact wording.",
          );
        }
        blocks.push({ kind: "text", text: block.text, source: block.source });
        break;
      }
      case "button":
        remainder.push({
          kind: "button",
          summary: `Button "${block.label}" → ${block.href}`,
          reason:
            "Unsupported: no verified native Button Block editor operation exists (edit_button is UNSUPPORTED_OR_RESTRICTED; buttons appear only in hero plans). The button is NOT created and its label is not faked as text.",
        });
        break;
      case "image":
        remainder.push({
          kind: "image",
          summary: `Image "${block.assetRef}"`,
          reason:
            "Unsupported: image block creation/upload/alt text are not verified (edit_image is UNSUPPORTED_OR_RESTRICTED).",
        });
        break;
      case "gallery":
        remainder.push({
          kind: "gallery",
          summary: `Gallery (${block.assetRefs.length} asset(s))`,
          reason:
            "Unsupported: gallery creation is not implemented and no image operation is verified.",
        });
        break;
      case "spacer":
      case "divider":
        remainder.push({
          kind: block.kind,
          summary: block.kind === "spacer" ? "Spacer" : "Divider",
          reason:
            "Unsupported: generic block creation (add_block) is NOT_IMPLEMENTED; only native Text Block creation exists.",
        });
        break;
      case "code":
        remainder.push({
          kind: "code",
          summary: `Code block (${block.language})`,
          reason:
            "Unsupported: code blocks/custom CSS/code injection are NOT_IMPLEMENTED and would need separate explicit approval plus plan-tier and security review.",
        });
        break;
    }
  }

  if (section.theme !== undefined || section.background !== undefined) {
    const matchesFixedTheme =
      (section.theme === undefined || section.theme === "light") &&
      (section.background === undefined ||
        section.background.toUpperCase() === "#FFFFFF");
    if (!matchesFixedTheme) {
      remainder.push({
        kind: "section-theme",
        summary: `Section theme${section.theme ? ` "${section.theme}"` : ""}${section.background ? ` background ${section.background}` : ""}`,
        reason:
          "Unsupported: section theme/background mutation is not verified (style_section is UNSUPPORTED_OR_RESTRICTED). The executed section gets the fixed white theme instead.",
      });
    }
  }

  if (blocks.length === 0) {
    throw new DesignSectionExecutionError(
      "DESIGN_SECTION_NOT_EXECUTABLE",
      `Blueprint section "${sectionId}" on page "${page.slug}" has no executable heading/text block for this slice (first non-placeholder heading and/or first text block of at most ${TEXT_MUTATION_MAX_LENGTH} chars). Nothing was approved or mutated.`,
      remainder,
    );
  }

  return { page, section, blocks, remainder, warnings };
}

function truncate(text: string): string {
  return text.length <= 80 ? text : `${text.slice(0, 77)}...`;
}

export interface DesignSectionEditorInput {
  readonly websiteId: string;
  readonly pageId: string;
  readonly blueprintHash: string;
  readonly blueprintPageSlug: string;
  readonly sectionId: string;
  readonly blocks: readonly ExecutableDesignBlock[];
  /** Remainder summaries exactly as approved in the proposal. */
  readonly remainder: readonly string[];
  /** Verified pre-mutation snapshot; editor baseline must match it. */
  readonly snapshot: PageSnapshot;
}

export interface DesignSectionEditorResult {
  readonly saved: true;
  readonly explicitPublishClicked: false;
  readonly screenshots?: { readonly before: string; readonly after: string };
}

export interface DesignSectionExecutorDeps {
  readonly approval: Pick<
    MutationApprovalGuard,
    "requestApproval" | "runAuthorized" | "revoke"
  >;
  readonly backups: Pick<
    PageBackupService,
    "createPageSnapshot" | "verifyFreshSnapshot"
  >;
  readonly editor: {
    buildDesignTextSection(
      input: DesignSectionEditorInput,
    ): Promise<DesignSectionEditorResult>;
  };
  readonly pages: Pick<SquarespacePagesService, "inspectPageSections">;
  /**
   * Fail-closed target identity check before approval is requested
   * (website/page belong together on this connection). Optional in
   * tests; production wiring passes the content service check, and the
   * editor re-checks identity before mutating regardless.
   */
  readonly verifyTarget?: (websiteId: string, pageId: string) => Promise<void>;
}

export interface DesignSectionExecutionInput {
  readonly websiteId: string;
  readonly pageId: string;
  readonly blueprint: PageBlueprint;
  /** Hash recomputed by the caller from the validated blueprint. */
  readonly blueprintHash: string;
  /** Hash from the approved plan; mismatch fails closed. */
  readonly expectedBlueprintHash?: string;
  readonly blueprintPageSlug?: string;
  readonly sectionId: string;
}

export type DesignSectionExecutionStatus =
  | "executed"
  | "executed_with_remainder"
  | "approval_declined"
  | "approval_unavailable"
  | "blueprint_hash_mismatch"
  | "not_executable"
  | "snapshot_failed"
  | "execution_failed"
  | "verification_failed";

export interface DesignSectionExecutionResult {
  readonly status: DesignSectionExecutionStatus;
  readonly websiteId: string;
  readonly pageId: string;
  readonly blueprintHash: string;
  readonly blueprintPageSlug?: string;
  readonly sectionId: string;
  readonly executed: boolean | "unknown";
  readonly saved: boolean | "unknown";
  readonly published: false;
  readonly verified: boolean;
  readonly liveVerified: false;
  readonly backupSnapshotId?: string;
  readonly insertedBlocks: readonly {
    readonly kind: "heading" | "text";
    readonly level?: number;
    readonly text: string;
    readonly renderedAs: "plain-native-text-block";
  }[];
  readonly remainder: readonly DesignSectionRemainderItem[];
  readonly warnings: readonly string[];
  readonly error?: { readonly code: string; readonly message: string };
  readonly note: string;
}

export class DesignSectionExecutor {
  constructor(private readonly deps: DesignSectionExecutorDeps) {}

  async execute(
    input: DesignSectionExecutionInput,
  ): Promise<DesignSectionExecutionResult> {
    const base = {
      websiteId: input.websiteId,
      pageId: input.pageId,
      blueprintHash: input.blueprintHash,
      sectionId: input.sectionId,
      published: false as const,
      liveVerified: false as const,
      insertedBlocks: [] as const,
    };

    if (
      input.expectedBlueprintHash !== undefined &&
      input.expectedBlueprintHash !== input.blueprintHash
    ) {
      return {
        ...base,
        status: "blueprint_hash_mismatch",
        executed: false,
        saved: false,
        verified: false,
        remainder: [],
        warnings: [],
        error: {
          code: "BLUEPRINT_HASH_MISMATCH",
          message:
            "The blueprint changed since the plan hash was issued; approval for the old blueprint does not cover this one. Re-plan and approve the exact new blueprint.",
        },
        note: "Failed closed before approval: nothing was inspected, approved, or mutated.",
      };
    }

    let plan: DesignSectionExecutionPlan;
    try {
      plan = planDesignSectionExecution(
        input.blueprint,
        input.blueprintPageSlug,
        input.sectionId,
      );
    } catch (error) {
      if (error instanceof DesignBuildPlanError) {
        return {
          ...base,
          status: "not_executable",
          executed: false,
          saved: false,
          verified: false,
          remainder:
            error instanceof DesignSectionExecutionError
              ? error.remainder
              : [],
          warnings: [],
          error: { code: error.code, message: error.message },
          note: "Failed closed before approval: nothing was approved or mutated.",
        };
      }
      throw error;
    }

    const remainderSummaries = plan.remainder.map(remainderSummary);
    const withPlan = {
      ...base,
      blueprintPageSlug: plan.page.slug,
      remainder: plan.remainder,
      warnings: plan.warnings,
    };

    if (this.deps.verifyTarget) {
      await this.deps.verifyTarget(input.websiteId, input.pageId);
    }

    const proposal = designSectionMutationProposal({
      websiteId: input.websiteId,
      pageId: input.pageId,
      blueprintHash: input.blueprintHash,
      blueprintPageSlug: plan.page.slug,
      sectionId: input.sectionId,
      blocks: plan.blocks,
      remainder: remainderSummaries,
    });

    let authorization: Awaited<
      ReturnType<DesignSectionExecutorDeps["approval"]["requestApproval"]>
    >;
    try {
      authorization = await this.deps.approval.requestApproval(proposal);
    } catch (error) {
      if (error instanceof MutationApprovalError) {
        return {
          ...withPlan,
          status:
            error.reason === "rejected"
              ? "approval_declined"
              : "approval_unavailable",
          executed: false,
          saved: false,
          verified: false,
          error: {
            code: `APPROVAL_${error.reason.toUpperCase()}`,
            message: error.message,
          },
          note: "Approval was not granted; no snapshot was taken and nothing was mutated, saved, or published.",
        };
      }
      throw error;
    }

    try {
      return await this.deps.approval.runAuthorized(
        authorization.proposal,
        authorization.receipt,
        () => this.executeApproved(input, plan, remainderSummaries, withPlan),
      );
    } finally {
      this.deps.approval.revoke(authorization.receipt);
    }
  }

  private async executeApproved(
    input: DesignSectionExecutionInput,
    plan: DesignSectionExecutionPlan,
    remainderSummaries: readonly string[],
    withPlan: {
      readonly websiteId: string;
      readonly pageId: string;
      readonly blueprintHash: string;
      readonly sectionId: string;
      readonly published: false;
      readonly liveVerified: false;
      readonly insertedBlocks: readonly [];
      readonly blueprintPageSlug: string;
      readonly remainder: readonly DesignSectionRemainderItem[];
      readonly warnings: readonly string[];
    },
  ): Promise<DesignSectionExecutionResult> {
    // Snapshot-first: a fresh snapshot is created and verified before
    // the editor is touched. Any failure aborts before mutation.
    let snapshot: PageSnapshot;
    try {
      const snapshotStartedAt = new Date();
      const created = await this.deps.backups.createPageSnapshot(
        input.websiteId,
        input.pageId,
      );
      snapshot = await this.deps.backups.verifyFreshSnapshot(
        created.snapshotId,
        input.websiteId,
        input.pageId,
        snapshotStartedAt,
      );
      if (
        snapshot.website.id !== input.websiteId ||
        snapshot.page.id !== input.pageId ||
        snapshot.page.websiteId !== input.websiteId ||
        snapshot.sectionsTruncated
      ) {
        throw new SquarespaceBrowserError(
          "SNAPSHOT_VERIFICATION_FAILED",
          "The verified snapshot does not match the approved website/page, or its section list is truncated; no editor changes were made.",
        );
      }
    } catch (error) {
      return {
        ...withPlan,
        status: "snapshot_failed",
        executed: false,
        saved: false,
        verified: false,
        error: errorDetail(error),
        note: "Snapshot-first rule: the pre-mutation snapshot could not be created/verified, so execution aborted before any editor mutation. Nothing was saved or published.",
      };
    }

    let editorResult: DesignSectionEditorResult;
    try {
      editorResult = await this.deps.editor.buildDesignTextSection({
        websiteId: input.websiteId,
        pageId: input.pageId,
        blueprintHash: input.blueprintHash,
        blueprintPageSlug: plan.page.slug,
        sectionId: input.sectionId,
        blocks: plan.blocks,
        remainder: remainderSummaries,
        snapshot,
      });
    } catch (error) {
      return {
        ...withPlan,
        status: "execution_failed",
        // The editor may have partially changed the page before failing;
        // never claim "not executed" without evidence.
        executed: "unknown",
        saved: "unknown",
        verified: false,
        backupSnapshotId: snapshot.snapshotId,
        error: errorDetail(error),
        note: "Editor execution failed; the outcome is uncertain and must be reviewed against the snapshot before any retry. Publish was never clicked by this operation. Recovery from a snapshot is manual (snapshots are evidence, not automated restore).",
      };
    }
    if (editorResult.saved !== true || editorResult.explicitPublishClicked !== false) {
      return {
        ...withPlan,
        status: "execution_failed",
        executed: "unknown",
        saved: "unknown",
        verified: false,
        backupSnapshotId: snapshot.snapshotId,
        error: {
          code: "DESIGN_SECTION_SAVE_UNCONFIRMED",
          message:
            "The editor did not confirm a Save without publishing; the outcome is uncertain.",
        },
        note: "Save was not confirmed as draft-only; review the page against the snapshot before any retry.",
      };
    }

    // Verify by re-inspection: exactly one new bottom section whose
    // blocks carry the exact approved texts, prior sections unchanged.
    const insertedBlocks = plan.blocks.map((block) => ({
      kind: block.kind,
      ...(block.level === undefined ? {} : { level: block.level }),
      text: block.text,
      renderedAs: "plain-native-text-block" as const,
    }));
    let verified = false;
    let verificationError: { code: string; message: string } | undefined;
    try {
      const after = await this.deps.pages.inspectPageSections(
        input.websiteId,
        input.pageId,
      );
      const lastSection = after.sections.at(-1);
      const priorIds = snapshot.sections.map((section) => section.id);
      const priorUnchanged =
        priorIds.every((id) => id !== null) &&
        after.sections
          .slice(0, priorIds.length)
          .every((section, index) => section.id === priorIds[index]);
      verified =
        after.websiteId === input.websiteId &&
        after.pageId === input.pageId &&
        !after.sectionsTruncated &&
        after.sections.length === snapshot.sections.length + 1 &&
        priorUnchanged &&
        lastSection !== undefined &&
        !lastSection.blocksTruncated &&
        plan.blocks.every((block) =>
          lastSection.blocks.some(
            (candidate) =>
              candidate.visibleText.trim() === block.text &&
              !candidate.textTruncated,
          ),
        );
      if (!verified) {
        verificationError = {
          code: "DESIGN_SECTION_VERIFICATION_FAILED",
          message:
            "Fresh page inspection did not confirm exactly one new bottom section containing the exact approved text block(s) with prior sections unchanged.",
        };
      }
    } catch (error) {
      verificationError = errorDetail(error);
    }

    if (!verified) {
      return {
        ...withPlan,
        status: "verification_failed",
        executed: true,
        saved: true,
        verified: false,
        backupSnapshotId: snapshot.snapshotId,
        insertedBlocks,
        ...(verificationError ? { error: verificationError } : {}),
        note: "Editor actions ran and Save was confirmed, but re-inspection did not verify the intended result; this is NOT reported as success. Review the page against the snapshot. Publish was never clicked.",
      };
    }

    return {
      ...withPlan,
      status:
        plan.remainder.length > 0 ? "executed_with_remainder" : "executed",
      executed: true,
      saved: true,
      verified: true,
      backupSnapshotId: snapshot.snapshotId,
      insertedBlocks,
      note:
        plan.remainder.length > 0
          ? "Verified by re-inspection: the new bottom section contains the exact approved plain text block(s) and was Saved, never Published. Remainder items were not built (see remainder) and remain Kausar's polish. Fixture/mock-verified only; not live-verified."
          : "Verified by re-inspection: the new bottom section contains the exact approved plain text block(s) and was Saved, never Published. Fixture/mock-verified only; not live-verified.",
    };
  }
}

function errorDetail(error: unknown): { code: string; message: string } {
  if (error instanceof SquarespaceBrowserError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof MutationApprovalError) {
    return { code: `APPROVAL_${error.reason.toUpperCase()}`, message: error.message };
  }
  return {
    code: "UNEXPECTED_ERROR",
    message:
      "The operation failed unexpectedly. Check server diagnostics without exposing credentials.",
  };
}

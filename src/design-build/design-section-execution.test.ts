import assert from "node:assert/strict";
import test from "node:test";
import {
  MutationApprovalGuard,
  type MutationProposal,
} from "../approval/mutation-approval.js";
import { designSectionMutationProposal } from "../approval/squarespace-mutation-proposals.js";
import { SquarespaceContentService } from "../browser/squarespace-content.service.js";
import { validatePageBlueprint, type PageBlueprint } from "./page-blueprint.js";
import {
  DesignSectionExecutor,
  planDesignSectionExecution,
  type DesignSectionExecutorDeps,
} from "./design-section-execution.js";

const blueprintInput = {
  blueprintVersion: 1,
  site: { palette: ["#0B1F3A"], fonts: { heading: "Fraunces", body: "Inter" } },
  pages: [
    {
      slug: "/",
      title: "Home",
      role: "home",
      sections: [
        {
          id: "hero",
          kind: "hero",
          theme: "dark",
          blocks: [
            { kind: "heading", level: 1, text: "We build brands", source: "client" },
            { kind: "text", text: "A small studio for big launches.", source: "client" },
            { kind: "button", label: "Book now", href: "/contact", style: "primary" },
          ],
        },
        {
          id: "cta-only",
          kind: "cta",
          blocks: [{ kind: "button", label: "Call us", href: "tel:+8801000000000" }],
        },
      ],
    },
  ],
};

function validBlueprint(): { blueprint: PageBlueprint; blueprintHash: string } {
  const result = validatePageBlueprint(blueprintInput);
  assert.equal(result.valid, true, JSON.stringify(result));
  if (!result.valid) throw new Error("unreachable");
  return { blueprint: result.blueprint, blueprintHash: result.blueprintHash };
}

const snapshot = {
  snapshotId: "11111111-1111-4111-8111-111111111111",
  createdAt: new Date().toISOString(),
  website: { id: "site-1", name: "Fixture", url: "https://fixture.squarespace.com" },
  page: { id: "home", websiteId: "site-1" },
  pageUrl: "https://fixture.squarespace.com/",
  sections: [{ id: "existing-1" }],
  sectionsTruncated: false,
  screenshots: [
    { kind: "full_page", status: "captured", path: "fixture.png" },
  ],
};

interface HarnessOptions {
  approve?: boolean;
  snapshotError?: Error;
  editorError?: Error;
  verificationMismatch?: boolean;
}

function makeExecutor(options: HarnessOptions = {}) {
  const order: string[] = [];
  const proposals: MutationProposal[] = [];
  const guard = new MutationApprovalGuard({
    requestApproval: async (proposal) => {
      order.push("approval");
      proposals.push(proposal);
      return options.approve ?? true;
    },
  });
  const deps: DesignSectionExecutorDeps = {
    approval: guard,
    backups: {
      createPageSnapshot: async () => {
        order.push("snapshot:create");
        if (options.snapshotError) throw options.snapshotError;
        return snapshot as never;
      },
      verifyFreshSnapshot: async () => {
        order.push("snapshot:verify");
        return snapshot as never;
      },
    },
    editor: {
      buildDesignTextSection: async (input) => {
        order.push("editor");
        assert.equal(input.snapshot.snapshotId, snapshot.snapshotId);
        if (options.editorError) throw options.editorError;
        return {
          saved: true as const,
          explicitPublishClicked: false as const,
          screenshots: { before: "before.png", after: "after.png" },
        };
      },
    },
    pages: {
      inspectPageSections: async (websiteId: string, pageId: string) => {
        order.push("verify:inspect");
        return {
          websiteId,
          pageId,
          url: "https://fixture.squarespace.com/",
          sectionsTruncated: false,
          sections: [
            {
              id: "existing-1", theme: null, layout: "fluid_engine" as const,
              headings: ["Old"], visibleText: "Old", textTruncated: false,
              blocks: [], blocksTruncated: false,
            },
            {
              id: "new-1", theme: null, layout: "fluid_engine" as const,
              headings: [],
              visibleText: options.verificationMismatch
                ? "Something else"
                : "We build brands A small studio for big launches.",
              textTruncated: false,
              blocks: options.verificationMismatch
                ? [{ id: "b1", type: "text", definitionName: "Text", visibleText: "Something else", textTruncated: false }]
                : [
                    { id: "b1", type: "text", definitionName: "Text", visibleText: "We build brands", textTruncated: false },
                    { id: "b2", type: "text", definitionName: "Text", visibleText: "A small studio for big launches.", textTruncated: false },
                  ],
              blocksTruncated: false,
            },
          ],
        } as never;
      },
    },
  };
  return { executor: new DesignSectionExecutor(deps), order, proposals };
}

function executeInput(overrides: Record<string, unknown> = {}) {
  const { blueprint, blueprintHash } = validBlueprint();
  return {
    websiteId: "site-1",
    pageId: "home",
    blueprint,
    blueprintHash,
    sectionId: "hero",
    ...overrides,
  };
}

test("plan selects heading words + text as plain blocks; button/theme are remainder", () => {
  const { blueprint } = validBlueprint();
  const plan = planDesignSectionExecution(blueprint, undefined, "hero");
  assert.deepEqual(
    plan.blocks.map((block) => [block.kind, block.text]),
    [
      ["heading", "We build brands"],
      ["text", "A small studio for big launches."],
    ],
  );
  const kinds = plan.remainder.map((item) => item.kind);
  assert.ok(kinds.includes("button"), kinds.join(","));
  assert.ok(kinds.includes("heading-style"), kinds.join(","));
  assert.ok(kinds.includes("section-theme"), kinds.join(","));
  assert.ok(
    plan.remainder
      .find((item) => item.kind === "button")
      ?.summary.includes("Book now"),
  );
  assert.throws(
    () => planDesignSectionExecution(blueprint, undefined, "missing"),
    { code: "BLUEPRINT_SECTION_NOT_FOUND" },
  );
  assert.throws(
    () => planDesignSectionExecution(blueprint, undefined, "cta-only"),
    { code: "DESIGN_SECTION_NOT_EXECUTABLE" },
  );
});

test("happy path: approval -> snapshot -> editor -> Save -> verified, button remainder not faked", async () => {
  const { executor, order, proposals } = makeExecutor();
  const { blueprintHash } = validBlueprint();
  const result = await executor.execute(
    executeInput({ expectedBlueprintHash: blueprintHash }),
  );
  assert.equal(result.status, "executed_with_remainder");
  assert.equal(result.executed, true);
  assert.equal(result.saved, true);
  assert.equal(result.published, false);
  assert.equal(result.verified, true);
  assert.equal(result.liveVerified, false);
  assert.equal(result.backupSnapshotId, snapshot.snapshotId);
  assert.deepEqual(order, [
    "approval",
    "snapshot:create",
    "snapshot:verify",
    "editor",
    "verify:inspect",
  ]);
  // Inserted blocks are exactly the heading words + text, plain; no button.
  assert.deepEqual(
    result.insertedBlocks.map((block) => [block.kind, block.text, block.renderedAs]),
    [
      ["heading", "We build brands", "plain-native-text-block"],
      ["text", "A small studio for big launches.", "plain-native-text-block"],
    ],
  );
  assert.ok(result.remainder.some((item) => item.kind === "button"));
  assert.ok(
    result.remainder.every((item) => !item.summary.includes("published")),
  );

  // Approval proposal binds hash + exact texts + button remainder + warning.
  assert.equal(proposals.length, 1);
  const proposal = proposals[0]!;
  assert.equal(proposal.action, "content.execute_design_section");
  assert.equal(proposal.websiteId, "site-1");
  assert.equal(proposal.pageId, "home");
  assert.deepEqual(proposal.permissionScopes, [
    "content.block.create",
    "content.save",
    "content.section.create",
  ]);
  const payload = proposal.payload as Record<string, unknown>;
  assert.equal(payload.blueprintHash, blueprintHash);
  assert.equal(payload.publish, false);
  assert.match(String(payload.warning), /BELOW existing page content/);
  const payloadBlocks = payload.blocks as Array<Record<string, unknown>>;
  assert.equal(payloadBlocks[0]?.text, "We build brands");
  assert.match(String(payloadBlocks[0]?.headingStyling), /unsupported/);
  assert.equal(payloadBlocks[1]?.text, "A small studio for big launches.");
  const remainder = payload.remainderNotBuilt as string[];
  assert.ok(remainder.some((entry) => entry.includes('Button "Book now"')));
});

test("declined approval: no snapshot, no editor, no mutation", async () => {
  const { executor, order } = makeExecutor({ approve: false });
  const result = await executor.execute(executeInput());
  assert.equal(result.status, "approval_declined");
  assert.equal(result.executed, false);
  assert.equal(result.saved, false);
  assert.equal(result.published, false);
  assert.equal(result.verified, false);
  assert.deepEqual(order, ["approval"]);
  assert.ok(result.remainder.some((item) => item.kind === "button"));
});

test("snapshot failure aborts before editor mutation", async () => {
  const { executor, order } = makeExecutor({
    snapshotError: new Error("disk full"),
  });
  const result = await executor.execute(executeInput());
  assert.equal(result.status, "snapshot_failed");
  assert.equal(result.executed, false);
  assert.equal(result.saved, false);
  assert.equal(result.verified, false);
  assert.deepEqual(order, ["approval", "snapshot:create"]);
});

test("verification mismatch is an honest failure, never success", async () => {
  const { executor, order } = makeExecutor({ verificationMismatch: true });
  const result = await executor.execute(executeInput());
  assert.equal(result.status, "verification_failed");
  assert.equal(result.executed, true);
  assert.equal(result.saved, true);
  assert.equal(result.published, false);
  assert.equal(result.verified, false);
  assert.equal(result.error?.code, "DESIGN_SECTION_VERIFICATION_FAILED");
  assert.ok(order.includes("editor"));
});

test("blueprint hash mismatch fails closed before approval", async () => {
  const { executor, order } = makeExecutor();
  const result = await executor.execute(
    executeInput({ expectedBlueprintHash: "0".repeat(64) }),
  );
  assert.equal(result.status, "blueprint_hash_mismatch");
  assert.equal(result.executed, false);
  assert.equal(result.verified, false);
  assert.deepEqual(order, []);
});

test("button-only section is not executable and nothing runs", async () => {
  const { executor, order } = makeExecutor();
  const result = await executor.execute(executeInput({ sectionId: "cta-only" }));
  assert.equal(result.status, "not_executable");
  assert.equal(result.executed, false);
  assert.equal(result.saved, false);
  assert.ok(result.remainder.some((item) => item.kind === "button"));
  assert.deepEqual(order, []);
});

test("editor failure reports uncertain outcome, not success", async () => {
  const { executor } = makeExecutor({ editorError: new Error("editor gone") });
  const result = await executor.execute(executeInput());
  assert.equal(result.status, "execution_failed");
  assert.equal(result.executed, "unknown");
  assert.equal(result.saved, "unknown");
  assert.equal(result.published, false);
  assert.equal(result.verified, false);
  assert.equal(result.backupSnapshotId, snapshot.snapshotId);
});

/**
 * Fixture-editor test for the real SquarespaceContentService design
 * step: only grounded selectors from add_text_section are exercised
 * (Add Section/Add Blank/Add Block/Text/Write/Text Color/section
 * settings "Aa Light 1"). Two plain Text Blocks are inserted in order.
 */
test("editor fixture: buildDesignTextSection inserts heading+text plain blocks and saves", async () => {
  const state = {
    sections: 1,
    cells: 0,
    selectorOpen: false,
    dialogOpen: false,
    settingsOpen: false,
    fills: [] as string[],
    saveCalls: 0,
    addBlockClicks: 0,
  };
  const one = (click: () => void = () => {}): Record<string, unknown> => ({
    count: async () => 1,
    isVisible: async () => true,
    isEnabled: async () => true,
    waitFor: async () => {},
    click: async () => click(),
    hover: async () => {},
    press: async () => {},
    fill: async () => {},
    nth: () => one(click),
    last: () => one(click),
    first: () => one(click),
  });
  const cell = (index: number): Record<string, unknown> => ({
    ...one(),
    getByRole: (role: string) => {
      assert.equal(role, "textbox");
      return {
        ...one(),
        fill: async (text: string) => {
          state.fills[index] = text;
        },
      };
    },
  });
  const cells: Record<string, unknown> = {
    count: async () => state.cells,
    isVisible: async () => true,
    isEnabled: async () => true,
    waitFor: async () => {},
    nth: (index: number) => cell(index),
    last: () => cell(state.cells - 1),
  };
  const newSection: Record<string, unknown> = {
    ...one(),
    getByRole: (role: string, args: { name: string }) => {
      assert.equal(role, "gridcell");
      assert.equal(args.name, "Text");
      return cells;
    },
    evaluate: async (
      fn: (element: unknown, args: { expectedText: string }) => unknown,
      args: { expectedText: string },
    ) =>
      fn(
        {
          querySelectorAll: () => [
            {
              innerText: args.expectedText,
              querySelector: () => ({}),
            },
          ],
        },
        args,
      ),
  };
  // assertSectionColors reads computed styles via globals in evaluate;
  // the fixture evaluate above bypasses the real DOM callback shape by
  // returning through fn with a stub element, so stub getComputedStyle.
  (globalThis as Record<string, unknown>).getComputedStyle = () => ({
    backgroundColor: "rgb(255, 255, 255)",
    color: "rgb(0, 0, 0)",
  });
  const sectionsLocator: Record<string, unknown> = {
    count: async () => state.sections,
    isVisible: async () => true,
    isEnabled: async () => true,
    waitFor: async () => {},
    nth: () => one(),
    last: () => newSection,
    evaluateAll: async (fn: (elements: unknown[]) => unknown) =>
      fn(
        Array.from({ length: state.sections }, (_, index) => ({
          getAttribute: () => (index === 0 ? "existing-1" : "new-1"),
        })),
      ),
  };
  const frame = {
    url: () => "https://fixture.squarespace.com/",
    locator: (selector: string) =>
      selector === '[data-test="page-section"]'
        ? sectionsLocator
        : { ...one(), press: async () => {} },
  };
  const page: Record<string, unknown> = {
    url: () => "https://fixture.squarespace.com/",
    frames: () => [frame],
    keyboard: { press: async () => {} },
    locator: (selector: string) => {
      if (selector.includes("sqs-site-frame")) {
        const none = { ...one(), count: async () => 0 };
        return { ...none, first: () => none };
      }
      if (selector.includes("section-add-button")) return one();
      if (selector.includes("Add Block")) {
        return one(() => {
          state.addBlockClicks += 1;
          state.selectorOpen = true;
        });
      }
      if (selector.includes("toolbar-button-settings")) {
        return one(() => {
          state.settingsOpen = true;
        });
      }
      return one();
    },
    getByText: (text: string) => {
      if (text === "Add Blank") {
        return one(() => {
          state.sections += 1;
          state.dialogOpen = false;
        });
      }
      return { waitFor: async () => { throw new Error("not shown"); } };
    },
    getByRole: (role: string, args: { name: string }) => {
      if (args.name === "Add Section") return one();
      if (role === "dialog" && args.name === "Add a Section") {
        return {
          ...one(),
          count: async () => (state.dialogOpen ? 1 : 0),
          getByText: () =>
            one(() => {
              state.sections += 1;
              state.dialogOpen = false;
            }),
        };
      }
      if (role === "dialog" && args.name === "Section editor form") {
        return { ...one(), count: async () => (state.settingsOpen ? 1 : 0) };
      }
      if (role === "region" && args.name === "Block Selector") {
        return {
          ...one(),
          count: async () => (state.selectorOpen ? 1 : 0),
          getByRole: () =>
            one(() => {
              state.cells += 1;
              state.selectorOpen = false;
            }),
        };
      }
      return one();
    },
  };
  // Add Section control is resolved via page.locator selectors; its
  // click must open the dialog. Patch: section-add-button click opens.
  const originalLocator = page.locator as (selector: string) => unknown;
  page.locator = (selector: string) => {
    if (selector.includes("section-add-button")) {
      return one(() => {
        state.dialogOpen = true;
      });
    }
    return originalLocator(selector);
  };

  const website = {
    id: "site-1",
    name: "Fixture",
    url: "https://fixture.squarespace.com",
  };
  const pageRecord = {
    id: "home",
    websiteId: "site-1",
    name: "Home",
    navigationTitle: "Home",
    type: "page",
    group: "main_navigation",
    groupLabel: "Main Navigation",
    parentId: null,
    parentPath: [],
    url: "https://fixture.squarespace.com/",
    visibilityStatus: "enabled",
    enabled: true,
    identity: {
      kind: "synthetic",
      native_id: null,
      synthetic_id: "home",
      title: "Home",
      slug: "home",
      is_homepage: true,
    },
  };
  const guard = new MutationApprovalGuard({
    requestApproval: async () => true,
  });
  const service = new SquarespaceContentService(
    {
      getWebsite: () => website,
      openWebsiteUrl: async () => {},
      getCurrentPage: async () => page,
    } as never,
    {
      getPageDetails: async () => pageRecord,
      inspectPageSections: async () => {
        throw new Error("executor verifies, not the editor step");
      },
      savePageChanges: async (
        _websiteId: string,
        publish: boolean,
        _confirmation: unknown,
        _execution: unknown,
        authorization: { action: string; payload: Record<string, unknown> },
      ) => {
        state.saveCalls += 1;
        assert.equal(publish, false);
        assert.equal(authorization.action, "content.execute_design_section");
        assert.equal(authorization.payload.publish, false);
        return {
          success: true,
          saved: true,
          published: false,
          action: "saved",
          screenshots: { before: "before.png", after: "after.png" },
          inspection: { before: {}, after: {} },
        };
      },
    } as never,
    {} as never,
    guard,
    50,
  );

  const { blueprintHash } = validBlueprint();
  const blocks = [
    { kind: "heading" as const, level: 1, text: "We build brands", source: "client" },
    { kind: "text" as const, text: "A small studio for big launches.", source: "client" },
  ];
  const remainder = ['[button] Button "Book now" → /contact — Unsupported'];
  const authorization = await guard.requestApproval(
    designSectionMutationProposal({
      websiteId: "site-1",
      pageId: "home",
      blueprintHash,
      blueprintPageSlug: "/",
      sectionId: "hero",
      blocks,
      remainder,
    }),
  );
  const result = await guard.runAuthorized(
    authorization.proposal,
    authorization.receipt,
    () =>
      service.buildDesignTextSection({
        websiteId: "site-1",
        pageId: "home",
        blueprintHash,
        blueprintPageSlug: "/",
        sectionId: "hero",
        blocks,
        remainder,
        snapshot: {
          ...snapshot,
          page: pageRecord,
        } as never,
      }),
  );
  assert.equal(result.saved, true);
  assert.equal(result.explicitPublishClicked, false);
  assert.deepEqual(state.fills, [
    "We build brands",
    "A small studio for big launches.",
  ]);
  assert.equal(state.addBlockClicks, 2);
  assert.equal(state.saveCalls, 1);
  assert.equal(state.sections, 2);
});

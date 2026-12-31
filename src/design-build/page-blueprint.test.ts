import assert from "node:assert/strict";
import test from "node:test";
import {
  computeBlueprintHash,
  validatePageBlueprint,
  type PageBlueprint,
} from "./page-blueprint.js";
import { assessBlueprintCapability } from "./capability-assessment.js";
import {
  DesignBuildPlanError,
  planDesignBuild,
  selectBlueprintPage,
} from "./design-build-planner.js";

function marketingBlueprint(): Record<string, unknown> {
  return {
    blueprintVersion: 1,
    site: {
      name: "Example Studio",
      palette: ["#0B1F3A", "#F5A623", "#FFFFFF"],
      fonts: { heading: "Fraunces", body: "Inter" },
    },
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
              { kind: "image", assetRef: "hero.jpg", alt: "Studio team at work" },
            ],
          },
          {
            id: "intro",
            kind: "intro",
            theme: "light",
            blocks: [
              { kind: "text", text: "Welcome to the studio.", source: "client" },
              { kind: "text", text: "Second paragraph.", source: "ai-proposed" },
              { kind: "spacer", size: "medium" },
              { kind: "divider" },
            ],
          },
          {
            id: "work",
            kind: "gallery",
            blocks: [
              { kind: "gallery", assetRefs: ["hero.jpg", "work-1.jpg"], layout: "grid" },
              { kind: "code", language: "css", content: ".hero { color: red; }" },
            ],
          },
        ],
      },
    ],
    assets: [
      { ref: "hero.jpg", origin: "client-supplied" },
      { ref: "work-1.jpg", origin: "placeholder" },
    ],
    notes: ["Confirm hero image crop with client."],
  };
}

function validBlueprint(input: unknown = marketingBlueprint()): PageBlueprint {
  const result = validatePageBlueprint(input);
  assert.equal(result.valid, true, JSON.stringify(result));
  if (!result.valid) throw new Error("unreachable");
  return result.blueprint;
}

test("accepts a typical marketing-site blueprint and hashes it stably", () => {
  const first = validatePageBlueprint(marketingBlueprint());
  assert.equal(first.valid, true);
  if (!first.valid) return;
  assert.match(first.blueprintHash, /^[0-9a-f]{64}$/);

  // Re-validating the same content gives the same hash; content changes do not.
  const blueprint = validBlueprint();
  assert.equal(computeBlueprintHash(blueprint), first.blueprintHash);
  const changed = structuredClone(blueprint) as PageBlueprint;
  (changed.pages[0]?.sections[0]?.blocks[1] as { text: string }).text = "Changed.";
  assert.notEqual(computeBlueprintHash(changed), first.blueprintHash);
});

test("rejects unknown fields, unknown block kinds, and bad versions", () => {
  const unknownField = { ...marketingBlueprint(), trackingId: "abc" };
  const fieldResult = validatePageBlueprint(unknownField);
  assert.equal(fieldResult.valid, false);
  if (!fieldResult.valid) {
    assert.ok(fieldResult.errors.some((error) => error.path === "(root)"));
  }

  const unknownBlock = marketingBlueprint();
  const pages = unknownBlock.pages as Array<Record<string, unknown>>;
  const sections = pages[0]?.sections as Array<Record<string, unknown>>;
  (sections[0]?.blocks as unknown[]).push({ kind: "video", url: "https://example.com/v" });
  const blockResult = validatePageBlueprint(unknownBlock);
  assert.equal(blockResult.valid, false);
  if (!blockResult.valid) {
    assert.ok(
      blockResult.errors.some((error) =>
        error.path.startsWith("pages[0].sections[0].blocks[4]"),
      ),
      JSON.stringify(blockResult.errors),
    );
  }

  const badVersion = { ...marketingBlueprint(), blueprintVersion: 2 };
  assert.equal(validatePageBlueprint(badVersion).valid, false);
});

test("rejects duplicates, unresolved assets, and unsafe hrefs", () => {
  const duplicateSection = marketingBlueprint();
  const dupPages = duplicateSection.pages as Array<Record<string, unknown>>;
  const dupSections = dupPages[0]?.sections as Array<Record<string, unknown>>;
  dupSections.push(structuredClone(dupSections[0]));
  const dupResult = validatePageBlueprint(duplicateSection);
  assert.equal(dupResult.valid, false);
  if (!dupResult.valid) {
    assert.ok(dupResult.errors.some((error) => error.message.includes("Duplicate section id")));
  }

  const unresolved = marketingBlueprint();
  unresolved.assets = [{ ref: "other.jpg", origin: "client-supplied" }];
  const unresolvedResult = validatePageBlueprint(unresolved);
  assert.equal(unresolvedResult.valid, false);
  if (!unresolvedResult.valid) {
    assert.ok(
      unresolvedResult.errors.some((error) => error.message.includes("not declared")),
    );
  }

  for (const href of ["javascript:alert(1)", "http://example.com", "https://user:pass@example.com/"]) {
    const bad = marketingBlueprint();
    const badPages = bad.pages as Array<Record<string, unknown>>;
    const badSections = badPages[0]?.sections as Array<Record<string, unknown>>;
    const blocks = badSections[0]?.blocks as Array<Record<string, unknown>>;
    (blocks[2] as Record<string, unknown>).href = href;
    assert.equal(validatePageBlueprint(bad).valid, false, href);
  }
  for (const href of ["/contact", "https://example.com/book", "mailto:hello@example.com", "tel:+8801000000000"]) {
    const good = marketingBlueprint();
    const goodPages = good.pages as Array<Record<string, unknown>>;
    const goodSections = goodPages[0]?.sections as Array<Record<string, unknown>>;
    const blocks = goodSections[0]?.blocks as Array<Record<string, unknown>>;
    (blocks[2] as Record<string, unknown>).href = href;
    assert.equal(validatePageBlueprint(good).valid, true, href);
  }
});

test("rejects secrets anywhere without echoing the secret value", () => {
  const secretValue = "hunter2-super-secret";
  const withPassword = marketingBlueprint();
  withPassword.notes = [`client password: ${secretValue}`];
  const result = validatePageBlueprint(withPassword);
  assert.equal(result.valid, false);
  if (!result.valid) {
    assert.ok(result.errors.some((error) => error.path === "notes[0]"));
    assert.ok(!JSON.stringify(result.errors).includes(secretValue));
  }

  const withKeyField = { ...marketingBlueprint(), api_key: "sk-1234567890abcdefghij" };
  const keyResult = validatePageBlueprint(withKeyField);
  assert.equal(keyResult.valid, false);
  if (!keyResult.valid) {
    assert.ok(!JSON.stringify(keyResult.errors).includes("sk-1234567890"));
  }

  const withBearer = marketingBlueprint();
  withBearer.notes = ["Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789"];
  assert.equal(validatePageBlueprint(withBearer).valid, false);

  const withPrivateKey = marketingBlueprint();
  const codePages = withPrivateKey.pages as Array<Record<string, unknown>>;
  const codeSections = codePages[0]?.sections as Array<Record<string, unknown>>;
  const codeBlocks = codeSections[2]?.blocks as Array<Record<string, unknown>>;
  (codeBlocks[1] as Record<string, unknown>).content =
    "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----";
  assert.equal(validatePageBlueprint(withPrivateKey).valid, false);
});

test("enforces length and count caps", () => {
  const longText = marketingBlueprint();
  const pages = longText.pages as Array<Record<string, unknown>>;
  const sections = pages[0]?.sections as Array<Record<string, unknown>>;
  const blocks = sections[1]?.blocks as Array<Record<string, unknown>>;
  (blocks[0] as Record<string, unknown>).text = "x".repeat(5_001);
  assert.equal(validatePageBlueprint(longText).valid, false);

  const manyColors = marketingBlueprint();
  (manyColors.site as Record<string, unknown>).palette = Array.from(
    { length: 13 },
    (_, index) => `#0000${index.toString(16).padStart(2, "0")}`.toUpperCase(),
  );
  assert.equal(validatePageBlueprint(manyColors).valid, false);

  const badLevel = marketingBlueprint();
  const levelPages = badLevel.pages as Array<Record<string, unknown>>;
  const levelSections = levelPages[0]?.sections as Array<Record<string, unknown>>;
  const levelBlocks = levelSections[0]?.blocks as Array<Record<string, unknown>>;
  (levelBlocks[0] as Record<string, unknown>).level = 5;
  assert.equal(validatePageBlueprint(badLevel).valid, false);

  const missingSource = marketingBlueprint();
  const sourcePages = missingSource.pages as Array<Record<string, unknown>>;
  const sourceSections = sourcePages[0]?.sections as Array<Record<string, unknown>>;
  const sourceBlocks = sourceSections[0]?.blocks as Array<Record<string, unknown>>;
  delete (sourceBlocks[1] as Record<string, unknown>).source;
  assert.equal(validatePageBlueprint(missingSource).valid, false);
});

test("capability assessment is honest: only plain text placement is supported, heading partial", () => {
  const assessment = assessBlueprintCapability(validBlueprint(), {
    pageSlug: "/",
    existingTargetPage: true,
  });
  const byKind = (kind: string) =>
    assessment.items.filter((item) => item.blockKind === kind);

  for (const kind of ["button", "image", "gallery", "spacer", "divider", "code"]) {
    assert.ok(byKind(kind).length > 0, kind);
    assert.ok(
      byKind(kind).every((item) => item.status === "unsupported" && item.via === "none"),
      `${kind} must stay unsupported`,
    );
  }
  // Heading is partial only: words placed as unstyled plain text via
  // execute_design_section; heading styling has no verified control.
  const headingItems = byKind("heading");
  assert.ok(headingItems.length > 0);
  assert.ok(
    headingItems.every(
      (item) => item.status === "partial" && item.via === "execute_design_section",
    ),
  );
  assert.ok(
    headingItems.every((item) =>
      item.reasons.join(" ").includes("Heading level/styling is unsupported"),
    ),
  );
  const textItems = byKind("text");
  assert.equal(textItems.length, 3);
  assert.ok(textItems.every((item) => item.status === "supported"));
  assert.ok(
    textItems.some((item) => item.via === "execute_design_section") &&
      textItems.some((item) => item.via === "workflow:add_text_block"),
  );
  assert.ok(textItems.every((item) => item.approvalRequired));

  // Invariant: nothing with no execution path is ever marked supported,
  // and supported items are only page-inspection or text placement.
  for (const item of assessment.items) {
    if (item.status === "supported") {
      assert.notEqual(item.via, "none", item.id);
      assert.ok(
        item.kind === "page" || item.blockKind === "text",
        `${item.id} must not be supported`,
      );
    }
  }

  // Palette/fonts unsupported even within Squarespace limits.
  const palette = assessment.items.find((item) => item.kind === "site-palette");
  const fonts = assessment.items.find((item) => item.kind === "site-fonts");
  assert.equal(palette?.status, "unsupported");
  assert.equal(fonts?.status, "unsupported");

  // Dark hero theme unsupported; light intro theme partial (fixed white).
  const themes = assessment.items.filter((item) => item.kind === "section-theme");
  assert.equal(themes.find((item) => item.id.includes("hero"))?.status, "unsupported");
  assert.equal(themes.find((item) => item.id.includes("intro"))?.status, "partial");

  // Gallery-only section cannot be created; placeholder asset needs input.
  const workSection = assessment.items.find(
    (item) => item.kind === "section" && item.id.includes("work"),
  );
  assert.equal(workSection?.status, "unsupported");
  const placeholderAsset = assessment.items.find((item) => item.kind === "asset");
  assert.equal(placeholderAsset?.status, "partial");
  assert.ok(placeholderAsset?.reasons.join(" ").includes("Not Provided"));

  // AI-proposed copy is warned about, never presented as client copy.
  assert.ok(assessment.warnings.some((warning) => warning.includes("AI-proposed")));

  // Summary math and gaps cover every non-supported item.
  const { summary } = assessment;
  assert.equal(summary.total, assessment.items.length);
  assert.equal(summary.supported + summary.partial + summary.unsupported, summary.total);
  assert.equal(assessment.gaps.length, summary.partial + summary.unsupported);
  assert.ok(summary.supportedShare > 0 && summary.supportedShare < 0.5);
});

test("assessment flags Squarespace palette/font limits and long/placeholder text", () => {
  const input = marketingBlueprint();
  (input.site as Record<string, unknown>).palette = [
    "#000001", "#000002", "#000003", "#000004", "#000005", "#000006",
  ];
  (input.site as Record<string, unknown>).fonts = {
    heading: "Fraunces",
    body: "Inter",
    additional: ["Space Grotesk"],
  };
  const pages = input.pages as Array<Record<string, unknown>>;
  const sections = pages[0]?.sections as Array<Record<string, unknown>>;
  const introBlocks = sections[1]?.blocks as Array<Record<string, unknown>>;
  (introBlocks[0] as Record<string, unknown>).text = "y".repeat(501);
  (introBlocks[1] as Record<string, unknown>).source = "placeholder";

  const assessment = assessBlueprintCapability(validBlueprint(input), {
    pageSlug: "/",
    existingTargetPage: true,
  });
  const palette = assessment.items.find((item) => item.kind === "site-palette");
  assert.ok(palette?.reasons.join(" ").includes("exceeding the Squarespace limit of 5"));
  const fonts = assessment.items.find((item) => item.kind === "site-fonts");
  assert.ok(fonts?.reasons.join(" ").includes("exceeding the Squarespace limit of 2"));

  const textItems = assessment.items.filter((item) => item.blockKind === "text");
  const longText = textItems.find((item) => item.summary.includes("501 chars"));
  assert.equal(longText?.status, "partial");
  const placeholderText = textItems.find((item) =>
    item.summary.includes("placeholder"),
  );
  assert.equal(placeholderText?.status, "partial");
  assert.ok(placeholderText?.reasons.join(" ").includes("Needs input"));
});

test("planner returns ordered steps, remainder, and fail-closed page selection", () => {
  const blueprint = validBlueprint();
  const hash = computeBlueprintHash(blueprint);
  const plan = planDesignBuild({
    blueprint,
    blueprintHash: hash,
    currentPage: {
      websiteId: "site-1",
      pageId: "home",
      url: "https://example.squarespace.com/",
      sectionCount: 2,
      sectionsTruncated: false,
      existingHeadings: ["Old heading"],
    },
  });
  assert.equal(plan.blueprintHash, hash);
  assert.equal(plan.blueprintPage.slug, "/");
  assert.equal(plan.executed, false);
  assert.equal(plan.saved, false);
  assert.equal(plan.published, false);
  assert.equal(plan.mutated, false);
  assert.equal(plan.liveVerified, false);
  assert.equal(plan.approval.requiredForPlanning, false);
  assert.equal(plan.approval.requiredBeforeExecution, true);
  assert.ok(plan.approval.boundTo.some((entry) => entry.includes(hash)));
  assert.deepEqual(
    plan.steps.map((step) => step.order),
    plan.steps.map((_, index) => index + 1),
  );
  assert.ok(plan.steps.some((step) => step.action === "add_button_block" && step.status === "unsupported"));
  assert.ok(plan.remainder.some((entry) => entry.includes("already has 2 section(s)")));
  assert.ok(plan.remainder.some((entry) => entry.includes("Publishing is never done")));
  assert.equal(plan.supportedShare, plan.assessment.summary.supportedShare);

  // Multi-page blueprint without a slug fails closed; unknown slug too.
  const multi = structuredClone(blueprint) as PageBlueprint;
  const about = structuredClone(multi.pages[0]) as PageBlueprint["pages"][number];
  (about as { slug: string }).slug = "/about";
  (multi.pages as PageBlueprint["pages"][number][]).push(about);
  assert.throws(
    () => selectBlueprintPage(multi),
    (error: unknown) =>
      error instanceof DesignBuildPlanError && error.code === "BLUEPRINT_PAGE_AMBIGUOUS",
  );
  assert.throws(
    () => selectBlueprintPage(multi, "/missing"),
    (error: unknown) =>
      error instanceof DesignBuildPlanError && error.code === "BLUEPRINT_PAGE_NOT_FOUND",
  );
  assert.equal(selectBlueprintPage(multi, "/about").slug, "/about");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { WebsiteUnderstandingService } from "./website-understanding.service.js";
import { WebsiteMapCache } from "../reconnaissance/website-map-cache.js";
import type { WebsiteReconnaissanceService } from "../reconnaissance/website-reconnaissance.service.js";

test("generateEditPlan fails with typed WEBSITE_MAP_NOT_CACHED when no map is cached", async () => {
  const service = new WebsiteUnderstandingService({
    reconnaissance: {} as WebsiteReconnaissanceService,
    cache: new WebsiteMapCache(),
  });
  await assert.rejects(
    service.generateEditPlan("website-1", "Add a text section to the Home page"),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "SquarespaceBrowserError");
      assert.equal(
        (error as { code?: string }).code,
        "WEBSITE_MAP_NOT_CACHED",
      );
      assert.match(error.message, /inspect_entire_website/);
      return true;
    },
  );
});

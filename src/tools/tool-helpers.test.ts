import assert from "node:assert/strict";
import test from "node:test";
import { SquarespaceBrowserError } from "../browser/browser-errors.js";
import { runTool } from "./tool-helpers.js";

test("preserves safe domain errors but redacts unexpected error messages", async () => {
  const expectedError = await runTool("known-error", async () => {
    throw new SquarespaceBrowserError("PAGE_NOT_FOUND", "The page was not found.");
  });
  assert.equal(expectedError.isError, true);
  assert.match(expectedError.content[0]!.text, /PAGE_NOT_FOUND/);
  assert.match(expectedError.content[0]!.text, /The page was not found/);

  const unexpectedError = await runTool("unexpected-error", async () => {
    throw new Error("Authorization: Bearer secret-value");
  });
  assert.equal(unexpectedError.isError, true);
  assert.doesNotMatch(unexpectedError.content[0]!.text, /secret-value|Bearer/);
  assert.match(unexpectedError.content[0]!.text, /UNEXPECTED_ERROR/);
});

test("mcp_tool_failed log carries SquarespaceBrowserError message but not unexpected ones", async () => {
  const originalStderrWrite = process.stderr.write;
  const stderrChunks: string[] = [];
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(chunk.toString());
    return true;
  }) as typeof process.stderr.write;
  try {
    await runTool("inspect_page_sections", async () => {
      throw new SquarespaceBrowserError(
        "PAGES_PANEL_NOT_FOUND",
        "The Squarespace Pages panel did not finish loading. Diagnostics: pagesPanelCount=0 readyState=complete.",
      );
    });
    await runTool("inspect_page_sections", async () => {
      throw new Error("Authorization: Bearer <redacted>");
    });
  } finally {
    process.stderr.write = originalStderrWrite;
  }
  const records = stderrChunks.map((chunk) => JSON.parse(chunk) as {
    event: string;
    error: { code?: string; message?: string };
  });
  assert.equal(records[0]!.event, "mcp_tool_failed");
  assert.equal(records[0]!.error.code, "PAGES_PANEL_NOT_FOUND");
  assert.match(records[0]!.error.message!, /pagesPanelCount=0/);
  assert.equal("message" in records[1]!.error, false);
  assert.equal(stderrChunks.join("").includes("secret-value"), false);
});

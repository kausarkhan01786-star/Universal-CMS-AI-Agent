import assert from "node:assert/strict";
import test from "node:test";
import { logError, logInfo } from "./logger.js";

test("writes sanitized application diagnostics to stderr and leaves stdout untouched", () => {
  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];

  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdoutChunks.push(chunk.toString());
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(chunk.toString());
    return true;
  }) as typeof process.stderr.write;

  try {
    logInfo("safe_operation", {
      operation: "inspect_page",
      resultCount: 2,
      apiKey: "private-api-key",
      customerEmail: "private@example.com",
      text: "private page content",
      profileDirectory: "C:\\private\\browser-profile",
    });
    logError(
      "safe_failure",
      Object.assign(new Error("private message containing a password"), {
        code: "SAFE_FAILURE",
      }),
      { toolName: "list_pages", url: "https://example.test/private" },
    );
  } finally {
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
  }

  assert.deepEqual(stdoutChunks, []);
  assert.equal(stderrChunks.length, 2);
  const records = stderrChunks.map((chunk) => JSON.parse(chunk) as Record<string, unknown>);
  assert.deepEqual(records[0], {
    level: "info",
    event: "safe_operation",
    operation: "inspect_page",
    resultCount: 2,
  });
  assert.deepEqual(records[1], {
    level: "error",
    event: "safe_failure",
    toolName: "list_pages",
    error: { name: "Error", code: "SAFE_FAILURE" },
  });
  assert.equal(stderrChunks.join("").includes("private"), false);
  assert.equal(stderrChunks.join("").includes("browser-profile"), false);
  assert.equal(stderrChunks.join("").includes("password"), false);
});

test("LOG_LEVEL=error suppresses info diagnostics but keeps errors", () => {
  const originalStderrWrite = process.stderr.write;
  const originalLevel = process.env.LOG_LEVEL;
  const stderrChunks: string[] = [];
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(chunk.toString());
    return true;
  }) as typeof process.stderr.write;
  process.env.LOG_LEVEL = "error";
  try {
    logInfo("suppressed_info", { operation: "inspect_page" });
    logError("kept_error", new Error("boom"), { toolName: "list_pages" });
  } finally {
    process.stderr.write = originalStderrWrite;
    if (originalLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = originalLevel;
  }
  assert.equal(stderrChunks.length, 1);
  assert.equal(JSON.parse(stderrChunks[0]!).event, "kept_error");
});

test("logs a message only when the caller explicitly opts in, sanitized and capped", () => {
  const originalStderrWrite = process.stderr.write;
  const stderrChunks: string[] = [];
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(chunk.toString());
    return true;
  }) as typeof process.stderr.write;
  try {
    // No opt-in: message stays out even for a coded error.
    logError(
      "no_message",
      Object.assign(new Error("private detail"), { code: "SOME_CODE" }),
      { toolName: "list_pages" },
    );
    // Opt-in: control characters stripped, length capped at 500.
    logError(
      "with_message",
      Object.assign(new Error("ignored"), { code: "PAGES_PANEL_NOT_FOUND" }),
      { toolName: "inspect_page_sections" },
      { message: `Panel missing.\nDiagnostics: pagesPanelCount=0 ${"x".repeat(600)}` },
    );
  } finally {
    process.stderr.write = originalStderrWrite;
  }
  const records = stderrChunks.map(
    (chunk) => JSON.parse(chunk) as { error: Record<string, unknown> },
  );
  assert.equal("message" in records[0]!.error, false);
  assert.equal(stderrChunks[0]!.includes("private detail"), false);
  const message = records[1]!.error.message as string;
  assert.match(message, /^Panel missing\. Diagnostics: pagesPanelCount=0 /);
  assert.equal(message.includes("\n"), false);
  assert.equal(message.length, 500);
});

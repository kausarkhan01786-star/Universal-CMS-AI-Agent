import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import {
  McpStdioClient, findObjectArray, formatAbortLine, normalizeSite, parseArgs,
  redact, unwrapToolResult,
} from "./live-test.mjs";

function fakeServer(handler) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let buffer = "";
  child.stdin = new Writable({
    write(chunk, _encoding, callback) {
      buffer += chunk.toString();
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        const reply = handler(message);
        if (reply) child.stdout.write(`${JSON.stringify(reply)}\n`);
      }
      callback();
    },
  });
  child.kill = () => {};
  return child;
}

test("parseArgs handles site, dry-run, help and rejects junk", () => {
  assert.deepEqual(
    parseArgs(["--site", "https://Example.squarespace.com/config", "--dry-run"]),
    { site: "example.squarespace.com", dryRun: true, help: false, report: "live-test-report.json" },
  );
  assert.equal(parseArgs(["--help"]).help, true);
  assert.throws(() => parseArgs(["--nope"]), /Unknown argument/);
  assert.throws(() => parseArgs(["--site"]), /requires a domain/);
  assert.equal(normalizeSite("HTTPS://A.squarespace.com/x"), "a.squarespace.com");
});

test("JSON-RPC client: initialize, tools/list, tools/call, elicitation round-trip", async () => {
  let elicitationAnswer;
  const child = fakeServer((message) => {
    if (message.method === "initialize") {
      assert.equal(message.params.capabilities.elicitation.form !== undefined, true);
      return { jsonrpc: "2.0", id: message.id, result: { serverInfo: { name: "fake" } } };
    }
    if (message.method === "tools/list") {
      return { jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "list_connections" }] } };
    }
    if (message.method === "tools/call") {
      // Server asks for approval before answering the tool call.
      setImmediate(() => child.stdout.write(`${JSON.stringify({
        jsonrpc: "2.0", id: 99, method: "elicitation/create",
        params: { mode: "form", message: "Approve?" },
      })}\n`));
      return undefined;
    }
    if (message.id === 99) {
      elicitationAnswer = message.result;
      return {
        jsonrpc: "2.0", id: 3,
        result: { structuredContent: { result: { saved: true } }, content: [] },
      };
    }
    return undefined;
  });
  const client = new McpStdioClient(child, {
    onElicitation: async (params) => {
      assert.equal(params.message, "Approve?");
      return { action: "accept", content: { approve: true } };
    },
  });
  const init = await client.initialize();
  assert.equal(init.serverInfo.name, "fake");
  assert.deepEqual((await client.listTools()).map((t) => t.name), ["list_connections"]);
  const result = await client.callTool("add_text_section", {});
  assert.deepEqual(result, { saved: true });
  assert.deepEqual(elicitationAnswer, { action: "accept", content: { approve: true } });
});

test("unwrapToolResult surfaces tool errors with code", () => {
  assert.throws(
    () => unwrapToolResult("list_pages", {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: { code: "X", message: "nope" } }) }],
    }),
    /list_pages failed — X: nope/,
  );
  assert.deepEqual(
    unwrapToolResult("ok", { structuredContent: { result: [1] } }), [1]);
});

test("findObjectArray and redact keep reports scoped and secret-free", () => {
  assert.deepEqual(
    findObjectArray({ connectionId: "c", result: [{ id: "s1" }] }), [{ id: "s1" }]);
  const cleaned = redact({ password: "p", nested: { api_key: "k", keep: 1 } });
  assert.equal(cleaned.password, "[redacted]");
  assert.equal(cleaned.nested.api_key, "[redacted]");
  assert.equal(cleaned.nested.keep, 1);
});

test("formatAbortLine prints the full error message, not just the code", () => {
  assert.equal(
    formatAbortLine(new Error(
      "inspect_page_sections failed — PAGES_PANEL_NOT_FOUND: panel missing. Diagnostics: pagesPanelCount=0",
    )),
    "❌ aborted — inspect_page_sections failed — PAGES_PANEL_NOT_FOUND: panel missing. Diagnostics: pagesPanelCount=0",
  );
  assert.equal(formatAbortLine("plain failure"), "❌ aborted — plain failure");
});

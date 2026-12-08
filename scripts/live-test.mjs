#!/usr/bin/env node
/**
 * One-command Milestone 5 live-test driver.
 *
 * Starts the built MCP server (dist/index.js) over stdio, speaks MCP
 * JSON-RPC exactly like a real MCP host, answers human-approval
 * elicitation prompts in this terminal, and walks the ordered live-test
 * flow from docs/live-test-plan.md against ONE explicitly confirmed
 * Squarespace test site. It never publishes and aborts on any ambiguity
 * or wrong-site identity.
 *
 * Usage (Windows PowerShell or any shell):
 *   npm run build
 *   npx playwright install chromium
 *   node scripts/live-test.mjs --site seahorse-burgundy-zkbt.squarespace.com
 *   node scripts/live-test.mjs --site <domain> --dry-run   (no mutation)
 */
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

export const TEST_HEADING = "Universal CMS AI Agent — Live Test";
export const TEST_PARAGRAPH =
  "This section was added during a live test to verify edit, save, and verification through the MCP service. It can be removed safely.";
export const TEST_TEXT = `${TEST_HEADING}\n\n${TEST_PARAGRAPH}`;

export function parseArgs(argv) {
  const options = { site: undefined, dryRun: false, help: false, report: "live-test-report.json" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--site") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("--site requires a domain value.");
      options.site = normalizeSite(value);
      i += 1;
    } else if (arg === "--report") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("--report requires a file path.");
      options.report = value;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}. Run with --help.`);
    }
  }
  return options;
}

export function normalizeSite(value) {
  return String(value).trim().toLowerCase()
    .replace(/^https?:\/\//, "").replace(/\/.*$/, "");
}

export function helpText() {
  return [
    "Universal CMS AI Agent — MCP live test (Milestone 5)",
    "",
    "Usage:",
    "  node scripts/live-test.mjs --site <test-site-domain> [--dry-run] [--report <file>]",
    "",
    "Options:",
    "  --site <domain>   Expected Squarespace test site domain. The run aborts",
    "                    if list_websites does not contain exactly this site or",
    "                    if you do not confirm it. Required for a real run.",
    "  --dry-run         Discovery/inspection only. No snapshot mutation, no",
    "                    add_text_section, nothing is changed on the site.",
    "  --report <file>   JSON report path (default: live-test-report.json).",
    "  --help            Show this help.",
    "",
    "Before running (once):",
    "  npm install",
    "  npm run build",
    "  npx playwright install chromium",
    "",
    "The driver starts the MCP server itself, opens a visible browser for",
    "manual Squarespace login, and asks for approval in this terminal before",
    "the single test edit. It never publishes.",
  ].join("\n");
}

/** Minimal newline-delimited JSON-RPC client for MCP over stdio. */
export class McpStdioClient {
  constructor(child, { onElicitation, onStderr } = {}) {
    this.child = child;
    this.onElicitation = onElicitation;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.#onData(chunk));
    if (onStderr && child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", onStderr);
    }
    child.on("exit", (code) => {
      for (const { reject } of this.pending.values()) {
        reject(new Error(`MCP server exited (code ${code}) before responding.`));
      }
      this.pending.clear();
    });
  }

  #onData(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      void this.#handle(message);
    }
  }

  async #handle(message) {
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)
        && !message.method) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message ?? JSON.stringify(message.error)));
      else entry.resolve(message.result);
      return;
    }
    if (message.method === "elicitation/create" && message.id !== undefined) {
      let response;
      try {
        response = this.onElicitation
          ? await this.onElicitation(message.params ?? {})
          : { action: "decline" };
      } catch {
        response = { action: "decline" };
      }
      this.#send({ jsonrpc: "2.0", id: message.id, result: response });
    }
    // Other server notifications/requests are ignored by this driver.
  }

  #send(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method, params = {}, timeoutMs = 300_000) {
    const id = this.nextId++;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method} (${timeoutMs}ms).`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolvePromise(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.#send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method, params = {}) {
    this.#send({ jsonrpc: "2.0", method, params });
  }

  async initialize() {
    const result = await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: { elicitation: { form: {} } },
      clientInfo: { name: "universal-cms-live-test", version: "1.0.0" },
    }, 60_000);
    this.notify("notifications/initialized", {});
    return result;
  }

  async listTools() {
    const result = await this.request("tools/list", {}, 60_000);
    return result?.tools ?? [];
  }

  async callTool(name, args = {}, timeoutMs = 300_000) {
    const result = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    return unwrapToolResult(name, result);
  }
}

export function unwrapToolResult(name, result) {
  let payload = result?.structuredContent?.result;
  if (payload === undefined) {
    const text = result?.content?.find((item) => item?.type === "text")?.text;
    if (typeof text === "string") {
      try { payload = JSON.parse(text).result ?? JSON.parse(text); } catch { payload = text; }
    }
  }
  if (result?.isError) {
    const detail = payload?.error ?? payload;
    const code = detail?.code ? `${detail.code}: ` : "";
    throw new Error(`${name} failed — ${code}${detail?.message ?? JSON.stringify(detail)}`);
  }
  return payload;
}

/** Find the first array of objects anywhere in a scoped tool result. */
export function findObjectArray(value, depth = 0) {
  if (depth > 4 || value === null || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    if (value.length && value.every((item) => item && typeof item === "object")) return value;
    for (const item of value) {
      const found = findObjectArray(item, depth + 1);
      if (found) return found;
    }
    return value.length === 0 ? value : undefined;
  }
  for (const key of ["result", "websites", "pages", "connections", "sections", "items"]) {
    const found = findObjectArray(value[key], depth + 1);
    if (found) return found;
  }
  for (const item of Object.values(value)) {
    const found = findObjectArray(item, depth + 1);
    if (found) return found;
  }
  return undefined;
}

export function deepTextIncludes(value, needle) {
  return JSON.stringify(value ?? "").includes(needle);
}

/** Terminal line for an aborted run: the full message, not just the code. */
export function formatAbortLine(error) {
  const message = error instanceof Error ? error.message : String(error);
  return `❌ aborted — ${message}`;
}

/** Strip anything secret-shaped before writing the report. */
export function redact(value) {
  const text = JSON.stringify(value ?? null, (key, val) => {
    if (/password|cookie|token|secret|authorization|api[_-]?key/i.test(key)) return "[redacted]";
    return val;
  });
  return JSON.parse(text);
}

function makePrompt() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (question) => new Promise((res) => rl.question(question, (a) => res(a.trim())));
  return { ask, close: () => rl.close() };
}

export async function runLiveTest(options, deps = {}) {
  const log = deps.log ?? ((line = "") => console.log(line));
  const prompt = deps.prompt ?? makePrompt();
  const report = {
    startedAt: new Date().toISOString(),
    expectedSite: options.site ?? null,
    dryRun: options.dryRun,
    steps: [],
    outcome: { executed: false, saved: false, published: false, verified: false },
    verdict: "fail",
  };
  const step = (name, status, detail = {}, logLine) => {
    report.steps.push({ name, status, at: new Date().toISOString(), ...redact(detail) });
    log(logLine ?? `${status === "pass" ? "✅" : status === "partial" ? "⚠️" : "❌"} ${name}`);
  };

  let child;
  try {
    if (!options.site) throw new Error("--site <test-site-domain> is required so the wrong site can never be edited.");
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const serverEntry = join(root, "dist", "index.js");
    if (!existsSync(serverEntry)) {
      throw new Error("dist/index.js not found. Run `npm run build` first.");
    }
    log("Universal CMS AI Agent — MCP live test শুরু হচ্ছে");
    log(`Expected test site: ${options.site}${options.dryRun ? " (dry-run: কোনো পরিবর্তন হবে না)" : ""}`);

    child = (deps.spawnServer ?? spawn)(process.execPath, [serverEntry], {
      cwd: root, stdio: ["pipe", "pipe", "pipe"],
    });
    const client = new McpStdioClient(child, {
      onStderr: (chunk) => process.stderr.write(`[server] ${chunk}`),
      onElicitation: async (params) => {
        log("\n--- Human approval requested / অনুমোদন দরকার ---");
        log(params.message ?? "(no message)");
        const answer = await prompt.ask("Approve this exact mutation? [y/N] ");
        const approved = /^y(es)?$/i.test(answer);
        log(approved ? "Approved." : "Declined — mutation will be blocked.");
        return approved
          ? { action: "accept", content: { approve: true } }
          : { action: "decline" };
      },
    });

    const init = await client.initialize();
    step("MCP initialize", "pass", { server: init?.serverInfo ?? null });
    const tools = await client.listTools();
    const toolNames = new Set(tools.map((t) => t.name));
    step("tools/list", "pass", { toolCount: tools.length });
    for (const required of ["list_connections", "connect_connection", "validate_connection",
      "select_connection", "list_websites", "list_pages", "inspect_page_sections",
      "create_page_snapshot", "add_text_section"]) {
      if (!toolNames.has(required)) throw new Error(`Required tool missing from server: ${required}`);
    }

    // --- Connection: reuse or create ---
    let connections = findObjectArray(await client.callTool("list_connections")) ?? [];
    let squarespace = connections.filter((c) => c.cms === "squarespace");
    step("list_connections", "pass", { count: connections.length });
    let connection;
    if (squarespace.length === 0) {
      connection = await client.callTool("create_connection", { cms: "squarespace" });
      step("create_connection", "pass", { connectionId: connection.connectionId });
    } else if (squarespace.length === 1) {
      connection = squarespace[0];
      log(`Existing Squarespace connection ব্যবহার হচ্ছে: ${connection.connectionId} (${connection.status})`);
    } else {
      log("একাধিক Squarespace connection আছে:");
      squarespace.forEach((c, i) => log(`  ${i + 1}. ${c.connectionId} — ${c.status}${c.legacyProfile ? " (legacy)" : ""}`));
      const legacyIndex = squarespace.findIndex((c) => c.legacyProfile);
      const answer = await prompt.ask(`কোনটা ব্যবহার করব? [1-${squarespace.length}] (Enter = ${legacyIndex >= 0 ? "legacy" : "1"}) `);
      const index = answer === "" ? (legacyIndex >= 0 ? legacyIndex : 0) : Number(answer) - 1;
      if (!squarespace[index]) throw new Error("Invalid connection selection — aborting.");
      connection = squarespace[index];
    }
    const connectionId = connection.connectionId ?? connection.id;
    if (!connectionId) throw new Error("Connection ID পাওয়া যায়নি — aborting.");

    // --- Connect + validate (manual login in visible browser) ---
    if (connection.status !== "connected") {
      const connectTool = ["needs_reconnect", "expired", "failed", "disconnected"].includes(connection.status)
        && toolNames.has("reconnect_connection") ? "reconnect_connection" : "connect_connection";
      await client.callTool(connectTool, { connection_id: connectionId });
      step(connectTool, "pass", { connectionId });
      log("\nBrowser খুলেছে/খুলবে — Squarespace-এ নিজে login করো (password server-এ যাবে না)।");
      await prompt.ask("Login শেষ হলে Enter চাপো... ");
    }
    let validated;
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      validated = await client.callTool("validate_connection", { connection_id: connectionId });
      if (validated.status === "connected") break;
      log(`Validate: ${validated.status} — আবার চেষ্টা (${attempt}/10), browser-এ login সম্পূর্ণ হয়েছে কিনা দেখো।`);
      await prompt.ask("প্রস্তুত হলে Enter চাপো... ");
    }
    if (validated?.status !== "connected") throw new Error("Connection validate হয়নি — live test থামানো হলো।");
    step("validate_connection", "pass", { status: validated.status });

    await client.callTool("select_connection", { connection_id: connectionId });
    step("select_connection", "pass", { connectionId });

    // --- Site identity guard ---
    const websitesResult = await client.callTool("list_websites", { connection_id: connectionId });
    const websites = findObjectArray(websitesResult) ?? [];
    step("list_websites", websites.length ? "pass" : "fail",
      { sites: websites.map((w) => ({ id: w.id, name: w.name, url: w.url })) });
    const matches = websites.filter((w) => normalizeSite(w.url ?? "") === options.site
      || normalizeSite(w.name ?? "") === options.site);
    if (matches.length !== 1) {
      throw new Error(`Expected exactly one site matching ${options.site}, found ${matches.length}. `
        + `Sites seen: ${websites.map((w) => w.url ?? w.name).join(", ") || "(none)"}. Aborting — wrong-site edit must never happen.`);
    }
    const website = matches[0];
    const confirm = await prompt.ask(
      `\nTarget site: ${website.name ?? ""} (${website.url}) — এটাই test site তো? [y/N] `);
    if (!/^y(es)?$/i.test(confirm)) throw new Error("Site confirmation পাওয়া যায়নি — aborting.");
    step("site identity confirmed", "pass", { websiteId: website.id, url: website.url });

    // --- Pages + Home inspection ---
    const pagesResult = await client.callTool("list_pages",
      { website_id: website.id, connection_id: connectionId });
    const pages = findObjectArray(pagesResult) ?? [];
    step("list_pages", pages.length ? "pass" : "fail",
      { pages: pages.map((p) => ({ id: p.id, title: p.title ?? p.name, slug: p.slug })) });
    const home = pages.find((p) => /home/i.test(p.title ?? p.name ?? ""))
      ?? pages.find((p) => p.isHomepage || p.homepage);
    if (!home) throw new Error("Home page খুঁজে পাওয়া যায়নি — aborting.");
    const homeId = home.id ?? home.pageId;
    log(`Home page: ${home.title ?? home.name} (${homeId})`);

    const before = await client.callTool("inspect_page_sections",
      { website_id: website.id, page_id: homeId, connection_id: connectionId });
    step("inspect_page_sections (before)", "pass",
      { alreadyHasTestText: deepTextIncludes(before, TEST_HEADING) });

    if (options.dryRun) {
      report.verdict = "partial";
      report.outcome.verified = true;
      log("\nDry-run শেষ: discovery/inspection ঠিক আছে, কোনো পরিবর্তন করা হয়নি।");
      return report;
    }

    // --- Snapshot, plan, mutate, verify ---
    const snapshot = await client.callTool("create_page_snapshot",
      { website_id: website.id, page_id: homeId, connection_id: connectionId });
    step("create_page_snapshot", "pass", { snapshot: snapshot?.snapshotId ?? snapshot?.id ?? "created" });

    // generate_edit_plan needs a cached website map; build it first.
    // Fail-soft: a partial here must not block the mutation test.
    if (toolNames.has("inspect_entire_website")) {
      try {
        await client.callTool("inspect_entire_website", {
          website_id: website.id,
          connection_id: connectionId,
        });
        step("inspect_entire_website", "pass");
      } catch (error) {
        step("inspect_entire_website", "partial", { error: error.message });
        log(`(inspect_entire_website partial: ${error.message} — plan generation চেষ্টা চলবে।)`);
      }
    }

    if (toolNames.has("generate_edit_plan")) {
      try {
        const plan = await client.callTool("generate_edit_plan", {
          website_id: website.id,
          request: `Add a text section to the Home page with heading "${TEST_HEADING}"`,
          context_page_id: homeId,
          connection_id: connectionId,
        });
        step("generate_edit_plan", "pass", { plan: plan?.summary ?? plan?.status ?? "generated" });
      } catch (error) {
        step("generate_edit_plan", "partial", { error: error.message });
        log(`(Plan generation partial: ${error.message} — add_text_section নিজেই approval নেবে।)`);
      }
    }

    log("\nএবার add_text_section চলবে — terminal-এ approval prompt আসবে, মিলিয়ে দেখে y দাও।");
    const added = await client.callTool("add_text_section", {
      website_id: website.id,
      page_id: homeId,
      text: TEST_TEXT,
      confirm_potentially_live_save: true,
      connection_id: connectionId,
    });
    report.outcome.executed = true;
    report.outcome.saved = added?.saved === true;
    report.outcome.published = added?.published === true;
    step("add_text_section", added?.saved ? "pass" : "partial",
      { saved: added?.saved, published: added?.published, verified: added?.verified,
        sectionId: added?.sectionId ?? null, blockId: added?.blockId ?? null });
    if (report.outcome.published) {
      throw new Error("CRITICAL: result says published=true — plan অনুযায়ী এটা failure, থামানো হলো।");
    }

    const after = await client.callTool("inspect_page_sections",
      { website_id: website.id, page_id: homeId, connection_id: connectionId });
    const textPresent = deepTextIncludes(after, TEST_HEADING)
      && deepTextIncludes(after, "verify edit, save, and verification");
    report.outcome.verified = textPresent;
    step("verify by re-inspection", textPresent ? "pass" : "fail", { textPresent });

    report.verdict = report.outcome.executed && report.outcome.saved
      && !report.outcome.published && report.outcome.verified ? "pass" : "partial";
    return report;
  } catch (error) {
    report.error = error.message;
    step("aborted", "fail", { error: error.message }, formatAbortLine(error));
    return report;
  } finally {
    report.finishedAt = new Date().toISOString();
    try {
      writeFileSync(resolve(options.report), `${JSON.stringify(redact(report), null, 2)}\n`);
      log(`\nReport: ${resolve(options.report)}`);
    } catch { /* report writing must not mask the result */ }
    log(`Verdict: ${report.verdict.toUpperCase()} — executed=${report.outcome.executed} `
      + `saved=${report.outcome.saved} published=${report.outcome.published} verified=${report.outcome.verified}`);
    if (child) {
      try { child.stdin.end(); } catch { /* already closed */ }
      const killer = setTimeout(() => { try { child.kill(); } catch { /* noop */ } }, 5_000);
      killer.unref?.();
    }
    prompt.close?.();
  }
}

const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error(helpText());
    process.exit(2);
  }
  if (options.help) {
    console.log(helpText());
  } else {
    const report = await runLiveTest(options);
    process.exit(report.verdict === "pass" ? 0 : report.verdict === "partial" ? 3 : 1);
  }
}

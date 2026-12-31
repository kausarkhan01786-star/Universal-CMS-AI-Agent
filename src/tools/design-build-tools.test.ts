import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BrowserOperationLock } from "../browser/browser-operation-lock.js";
import {
  ConnectionRegistry,
  ConnectionSelection,
} from "../connections/connection-registry.js";
import type {
  CmsConnectionAdapter,
  ConnectionContext,
} from "../connections/connection-types.js";
import type { SquarespaceConnectionAdapter } from "../adapters/squarespace/squarespace-connection.adapter.js";
import type { SquarespaceBrowserService } from "../browser/squarespace-browser.service.js";
import type { SquarespacePagesService } from "../browser/squarespace-pages.service.js";
import { ConnectionBoundRunner } from "./connection-bound.js";
import { registerDesignBuildTools } from "./design-build-tools.js";

const blueprint = {
  blueprintVersion: 1,
  site: { palette: ["#0B1F3A", "#FFFFFF"], fonts: { heading: "Fraunces", body: "Inter" } },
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
            { kind: "button", label: "Book now", href: "/contact" },
          ],
        },
      ],
    },
  ],
};

/**
 * Pages stub that proves read-only behavior: any property access other
 * than inspectPageSections throws, so a mutation/save path cannot be
 * reached silently. Inspection calls are counted.
 */
function makePagesStub(counter: { inspections: number }) {
  return new Proxy(
    {},
    {
      get(_target, property) {
        if (property === "inspectPageSections") {
          return async (websiteId: string, pageId: string) => {
            counter.inspections += 1;
            return {
              websiteId,
              pageId,
              url: "https://example.squarespace.com/",
              sections: [
                {
                  id: "existing-1",
                  theme: "light",
                  layout: "fluid_engine",
                  headings: ["Old heading"],
                  visibleText: "Old heading",
                  textTruncated: false,
                  blocks: [],
                  blocksTruncated: false,
                },
              ],
              sectionsTruncated: false,
            };
          };
        }
        throw new Error(
          `plan_design_build must not access pages.${String(property)}; planning is read-only.`,
        );
      },
    },
  ) as unknown as SquarespacePagesService;
}

async function setupBound() {
  const lifecycle: CmsConnectionAdapter = {
    cms: "squarespace",
    startLogin: async () => {},
    validate: async () => ({
      status: "connected",
      principalVerification: "unavailable",
    }),
    cancelLogin: async () => {},
    disconnect: async () => {},
  };
  const registry = ConnectionRegistry.inMemory({ adapters: [lifecycle] });
  const selection = new ConnectionSelection(registry);
  const connect = async () => {
    const created = await registry.create("squarespace");
    await registry.startConnect(created.id);
    await registry.validate(created.id);
    return created.id;
  };
  const firstId = await connect();
  const secondId = await connect();
  const fakeAdapter = {
    cms: "squarespace",
    legacyId: firstId,
    runBound: async <T>(
      context: ConnectionContext,
      assertContextCurrent: (c: ConnectionContext) => Promise<void>,
      operation: (browser: SquarespaceBrowserService) => Promise<T>,
    ): Promise<T> => {
      await assertContextCurrent(context);
      const result = await operation(
        { tag: context.connectionId } as unknown as SquarespaceBrowserService,
      );
      await assertContextCurrent(context);
      return result;
    },
  } as unknown as SquarespaceConnectionAdapter;
  const runner = new ConnectionBoundRunner(registry, selection, fakeAdapter);
  return { registry, selection, runner, firstId, secondId };
}

async function connectClient(server: McpServer) {
  const client = new Client({ name: "design-build-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

function resultPayload(result: Awaited<ReturnType<Client["callTool"]>>) {
  const content = result.content as Array<{ type: string; text?: string }>;
  return JSON.parse(content[0]?.text ?? "{}") as Record<string, unknown>;
}

test("plan_design_build is connection-bound, read-only, and returns plan + gaps + hash", async () => {
  const { selection, runner, firstId, secondId } = await setupBound();
  const counter = { inspections: 0 };
  const executorCalls: Array<Record<string, unknown>> = [];
  const server = new McpServer({ name: "design-build-test", version: "1.0.0" });
  registerDesignBuildTools(server, makePagesStub(counter), new BrowserOperationLock(), {
    runner,
    makePages: () => makePagesStub(counter),
    makeExecutor: () =>
      ({
        execute: async (input: Record<string, unknown>) => {
          executorCalls.push(input);
          return {
            status: "executed_with_remainder",
            executed: true,
            saved: true,
            published: false,
            verified: true,
            liveVerified: false,
            remainder: [{ kind: "button", summary: 'Button "Book now"' }],
          };
        },
      }) as never,
  });
  const client = await connectClient(server);
  try {
    const listed = await client.listTools();
    const tool = listed.tools.find((candidate) => candidate.name === "plan_design_build");
    assert.ok(tool);
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.equal(tool.annotations?.destructiveHint, false);
    const executeTool = listed.tools.find(
      (candidate) => candidate.name === "execute_design_section",
    );
    assert.ok(executeTool);
    assert.equal(executeTool.annotations?.readOnlyHint, false);
    assert.equal(executeTool.annotations?.destructiveHint, true);

    // Fail closed: two connected connections, no selection, no explicit id.
    const ambiguous = await client.callTool({
      name: "plan_design_build",
      arguments: { website_id: "site-1", page_id: "home", blueprint },
    });
    assert.equal(ambiguous.isError, true);
    assert.ok(JSON.stringify(ambiguous).includes("CONNECTION_AMBIGUOUS"));
    assert.equal(counter.inspections, 0, "ambiguous connection must not inspect");

    // Explicit connection_id resolves without mutating the selection.
    const planned = await client.callTool({
      name: "plan_design_build",
      arguments: {
        website_id: "site-1",
        page_id: "home",
        blueprint,
        connection_id: secondId,
      },
    });
    assert.equal(planned.isError, undefined, JSON.stringify(planned));
    assert.equal(selection.selectedId, undefined);
    assert.equal(counter.inspections, 1);
    const payload = resultPayload(planned).result as Record<string, unknown>;
    assert.equal(payload.connectionId, secondId);
    assert.equal(payload.cms, "squarespace");
    assert.equal(payload.planned, true);
    assert.equal(payload.valid, true);
    assert.match(payload.blueprintHash as string, /^[0-9a-f]{64}$/);
    assert.equal(payload.mutated, false);
    assert.equal(payload.executed, false);
    assert.equal(payload.saved, false);
    assert.equal(payload.published, false);
    assert.equal(payload.liveVerified, false);
    const steps = payload.steps as Array<Record<string, unknown>>;
    assert.ok(steps.length > 0);
    assert.ok(
      steps.some(
        (step) => step.action === "add_button_block" && step.status === "unsupported",
      ),
    );
    assert.ok(
      steps.some(
        (step) => step.action === "add_text_block" && step.status === "supported",
      ),
    );
    const remainder = payload.remainder as string[];
    assert.ok(remainder.some((entry) => entry.includes("already has 1 section(s)")));
    assert.equal(typeof payload.supportedShare, "number");

    // Session selection also resolves (explicit id > selection > unique).
    await selection.select(firstId);
    const viaSelection = await client.callTool({
      name: "plan_design_build",
      arguments: { website_id: "site-1", page_id: "home", blueprint },
    });
    assert.equal(viaSelection.isError, undefined);
    assert.equal(
      (resultPayload(viaSelection).result as Record<string, unknown>).connectionId,
      firstId,
    );
    assert.equal(counter.inspections, 2);

    // execute_design_section: hash mismatch fails closed before the
    // executor (and any browser/approval) is reached.
    const mismatch = await client.callTool({
      name: "execute_design_section",
      arguments: {
        website_id: "site-1",
        page_id: "home",
        blueprint,
        section_id: "hero",
        expected_blueprint_hash: "0".repeat(64),
        connection_id: secondId,
      },
    });
    assert.equal(mismatch.isError, undefined, JSON.stringify(mismatch));
    const mismatchPayload = resultPayload(mismatch).result as Record<string, unknown>;
    assert.equal(mismatchPayload.status, "blueprint_hash_mismatch");
    assert.equal(mismatchPayload.executed, false);
    assert.equal(executorCalls.length, 0);

    // Bound execution runs on the explicit connection, scoped result.
    const executed = await client.callTool({
      name: "execute_design_section",
      arguments: {
        website_id: "site-1",
        page_id: "home",
        blueprint,
        section_id: "hero",
        expected_blueprint_hash: payload.blueprintHash,
        connection_id: secondId,
      },
    });
    assert.equal(executed.isError, undefined, JSON.stringify(executed));
    const executedPayload = resultPayload(executed).result as Record<string, unknown>;
    assert.equal(executedPayload.connectionId, secondId);
    assert.equal(executedPayload.cms, "squarespace");
    assert.equal(executedPayload.status, "executed_with_remainder");
    assert.equal(executedPayload.published, false);
    assert.equal(executorCalls.length, 1);
    assert.equal(executorCalls[0]?.sectionId, "hero");
    assert.equal(executorCalls[0]?.blueprintHash, payload.blueprintHash);
  } finally {
    await client.close();
    await server.close();
  }
});

test("invalid blueprint returns item-level errors without inspecting the page", async () => {
  const counter = { inspections: 0 };
  const server = new McpServer({ name: "design-build-test", version: "1.0.0" });
  registerDesignBuildTools(server, makePagesStub(counter), new BrowserOperationLock());
  const client = await connectClient(server);
  try {
    const invalid = await client.callTool({
      name: "plan_design_build",
      arguments: {
        website_id: "site-1",
        page_id: "home",
        blueprint: {
          blueprintVersion: 1,
          site: {},
          pages: [
            {
              slug: "/",
              title: "Home",
              sections: [
                { id: "hero", blocks: [{ kind: "video", url: "https://example.com" }] },
              ],
            },
          ],
        },
      },
    });
    assert.equal(invalid.isError, undefined);
    const payload = resultPayload(invalid).result as Record<string, unknown>;
    assert.equal(payload.planned, false);
    assert.equal(payload.valid, false);
    assert.ok(Array.isArray(payload.errors) && payload.errors.length > 0);
    assert.equal(payload.mutated, false);
    assert.equal(counter.inspections, 0, "invalid blueprint must not inspect");

    // Legacy (unbound) registration still plans against the legacy pages service.
    const planned = await client.callTool({
      name: "plan_design_build",
      arguments: { website_id: "site-1", page_id: "home", blueprint },
    });
    assert.equal(planned.isError, undefined, JSON.stringify(planned));
    assert.equal(counter.inspections, 1);
    assert.equal(
      (resultPayload(planned).result as Record<string, unknown>).planned,
      true,
    );
  } finally {
    await client.close();
    await server.close();
  }
});

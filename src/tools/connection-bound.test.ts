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
import { WebsiteMapCache } from "../reconnaissance/website-map-cache.js";
import type { SquarespaceConnectionAdapter } from "../adapters/squarespace/squarespace-connection.adapter.js";
import type { SquarespaceBrowserService } from "../browser/squarespace-browser.service.js";
import type { SquarespacePagesService } from "../browser/squarespace-pages.service.js";
import type { PageBackupService } from "../backups/page-backup.service.js";
import type { SquarespaceContentService } from "../browser/squarespace-content.service.js";
import {
  ConnectionBoundRunner,
  scopedResult,
} from "./connection-bound.js";
import { registerPagesTools } from "./pages-tools.js";
import { registerContentTools } from "./content-tools.js";

/**
 * Two mock connections whose browsers both contain the same website/page
 * IDs. Results must stay scoped to the connection that produced them.
 */
async function setup() {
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
  const legacyId = await connect();
  const otherId = await connect();

  const browsers = new Map<string, { tag: string }>([
    [legacyId, { tag: "legacy-account" }],
    [otherId, { tag: "other-account" }],
  ]);
  const fakeAdapter = {
    cms: "squarespace",
    legacyId,
    runBound: async <T>(
      context: ConnectionContext,
      assertContextCurrent: (c: ConnectionContext) => Promise<void>,
      operation: (browser: SquarespaceBrowserService) => Promise<T>,
    ): Promise<T> => {
      await assertContextCurrent(context);
      const browser = browsers.get(context.connectionId);
      assert.ok(browser, "browser must belong to the context connection");
      const result = await operation(
        browser as unknown as SquarespaceBrowserService,
      );
      await assertContextCurrent(context);
      return result;
    },
  } as unknown as SquarespaceConnectionAdapter;

  const runner = new ConnectionBoundRunner(registry, selection, fakeAdapter);
  return { registry, selection, runner, legacyId, otherId };
}

test("identical page IDs from different connections stay scoped", async () => {
  const { runner, legacyId, otherId } = await setup();
  const read = (connectionId: string) =>
    runner.run(connectionId, async (browser) => ({
      websiteId: "site-1",
      pageId: "home",
      account: (browser as unknown as { tag: string }).tag,
    }));

  const legacy = await read(legacyId);
  const other = await read(otherId);
  assert.equal(legacy.connectionId, legacyId);
  assert.equal(legacy.result.account, "legacy-account");
  assert.equal(other.connectionId, otherId);
  assert.equal(other.result.account, "other-account");
  assert.equal(legacy.cms, "squarespace");
});

test("explicit connection_id overrides selection without mutating it", async () => {
  const { runner, selection, legacyId, otherId } = await setup();
  await selection.select(legacyId);
  const bound = await runner.run(otherId, async (browser) => ({
    account: (browser as unknown as { tag: string }).tag,
  }));
  assert.equal(bound.connectionId, otherId);
  assert.equal(selection.selectedId, legacyId);
  // Selection still drives calls without an explicit id.
  const viaSelection = await runner.run(undefined, async () => ({}));
  assert.equal(viaSelection.connectionId, legacyId);
});

test("ambiguous connected connections fail closed without a selection", async () => {
  const { runner } = await setup();
  await assert.rejects(runner.run(undefined, async () => ({})), {
    code: "CONNECTION_AMBIGUOUS",
  });
});

test("stale context fails after disconnect and reconnect rotates the epoch", async () => {
  const { registry, runner, selection, legacyId } = await setup();
  await selection.select(legacyId);
  const before = await runner.resolve();
  await registry.disconnect(legacyId);
  await assert.rejects(runner.run(undefined, async () => ({})), {
    code: "CONNECTION_DISCONNECTED",
  });
  await registry.reconnect(legacyId);
  await registry.validate(legacyId);
  await assert.rejects(registry.assertContextCurrent(before), {
    code: "CONNECTION_CONTEXT_STALE",
  });
});

test("legacy guard refuses unbound tools while a non-legacy connection is selected", async () => {
  const { runner, selection, legacyId, otherId } = await setup();
  runner.assertLegacyToolAllowed("add_text_section"); // no selection: legacy default
  await selection.select(legacyId);
  runner.assertLegacyToolAllowed("add_text_section");
  await selection.select(otherId);
  assert.throws(() => runner.assertLegacyToolAllowed("add_text_section"), {
    code: "CONNECTION_CONTEXT_MISMATCH",
  });
  selection.clear();
  runner.assertLegacyToolAllowed("add_text_section");
});

test("scopedResult merges identity into objects and wraps arrays", () => {
  assert.deepEqual(
    scopedResult({ connectionId: "c1", cms: "squarespace", result: { a: 1 } }),
    { connectionId: "c1", cms: "squarespace", a: 1 },
  );
  assert.deepEqual(
    scopedResult({ connectionId: "c1", cms: "squarespace", result: [1, 2] }),
    { connectionId: "c1", cms: "squarespace", result: [1, 2] },
  );
});

test("website map cache does not collide across connection scopes", () => {
  const cache = new WebsiteMapCache();
  const map = {
    website: { inspectedAt: "2026-12-08T00:00:00.000Z" },
    completeness: "complete",
  } as never;
  cache.set("site-1", map, "connection-a");
  assert.equal(cache.get("site-1", "connection-b"), undefined);
  assert.equal(cache.get("site-1"), undefined);
  assert.equal(cache.get("site-1", "connection-a")?.connectionId, "connection-a");
});

test("bound pages tool over MCP scopes identical page IDs per connection", async () => {
  const { runner, legacyId, otherId } = await setup();
  const server = new McpServer({ name: "bound-test", version: "1.0.0" });
  const client = new Client({ name: "bound-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const stubPages = {
    listPages: async (websiteId: string) => ({
      websiteId,
      pages: [{ id: "home" }],
    }),
  } as unknown as SquarespacePagesService;
  registerPagesTools(
    server,
    stubPages,
    {} as PageBackupService,
    new BrowserOperationLock(),
    {
      runner,
      makePages: (browser) =>
        ({
          listPages: async (websiteId: string) => ({
            websiteId,
            pages: [{ id: "home" }],
            account: (browser as unknown as { tag: string }).tag,
          }),
        }) as unknown as SquarespacePagesService,
      makeBackups: () => ({}) as PageBackupService,
    },
  );
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const call = async (connectionId: string) => {
      const response = await client.callTool({
        name: "list_pages",
        arguments: { website_id: "site-1", connection_id: connectionId },
      });
      return (response.structuredContent as { result: Record<string, unknown> })
        .result;
    };
    const legacy = await call(legacyId);
    const other = await call(otherId);
    assert.equal(legacy.connectionId, legacyId);
    assert.equal(legacy.account, "legacy-account");
    assert.equal(other.connectionId, otherId);
    assert.equal(other.account, "other-account");
  } finally {
    await client.close();
    await server.close();
  }
});

test("mutation tool is refused before approval while non-legacy connection is selected", async () => {
  const { runner, selection, otherId } = await setup();
  await selection.select(otherId);
  let approvalRequested = false;
  const content = {
    requestTextSectionApproval: async () => {
      approvalRequested = true;
      return {};
    },
    addTextSection: async () => ({}),
    revokeTextSectionApproval: () => {},
  } as unknown as SquarespaceContentService;
  const server = new McpServer({ name: "guard-test", version: "1.0.0" });
  const client = new Client({ name: "guard-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  registerContentTools(server, content, new BrowserOperationLock(), runner);
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const response = await client.callTool({
      name: "add_text_section",
      arguments: {
        website_id: "site-1",
        page_id: "home",
        text: "Hello world",
      },
    });
    assert.equal(response.isError, true);
    const text = (response.content as Array<{ text: string }>)[0]!.text;
    assert.match(text, /CONNECTION_CONTEXT_MISMATCH/);
    assert.equal(approvalRequested, false);
  } finally {
    await client.close();
    await server.close();
  }
});

test("bound mutation executes on the selected non-legacy connection with bound approval", async () => {
  const { runner, selection, otherId } = await setup();
  await selection.select(otherId);
  const { getActiveConnectionBinding } = await import(
    "../approval/mutation-approval.js"
  );
  let executedOn: string | undefined;
  let approvalBinding: unknown;
  const legacyContent = {
    requestTextSectionApproval: async () => {
      throw new Error("legacy approval path must not run");
    },
    addTextSection: async () => {
      throw new Error("legacy execution path must not run");
    },
    revokeTextSectionApproval: () => {},
  } as unknown as SquarespaceContentService;
  const server = new McpServer({ name: "bound-mutation-test", version: "1.0.0" });
  const client = new Client({ name: "bound-mutation-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  registerContentTools(server, legacyContent, new BrowserOperationLock(), {
    runner,
    makeContent: (browser) =>
      ({
        requestTextSectionApproval: async () => {
          approvalBinding = getActiveConnectionBinding();
          return { proposal: {}, receipt: {} };
        },
        addTextSection: async () => {
          executedOn = (browser as unknown as { tag: string }).tag;
          return { websiteId: "site-1", pageId: "home", saved: true, verified: true };
        },
        revokeTextSectionApproval: () => {},
      }) as unknown as SquarespaceContentService,
  });
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const response = await client.callTool({
      name: "add_text_section",
      arguments: { website_id: "site-1", page_id: "home", text: "Hello world" },
    });
    assert.notEqual(response.isError, true);
    const result = (response.structuredContent as { result: Record<string, unknown> }).result;
    assert.equal(result.connectionId, otherId);
    assert.equal(result.cms, "squarespace");
    assert.equal(executedOn, "other-account");
    assert.equal(
      (approvalBinding as { connectionId: string }).connectionId,
      otherId,
    );
  } finally {
    await client.close();
    await server.close();
  }
});

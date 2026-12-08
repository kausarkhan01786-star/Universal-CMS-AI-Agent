import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  MutationApprovalGuard,
  runWithConnectionBinding,
  type ConnectionBinding,
} from "../../approval/mutation-approval.js";
import {
  ConnectionRegistry,
  ConnectionSelection,
} from "../../connections/connection-registry.js";
import { createMcpClientSession } from "../../runtime/mcp-client-session.js";
import { SharedBrowserRuntime } from "../../runtime/shared-browser-runtime.js";
import { runAdapterConformance } from "../conformance/conformance.js";
import { WordPressConnectionAdapter } from "./wordpress-connection.adapter.js";
import {
  validateWordPressCredentials,
  WordPressClientError,
  type WordPressCredentials,
} from "./wordpress-client.js";

// Fake, test-only credentials. Never real, never leave this file.
const FAKE_PASSWORD = "fake app password for tests only";

interface MockItem {
  id: number;
  type: string;
  status: string;
  slug: string;
  link: string;
  title: { raw: string; rendered: string };
  content: { raw: string; rendered: string };
  modified: string;
}

interface MockSite {
  server: Server;
  url: string;
  credentials: WordPressCredentials;
  pages: Map<number, MockItem>;
  posts: Map<number, MockItem>;
  close(): Promise<void>;
}

function mockItem(
  id: number,
  type: string,
  title: string,
  status = "draft",
): MockItem {
  return {
    id,
    type: type === "pages" ? "page" : "post",
    status,
    slug: title.toLowerCase().replaceAll(" ", "-"),
    link: `https://example.invalid/${id}`,
    title: { raw: title, rendered: title },
    content: { raw: `Body of ${title}`, rendered: `Body of ${title}` },
    modified: "2026-12-08T00:00:00",
  };
}

async function startMockWordPress(siteName: string): Promise<MockSite> {
  const username = "test-editor";
  const expectedAuth = `Basic ${Buffer.from(
    `${username}:${FAKE_PASSWORD}`,
    "utf8",
  ).toString("base64")}`;
  const pages = new Map<number, MockItem>([
    [7, mockItem(7, "pages", `${siteName} Home`, "publish")],
    [8, mockItem(8, "pages", `${siteName} Draft Page`)],
  ]);
  const posts = new Map<number, MockItem>([
    [7, mockItem(7, "posts", `${siteName} Hello Post`, "publish")],
  ]);
  let nextId = 100;

  const server = createServer((request, response) => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.headers.authorization !== expectedAuth) {
      send(401, { code: "rest_not_logged_in", message: "not logged in" });
      return;
    }
    const readBody = async (): Promise<Record<string, unknown>> => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const text = Buffer.concat(chunks).toString("utf8");
      return text ? (JSON.parse(text) as Record<string, unknown>) : {};
    };
    void (async () => {
      if (url.pathname === "/wp-json/" || url.pathname === "/wp-json") {
        send(200, {
          name: siteName,
          description: "Mock site",
          url: "https://example.invalid",
        });
        return;
      }
      if (url.pathname === "/wp-json/wp/v2/users/me") {
        send(200, {
          id: 3,
          username,
          slug: username,
          name: "Test Editor",
          roles: ["editor"],
        });
        return;
      }
      if (url.pathname === "/wp-json/wp/v2/media") {
        send(200, [
          {
            id: 55,
            slug: "hero",
            title: { raw: "Hero", rendered: "Hero" },
            media_type: "image",
            mime_type: "image/png",
            source_url: "https://example.invalid/hero.png",
          },
        ]);
        return;
      }
      const match = url.pathname.match(/^\/wp-json\/wp\/v2\/(pages|posts)(?:\/(\d+))?$/);
      if (!match) {
        send(404, { code: "rest_no_route" });
        return;
      }
      const store = match[1] === "pages" ? pages : posts;
      const id = match[2] ? Number(match[2]) : undefined;
      if (request.method === "GET" && id === undefined) {
        const statuses = (url.searchParams.get("status") ?? "").split(",");
        send(
          200,
          [...store.values()].filter((item) => statuses.includes(item.status)),
        );
        return;
      }
      if (request.method === "GET" && id !== undefined) {
        const item = store.get(id);
        if (!item) send(404, { code: "rest_post_invalid_id" });
        else send(200, item);
        return;
      }
      if (request.method === "POST" && id === undefined) {
        const body = await readBody();
        const item = mockItem(
          nextId++,
          match[1]!,
          String(body.title ?? ""),
          String(body.status ?? "draft"),
        );
        item.content = {
          raw: String(body.content ?? ""),
          rendered: String(body.content ?? ""),
        };
        if (typeof body.slug === "string" && body.slug) item.slug = body.slug;
        store.set(item.id, item);
        send(201, item);
        return;
      }
      if (request.method === "POST" && id !== undefined) {
        const item = store.get(id);
        if (!item) {
          send(404, { code: "rest_post_invalid_id" });
          return;
        }
        const body = await readBody();
        if (typeof body.title === "string") {
          item.title = { raw: body.title, rendered: body.title };
        }
        if (typeof body.content === "string") {
          item.content = { raw: body.content, rendered: body.content };
        }
        if (typeof body.slug === "string" && body.slug) item.slug = body.slug;
        if (typeof body.status === "string") item.status = body.status;
        send(200, item);
        return;
      }
      send(405, { code: "rest_no_route" });
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  return {
    server,
    url,
    credentials: {
      siteUrl: url,
      username,
      applicationPassword: FAKE_PASSWORD,
    },
    pages,
    posts,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

async function connectedWordPress(
  sites: readonly MockSite[],
): Promise<{
  registry: ConnectionRegistry;
  adapter: WordPressConnectionAdapter;
  connectionIds: string[];
}> {
  // Credentials are bound per connection ID; IDs are created first, then
  // the adapter is built with the mapping (config injection in tests).
  const registry = ConnectionRegistry.inMemory();
  const connectionIds: string[] = [];
  for (const _site of sites) {
    connectionIds.push((await registry.create("wordpress")).id);
  }
  const adapter = new WordPressConnectionAdapter({
    credentialsByConnectionId: new Map(
      sites.map((site, index) => [connectionIds[index]!, site.credentials]),
    ),
  });
  registry.registerAdapter(adapter);
  for (const id of connectionIds) {
    await registry.startConnect(id);
    const validated = await registry.validate(id);
    assert.equal(validated.status, "connected");
  }
  return { registry, adapter, connectionIds };
}

test("WordPress lifecycle, discovery, inspection, draft flow, and cross-connection isolation (mock)", async () => {
  const siteA = await startMockWordPress("Site A");
  const siteB = await startMockWordPress("Site B");
  try {
    const { registry, adapter, connectionIds } = await connectedWordPress([
      siteA,
      siteB,
    ]);
    const [idA, idB] = connectionIds as [string, string];
    const contextA = await registry.getContext(idA);
    const contextB = await registry.getContext(idB);

    const identity = await adapter.siteIdentity(contextA);
    assert.equal(identity.name, "Site A");
    assert.equal(identity.username, "test-editor");

    // Identical page IDs on both sites stay scoped to their connection.
    const pageA = await adapter.inspectContent(contextA, "pages", 7);
    const pageB = await adapter.inspectContent(contextB, "pages", 7);
    assert.equal(pageA.title, "Site A Home");
    assert.equal(pageB.title, "Site B Home");

    const pages = await adapter.listContent(contextA, "pages");
    assert.equal(pages.length, 2);
    const posts = await adapter.listContent(contextA, "posts");
    assert.equal(posts[0]?.title, "Site A Hello Post");
    const media = await adapter.listMedia(contextA);
    assert.equal(media[0]?.slug, "hero");

    // Draft create is always a draft and verifies by re-read.
    const created = await adapter.createDraft(contextA, "pages", {
      title: "New Draft",
      content: "Hello draft",
    });
    assert.equal(created.status, "draft");
    const verified = await adapter.verifyContent(
      contextA,
      "pages",
      created.id,
      { title: "New Draft", content: "Hello draft", status: "draft" },
    );
    assert.equal(verified.verified, true);
    assert.equal(siteB.pages.has(created.id), false);

    // Draft update works on A and does not touch B's same-ID content.
    const updated = await adapter.updateDraft(contextA, "pages", 8, {
      title: "Renamed Draft",
    });
    assert.equal(updated.title, "Renamed Draft");
    assert.equal(siteB.pages.get(8)?.title.raw, "Site B Draft Page");

    // Draft update refuses published content; nothing changes.
    await assert.rejects(
      adapter.updateDraft(contextA, "pages", 7, { title: "Nope" }),
      (error: unknown) =>
        error instanceof WordPressClientError &&
        /Only draft/.test(error.message),
    );
    assert.equal(siteA.pages.get(7)?.title.raw, "Site A Home");
  } finally {
    await siteA.close();
    await siteB.close();
  }
});

test("WordPress auth failure, missing config, and credential sharing fail closed without leaking secrets", async () => {
  const site = await startMockWordPress("Auth Site");
  try {
    const wrongPassword = new WordPressConnectionAdapter({
      defaultCredentials: {
        ...site.credentials,
        applicationPassword: "wrong fake password",
      },
    });
    const validation = await wrongPassword.validate(
      "00000000-0000-4000-8000-000000000001",
    );
    assert.equal(validation.status, "expired");
    assert.equal(validation.principalVerification, "unavailable");

    const unconfigured = new WordPressConnectionAdapter({});
    await assert.rejects(
      unconfigured.startLogin("00000000-0000-4000-8000-000000000002"),
      (error: unknown) =>
        error instanceof WordPressClientError &&
        error.code === "WORDPRESS_NOT_CONFIGURED" &&
        !error.message.includes(FAKE_PASSWORD),
    );

    // Environment credentials bind to one connection only.
    const shared = new WordPressConnectionAdapter({
      defaultCredentials: site.credentials,
    });
    await shared.startLogin("00000000-0000-4000-8000-000000000003");
    await assert.rejects(
      shared.startLogin("00000000-0000-4000-8000-000000000004"),
      /already bound to a different connection/,
    );
    await shared.disconnect("00000000-0000-4000-8000-000000000003");

    // No output surface contains the password or its base64 form.
    const { adapter, connectionIds } = await connectedWordPress([site]);
    const context = {
      cms: "wordpress" as const,
      connectionId: connectionIds[0]!,
      epoch: "test-epoch",
    };
    const outputs = JSON.stringify([
      await adapter.siteIdentity(context),
      await adapter.listContent(context, "pages"),
      adapter.declareCapabilities(),
      adapter.registeredCapabilities(),
    ]);
    assert.ok(!outputs.includes(FAKE_PASSWORD));
    assert.ok(
      !outputs.includes(
        Buffer.from(`test-editor:${FAKE_PASSWORD}`).toString("base64"),
      ),
    );
  } finally {
    await site.close();
  }
});

test("WordPress SDK execution refuses publish/delete as generic operations", async () => {
  const site = await startMockWordPress("SDK Site");
  try {
    const { registry, adapter, connectionIds } = await connectedWordPress([
      site,
    ]);
    const context = await registry.getContext(connectionIds[0]!);
    const universal = adapter.asUniversalAdapter();
    const executionContext = {
      connection: context,
      requestId: "test-request",
      signal: new AbortController().signal,
    };
    const publish = await universal.execution!.execute(executionContext, {
      operation: "wordpress.publish",
      targetId: "8",
      payload: { contentType: "pages", status: "publish" },
    });
    assert.equal(publish.status, "unsupported");
    assert.equal(site.pages.get(8)?.status, "draft");
    const deletion = await universal.execution!.execute(executionContext, {
      operation: "wordpress.delete",
      targetId: "8",
      payload: { contentType: "pages" },
    });
    assert.equal(deletion.status, "unsupported");
  } finally {
    await site.close();
  }
});

test("WordPress tools over MCP: scoped results, approval-bound draft/publish, ambiguity fails closed", async () => {
  const siteA = await startMockWordPress("MCP Site A");
  const siteB = await startMockWordPress("MCP Site B");
  const root = await mkdtemp(join(tmpdir(), "wordpress-tools-"));
  const runtime = new SharedBrowserRuntime({
    profileDirectory: join(root, "profile"),
  });
  runtime.browserService.close = async () => {};
  try {
    const registry = ConnectionRegistry.inMemory();
    const idA = (await registry.create("wordpress")).id;
    const idB = (await registry.create("wordpress")).id;
    const adapter = new WordPressConnectionAdapter({
      credentialsByConnectionId: new Map([
        [idA, siteA.credentials],
        [idB, siteB.credentials],
      ]),
    });
    registry.registerAdapter(adapter);

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const session = createMcpClientSession(runtime, serverTransport, {
      connectionRegistry: registry,
      wordpressConnectionAdapter: adapter,
    });
    let approve = true;
    const approvalMessages: string[] = [];
    const client = new Client(
      { name: "wordpress-tools-test", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } },
    );
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      approvalMessages.push(request.params.message);
      return approve
        ? { action: "accept" as const, content: { approve: true } }
        : { action: "decline" as const };
    });
    const resultOf = (response: Awaited<ReturnType<Client["callTool"]>>) =>
      (response.structuredContent as { result: Record<string, any> }).result;
    const errorOf = (response: Awaited<ReturnType<Client["callTool"]>>) => {
      assert.equal(response.isError, true);
      const text = (response.content as Array<{ text: string }>)[0]?.text;
      return (JSON.parse(text ?? "{}") as {
        error: { code: string; message: string };
      }).error;
    };

    try {
      await session.server.connect(serverTransport);
      await client.connect(clientTransport);

      // create_connection cms=wordpress succeeds now that the adapter exists.
      const created = resultOf(
        await client.callTool({
          name: "create_connection",
          arguments: { cms: "wordpress" },
        }),
      );
      assert.equal(created.cms, "wordpress");

      for (const id of [idA, idB]) {
        const connecting = resultOf(
          await client.callTool({
            name: "connect_connection",
            arguments: { connection_id: id },
          }),
        );
        assert.equal(connecting.manualLoginRequired, false);
        const validated = resultOf(
          await client.callTool({
            name: "validate_connection",
            arguments: { connection_id: id },
          }),
        );
        assert.equal(validated.status, "connected");
        assert.equal(validated.principalVerification, "verified");
      }

      // Two connected, none selected: ambiguous, fail closed.
      const ambiguous = await client.callTool({
        name: "wordpress_list_pages",
        arguments: {},
      });
      assert.equal(errorOf(ambiguous).code, "CONNECTION_AMBIGUOUS");

      // Explicit connection_id scopes the result without selecting.
      const listed = resultOf(
        await client.callTool({
          name: "wordpress_list_pages",
          arguments: { connection_id: idB },
        }),
      );
      assert.equal(listed.connectionId, idB);
      assert.equal(listed.cms, "wordpress");
      assert.equal(listed.result.pages[0].title, "MCP Site B Home");

      await client.callTool({
        name: "select_connection",
        arguments: { connection_id: idA },
      });
      const identity = resultOf(
        await client.callTool({
          name: "wordpress_site_identity",
          arguments: {},
        }),
      );
      assert.equal(identity.result.siteName, "MCP Site A");

      // Approval-bound draft creation on A only.
      const draft = resultOf(
        await client.callTool({
          name: "wordpress_create_draft_page",
          arguments: { title: "Agent Draft", content: "Draft body" },
        }),
      );
      assert.equal(draft.connectionId, idA);
      assert.equal(draft.result.status, "draft");
      assert.equal(draft.result.published, false);
      assert.equal(draft.result.verification, "passed");
      const draftId = draft.result.id as number;
      assert.equal(siteA.pages.get(draftId)?.status, "draft");
      assert.equal(siteB.pages.has(draftId), false);
      assert.ok(approvalMessages.length >= 1);
      assert.ok(!approvalMessages.join(" ").includes(FAKE_PASSWORD));

      // Declined approval: publish is refused and content stays draft.
      approve = false;
      const declined = await client.callTool({
        name: "wordpress_publish_content",
        arguments: { content_type: "pages", content_id: draftId },
      });
      assert.equal(declined.isError, true);
      assert.equal(siteA.pages.get(draftId)?.status, "draft");

      // Separate publish approval: publishes and verifies.
      approve = true;
      const published = resultOf(
        await client.callTool({
          name: "wordpress_publish_content",
          arguments: { content_type: "pages", content_id: draftId },
        }),
      );
      assert.equal(published.result.status, "publish");
      assert.equal(published.result.published, true);
      assert.equal(siteA.pages.get(draftId)?.status, "publish");
    } finally {
      await client.close().catch(() => undefined);
      await session.close().catch(() => undefined);
    }
  } finally {
    await siteA.close();
    await siteB.close();
    await runtime.shutdown().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("WordPress adapter passes the conformance suite (mocked, not live)", async () => {
  const site = await startMockWordPress("Conformance Site");
  const site2 = await startMockWordPress("Conformance Site Two");
  const root = await mkdtemp(join(tmpdir(), "wordpress-conformance-"));
  const runtime = new SharedBrowserRuntime({
    profileDirectory: join(root, "profile"),
  });
  runtime.browserService.close = async () => {};
  try {
    const { registry, adapter, connectionIds } = await connectedWordPress([
      site,
      site2,
    ]);
    const context = await registry.getContext(connectionIds[0]!);
    const universal = adapter.asUniversalAdapter();

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const session = createMcpClientSession(runtime, serverTransport, {
      connectionRegistry: registry,
      wordpressConnectionAdapter: adapter,
    });
    const client = new Client(
      { name: "wordpress-conformance", version: "1.0.0" },
    );
    let registeredToolNames: ReadonlySet<string>;
    try {
      await session.server.connect(serverTransport);
      await client.connect(clientTransport);
      const { tools } = await client.listTools();
      registeredToolNames = new Set(tools.map((tool) => tool.name));
    } finally {
      await client.close().catch(() => undefined);
      await session.close().catch(() => undefined);
    }

    const selection = new ConnectionSelection(registry);
    const report = await runAdapterConformance({
      name: "wordpress",
      capabilities: adapter.registeredCapabilities(),
      registeredToolNames,
      probeUnsupportedOperation: () =>
        universal.execution!.execute(
          {
            connection: context,
            requestId: "conformance",
            signal: new AbortController().signal,
          },
          {
            operation: "wordpress.delete",
            targetId: "8",
            payload: { contentType: "pages" },
          },
        ),
      probeAmbiguousIdentity: async () => {
        // Two connected connections, no selection: capture must refuse.
        return selection.capture();
      },
      probeStaleIdentity: async () => {
        await registry.disconnect(context.connectionId);
        return registry.assertContextCurrent(context);
      },
      probeApprovalBinding: async () => {
        const guard = new MutationApprovalGuard({
          requestApproval: async () => true,
        });
        const bindingA: ConnectionBinding = {
          connectionId: context.connectionId,
          cms: "wordpress",
          epoch: context.epoch,
        };
        const attempt = async (runBinding: ConnectionBinding) => {
          const { proposal, receipt } = await guard.requestApproval({
            connection: bindingA,
            provider: "wordpress",
            websiteId: site.url,
            pageId: "8",
            action: "wordpress.pages.draft.update",
            targetResource: "wordpress:pages:8",
            payload: { title: "Conformance" },
            permissionScopes: ["page.update"],
          });
          try {
            await runWithConnectionBinding(runBinding, () =>
              guard.runAuthorized(proposal, receipt, async () => "done"),
            );
            return true;
          } catch {
            return false;
          }
        };
        return {
          sameConnectionAccepted: await attempt(bindingA),
          crossConnectionAccepted: await attempt({
            ...bindingA,
            connectionId: "another-connection",
          }),
          staleEpochAccepted: await attempt({
            ...bindingA,
            epoch: "new-epoch",
          }),
        };
      },
      sampleOutputs: async () => [
        adapter.declareCapabilities(),
        adapter.registeredCapabilities(),
        await adapter.listContent(
          { ...context },
          "pages",
        ).catch(() => ({ status: "error" })),
      ],
    });
    assert.deepEqual(report.violations, []);
    assert.equal(report.passed, true);
  } finally {
    await site.close();
    await site2.close();
    await runtime.shutdown().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("WordPress credentials require https except on loopback", () => {
  const base = { username: "editor", applicationPassword: FAKE_PASSWORD };
  assert.throws(
    () => validateWordPressCredentials({ ...base, siteUrl: "http://example.com" }),
    (error: unknown) =>
      error instanceof WordPressClientError &&
      error.code === "WORDPRESS_NOT_CONFIGURED",
  );
  assert.equal(
    validateWordPressCredentials({ ...base, siteUrl: "http://127.0.0.1:8080" }).siteUrl,
    "http://127.0.0.1:8080",
  );
  assert.equal(
    validateWordPressCredentials({ ...base, siteUrl: "https://example.com/" }).siteUrl,
    "https://example.com",
  );
});

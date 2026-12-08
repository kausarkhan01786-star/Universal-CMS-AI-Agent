import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  MutationApprovalGuard,
  runWithConnectionBinding,
  type ConnectionBinding,
  type MutationProposal,
} from "../../approval/mutation-approval.js";
import { CapabilityRegistry } from "../../capabilities/capability-registry.js";
import { wixCapabilityBindings } from "../../capabilities/providers/wix.js";
import {
  ConnectionRegistry,
  ConnectionSelection,
} from "../../connections/connection-registry.js";
import { registerWixTools } from "../../tools/wix-tools.js";
import { runAdapterConformance } from "../conformance/conformance.js";
import { WixConnectionAdapter } from "./wix-connection.adapter.js";
import {
  WixClient,
  WixClientError,
  wixCredentialsFromEnv,
  type WixCredentials,
  type WixFetch,
} from "./wix-client.js";

// Fake, test-only credentials. Never real, never leave this file.
const FAKE_API_KEY = "fake-wix-api-key-for-tests-only";

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

interface FakeWix {
  credentials: WixCredentials;
  requests: RecordedRequest[];
  /** key: `${collectionId}:${itemId}` */
  items: Map<string, { id: string; data: Record<string, unknown> }>;
  handle: WixFetch;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeFakeWix(input: {
  siteId: string;
  siteName: string;
  accountId?: string;
}): FakeWix {
  const credentials: WixCredentials = {
    apiKey: FAKE_API_KEY,
    siteId: input.siteId,
    ...(input.accountId ? { accountId: input.accountId } : {}),
  };
  const requests: RecordedRequest[] = [];
  const collections = [
    {
      id: "Articles",
      displayName: "Articles",
      displayField: "title",
      collectionType: "NATIVE",
      fields: [
        { key: "title", displayName: "Title", type: "TEXT" },
        { key: "body", displayName: "Body", type: "TEXT" },
      ],
    },
    {
      id: "Articles__drafts",
      displayName: "Articles (drafts)",
      displayField: "title",
      collectionType: "NATIVE",
      fields: [{ key: "title", displayName: "Title", type: "TEXT" }],
    },
    {
      id: "Stores/Products",
      displayName: "Products",
      displayField: "name",
      collectionType: "APP",
      fields: [{ key: "name", displayName: "Name", type: "TEXT" }],
    },
  ];
  const items = new Map<string, { id: string; data: Record<string, unknown> }>([
    [
      "Articles:item-1",
      { id: "item-1", data: { title: `${input.siteName} Published` } },
    ],
    [
      "Articles__drafts:item-1",
      { id: "item-1", data: { title: `${input.siteName} Draft` } },
    ],
  ]);
  let nextId = 100;

  const handle: WixFetch = async (url, init) => {
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(
        ([key, value]) => [key.toLowerCase(), value],
      ),
    );
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    const parsed = new URL(String(url));
    requests.push({
      method: init?.method ?? "GET",
      url: String(url),
      headers,
      body,
    });
    assert.equal(parsed.origin, "https://www.wixapis.com");
    assert.equal(init?.redirect, "error");
    if (headers.authorization !== FAKE_API_KEY) {
      // Provider body deliberately contains the key: it must never echo.
      return jsonResponse(401, { message: `bad key ${FAKE_API_KEY}` });
    }

    if (parsed.pathname === "/site-list/v2/sites/query") {
      // Account-level: exactly wix-account-id, never wix-site-id.
      if (
        !input.accountId ||
        headers["wix-account-id"] !== input.accountId ||
        headers["wix-site-id"] !== undefined
      ) {
        return jsonResponse(403, { message: "account header required" });
      }
      const query = body?.query as
        | { filter?: { id?: { $eq?: string } } }
        | undefined;
      const wanted = query?.filter?.id?.$eq;
      return jsonResponse(200, {
        sites:
          wanted === input.siteId
            ? [
                {
                  id: input.siteId,
                  displayName: input.siteName,
                  viewUrl: `https://${input.siteId}.example.invalid`,
                },
              ]
            : [],
      });
    }

    // Site-level: exactly wix-site-id, never wix-account-id.
    if (
      headers["wix-site-id"] !== input.siteId ||
      headers["wix-account-id"] !== undefined
    ) {
      return jsonResponse(403, { message: "site header required" });
    }

    if (parsed.pathname === "/wix-data/v2/collections" && init?.method !== "POST") {
      return jsonResponse(200, { collections });
    }
    if (parsed.pathname.startsWith("/wix-data/v2/collections/")) {
      const id = parsed.pathname
        .slice("/wix-data/v2/collections/".length)
        .split("/")
        .map(decodeURIComponent)
        .join("/");
      const collection = collections.find((entry) => entry.id === id);
      return collection
        ? jsonResponse(200, { collection })
        : jsonResponse(404, { message: "no collection" });
    }
    if (parsed.pathname === "/wix-data/v2/items/query") {
      const collectionId = String(body?.dataCollectionId ?? "");
      const paging = (body?.query as { paging?: { limit?: number; offset?: number } })
        ?.paging;
      const all = [...items.entries()]
        .filter(([key]) => key.startsWith(`${collectionId}:`))
        .map(([, item]) => item);
      const offset = paging?.offset ?? 0;
      const limit = paging?.limit ?? 20;
      return jsonResponse(200, {
        dataItems: all.slice(offset, offset + limit),
      });
    }
    if (parsed.pathname === "/wix-data/v2/items" && init?.method === "POST") {
      const collectionId = String(body?.dataCollectionId ?? "");
      const data = (body?.dataItem as { data?: Record<string, unknown> })?.data ?? {};
      const item = { id: `draft-new-${nextId++}`, data: { ...data } };
      items.set(`${collectionId}:${item.id}`, item);
      return jsonResponse(200, { dataItem: item });
    }
    const itemMatch = parsed.pathname.match(/^\/wix-data\/v2\/items\/(.+)$/);
    if (itemMatch) {
      const itemId = decodeURIComponent(itemMatch[1]!);
      if ((init?.method ?? "GET") === "GET") {
        const collectionId = parsed.searchParams.get("dataCollectionId") ?? "";
        const item = items.get(`${collectionId}:${itemId}`);
        return item
          ? jsonResponse(200, { dataItem: item })
          : jsonResponse(404, { message: "no item" });
      }
      if (init?.method === "PATCH") {
        const collectionId = String(body?.dataCollectionId ?? "");
        const item = items.get(`${collectionId}:${itemId}`);
        if (!item) return jsonResponse(404, { message: "no item" });
        const data = (body?.dataItem as { data?: Record<string, unknown> })?.data ?? {};
        item.data = { ...item.data, ...data };
        return jsonResponse(200, { dataItem: item });
      }
    }
    return jsonResponse(404, { message: "no route" });
  };

  return { credentials, requests, items, handle };
}

/** One fetchImpl dispatching to the fake site named by wix-site-id/account. */
function dispatchFetch(sites: readonly FakeWix[]): WixFetch {
  return async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const site =
      sites.find((entry) => entry.credentials.siteId === headers["wix-site-id"]) ??
      sites.find(
        (entry) =>
          entry.credentials.accountId !== undefined &&
          entry.credentials.accountId === headers["wix-account-id"],
      ) ??
      sites[0]!;
    return site.handle(url, init);
  };
}

async function connectedWix(sites: readonly FakeWix[]): Promise<{
  registry: ConnectionRegistry;
  adapter: WixConnectionAdapter;
  connectionIds: string[];
}> {
  const registry = ConnectionRegistry.inMemory();
  const connectionIds: string[] = [];
  for (const _site of sites) {
    connectionIds.push((await registry.create("wix")).id);
  }
  const adapter = new WixConnectionAdapter({
    credentialsByConnectionId: new Map(
      sites.map((site, index) => [connectionIds[index]!, site.credentials]),
    ),
    fetchImpl: dispatchFetch(sites),
  });
  registry.registerAdapter(adapter);
  for (const id of connectionIds) {
    await registry.startConnect(id);
    const validated = await registry.validate(id);
    assert.equal(validated.status, "connected");
  }
  return { registry, adapter, connectionIds };
}

test("Wix lifecycle, discovery, draft flow, and cross-connection isolation (mock fetch)", async () => {
  const siteA = makeFakeWix({
    siteId: "site-a",
    siteName: "Site A",
    accountId: "account-a",
  });
  const siteB = makeFakeWix({ siteId: "site-b", siteName: "Site B" });
  const { registry, adapter, connectionIds } = await connectedWix([
    siteA,
    siteB,
  ]);
  const [idA, idB] = connectionIds as [string, string];
  const contextA = await registry.getContext(idA);
  const contextB = await registry.getContext(idB);

  // With account ID: verified identity from the account-level query.
  const identityA = await adapter.siteIdentity(contextA);
  assert.equal(identityA.name, "Site A");
  assert.equal(identityA.principalVerification, "verified");
  const accountCall = siteA.requests.find((request) =>
    request.url.endsWith("/site-list/v2/sites/query"),
  );
  assert.equal(accountCall?.headers["wix-account-id"], "account-a");
  assert.equal(accountCall?.headers["wix-site-id"], undefined);
  assert.equal(accountCall?.headers.authorization, FAKE_API_KEY);

  // Without account ID: site-level check only, name/url honestly null.
  const identityB = await adapter.siteIdentity(contextB);
  assert.equal(identityB.siteId, "site-b");
  assert.equal(identityB.name, null);
  assert.equal(identityB.url, null);
  assert.equal(identityB.principalVerification, "unavailable");
  const validationB = await adapter.validate(idB);
  assert.deepEqual(validationB, {
    status: "connected",
    principalVerification: "unavailable",
  });

  // Discovery: collections, slash-containing app collection ID, items.
  const collections = await adapter.listCollections(contextA);
  assert.deepEqual(
    collections.map((collection) => collection.id),
    ["Articles", "Articles__drafts", "Stores/Products"],
  );
  const products = await adapter.inspectCollection(contextA, "Stores/Products");
  assert.equal(products.displayName, "Products");
  assert.ok(
    siteA.requests.some((request) =>
      request.url.endsWith("/wix-data/v2/collections/Stores/Products"),
    ),
  );

  // Identical item IDs on both sites stay scoped to their connection.
  const itemA = await adapter.inspectItem(contextA, "Articles", "item-1");
  const itemB = await adapter.inspectItem(contextB, "Articles", "item-1");
  assert.equal(itemA.data.title, "Site A Published");
  assert.equal(itemB.data.title, "Site B Published");
  const listed = await adapter.listItems(contextA, "Articles", { limit: 1 });
  assert.equal(listed.length, 1);

  // Draft create writes only into __drafts and verifies by re-read.
  const created = await adapter.createDraftItem(contextA, "Articles", {
    title: "New Draft",
    body: "Draft body",
  });
  assert.equal(created.dataCollectionId, "Articles__drafts");
  assert.equal(siteA.items.has(`Articles:${created.id}`), false);
  assert.equal(siteB.items.has(`Articles__drafts:${created.id}`), false);
  const insertCall = siteA.requests.find(
    (request) =>
      request.method === "POST" &&
      request.url.endsWith("/wix-data/v2/items"),
  );
  assert.equal(insertCall?.body?.dataCollectionId, "Articles__drafts");
  const verified = await adapter.verifyDraftItem(
    contextA,
    "Articles",
    created.id,
    { title: "New Draft" },
  );
  assert.equal(verified.verified, true);

  // Draft update touches only the shadow item, never the published one.
  const updated = await adapter.updateDraftItem(contextA, "Articles", "item-1", {
    title: "Renamed Draft",
  });
  assert.equal(updated.data.title, "Renamed Draft");
  assert.equal(siteA.items.get("Articles:item-1")?.data.title, "Site A Published");
  assert.equal(siteB.items.get("Articles__drafts:item-1")?.data.title, "Site B Draft");
  const patchCall = siteA.requests.find((request) => request.method === "PATCH");
  assert.equal(patchCall?.body?.dataCollectionId, "Articles__drafts");

  // Passing the shadow collection itself is refused before any request.
  const requestCount = siteA.requests.length;
  await assert.rejects(
    adapter.createDraftItem(contextA, "Articles__drafts", { title: "Nope" }),
    (error: unknown) =>
      error instanceof WixClientError && /__drafts shadow/.test(error.message),
  );
  await assert.rejects(
    adapter.updateDraftItem(contextA, "Articles__drafts", "item-1", {
      title: "Nope",
    }),
    (error: unknown) => error instanceof WixClientError,
  );
  assert.equal(siteA.requests.length, requestCount);

  // Wrong-CMS context fails closed.
  await assert.rejects(
    adapter.listCollections({ ...contextA, cms: "wordpress" }),
    /does not belong to the Wix adapter/,
  );
});

test("Wix auth failure, identity mismatch, missing config, and credential sharing fail closed without leaking secrets", async () => {
  const site = makeFakeWix({
    siteId: "site-a",
    siteName: "Auth Site",
    accountId: "account-a",
  });

  const wrongKey = new WixConnectionAdapter({
    defaultCredentials: { ...site.credentials, apiKey: "wrong-fake-key" },
    fetchImpl: site.handle,
  });
  const validation = await wrongKey.validate(
    "00000000-0000-4000-8000-000000000001",
  );
  assert.equal(validation.status, "expired");
  assert.equal(validation.principalVerification, "unavailable");

  // Account query returning no matching site fails closed (not "connected").
  const mismatched = new WixConnectionAdapter({
    defaultCredentials: { ...site.credentials, siteId: "other-site" },
    fetchImpl: site.handle,
  });
  // Site-level check fails first here (header mismatch -> 403 -> expired);
  // the exact-one-site rule itself is exercised via a site that passes
  // site-level but is absent from the account query:
  const mismatchValidation = await mismatched.validate(
    "00000000-0000-4000-8000-000000000002",
  );
  assert.equal(mismatchValidation.status, "expired");
  // Account query returning zero matching sites is an identity mismatch.
  await assert.rejects(
    mismatched.siteIdentity({
      cms: "wix",
      connectionId: "00000000-0000-4000-8000-000000000002",
      epoch: "test-epoch",
    }),
    (error: unknown) =>
      error instanceof WixClientError &&
      error.code === "WIX_IDENTITY_MISMATCH" &&
      !error.message.includes(FAKE_API_KEY),
  );

  // Timeout maps to the fixed unavailable error, no detail echoed.
  const slowClient = new WixClient(site.credentials, {
    timeoutMs: 5,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new Error(`aborted with ${FAKE_API_KEY}`)),
        );
      }),
  });
  await assert.rejects(
    slowClient.listCollections(),
    (error: unknown) =>
      error instanceof WixClientError &&
      error.code === "WIX_UNAVAILABLE" &&
      !error.message.includes(FAKE_API_KEY),
  );

  const unconfigured = new WixConnectionAdapter({});
  await assert.rejects(
    unconfigured.startLogin("00000000-0000-4000-8000-000000000003"),
    (error: unknown) =>
      error instanceof WixClientError &&
      error.code === "WIX_NOT_CONFIGURED" &&
      !error.message.includes(FAKE_API_KEY),
  );

  // Environment parsing: empty -> undefined, partial -> fixed error.
  assert.equal(wixCredentialsFromEnv({}), undefined);
  assert.deepEqual(
    wixCredentialsFromEnv({ WIX_API_KEY: "k", WIX_SITE_ID: "s" }),
    { apiKey: "k", siteId: "s" },
  );
  assert.throws(
    () => wixCredentialsFromEnv({ WIX_API_KEY: "k" }),
    (error: unknown) =>
      error instanceof WixClientError && error.code === "WIX_NOT_CONFIGURED",
  );
  const fromEnv = WixConnectionAdapter.fromEnvironment({
    WIX_API_KEY: FAKE_API_KEY,
    WIX_SITE_ID: "site-a",
    WIX_ACCOUNT_ID: "account-a",
  });
  await fromEnv.startLogin("00000000-0000-4000-8000-000000000004");

  // Environment credentials bind to one connection only (claim-once).
  const shared = new WixConnectionAdapter({
    defaultCredentials: site.credentials,
    fetchImpl: site.handle,
  });
  await shared.startLogin("00000000-0000-4000-8000-000000000005");
  await assert.rejects(
    shared.startLogin("00000000-0000-4000-8000-000000000006"),
    /already bound to a different connection/,
  );
  await shared.disconnect("00000000-0000-4000-8000-000000000005");
  await shared.startLogin("00000000-0000-4000-8000-000000000006");

  // No output surface contains the API key.
  const { adapter, connectionIds } = await connectedWix([site]);
  const context = {
    cms: "wix" as const,
    connectionId: connectionIds[0]!,
    epoch: "test-epoch",
  };
  const outputs = JSON.stringify([
    await adapter.siteIdentity(context),
    await adapter.listCollections(context),
    await adapter.listItems(context, "Articles"),
    adapter.declareCapabilities(),
    wixCapabilityBindings,
  ]);
  assert.ok(!outputs.includes(FAKE_API_KEY));
});

test("Wix SDK: discovery without page inspection, draft execute, publish/delete unsupported", async () => {
  const site = makeFakeWix({
    siteId: "site-a",
    siteName: "SDK Site",
    accountId: "account-a",
  });
  const { registry, adapter, connectionIds } = await connectedWix([site]);
  const context = await registry.getContext(connectionIds[0]!);
  const universal = adapter.asUniversalAdapter();
  const executionContext = {
    connection: context,
    requestId: "test-request",
    signal: new AbortController().signal,
  };

  assert.equal(universal.inspection, undefined);
  const discovery = await universal.discovery!.listWebsites(executionContext);
  assert.equal(discovery.status, "success");
  if (discovery.status === "success") {
    assert.equal(discovery.value[0]?.id, "site-a");
    assert.equal(discovery.value[0]?.name, "SDK Site");
  }

  const created = await universal.execution!.execute(executionContext, {
    operation: "wix.draft.create",
    payload: { collectionId: "Articles", data: { title: "SDK Draft" } },
  });
  assert.equal(created.status, "success");
  if (created.status === "success") {
    assert.equal(created.value.published, false);
    assert.equal(created.value.saved, true);
    assert.equal(created.value.details.draftCollectionId, "Articles__drafts");
  }

  for (const operation of ["wix.publish", "wix.delete", "wix.draft.publish"]) {
    const result = await universal.execution!.execute(executionContext, {
      operation,
      targetId: "item-1",
      payload: { collectionId: "Articles" },
    });
    assert.equal(result.status, "unsupported", operation);
  }
  assert.equal(site.items.get("Articles:item-1")?.data.title, "SDK Site Published");
});

test("Wix tools over MCP: scoped results, approval-bound draft create/update, ambiguity fails closed", async () => {
  const siteA = makeFakeWix({
    siteId: "site-a",
    siteName: "MCP Site A",
    accountId: "account-a",
  });
  const siteB = makeFakeWix({ siteId: "site-b", siteName: "MCP Site B" });
  const { registry, adapter, connectionIds } = await connectedWix([
    siteA,
    siteB,
  ]);
  const [idA, idB] = connectionIds as [string, string];
  const selection = new ConnectionSelection(registry);

  let approve = true;
  const proposals: MutationProposal[] = [];
  const approval = new MutationApprovalGuard({
    requestApproval: async (proposal) => {
      proposals.push(proposal);
      return approve;
    },
  });
  const server = new McpServer({ name: "wix-tools-test", version: "1.0.0" });
  registerWixTools(server, registry, selection, adapter, approval);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "wix-tools-test", version: "1.0.0" });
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
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [
        "wix_create_draft_item",
        "wix_inspect_collection",
        "wix_inspect_item",
        "wix_list_collections",
        "wix_list_items",
        "wix_site_identity",
        "wix_update_draft_item",
      ],
    );

    // Two connected, none selected: ambiguous, fail closed.
    const ambiguous = await client.callTool({
      name: "wix_list_collections",
      arguments: {},
    });
    assert.equal(errorOf(ambiguous).code, "CONNECTION_AMBIGUOUS");

    // Explicit connection_id scopes the result without selecting.
    const identityB = resultOf(
      await client.callTool({
        name: "wix_site_identity",
        arguments: { connection_id: idB },
      }),
    );
    assert.equal(identityB.connectionId, idB);
    assert.equal(identityB.cms, "wix");
    assert.equal(identityB.result.siteId, "site-b");
    assert.equal(identityB.result.principalVerification, "unavailable");

    await selection.select(idA);
    const collections = resultOf(
      await client.callTool({ name: "wix_list_collections", arguments: {} }),
    );
    assert.equal(collections.result.collections[0].id, "Articles");

    // Declined approval: no draft is created.
    approve = false;
    const declined = await client.callTool({
      name: "wix_create_draft_item",
      arguments: { collection_id: "Articles", data: { title: "Nope" } },
    });
    assert.equal(declined.isError, true);
    assert.equal(
      [...siteA.items.keys()].some((key) => key.startsWith("Articles__drafts:draft-new")),
      false,
    );

    // Approved draft creation on A only, verified, never published.
    approve = true;
    const draft = resultOf(
      await client.callTool({
        name: "wix_create_draft_item",
        arguments: {
          collection_id: "Articles",
          data: { title: "Agent Draft", body: "Draft body" },
        },
      }),
    );
    assert.equal(draft.connectionId, idA);
    assert.equal(draft.result.dataCollectionId, "Articles__drafts");
    assert.equal(draft.result.published, false);
    assert.equal(draft.result.verification, "passed");
    assert.equal(siteA.items.has(`Articles:${draft.result.id}`), false);
    assert.equal(siteB.items.has(`Articles__drafts:${draft.result.id}`), false);
    const createProposal = proposals.at(-1)!;
    assert.equal(createProposal.provider, "wix");
    assert.equal(createProposal.websiteId, "site-a");
    assert.deepEqual(createProposal.permissionScopes, ["content.block.create"]);
    assert.ok(!JSON.stringify(proposals).includes(FAKE_API_KEY));

    // Approved draft update; published item unchanged.
    const updated = resultOf(
      await client.callTool({
        name: "wix_update_draft_item",
        arguments: {
          collection_id: "Articles",
          item_id: draft.result.id,
          data: { title: "Agent Draft v2" },
        },
      }),
    );
    assert.equal(updated.result.data.title, "Agent Draft v2");
    assert.equal(updated.result.verification, "passed");
    assert.deepEqual(proposals.at(-1)!.permissionScopes, ["content.block.edit"]);
    assert.equal(
      siteA.items.get("Articles:item-1")?.data.title,
      "MCP Site A Published",
    );
  } finally {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
});

test("Wix adapter passes the conformance suite (mocked, not live)", async () => {
  const siteA = makeFakeWix({
    siteId: "site-a",
    siteName: "Conformance Site",
    accountId: "account-a",
  });
  const siteB = makeFakeWix({ siteId: "site-b", siteName: "Conformance Two" });
  const { registry, adapter, connectionIds } = await connectedWix([
    siteA,
    siteB,
  ]);
  const context = await registry.getContext(connectionIds[0]!);
  const universal = adapter.asUniversalAdapter();
  const selection = new ConnectionSelection(registry);

  // Registered tool names from the real tool registration (shared session
  // wiring is the parent's job; the explicit set here is what it registers).
  const server = new McpServer({ name: "wix-conformance", version: "1.0.0" });
  registerWixTools(
    server,
    registry,
    selection,
    adapter,
    new MutationApprovalGuard({ requestApproval: async () => true }),
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "wix-conformance", version: "1.0.0" });
  let registeredToolNames: ReadonlySet<string>;
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    registeredToolNames = new Set(tools.map((tool) => tool.name));
  } finally {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }

  // Capability view built from this adapter's own provider bindings, since
  // the shared registry wiring is done by the parent.
  const capabilities = new CapabilityRegistry(wixCapabilityBindings)
    .getCapabilitiesForCms("wix")
    .filter((capability) =>
      Object.values(capability.operations).some(
        (operation) => operation?.status === "IMPLEMENTED_AND_TESTED",
      ),
    );
  assert.equal(capabilities.length, 2);

  const report = await runAdapterConformance({
    name: "wix",
    capabilities,
    registeredToolNames,
    probeUnsupportedOperation: () =>
      universal.execution!.execute(
        {
          connection: context,
          requestId: "conformance",
          signal: new AbortController().signal,
        },
        {
          operation: "wix.publish",
          targetId: "item-1",
          payload: { collectionId: "Articles" },
        },
      ),
    probeAmbiguousIdentity: async () => selection.capture(),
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
        cms: "wix",
        epoch: context.epoch,
      };
      const attempt = async (runBinding: ConnectionBinding) => {
        const { proposal, receipt } = await guard.requestApproval({
          connection: bindingA,
          provider: "wix",
          websiteId: "site-a",
          pageId: "item-1",
          action: "wix.draft.update",
          targetResource: "wix:Articles__drafts:item-1",
          payload: { data: { title: "Conformance" } },
          permissionScopes: ["content.block.edit"],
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
      capabilities,
      await adapter
        .listCollections({ ...context })
        .catch(() => ({ status: "error" })),
    ],
  });
  assert.deepEqual(report.violations, []);
  assert.equal(report.passed, true);
});

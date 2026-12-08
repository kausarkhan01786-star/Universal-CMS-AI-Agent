import assert from "node:assert/strict";
import test from "node:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  MutationApprovalGuard,
  runWithConnectionBinding,
  type ConnectionBinding,
  type MutationProposal,
} from "../../approval/mutation-approval.js";
import { webflowCapabilityBindings } from "../../capabilities/providers/webflow.js";
import type { RegisteredCapability } from "../../capabilities/capability-types.js";
import {
  ConnectionRegistry,
  ConnectionSelection,
} from "../../connections/connection-registry.js";
import { registerWebflowTools } from "../../tools/webflow-tools.js";
import { runAdapterConformance } from "../conformance/conformance.js";
import { WebflowConnectionAdapter } from "./webflow-connection.adapter.js";
import {
  WebflowClientError,
  webflowCredentialsFromEnv,
  type WebflowCredentials,
  type WebflowFetch,
} from "./webflow-client.js";

// Fake, test-only tokens. Never real, never leave this file.
const FAKE_TOKEN_A = "fake-webflow-token-a-for-tests-only";
const FAKE_TOKEN_B = "fake-webflow-token-b-for-tests-only";
const PROVIDER_SECRET_MARKER = "provider-body-secret-marker";

interface MockItem {
  id: string;
  isDraft: boolean;
  isArchived: boolean;
  lastPublished: string | null;
  lastUpdated: string;
  createdOn: string;
  fieldData: Record<string, unknown>;
}

interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | null;
  body: Record<string, unknown> | undefined;
}

interface MockWebflow {
  readonly token: string;
  readonly siteId: string;
  readonly credentials: WebflowCredentials;
  readonly items: Map<string, MockItem>;
  readonly requests: RecordedRequest[];
  readonly fetchImpl: WebflowFetch;
}

function mockItem(
  id: string,
  name: string,
  state: { isDraft: boolean; lastPublished: string | null },
): MockItem {
  return {
    id,
    isDraft: state.isDraft,
    isArchived: false,
    lastPublished: state.lastPublished,
    lastUpdated: "2026-12-08T00:00:00.000Z",
    createdOn: "2026-12-01T00:00:00.000Z",
    fieldData: { name, slug: name.toLowerCase().replaceAll(" ", "-") },
  };
}

function startMockWebflow(options: {
  token: string;
  siteName: string;
  siteId?: string;
  configuredSiteId?: string;
  extraSiteIds?: readonly string[];
  pageSiteId?: string;
  forcePublishedCreate?: boolean;
}): MockWebflow {
  const siteId = options.siteId ?? "site-a";
  const collectionId = "collection-1";
  const items = new Map<string, MockItem>([
    [
      "item-draft",
      mockItem("item-draft", `${options.siteName} Draft`, {
        isDraft: true,
        lastPublished: null,
      }),
    ],
    [
      "item-live",
      mockItem("item-live", `${options.siteName} Live`, {
        isDraft: false,
        lastPublished: "2026-12-05T00:00:00.000Z",
      }),
    ],
    [
      "item-staged",
      mockItem("item-staged", `${options.siteName} Staged`, {
        isDraft: true,
        lastPublished: "2026-12-05T00:00:00.000Z",
      }),
    ],
  ]);
  const requests: RecordedRequest[] = [];
  let nextId = 100;

  const siteRecord = (id: string) => ({
    id,
    displayName: id === siteId ? options.siteName : `Other ${id}`,
    shortName: id,
    previewUrl: `https://${id}.webflow.io`,
    customDomains: [{ id: "domain-1", url: "https://example.invalid" }],
    lastPublished: "2026-12-05T00:00:00.000Z",
    lastUpdated: "2026-12-08T00:00:00.000Z",
  });
  const pageRecord = {
    id: "page-home",
    siteId: options.pageSiteId ?? siteId,
    title: `${options.siteName} Home`,
    slug: "home",
    publishedPath: "/",
    draft: false,
    archived: false,
    collectionId: null,
    parentId: null,
    seo: { title: "Home SEO", description: "Home description" },
  };
  const collectionRecord = {
    id: collectionId,
    displayName: "Blog Posts",
    singularName: "Blog Post",
    slug: "blog-posts",
    lastUpdated: "2026-12-08T00:00:00.000Z",
    fields: [
      {
        id: "field-name",
        displayName: "Name",
        slug: "name",
        type: "PlainText",
        isRequired: true,
        isEditable: true,
      },
      {
        id: "field-slug",
        displayName: "Slug",
        slug: "slug",
        type: "PlainText",
        isRequired: true,
        isEditable: true,
      },
    ],
  };

  const fetchImpl: WebflowFetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    requests.push({
      method,
      path: `${url.pathname}${url.search}`,
      authorization: headers.get("authorization"),
      body,
    });
    const send = (status: number, payload: unknown) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });
    assert.equal(url.origin, "https://api.webflow.com");
    if (headers.get("authorization") !== `Bearer ${options.token}`) {
      // Provider bodies may carry sensitive detail; the client must
      // never echo them into errors or outputs.
      return send(401, {
        message: `${PROVIDER_SECRET_MARKER} ${options.token}`,
      });
    }
    const path = url.pathname.replace(/^\/v2/, "");

    if (method === "GET" && path === "/sites") {
      return send(200, {
        sites: [siteId, ...(options.extraSiteIds ?? [])].map(siteRecord),
      });
    }
    if (method === "GET" && path === `/sites/${siteId}`) {
      return send(200, siteRecord(siteId));
    }
    if (method === "GET" && path === `/sites/${siteId}/pages`) {
      return send(200, { pages: [pageRecord] });
    }
    if (method === "GET" && path === "/pages/page-home") {
      return send(200, pageRecord);
    }
    if (method === "GET" && path === `/sites/${siteId}/collections`) {
      return send(200, { collections: [collectionRecord] });
    }
    if (method === "GET" && path === `/collections/${collectionId}`) {
      return send(200, collectionRecord);
    }
    if (method === "GET" && path === `/collections/${collectionId}/items`) {
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const offset = Number(url.searchParams.get("offset") ?? "0");
      const all = [...items.values()];
      return send(200, {
        items: all.slice(offset, offset + limit),
        pagination: { limit, offset, total: all.length },
      });
    }
    if (method === "POST" && path === `/collections/${collectionId}/items`) {
      const fieldData = (body?.fieldData ?? {}) as Record<string, unknown>;
      const item = mockItem(
        `item-${nextId++}`,
        String(fieldData.name ?? ""),
        options.forcePublishedCreate
          ? { isDraft: false, lastPublished: "2026-12-08T00:00:00.000Z" }
          : {
              isDraft: body?.isDraft === true,
              lastPublished: null,
            },
      );
      item.fieldData = { ...fieldData };
      item.isArchived = body?.isArchived === true;
      items.set(item.id, item);
      return send(201, item);
    }
    if (
      method === "POST" &&
      path === `/collections/${collectionId}/items/publish`
    ) {
      const itemIds = (body?.itemIds ?? []) as string[];
      for (const itemId of itemIds) {
        const item = items.get(itemId);
        if (item) {
          item.isDraft = false;
          item.lastPublished = "2026-12-08T12:00:00.000Z";
        }
      }
      return send(200, { publishedItemIds: itemIds, errors: [] });
    }
    const itemMatch = path.match(
      new RegExp(`^/collections/${collectionId}/items/([^/]+)$`),
    );
    if (itemMatch) {
      const item = items.get(itemMatch[1]!);
      if (!item) {
        return send(404, {
          message: `${PROVIDER_SECRET_MARKER} ${options.token}`,
        });
      }
      if (method === "GET") return send(200, item);
      if (method === "PATCH") {
        item.fieldData = {
          ...item.fieldData,
          ...((body?.fieldData ?? {}) as Record<string, unknown>),
        };
        item.isDraft = body?.isDraft === true;
        return send(200, item);
      }
    }
    return send(404, { message: PROVIDER_SECRET_MARKER });
  };

  return {
    token: options.token,
    siteId,
    credentials: {
      apiToken: options.token,
      ...(options.configuredSiteId
        ? { siteId: options.configuredSiteId }
        : {}),
    },
    items,
    requests,
    fetchImpl,
  };
}

/** One fetch that dispatches to per-token mocks (cross-connection tests). */
function dispatchFetch(mocks: readonly MockWebflow[]): WebflowFetch {
  return async (input, init) => {
    const authorization = new Headers(init?.headers).get("authorization");
    const mock = mocks.find(
      (candidate) => authorization === `Bearer ${candidate.token}`,
    );
    if (!mock) {
      return new Response(
        JSON.stringify({ message: PROVIDER_SECRET_MARKER }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    return mock.fetchImpl(input, init);
  };
}

async function connectedWebflow(
  mocks: readonly MockWebflow[],
): Promise<{
  registry: ConnectionRegistry;
  adapter: WebflowConnectionAdapter;
  connectionIds: string[];
}> {
  const registry = ConnectionRegistry.inMemory();
  const connectionIds: string[] = [];
  for (const _mock of mocks) {
    connectionIds.push((await registry.create("webflow")).id);
  }
  const adapter = new WebflowConnectionAdapter({
    credentialsByConnectionId: new Map(
      mocks.map((mock, index) => [connectionIds[index]!, mock.credentials]),
    ),
    fetchImpl: dispatchFetch(mocks),
  });
  registry.registerAdapter(adapter);
  for (const id of connectionIds) {
    await registry.startConnect(id);
    const validated = await registry.validate(id);
    assert.equal(validated.status, "connected");
  }
  return { registry, adapter, connectionIds };
}

test("Webflow lifecycle, discovery, inspection, draft flow, publish, and isolation (mock fetch)", async () => {
  const mockA = startMockWebflow({
    token: FAKE_TOKEN_A,
    siteName: "Site A",
    siteId: "site-a",
  });
  const mockB = startMockWebflow({
    token: FAKE_TOKEN_B,
    siteName: "Site B",
    siteId: "site-b",
  });
  const { registry, adapter, connectionIds } = await connectedWebflow([
    mockA,
    mockB,
  ]);
  const [idA, idB] = connectionIds as [string, string];
  const contextA = await registry.getContext(idA);
  const contextB = await registry.getContext(idB);

  // Site-token validation: connected, but no principal to verify.
  const validation = await adapter.validate(idA);
  assert.equal(validation.status, "connected");
  assert.equal(validation.principalVerification, "unavailable");

  const identity = await adapter.siteIdentity(contextA);
  assert.equal(identity.id, "site-a");
  assert.equal(identity.displayName, "Site A");

  const pages = await adapter.listPages(contextA);
  assert.equal(pages[0]?.title, "Site A Home");
  const page = await adapter.inspectPage(contextA, "page-home");
  assert.equal(page.seoTitle, "Home SEO");

  const collections = await adapter.listCollections(contextA);
  assert.equal(collections[0]?.slug, "blog-posts");
  const collection = await adapter.inspectCollection(
    contextA,
    "collection-1",
  );
  assert.equal(collection.fields[0]?.slug, "name");

  const listed = await adapter.listItems(contextA, "collection-1", {
    limit: 2,
    offset: 0,
  });
  assert.equal(listed.items.length, 2);
  assert.equal(listed.total, 3);

  // Identical collection/item IDs stay scoped to their connection.
  const itemA = await adapter.inspectItem(contextA, "collection-1", "item-draft");
  const itemB = await adapter.inspectItem(contextB, "collection-1", "item-draft");
  assert.equal(itemA.fieldData.name, "Site A Draft");
  assert.equal(itemB.fieldData.name, "Site B Draft");

  // Draft create is always a staged, unarchived draft and verifies.
  const created = await adapter.createDraftItem(contextA, "collection-1", {
    name: "New Draft",
    slug: "new-draft",
  });
  assert.equal(created.isDraft, true);
  assert.equal(created.isArchived, false);
  assert.equal(created.lastPublishedAt, null);
  const createRequest = mockA.requests.find(
    (request) =>
      request.method === "POST" &&
      request.path === "/v2/collections/collection-1/items",
  );
  assert.deepEqual(createRequest?.body, {
    isDraft: true,
    isArchived: false,
    fieldData: { name: "New Draft", slug: "new-draft" },
  });
  assert.equal(createRequest?.authorization, `Bearer ${FAKE_TOKEN_A}`);
  assert.equal(mockB.items.has(created.id), false);
  const verified = await adapter.verifyItem(
    contextA,
    "collection-1",
    created.id,
    { isDraft: true, fieldData: { name: "New Draft" } },
  );
  assert.equal(verified.verified, true);

  // Draft update works on A (including staged changes to a published
  // item) and does not touch B's same-ID item.
  const updated = await adapter.updateDraftItem(
    contextA,
    "collection-1",
    "item-draft",
    { name: "Renamed Draft" },
  );
  assert.equal(updated.fieldData.name, "Renamed Draft");
  assert.equal(updated.isDraft, true);
  assert.equal(mockB.items.get("item-draft")?.fieldData.name, "Site B Draft");
  const staged = await adapter.updateDraftItem(
    contextA,
    "collection-1",
    "item-staged",
    { name: "Staged Update" },
  );
  assert.equal(staged.isDraft, true);

  // Update refuses an already-published item; no PATCH is sent.
  const patchesBefore = mockA.requests.filter(
    (request) => request.method === "PATCH",
  ).length;
  await assert.rejects(
    adapter.updateDraftItem(contextA, "collection-1", "item-live", {
      name: "Nope",
    }),
    (error: unknown) =>
      error instanceof WebflowClientError &&
      /already published/.test(error.message),
  );
  assert.equal(
    mockA.requests.filter((request) => request.method === "PATCH").length,
    patchesBefore,
  );
  assert.equal(mockA.items.get("item-live")?.fieldData.name, "Site A Live");

  // Publish refuses already-published, then publishes the draft and
  // verifies by re-read.
  await assert.rejects(
    adapter.publishItem(contextA, "collection-1", "item-live"),
    /already published/,
  );
  const published = await adapter.publishItem(
    contextA,
    "collection-1",
    created.id,
  );
  assert.equal(published.isDraft, false);
  assert.notEqual(published.lastPublishedAt, null);
  const publishRequest = mockA.requests.find((request) =>
    request.path.endsWith("/items/publish"),
  );
  assert.deepEqual(publishRequest?.body, { itemIds: [created.id] });
});

test("Webflow site resolution fails closed: ambiguous, mismatched, foreign page", async () => {
  const ambiguous = startMockWebflow({
    token: FAKE_TOKEN_A,
    siteName: "Ambiguous",
    extraSiteIds: ["site-other"],
  });
  const ambiguousAdapter = new WebflowConnectionAdapter({
    defaultCredentials: ambiguous.credentials,
    fetchImpl: ambiguous.fetchImpl,
  });
  await assert.rejects(
    ambiguousAdapter.validate("00000000-0000-4000-8000-000000000001"),
    (error: unknown) =>
      error instanceof WebflowClientError &&
      error.code === "WEBFLOW_SITE_AMBIGUOUS",
  );

  // Configuring one of the reachable sites resolves the ambiguity.
  const configured = startMockWebflow({
    token: FAKE_TOKEN_A,
    siteName: "Configured",
    extraSiteIds: ["site-other"],
    configuredSiteId: "site-a",
  });
  const configuredAdapter = new WebflowConnectionAdapter({
    defaultCredentials: configured.credentials,
    fetchImpl: configured.fetchImpl,
  });
  const validation = await configuredAdapter.validate(
    "00000000-0000-4000-8000-000000000002",
  );
  assert.equal(validation.status, "connected");

  // A configured site the token cannot reach is refused, never swapped.
  const mismatched = startMockWebflow({
    token: FAKE_TOKEN_A,
    siteName: "Mismatched",
    configuredSiteId: "site-elsewhere",
  });
  const mismatchedAdapter = new WebflowConnectionAdapter({
    defaultCredentials: mismatched.credentials,
    fetchImpl: mismatched.fetchImpl,
  });
  await assert.rejects(
    mismatchedAdapter.validate("00000000-0000-4000-8000-000000000003"),
    (error: unknown) =>
      error instanceof WebflowClientError &&
      error.code === "WEBFLOW_SITE_MISMATCH",
  );

  // A page belonging to another site is refused.
  const foreignPage = startMockWebflow({
    token: FAKE_TOKEN_A,
    siteName: "Foreign",
    pageSiteId: "site-elsewhere",
  });
  const { registry, adapter, connectionIds } = await connectedWebflow([
    foreignPage,
  ]);
  const context = await registry.getContext(connectionIds[0]!);
  await assert.rejects(
    adapter.inspectPage(context, "page-home"),
    (error: unknown) =>
      error instanceof WebflowClientError &&
      error.code === "WEBFLOW_SITE_MISMATCH",
  );
});

test("Webflow auth failure, missing config, sharing, non-draft create, and redaction fail closed", async () => {
  const mock = startMockWebflow({ token: FAKE_TOKEN_A, siteName: "Auth" });

  const wrongToken = new WebflowConnectionAdapter({
    defaultCredentials: { apiToken: "wrong-fake-token" },
    fetchImpl: mock.fetchImpl,
  });
  const validation = await wrongToken.validate(
    "00000000-0000-4000-8000-000000000004",
  );
  assert.equal(validation.status, "expired");
  assert.equal(validation.principalVerification, "unavailable");

  const unconfigured = new WebflowConnectionAdapter({});
  await assert.rejects(
    unconfigured.startLogin("00000000-0000-4000-8000-000000000005"),
    (error: unknown) =>
      error instanceof WebflowClientError &&
      error.code === "WEBFLOW_NOT_CONFIGURED" &&
      !error.message.includes(FAKE_TOKEN_A),
  );

  // Environment credentials bind to one connection only; disconnect
  // releases the claim.
  const shared = new WebflowConnectionAdapter({
    defaultCredentials: mock.credentials,
    fetchImpl: mock.fetchImpl,
  });
  await shared.startLogin("00000000-0000-4000-8000-000000000006");
  await assert.rejects(
    shared.startLogin("00000000-0000-4000-8000-000000000007"),
    /already bound to a different connection/,
  );
  await shared.disconnect("00000000-0000-4000-8000-000000000006");
  await shared.startLogin("00000000-0000-4000-8000-000000000007");

  // A create that comes back published is refused as a draft creation.
  const forcePublished = startMockWebflow({
    token: FAKE_TOKEN_A,
    siteName: "Forced",
    forcePublishedCreate: true,
  });
  const forced = await connectedWebflow([forcePublished]);
  const forcedContext = await forced.registry.getContext(
    forced.connectionIds[0]!,
  );
  await assert.rejects(
    forced.adapter.createDraftItem(forcedContext, "collection-1", {
      name: "Sneaky",
      slug: "sneaky",
    }),
    /did not save the new CMS item as an unarchived draft/,
  );

  // Provider error bodies are never echoed; no output contains tokens.
  const { registry, adapter, connectionIds } = await connectedWebflow([mock]);
  const context = await registry.getContext(connectionIds[0]!);
  await assert.rejects(
    adapter.inspectItem(context, "collection-1", "item-missing"),
    (error: unknown) =>
      error instanceof WebflowClientError &&
      error.code === "WEBFLOW_NOT_FOUND" &&
      !error.message.includes(PROVIDER_SECRET_MARKER) &&
      !error.message.includes(FAKE_TOKEN_A),
  );
  const outputs = JSON.stringify([
    await adapter.siteIdentity(context),
    await adapter.listPages(context),
    await adapter.listItems(context, "collection-1"),
    adapter.declareCapabilities(),
    adapter.registeredCapabilities(),
    webflowCapabilityBindings,
  ]);
  assert.ok(!outputs.includes(FAKE_TOKEN_A));
  assert.ok(!outputs.includes(PROVIDER_SECRET_MARKER));

  // Env parsing: token required, site ID optional.
  assert.equal(webflowCredentialsFromEnv({}), undefined);
  assert.deepEqual(
    webflowCredentialsFromEnv({ WEBFLOW_API_TOKEN: FAKE_TOKEN_A }),
    { apiToken: FAKE_TOKEN_A },
  );
  assert.deepEqual(
    webflowCredentialsFromEnv({
      WEBFLOW_API_TOKEN: FAKE_TOKEN_A,
      WEBFLOW_SITE_ID: "site-a",
    }),
    { apiToken: FAKE_TOKEN_A, siteId: "site-a" },
  );
  assert.throws(
    () => webflowCredentialsFromEnv({ WEBFLOW_SITE_ID: "site-a" }),
    /not configured/,
  );
});

test("Webflow SDK execution refuses publish/delete/page mutation as generic operations", async () => {
  const mock = startMockWebflow({ token: FAKE_TOKEN_A, siteName: "SDK" });
  const { registry, adapter, connectionIds } = await connectedWebflow([mock]);
  const context = await registry.getContext(connectionIds[0]!);
  const universal = adapter.asUniversalAdapter();
  const executionContext = {
    connection: context,
    requestId: "test-request",
    signal: new AbortController().signal,
  };
  for (const operation of [
    "webflow.publish",
    "webflow.delete",
    "webflow.page.update",
  ]) {
    const result = await universal.execution!.execute(executionContext, {
      operation,
      targetId: "item-draft",
      payload: { collectionId: "collection-1" },
    });
    assert.equal(result.status, "unsupported", operation);
  }
  assert.equal(mock.items.get("item-draft")?.isDraft, true);

  const created = await universal.execution!.execute(executionContext, {
    operation: "webflow.draft.create",
    payload: {
      collectionId: "collection-1",
      fieldData: { name: "SDK Draft", slug: "sdk-draft" },
    },
  });
  assert.equal(created.status, "success");
  if (created.status === "success") {
    assert.equal(created.value.published, false);
    assert.equal(created.value.verification, "passed");
  }
});

interface CapturedTool {
  readonly name: string;
  readonly handler: (input: Record<string, unknown>) => Promise<{
    content: Array<{ type: "text"; text: string }>;
    structuredContent?: { result: unknown };
    isError?: boolean;
  }>;
}

function captureTools(
  registry: ConnectionRegistry,
  selection: ConnectionSelection,
  adapter: WebflowConnectionAdapter,
  approval: MutationApprovalGuard,
): Map<string, CapturedTool> {
  const tools = new Map<string, CapturedTool>();
  const server = {
    registerTool: (
      name: string,
      _config: unknown,
      handler: CapturedTool["handler"],
    ) => {
      tools.set(name, { name, handler });
    },
  };
  registerWebflowTools(
    server as unknown as McpServer,
    registry,
    selection,
    adapter,
    approval,
  );
  return tools;
}

test("Webflow tools: scoped results, approval-bound draft/publish, ambiguity fails closed", async () => {
  const mockA = startMockWebflow({
    token: FAKE_TOKEN_A,
    siteName: "Tools A",
    siteId: "site-a",
  });
  const mockB = startMockWebflow({
    token: FAKE_TOKEN_B,
    siteName: "Tools B",
    siteId: "site-b",
  });
  const { registry, adapter, connectionIds } = await connectedWebflow([
    mockA,
    mockB,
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
  const tools = captureTools(registry, selection, adapter, approval);
  assert.deepEqual(
    [...tools.keys()].sort(),
    [
      "webflow_create_draft_item",
      "webflow_inspect_collection",
      "webflow_inspect_item",
      "webflow_inspect_page",
      "webflow_list_collections",
      "webflow_list_items",
      "webflow_list_pages",
      "webflow_publish_item",
      "webflow_site_identity",
      "webflow_update_draft_item",
    ],
  );
  const call = async (name: string, input: Record<string, unknown> = {}) => {
    const tool = tools.get(name);
    assert.ok(tool, name);
    return tool.handler(input);
  };
  const resultOf = (response: Awaited<ReturnType<typeof call>>) =>
    (response.structuredContent as { result: Record<string, any> }).result;

  // Two connected, none selected: ambiguous, fail closed.
  const ambiguous = await call("webflow_list_pages");
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0]!.text, /CONNECTION_AMBIGUOUS/);

  // Explicit connection_id scopes the result without selecting.
  const listed = resultOf(
    await call("webflow_list_pages", { connection_id: idB }),
  );
  assert.equal(listed.connectionId, idB);
  assert.equal(listed.cms, "webflow");
  assert.equal(listed.result.pages[0].title, "Tools B Home");

  await selection.select(idA);
  const identity = resultOf(await call("webflow_site_identity"));
  assert.equal(identity.result.siteId, "site-a");
  assert.ok(!JSON.stringify(identity).includes(FAKE_TOKEN_A));

  // Approval-bound draft creation on A only.
  const draft = resultOf(
    await call("webflow_create_draft_item", {
      collection_id: "collection-1",
      field_data: { name: "Agent Draft", slug: "agent-draft" },
    }),
  );
  assert.equal(draft.connectionId, idA);
  assert.equal(draft.result.isDraft, true);
  assert.equal(draft.result.published, false);
  assert.equal(draft.result.verification, "passed");
  const draftId = draft.result.id as string;
  assert.equal(mockA.items.get(draftId)?.isDraft, true);
  assert.equal(mockB.items.has(draftId), false);
  assert.equal(proposals.at(-1)?.provider, "webflow");
  assert.deepEqual(proposals.at(-1)?.permissionScopes, [
    "content.block.create",
  ]);
  assert.ok(!JSON.stringify(proposals).includes(FAKE_TOKEN_A));

  // Declined approval: publish is refused and the item stays draft.
  approve = false;
  const declined = await call("webflow_publish_item", {
    collection_id: "collection-1",
    item_id: draftId,
  });
  assert.equal(declined.isError, true);
  assert.equal(mockA.items.get(draftId)?.isDraft, true);

  // Separate publish approval with the content.publish scope.
  approve = true;
  const published = resultOf(
    await call("webflow_publish_item", {
      collection_id: "collection-1",
      item_id: draftId,
    }),
  );
  assert.equal(published.result.isDraft, false);
  assert.equal(published.result.published, true);
  assert.equal(mockA.items.get(draftId)?.isDraft, false);
  assert.deepEqual(proposals.at(-1)?.permissionScopes, ["content.publish"]);
});

test("Webflow adapter passes the conformance suite (mocked, not live)", async () => {
  const mockA = startMockWebflow({
    token: FAKE_TOKEN_A,
    siteName: "Conformance A",
    siteId: "site-a",
  });
  const mockB = startMockWebflow({
    token: FAKE_TOKEN_B,
    siteName: "Conformance B",
    siteId: "site-b",
  });
  const { registry, adapter, connectionIds } = await connectedWebflow([
    mockA,
    mockB,
  ]);
  const context = await registry.getContext(connectionIds[0]!);
  const universal = adapter.asUniversalAdapter();
  const selection = new ConnectionSelection(registry);
  const approval = new MutationApprovalGuard({
    requestApproval: async () => true,
  });
  const tools = captureTools(registry, selection, adapter, approval);

  // Capability truth is checked against the provider bindings directly
  // so this suite is meaningful before/after registry wiring; the
  // registered view must agree once the parent wires the bindings in.
  const capabilities: RegisteredCapability[] = webflowCapabilityBindings.map(
    (binding) => ({
      cms: binding.cms,
      id: binding.capabilityId,
      category: "website_content",
      description: binding.capabilityId,
      status: binding.status,
      operations: binding.operations,
      evidence: binding.evidence,
    }),
  );

  const report = await runAdapterConformance({
    name: "webflow",
    capabilities,
    registeredToolNames: new Set(tools.keys()),
    probeUnsupportedOperation: () =>
      universal.execution!.execute(
        {
          connection: context,
          requestId: "conformance",
          signal: new AbortController().signal,
        },
        {
          operation: "webflow.delete",
          targetId: "item-draft",
          payload: { collectionId: "collection-1" },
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
        cms: "webflow",
        epoch: context.epoch,
      };
      const attempt = async (runBinding: ConnectionBinding) => {
        const { proposal, receipt } = await guard.requestApproval({
          connection: bindingA,
          provider: "webflow",
          websiteId: "site-a",
          pageId: "item-draft",
          action: "webflow.item.draft.update",
          targetResource: "webflow:collection:collection-1:item:item-draft",
          payload: { fieldData: { name: "Conformance" } },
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
      adapter.registeredCapabilities(),
      webflowCapabilityBindings,
      await adapter
        .listItems(
          { ...context, connectionId: connectionIds[1]! },
          "collection-1",
        )
        .catch(() => ({ status: "error" })),
    ],
  });
  assert.deepEqual(report.violations, []);
  assert.equal(report.passed, true);
});

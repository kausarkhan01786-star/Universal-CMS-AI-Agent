import assert from "node:assert/strict";
import test from "node:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  MutationApprovalGuard,
  runWithConnectionBinding,
  type ConnectionBinding,
  type MutationProposal,
} from "../../approval/mutation-approval.js";
import { shopifyCapabilityBindings } from "../../capabilities/providers/shopify.js";
import type { RegisteredCapability } from "../../capabilities/capability-types.js";
import {
  ConnectionRegistry,
  ConnectionSelection,
} from "../../connections/connection-registry.js";
import { registerShopifyTools } from "../../tools/shopify-tools.js";
import { runAdapterConformance } from "../conformance/conformance.js";
import { ShopifyConnectionAdapter } from "./shopify-connection.adapter.js";
import {
  ShopifyClientError,
  shopifyCredentialsFromEnv,
  type ShopifyCredentials,
  type ShopifyFetch,
} from "./shopify-client.js";

// Fake, test-only tokens. Never real, never leave this file.
const FAKE_TOKEN_A = "shpat_fake_shopify_token_a_for_tests_only";
const FAKE_TOKEN_B = "shpat_fake_shopify_token_b_for_tests_only";
const PROVIDER_SECRET_MARKER = "provider-body-secret-marker";

interface MockProduct {
  id: string;
  title: string;
  handle: string;
  status: string;
  vendor: string | null;
  productType: string | null;
  tags: string[];
  descriptionHtml: string | null;
  createdAt: string;
  updatedAt: string;
}

interface MockPage {
  id: string;
  title: string;
  handle: string;
  body: string | null;
  isPublished: boolean;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RecordedRequest {
  url: string;
  query: string;
  variables: Record<string, unknown>;
}

interface MockShopify {
  readonly token: string;
  readonly domain: string;
  readonly credentials: ShopifyCredentials;
  readonly products: Map<string, MockProduct>;
  readonly pages: Map<string, MockPage>;
  readonly requests: RecordedRequest[];
  readonly fetchImpl: ShopifyFetch;
}

function startMockShopify(options: {
  token: string;
  storeName: string;
  domain: string;
  /** Return a different myshopifyDomain from the shop query. */
  reportedDomain?: string;
  /** Force productCreate to return ACTIVE (draft-refusal test). */
  forceActiveCreate?: boolean;
}): MockShopify {
  // Same numeric IDs on every mock store: cross-connection isolation
  // must come from connection identity, never from ID uniqueness.
  const products = new Map<string, MockProduct>([
    [
      "gid://shopify/Product/7",
      {
        id: "gid://shopify/Product/7",
        title: `${options.storeName} Draft Product`,
        handle: "draft-product",
        status: "DRAFT",
        vendor: options.storeName,
        productType: "Test",
        tags: ["draft"],
        descriptionHtml: "<p>Draft</p>",
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-08T00:00:00Z",
      },
    ],
    [
      "gid://shopify/Product/8",
      {
        id: "gid://shopify/Product/8",
        title: `${options.storeName} Live Product`,
        handle: "live-product",
        status: "ACTIVE",
        vendor: options.storeName,
        productType: "Test",
        tags: [],
        descriptionHtml: "<p>Live</p>",
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-08T00:00:00Z",
      },
    ],
  ]);
  const pages = new Map<string, MockPage>([
    [
      "gid://shopify/Page/7",
      {
        id: "gid://shopify/Page/7",
        title: `${options.storeName} Draft Page`,
        handle: "draft-page",
        body: "<p>Draft page</p>",
        isPublished: false,
        publishedAt: null,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-08T00:00:00Z",
      },
    ],
    [
      "gid://shopify/Page/8",
      {
        id: "gid://shopify/Page/8",
        title: `${options.storeName} Live Page`,
        handle: "live-page",
        body: "<p>Live page</p>",
        isPublished: true,
        publishedAt: "2026-12-05T00:00:00Z",
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-08T00:00:00Z",
      },
    ],
  ]);
  const requests: RecordedRequest[] = [];
  let nextId = 100;

  const send = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const data = (payload: Record<string, unknown>) => send(200, { data: payload });
  const connection = <T>(items: readonly T[]) => ({
    nodes: items,
    pageInfo: { hasNextPage: false, endCursor: null },
  });

  const fetchImpl: ShopifyFetch = async (input, init) => {
    const url = String(input);
    const token = new Headers(init?.headers).get("x-shopify-access-token");
    if (token !== options.token || !url.startsWith(`https://${options.domain}/`)) {
      return send(401, { errors: PROVIDER_SECRET_MARKER });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      query?: string;
      variables?: Record<string, unknown>;
    };
    const query = body.query ?? "";
    const variables = body.variables ?? {};
    requests.push({ url, query, variables });

    if (query.includes("shop {")) {
      return data({
        shop: {
          id: "gid://shopify/Shop/1",
          name: options.storeName,
          myshopifyDomain: options.reportedDomain ?? options.domain,
          primaryDomain: { url: `https://${options.domain}` },
          currencyCode: "USD",
          plan: { displayName: "Basic" },
        },
      });
    }
    if (query.includes("productCreate")) {
      const input_ = variables.product as Record<string, unknown>;
      const id = `gid://shopify/Product/${nextId++}`;
      const product: MockProduct = {
        id,
        title: String(input_.title ?? ""),
        handle: String(input_.title ?? "").toLowerCase().replaceAll(" ", "-"),
        status: options.forceActiveCreate ? "ACTIVE" : String(input_.status),
        vendor: (input_.vendor as string) ?? null,
        productType: (input_.productType as string) ?? null,
        tags: (input_.tags as string[]) ?? [],
        descriptionHtml: (input_.descriptionHtml as string) ?? null,
        createdAt: "2026-12-08T00:00:00Z",
        updatedAt: "2026-12-08T00:00:00Z",
      };
      products.set(id, product);
      return data({ productCreate: { product, userErrors: [] } });
    }
    if (query.includes("productUpdate")) {
      const input_ = variables.product as Record<string, unknown>;
      const product = products.get(String(input_.id));
      if (!product) {
        return data({
          productUpdate: {
            product: null,
            userErrors: [{ field: ["id"], message: PROVIDER_SECRET_MARKER }],
          },
        });
      }
      if (input_.title !== undefined) product.title = String(input_.title);
      if (input_.descriptionHtml !== undefined) {
        product.descriptionHtml = String(input_.descriptionHtml);
      }
      if (input_.vendor !== undefined) product.vendor = String(input_.vendor);
      if (input_.productType !== undefined) {
        product.productType = String(input_.productType);
      }
      if (input_.tags !== undefined) product.tags = input_.tags as string[];
      if (input_.status !== undefined) product.status = String(input_.status);
      return data({ productUpdate: { product, userErrors: [] } });
    }
    if (query.includes("pageCreate")) {
      const input_ = variables.page as Record<string, unknown>;
      const id = `gid://shopify/Page/${nextId++}`;
      const page: MockPage = {
        id,
        title: String(input_.title ?? ""),
        handle: String(input_.title ?? "").toLowerCase().replaceAll(" ", "-"),
        body: (input_.body as string) ?? null,
        isPublished: input_.isPublished === true,
        publishedAt: input_.isPublished === true ? "2026-12-08T00:00:00Z" : null,
        createdAt: "2026-12-08T00:00:00Z",
        updatedAt: "2026-12-08T00:00:00Z",
      };
      pages.set(id, page);
      return data({ pageCreate: { page, userErrors: [] } });
    }
    if (query.includes("pageUpdate")) {
      const input_ = variables.page as Record<string, unknown>;
      const page = pages.get(String(input_.id));
      if (!page) {
        return data({
          pageUpdate: {
            page: null,
            userErrors: [{ field: ["id"], message: PROVIDER_SECRET_MARKER }],
          },
        });
      }
      if (input_.title !== undefined) page.title = String(input_.title);
      if (input_.body !== undefined) page.body = String(input_.body);
      if (input_.isPublished !== undefined) {
        page.isPublished = input_.isPublished === true;
        page.publishedAt = page.isPublished ? "2026-12-08T00:00:00Z" : null;
      }
      return data({ pageUpdate: { page, userErrors: [] } });
    }
    if (query.includes("products(first")) {
      return data({ products: connection([...products.values()]) });
    }
    if (query.includes("product(id")) {
      return data({ product: products.get(String(variables.id)) ?? null });
    }
    if (query.includes("collections(first")) {
      return data({
        collections: connection([
          {
            id: "gid://shopify/Collection/7",
            title: `${options.storeName} Collection`,
            handle: "collection",
            descriptionHtml: "<p>Collection</p>",
            updatedAt: "2026-12-08T00:00:00Z",
          },
        ]),
      });
    }
    if (query.includes("collection(id")) {
      return data({
        collection:
          variables.id === "gid://shopify/Collection/7"
            ? {
                id: "gid://shopify/Collection/7",
                title: `${options.storeName} Collection`,
                handle: "collection",
                descriptionHtml: "<p>Collection</p>",
                updatedAt: "2026-12-08T00:00:00Z",
              }
            : null,
      });
    }
    if (query.includes("pages(first")) {
      return data({ pages: connection([...pages.values()]) });
    }
    if (query.includes("page(id")) {
      return data({ page: pages.get(String(variables.id)) ?? null });
    }
    if (query.includes("menus(first")) {
      return data({
        menus: connection([
          {
            id: "gid://shopify/Menu/7",
            title: "Main menu",
            handle: "main-menu",
            items: [
              {
                id: "gid://shopify/MenuItem/1",
                title: "Home",
                type: "FRONTPAGE",
                url: "/",
                items: [],
              },
            ],
          },
        ]),
      });
    }
    return send(400, { errors: [{ message: PROVIDER_SECRET_MARKER }] });
  };

  return {
    token: options.token,
    domain: options.domain,
    credentials: { storeDomain: options.domain, accessToken: options.token },
    products,
    pages,
    requests,
    fetchImpl,
  };
}

/** One fetch that dispatches to per-token mocks (cross-connection tests). */
function dispatchFetch(mocks: readonly MockShopify[]): ShopifyFetch {
  return async (input, init) => {
    const token = new Headers(init?.headers).get("x-shopify-access-token");
    const mock = mocks.find((candidate) => token === candidate.token);
    if (!mock) {
      return new Response(JSON.stringify({ errors: PROVIDER_SECRET_MARKER }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    return mock.fetchImpl(input, init);
  };
}

async function connectedShopify(mocks: readonly MockShopify[]): Promise<{
  registry: ConnectionRegistry;
  adapter: ShopifyConnectionAdapter;
  connectionIds: string[];
}> {
  const registry = ConnectionRegistry.inMemory();
  const connectionIds: string[] = [];
  for (const _mock of mocks) {
    connectionIds.push((await registry.create("shopify")).id);
  }
  const adapter = new ShopifyConnectionAdapter({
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

test("Shopify lifecycle, discovery, inspection, draft flow, publish, isolation (mock fetch)", async () => {
  const mockA = startMockShopify({
    token: FAKE_TOKEN_A,
    storeName: "Store A",
    domain: "store-a.myshopify.com",
  });
  const mockB = startMockShopify({
    token: FAKE_TOKEN_B,
    storeName: "Store B",
    domain: "store-b.myshopify.com",
  });
  const { registry, adapter, connectionIds } = await connectedShopify([
    mockA,
    mockB,
  ]);
  const contextA = await registry.getContext(connectionIds[0]!);
  const contextB = await registry.getContext(connectionIds[1]!);
  assert.equal(contextA.cms, "shopify");

  const shop = await adapter.storeIdentity(contextA);
  assert.equal(shop.myshopifyDomain, "store-a.myshopify.com");
  assert.equal(shop.name, "Store A");

  const products = await adapter.listProducts(contextA);
  assert.equal(products.items.length, 2);
  // Identical product ID on both stores stays scoped per connection.
  const productA = await adapter.inspectProduct(
    contextA,
    "gid://shopify/Product/7",
  );
  const productB = await adapter.inspectProduct(
    contextB,
    "gid://shopify/Product/7",
  );
  assert.equal(productA.title, "Store A Draft Product");
  assert.equal(productB.title, "Store B Draft Product");

  const collections = await adapter.listCollections(contextA);
  assert.equal(collections.items[0]?.title, "Store A Collection");
  const pages = await adapter.listPages(contextA);
  assert.equal(pages.items.length, 2);
  const menus = await adapter.listMenus(contextA);
  assert.equal(menus.items[0]?.items[0]?.title, "Home");

  // Draft product create/update: status forced DRAFT, no price/inventory.
  const created = await adapter.createDraftProduct(contextA, {
    title: "Agent Draft Product",
    descriptionHtml: "<p>New</p>",
    tags: ["agent"],
  });
  assert.equal(created.status, "DRAFT");
  assert.equal(mockB.products.has(created.id), false);
  const createRequest = mockA.requests.find((r) =>
    r.query.includes("productCreate"),
  );
  const createVars = createRequest?.variables.product as Record<string, unknown>;
  assert.equal(createVars.status, "DRAFT");
  assert.ok(!("price" in createVars) && !("variants" in createVars));

  const updated = await adapter.updateDraftProduct(contextA, created.id, {
    title: "Agent Draft Product v2",
  });
  assert.equal(updated.status, "DRAFT");
  assert.equal(updated.title, "Agent Draft Product v2");
  const { verified } = await adapter.verifyProduct(contextA, created.id, {
    status: "DRAFT",
    title: "Agent Draft Product v2",
  });
  assert.equal(verified, true);

  // ACTIVE product update is refused before any mutation request.
  const before = mockA.requests.length;
  await assert.rejects(
    adapter.updateDraftProduct(contextA, "gid://shopify/Product/8", {
      title: "Hijack",
    }),
    (error: unknown) =>
      error instanceof ShopifyClientError &&
      /Only DRAFT/.test(error.message),
  );
  assert.equal(
    mockA.requests.slice(before).some((r) => r.query.includes("productUpdate")),
    false,
  );
  assert.equal(
    mockA.products.get("gid://shopify/Product/8")?.title,
    "Store A Live Product",
  );

  // Draft page create/update, published page refused.
  const page = await adapter.createDraftPage(contextA, {
    title: "Agent Draft Page",
    body: "<p>Page</p>",
  });
  assert.equal(page.isPublished, false);
  const pageCreateVars = mockA.requests.find((r) =>
    r.query.includes("pageCreate"),
  )?.variables.page as Record<string, unknown>;
  assert.equal(pageCreateVars.isPublished, false);
  await assert.rejects(
    adapter.updateDraftPage(contextA, "gid://shopify/Page/8", {
      title: "Hijack",
    }),
    /Only unpublished/,
  );

  // Publish transitions verify by re-read; already-published refused.
  const publishedProduct = await adapter.publishContent(
    contextA,
    "product",
    created.id,
  );
  assert.equal(
    "status" in publishedProduct && publishedProduct.status,
    "ACTIVE",
  );
  await assert.rejects(
    adapter.publishContent(contextA, "product", created.id),
    /already active/,
  );
  const publishedPage = await adapter.publishContent(contextA, "page", page.id);
  assert.equal("isPublished" in publishedPage && publishedPage.isPublished, true);
  // Store B untouched throughout.
  assert.equal(
    mockB.products.get("gid://shopify/Product/7")?.title,
    "Store B Draft Product",
  );
});

test("Shopify store mismatch, auth failure, missing config, sharing, redaction fail closed", async () => {
  // Reported domain differs from configured domain: refuse.
  const mismatch = startMockShopify({
    token: FAKE_TOKEN_A,
    storeName: "Mismatch",
    domain: "store-a.myshopify.com",
    reportedDomain: "other-store.myshopify.com",
  });
  const registry = ConnectionRegistry.inMemory();
  const mismatchId = (await registry.create("shopify")).id;
  const mismatchAdapter = new ShopifyConnectionAdapter({
    credentialsByConnectionId: new Map([[mismatchId, mismatch.credentials]]),
    fetchImpl: mismatch.fetchImpl,
  });
  registry.registerAdapter(mismatchAdapter);
  await registry.startConnect(mismatchId);
  // Adapter-level: exact mismatch error. Registry-level: wrapped in a
  // safe generic validation failure; neither echoes provider detail.
  await assert.rejects(mismatchAdapter.validate(mismatchId), (error: unknown) => {
    assert.ok(!JSON.stringify(error).includes(PROVIDER_SECRET_MARKER));
    return (
      error instanceof ShopifyClientError &&
      error.code === "SHOPIFY_STORE_MISMATCH"
    );
  });
  await assert.rejects(registry.validate(mismatchId), (error: unknown) => {
    assert.ok(!JSON.stringify(error).includes(PROVIDER_SECRET_MARKER));
    return error instanceof Error && /could not be validated/.test(error.message);
  });

  // Missing config fails closed at connect, with a safe message.
  const bareRegistry = ConnectionRegistry.inMemory();
  const bareId = (await bareRegistry.create("shopify")).id;
  const bareAdapter = new ShopifyConnectionAdapter();
  bareRegistry.registerAdapter(bareAdapter);
  await assert.rejects(bareAdapter.startLogin(bareId), (error: unknown) => {
    return (
      error instanceof ShopifyClientError &&
      error.code === "SHOPIFY_NOT_CONFIGURED" &&
      /SHOPIFY_STORE_DOMAIN/.test(error.message)
    );
  });
  await assert.rejects(
    bareRegistry.startConnect(bareId),
    /login context could not be started/,
  );

  // Env credentials bind to one connection; the second fails closed.
  const mock = startMockShopify({
    token: FAKE_TOKEN_A,
    storeName: "Shared",
    domain: "store-a.myshopify.com",
  });
  const sharedRegistry = ConnectionRegistry.inMemory();
  const firstId = (await sharedRegistry.create("shopify")).id;
  const secondId = (await sharedRegistry.create("shopify")).id;
  const sharedAdapter = new ShopifyConnectionAdapter({
    defaultCredentials: mock.credentials,
    fetchImpl: mock.fetchImpl,
  });
  sharedRegistry.registerAdapter(sharedAdapter);
  await sharedRegistry.startConnect(firstId);
  await sharedRegistry.validate(firstId);
  await assert.rejects(
    sharedAdapter.startLogin(secondId),
    /already bound to a different connection/,
  );
  await assert.rejects(
    sharedRegistry.startConnect(secondId),
    /login context could not be started/,
  );

  // Bad token: validation reports expired, provider body never echoed.
  const badRegistry = ConnectionRegistry.inMemory();
  const badId = (await badRegistry.create("shopify")).id;
  const badAdapter = new ShopifyConnectionAdapter({
      credentialsByConnectionId: new Map([
        [
          badId,
          {
            storeDomain: "store-a.myshopify.com",
            accessToken: "shpat_wrong_token_for_tests",
          },
        ],
      ]),
      fetchImpl: mock.fetchImpl,
    });
  badRegistry.registerAdapter(badAdapter);
  await badRegistry.startConnect(badId);
  // Adapter reports expired; the registry fails the attempt closed.
  assert.equal((await badAdapter.validate(badId)).status, "expired");
  await assert.rejects(badRegistry.validate(badId), /connection failed/);

  // Env parsing: partial config fails closed, full config parses.
  assert.equal(shopifyCredentialsFromEnv({}), undefined);
  assert.throws(
    () => shopifyCredentialsFromEnv({ SHOPIFY_STORE_DOMAIN: "store-a.myshopify.com" }),
    (error: unknown) =>
      error instanceof ShopifyClientError &&
      error.code === "SHOPIFY_NOT_CONFIGURED",
  );
  assert.throws(
    () =>
      shopifyCredentialsFromEnv({
        SHOPIFY_STORE_DOMAIN: "evil.example.com",
        SHOPIFY_ADMIN_API_ACCESS_TOKEN: FAKE_TOKEN_A,
      }),
    /not valid/,
  );
  const parsed = shopifyCredentialsFromEnv({
    SHOPIFY_STORE_DOMAIN: "https://store-a.myshopify.com/",
    SHOPIFY_ADMIN_API_ACCESS_TOKEN: FAKE_TOKEN_A,
  });
  assert.equal(parsed?.storeDomain, "store-a.myshopify.com");

  // A create that comes back ACTIVE is refused as a draft creation.
  const forceActive = startMockShopify({
    token: FAKE_TOKEN_A,
    storeName: "Force",
    domain: "store-a.myshopify.com",
    forceActiveCreate: true,
  });
  const { registry: forceRegistry, adapter: forceAdapter, connectionIds } =
    await connectedShopify([forceActive]);
  const forceContext = await forceRegistry.getContext(connectionIds[0]!);
  await assert.rejects(
    forceAdapter.createDraftProduct(forceContext, { title: "Sneaky" }),
    /did not save the new product as a draft/,
  );

  // No output surface contains the token or provider secret marker.
  const surfaces = JSON.stringify([
    forceAdapter.declareCapabilities(),
    forceAdapter.registeredCapabilities(),
    shopifyCapabilityBindings,
  ]);
  assert.ok(!surfaces.includes(FAKE_TOKEN_A));
  assert.ok(!surfaces.includes(PROVIDER_SECRET_MARKER));
});

test("Shopify SDK execution refuses publish/delete/price/inventory/checkout/theme as generic operations", async () => {
  const mock = startMockShopify({
    token: FAKE_TOKEN_A,
    storeName: "SDK",
    domain: "store-a.myshopify.com",
  });
  const { registry, adapter, connectionIds } = await connectedShopify([mock]);
  const context = await registry.getContext(connectionIds[0]!);
  const universal = adapter.asUniversalAdapter();
  const executionContext = {
    connection: context,
    requestId: "test",
    signal: new AbortController().signal,
  };
  for (const operation of [
    "shopify.product.publish",
    "shopify.page.publish",
    "shopify.product.delete",
    "shopify.page.delete",
    "shopify.price.update",
    "shopify.inventory.update",
    "shopify.checkout.update",
    "shopify.theme.update",
    "shopify.order.update",
  ]) {
    const result = await universal.execution!.execute(executionContext, {
      operation,
      targetId: "gid://shopify/Product/7",
      payload: { title: "Nope" },
    });
    assert.equal(result.status, "unsupported", operation);
  }
  assert.equal(
    mock.products.get("gid://shopify/Product/7")?.status,
    "DRAFT",
  );

  const created = await universal.execution!.execute(executionContext, {
    operation: "shopify.product.draft.create",
    payload: { title: "SDK Draft Product" },
  });
  assert.equal(created.status, "success");
  if (created.status === "success") {
    assert.equal(created.value.published, false);
    assert.equal(created.value.verification, "passed");
    assert.equal(created.value.cms, "shopify");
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
  adapter: ShopifyConnectionAdapter,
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
  registerShopifyTools(
    server as unknown as McpServer,
    registry,
    selection,
    adapter,
    approval,
  );
  return tools;
}

test("Shopify tools: scoped results, approval-bound draft/publish, ambiguity fails closed", async () => {
  const mockA = startMockShopify({
    token: FAKE_TOKEN_A,
    storeName: "Tools A",
    domain: "store-a.myshopify.com",
  });
  const mockB = startMockShopify({
    token: FAKE_TOKEN_B,
    storeName: "Tools B",
    domain: "store-b.myshopify.com",
  });
  const { registry, adapter, connectionIds } = await connectedShopify([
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
      "shopify_create_draft_page",
      "shopify_create_draft_product",
      "shopify_inspect_collection",
      "shopify_inspect_page",
      "shopify_inspect_product",
      "shopify_list_collections",
      "shopify_list_menus",
      "shopify_list_pages",
      "shopify_list_products",
      "shopify_publish_content",
      "shopify_store_identity",
      "shopify_update_draft_page",
      "shopify_update_draft_product",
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
  const ambiguous = await call("shopify_list_products");
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0]!.text, /CONNECTION_AMBIGUOUS/);

  // Explicit connection_id scopes the result without selecting.
  const listed = resultOf(
    await call("shopify_list_products", { connection_id: idB }),
  );
  assert.equal(listed.connectionId, idB);
  assert.equal(listed.cms, "shopify");
  assert.equal(listed.result.products[0].title, "Tools B Draft Product");

  await selection.select(idA);
  const identity = resultOf(await call("shopify_store_identity"));
  assert.equal(identity.result.myshopifyDomain, "store-a.myshopify.com");
  assert.ok(!JSON.stringify(identity).includes(FAKE_TOKEN_A));

  // Approval-bound draft product creation on A only.
  const draft = resultOf(
    await call("shopify_create_draft_product", { title: "Agent Draft" }),
  );
  assert.equal(draft.connectionId, idA);
  assert.equal(draft.result.status, "DRAFT");
  assert.equal(draft.result.published, false);
  assert.equal(draft.result.verification, "passed");
  const draftId = draft.result.id as string;
  assert.equal(mockA.products.get(draftId)?.status, "DRAFT");
  assert.equal(mockB.products.has(draftId), false);
  assert.equal(proposals.at(-1)?.provider, "shopify");
  assert.deepEqual(proposals.at(-1)?.permissionScopes, [
    "content.block.create",
  ]);
  assert.ok(!JSON.stringify(proposals).includes(FAKE_TOKEN_A));

  // Declined approval: publish is refused and the product stays draft.
  approve = false;
  const declined = await call("shopify_publish_content", {
    kind: "product",
    content_id: draftId,
  });
  assert.equal(declined.isError, true);
  assert.equal(mockA.products.get(draftId)?.status, "DRAFT");

  // Separate publish approval with the content.publish scope.
  approve = true;
  const published = resultOf(
    await call("shopify_publish_content", {
      kind: "product",
      content_id: draftId,
    }),
  );
  assert.equal(published.result.status, "ACTIVE");
  assert.equal(published.result.published, true);
  assert.equal(mockA.products.get(draftId)?.status, "ACTIVE");
  assert.deepEqual(proposals.at(-1)?.permissionScopes, ["content.publish"]);
});

test("Shopify adapter passes the conformance suite (mocked, not live)", async () => {
  const mockA = startMockShopify({
    token: FAKE_TOKEN_A,
    storeName: "Conformance A",
    domain: "store-a.myshopify.com",
  });
  const mockB = startMockShopify({
    token: FAKE_TOKEN_B,
    storeName: "Conformance B",
    domain: "store-b.myshopify.com",
  });
  const { registry, adapter, connectionIds } = await connectedShopify([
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

  const capabilities: RegisteredCapability[] = shopifyCapabilityBindings.map(
    (binding) => ({
      cms: binding.cms,
      id: binding.capabilityId,
      category: "commerce",
      description: binding.capabilityId,
      status: binding.status,
      operations: binding.operations,
      evidence: binding.evidence,
    }),
  );

  const report = await runAdapterConformance({
    name: "shopify",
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
          operation: "shopify.product.delete",
          targetId: "gid://shopify/Product/7",
          payload: {},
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
        cms: "shopify",
        epoch: context.epoch,
      };
      const attempt = async (runBinding: ConnectionBinding) => {
        const { proposal, receipt } = await guard.requestApproval({
          connection: bindingA,
          provider: "shopify",
          websiteId: "gid://shopify/Shop/1",
          pageId: "gid://shopify/Product/7",
          action: "shopify.product.draft.update",
          targetResource: "shopify:product:gid://shopify/Product/7",
          payload: { title: "Conformance" },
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
      shopifyCapabilityBindings,
      await adapter
        .listProducts({ ...context, connectionId: connectionIds[1]! })
        .catch(() => ({ status: "error" })),
    ],
  });
  assert.deepEqual(report.violations, []);
  assert.equal(report.passed, true);
});

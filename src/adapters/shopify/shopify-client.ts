/**
 * Shopify GraphQL Admin API client
 * (https://{store}.myshopify.com/admin/api/{version}/graphql.json) with
 * Admin API access-token auth (X-Shopify-Access-Token header).
 *
 * Credential rules (blueprint §17): the store domain and access token are
 * supplied by config/environment injection, held in memory only, and never
 * written to connection metadata, logs, errors, or tool outputs. Every
 * error uses a fixed, safe message — provider response bodies, GraphQL
 * error messages, and userErrors detail are never echoed, because they can
 * contain store or account detail. The host is pinned to a validated
 * *.myshopify.com domain, so the token can only ever be sent to Shopify.
 *
 * Required Admin API access scopes (documented, least privilege):
 * read_products + write_products (products/collections),
 * read_content + write_content (pages),
 * read_online_store_navigation (menus, read-only here).
 * No inventory, order, customer, checkout, theme, or price scopes are
 * requested or used by this adapter version.
 */

export interface ShopifyCredentials {
  /** Permanent myshopify domain, e.g. "example-store.myshopify.com". */
  readonly storeDomain: string;
  readonly accessToken: string;
  /** Admin API version, e.g. "2025-10". Defaults to the pinned version. */
  readonly apiVersion?: string;
}

export type ShopifyErrorCode =
  | "SHOPIFY_NOT_CONFIGURED"
  | "SHOPIFY_AUTH_FAILED"
  | "SHOPIFY_PERMISSION_DENIED"
  | "SHOPIFY_NOT_FOUND"
  | "SHOPIFY_RATE_LIMITED"
  | "SHOPIFY_UNAVAILABLE"
  | "SHOPIFY_INVALID_RESPONSE"
  | "SHOPIFY_VALIDATION_FAILED"
  | "SHOPIFY_STORE_MISMATCH"
  | "SHOPIFY_REQUEST_FAILED";

export class ShopifyClientError extends Error {
  constructor(
    readonly code: ShopifyErrorCode,
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "ShopifyClientError";
  }
}

export interface ShopifyShop {
  readonly id: string;
  readonly name: string;
  readonly myshopifyDomain: string;
  readonly primaryDomainUrl: string | null;
  readonly currencyCode: string | null;
  readonly planName: string | null;
}

export type ShopifyProductStatus = "ACTIVE" | "DRAFT" | "ARCHIVED";

export interface ShopifyProduct {
  readonly id: string;
  readonly title: string;
  readonly handle: string | null;
  readonly status: ShopifyProductStatus;
  readonly vendor: string | null;
  readonly productType: string | null;
  readonly tags: readonly string[];
  readonly descriptionHtml: string | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
}

export interface ShopifyCollection {
  readonly id: string;
  readonly title: string;
  readonly handle: string | null;
  readonly descriptionHtml: string | null;
  readonly updatedAt: string | null;
}

export interface ShopifyPage {
  readonly id: string;
  readonly title: string;
  readonly handle: string | null;
  readonly body: string | null;
  readonly isPublished: boolean;
  readonly publishedAt: string | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
}

export interface ShopifyMenuItem {
  readonly id: string;
  readonly title: string;
  readonly type: string | null;
  readonly url: string | null;
  readonly items: readonly ShopifyMenuItem[];
}

export interface ShopifyMenu {
  readonly id: string;
  readonly title: string;
  readonly handle: string | null;
  readonly items: readonly ShopifyMenuItem[];
}

export interface ShopifyList<T> {
  readonly items: readonly T[];
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}

export interface ShopifyDraftProductInput {
  readonly title: string;
  readonly descriptionHtml?: string;
  readonly vendor?: string;
  readonly productType?: string;
  readonly tags?: readonly string[];
}

export interface ShopifyDraftPageInput {
  readonly title: string;
  readonly body?: string;
}

export type ShopifyFetch = typeof fetch;

export const SHOPIFY_DEFAULT_API_VERSION = "2025-10";
const DEFAULT_TIMEOUT_MS = 30_000;
const DOMAIN_PATTERN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
const API_VERSION_PATTERN = /^\d{4}-(01|04|07|10)$/;
const GID_PATTERN = /^gid:\/\/shopify\/([A-Za-z]+)\/(\d+)$/;

/** Validates config without ever echoing the secret values back. */
export function validateShopifyCredentials(
  credentials: ShopifyCredentials | undefined,
): Required<ShopifyCredentials> {
  if (!credentials || !credentials.storeDomain?.trim() || !credentials.accessToken?.trim()) {
    throw new ShopifyClientError(
      "SHOPIFY_NOT_CONFIGURED",
      "Shopify credentials are not configured for this connection. " +
        "Set SHOPIFY_STORE_DOMAIN and SHOPIFY_ADMIN_API_ACCESS_TOKEN in " +
        "the server environment.",
    );
  }
  const storeDomain = normalizeStoreDomain(credentials.storeDomain);
  const accessToken = credentials.accessToken.trim();
  if (/\s/.test(accessToken)) {
    throw new ShopifyClientError(
      "SHOPIFY_NOT_CONFIGURED",
      "The configured Shopify Admin API access token is not valid.",
    );
  }
  const apiVersion = credentials.apiVersion?.trim() || SHOPIFY_DEFAULT_API_VERSION;
  if (!API_VERSION_PATTERN.test(apiVersion)) {
    throw new ShopifyClientError(
      "SHOPIFY_NOT_CONFIGURED",
      "The configured Shopify API version is not valid.",
    );
  }
  return { storeDomain, accessToken, apiVersion };
}

function normalizeStoreDomain(value: string): string {
  const domain = value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
  if (!DOMAIN_PATTERN.test(domain)) {
    throw new ShopifyClientError(
      "SHOPIFY_NOT_CONFIGURED",
      "The configured Shopify store domain is not valid. " +
        "Use the permanent myshopify.com domain.",
    );
  }
  return domain;
}

/** Reads the single-store Shopify config from the process environment. */
export function shopifyCredentialsFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ShopifyCredentials | undefined {
  const storeDomain = env.SHOPIFY_STORE_DOMAIN;
  const accessToken =
    env.SHOPIFY_ADMIN_API_ACCESS_TOKEN ?? env.SHOPIFY_ACCESS_TOKEN;
  const apiVersion = env.SHOPIFY_API_VERSION;
  if (!storeDomain && !accessToken && !apiVersion) return undefined;
  return validateShopifyCredentials({
    storeDomain: storeDomain ?? "",
    accessToken: accessToken ?? "",
    ...(apiVersion ? { apiVersion } : {}),
  });
}

const SHOP_FIELDS = `id name myshopifyDomain primaryDomain { url } currencyCode plan { displayName }`;
const PRODUCT_FIELDS = `id title handle status vendor productType tags descriptionHtml createdAt updatedAt`;
const COLLECTION_FIELDS = `id title handle descriptionHtml updatedAt`;
const PAGE_FIELDS = `id title handle body isPublished publishedAt createdAt updatedAt`;

export class ShopifyClient {
  readonly storeDomain: string;
  private readonly accessToken: string;
  private readonly endpoint: string;
  private readonly fetchImpl: ShopifyFetch;
  private readonly timeoutMs: number;

  constructor(
    credentials: ShopifyCredentials,
    options: { fetchImpl?: ShopifyFetch; timeoutMs?: number } = {},
  ) {
    const validated = validateShopifyCredentials(credentials);
    this.storeDomain = validated.storeDomain;
    this.accessToken = validated.accessToken;
    this.endpoint =
      `https://${validated.storeDomain}/admin/api/${validated.apiVersion}/graphql.json`;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Store identity (query shop). The returned myshopifyDomain must match
   * the configured domain exactly, otherwise the token reaches a
   * different store than configured and use is refused (fail closed).
   */
  async getShop(signal?: AbortSignal): Promise<ShopifyShop> {
    const data = await this.graphql(`query { shop { ${SHOP_FIELDS} } }`, {}, signal);
    const shop = parseShop(asRecord(data)?.shop);
    if (shop.myshopifyDomain.toLowerCase() !== this.storeDomain) {
      throw new ShopifyClientError(
        "SHOPIFY_STORE_MISMATCH",
        "Shopify returned a different store than the configured domain. " +
          "Refusing to operate on a different store.",
      );
    }
    return shop;
  }

  async listProducts(
    options: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<ShopifyList<ShopifyProduct>> {
    const data = await this.graphql(
      `query($first: Int!) { products(first: $first) {
         nodes { ${PRODUCT_FIELDS} }
         pageInfo { hasNextPage endCursor } } }`,
      { first: clampLimit(options.limit) },
      options.signal,
    );
    return parseList(asRecord(data)?.products, parseProduct, "product");
  }

  async getProduct(id: string, signal?: AbortSignal): Promise<ShopifyProduct> {
    assertGid(id, "Product");
    const data = await this.graphql(
      `query($id: ID!) { product(id: $id) { ${PRODUCT_FIELDS} } }`,
      { id },
      signal,
    );
    const product = asRecord(data)?.product;
    if (!product) throw notFound("product");
    const parsed = parseProduct(product);
    assertSameId(parsed.id, id, "product");
    return parsed;
  }

  async listCollections(
    options: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<ShopifyList<ShopifyCollection>> {
    const data = await this.graphql(
      `query($first: Int!) { collections(first: $first) {
         nodes { ${COLLECTION_FIELDS} }
         pageInfo { hasNextPage endCursor } } }`,
      { first: clampLimit(options.limit) },
      options.signal,
    );
    return parseList(asRecord(data)?.collections, parseCollection, "collection");
  }

  async getCollection(id: string, signal?: AbortSignal): Promise<ShopifyCollection> {
    assertGid(id, "Collection");
    const data = await this.graphql(
      `query($id: ID!) { collection(id: $id) { ${COLLECTION_FIELDS} } }`,
      { id },
      signal,
    );
    const collection = asRecord(data)?.collection;
    if (!collection) throw notFound("collection");
    const parsed = parseCollection(collection);
    assertSameId(parsed.id, id, "collection");
    return parsed;
  }

  async listPages(
    options: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<ShopifyList<ShopifyPage>> {
    const data = await this.graphql(
      `query($first: Int!) { pages(first: $first) {
         nodes { ${PAGE_FIELDS} }
         pageInfo { hasNextPage endCursor } } }`,
      { first: clampLimit(options.limit) },
      options.signal,
    );
    return parseList(asRecord(data)?.pages, parsePage, "page");
  }

  async getPage(id: string, signal?: AbortSignal): Promise<ShopifyPage> {
    assertGid(id, "Page");
    const data = await this.graphql(
      `query($id: ID!) { page(id: $id) { ${PAGE_FIELDS} } }`,
      { id },
      signal,
    );
    const page = asRecord(data)?.page;
    if (!page) throw notFound("page");
    const parsed = parsePage(page);
    assertSameId(parsed.id, id, "page");
    return parsed;
  }

  /** Navigation menus, read-only (query menus). */
  async listMenus(
    options: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<ShopifyList<ShopifyMenu>> {
    const data = await this.graphql(
      `query($first: Int!) { menus(first: $first) {
         nodes { id title handle items { id title type url
           items { id title type url } } }
         pageInfo { hasNextPage endCursor } } }`,
      { first: clampLimit(options.limit) },
      options.signal,
    );
    return parseList(asRecord(data)?.menus, parseMenu, "menu");
  }

  /**
   * Creates a DRAFT product. Hard rules: status is always forced to
   * DRAFT, and no price/inventory/variant input exists in this client.
   * Publishing is a separate, explicitly approved operation.
   */
  async createDraftProduct(
    input: ShopifyDraftProductInput,
    signal?: AbortSignal,
  ): Promise<ShopifyProduct> {
    assertTitle(input.title, "product");
    const data = await this.graphql(
      `mutation($product: ProductCreateInput!) {
         productCreate(product: $product) {
           product { ${PRODUCT_FIELDS} }
           userErrors { field message } } }`,
      { product: { ...draftProductFields(input), status: "DRAFT" } },
      signal,
    );
    return parseMutationProduct(data, "productCreate");
  }

  /**
   * Updates draft product fields, always re-sending status DRAFT so the
   * product cannot go live through this path. Callers must check the
   * current status first (the adapter refuses non-draft products).
   */
  async updateDraftProduct(
    id: string,
    input: Partial<ShopifyDraftProductInput>,
    signal?: AbortSignal,
  ): Promise<ShopifyProduct> {
    assertGid(id, "Product");
    if (input.title !== undefined) assertTitle(input.title, "product");
    const data = await this.graphql(
      `mutation($product: ProductUpdateInput!) {
         productUpdate(product: $product) {
           product { ${PRODUCT_FIELDS} }
           userErrors { field message } } }`,
      { product: { id, ...draftProductFields(input), status: "DRAFT" } },
      signal,
    );
    return parseMutationProduct(data, "productUpdate");
  }

  /**
   * Publish transition for exactly one product (status ACTIVE). The tool
   * layer must run this only under its own connection-bound
   * content.publish approval.
   */
  async publishProduct(id: string, signal?: AbortSignal): Promise<ShopifyProduct> {
    assertGid(id, "Product");
    const data = await this.graphql(
      `mutation($product: ProductUpdateInput!) {
         productUpdate(product: $product) {
           product { ${PRODUCT_FIELDS} }
           userErrors { field message } } }`,
      { product: { id, status: "ACTIVE" } },
      signal,
    );
    return parseMutationProduct(data, "productUpdate");
  }

  /**
   * Creates an unpublished page. Hard rule: isPublished is always false
   * here (Shopify pages otherwise publish by default).
   */
  async createDraftPage(
    input: ShopifyDraftPageInput,
    signal?: AbortSignal,
  ): Promise<ShopifyPage> {
    assertTitle(input.title, "page");
    const data = await this.graphql(
      `mutation($page: PageCreateInput!) {
         pageCreate(page: $page) {
           page { ${PAGE_FIELDS} }
           userErrors { field message } } }`,
      {
        page: {
          title: input.title.trim(),
          ...(input.body !== undefined ? { body: input.body } : {}),
          isPublished: false,
        },
      },
      signal,
    );
    return parseMutationPage(data, "pageCreate");
  }

  /** Updates an unpublished page, always re-sending isPublished false. */
  async updateDraftPage(
    id: string,
    input: Partial<ShopifyDraftPageInput>,
    signal?: AbortSignal,
  ): Promise<ShopifyPage> {
    assertGid(id, "Page");
    if (input.title !== undefined) assertTitle(input.title, "page");
    const data = await this.graphql(
      `mutation($page: PageUpdateInput!) {
         pageUpdate(page: $page) {
           page { ${PAGE_FIELDS} }
           userErrors { field message } } }`,
      {
        page: {
          id,
          ...(input.title !== undefined ? { title: input.title.trim() } : {}),
          ...(input.body !== undefined ? { body: input.body } : {}),
          isPublished: false,
        },
      },
      signal,
    );
    return parseMutationPage(data, "pageUpdate");
  }

  /** Publish transition for exactly one page (approval-bound tool only). */
  async publishPage(id: string, signal?: AbortSignal): Promise<ShopifyPage> {
    assertGid(id, "Page");
    const data = await this.graphql(
      `mutation($page: PageUpdateInput!) {
         pageUpdate(page: $page) {
           page { ${PAGE_FIELDS} }
           userErrors { field message } } }`,
      { page: { id, isPublished: true } },
      signal,
    );
    return parseMutationPage(data, "pageUpdate");
  }

  private async graphql(
    query: string,
    variables: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: {
          "x-shopify-access-token": this.accessToken,
          accept: "application/json",
          "content-type": "application/json",
        },
        body: JSON.stringify({ query, variables }),
        signal: combined,
        redirect: "error",
      });
    } catch {
      // Network/DNS/TLS/abort detail is never echoed.
      throw new ShopifyClientError(
        "SHOPIFY_UNAVAILABLE",
        "Shopify could not be reached.",
      );
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw errorForStatus(response.status);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ShopifyClientError(
        "SHOPIFY_INVALID_RESPONSE",
        "Shopify returned a non-JSON response.",
        response.status,
      );
    }
    const record = asRecord(body);
    const errors = record?.errors;
    if (Array.isArray(errors) && errors.length > 0) {
      // GraphQL error messages/extensions detail are never echoed; only
      // the machine-readable code class is used to pick a safe message.
      throw errorForGraphqlErrors(errors);
    }
    if (!record || !("data" in record)) {
      throw new ShopifyClientError(
        "SHOPIFY_INVALID_RESPONSE",
        "Shopify returned an invalid GraphQL response.",
        response.status,
      );
    }
    return record.data;
  }
}

function draftProductFields(
  input: Partial<ShopifyDraftProductInput>,
): Record<string, unknown> {
  return {
    ...(input.title !== undefined ? { title: input.title.trim() } : {}),
    ...(input.descriptionHtml !== undefined
      ? { descriptionHtml: input.descriptionHtml }
      : {}),
    ...(input.vendor !== undefined ? { vendor: input.vendor } : {}),
    ...(input.productType !== undefined
      ? { productType: input.productType }
      : {}),
    ...(input.tags !== undefined ? { tags: [...input.tags] } : {}),
  };
}

function parseMutationProduct(data: unknown, field: string): ShopifyProduct {
  const payload = asRecord(asRecord(data)?.[field]);
  assertNoUserErrors(payload);
  const product = payload?.product;
  if (!product) {
    throw new ShopifyClientError(
      "SHOPIFY_INVALID_RESPONSE",
      "Shopify did not return the product.",
    );
  }
  return parseProduct(product);
}

function parseMutationPage(data: unknown, field: string): ShopifyPage {
  const payload = asRecord(asRecord(data)?.[field]);
  assertNoUserErrors(payload);
  const page = payload?.page;
  if (!page) {
    throw new ShopifyClientError(
      "SHOPIFY_INVALID_RESPONSE",
      "Shopify did not return the page.",
    );
  }
  return parsePage(page);
}

function assertNoUserErrors(payload: Record<string, unknown> | undefined): void {
  const userErrors = payload?.userErrors;
  if (Array.isArray(userErrors) && userErrors.length > 0) {
    // userErrors detail is never echoed.
    throw new ShopifyClientError(
      "SHOPIFY_VALIDATION_FAILED",
      "Shopify rejected the change as invalid. " +
        "Check the supplied fields and try again.",
    );
  }
}

function errorForStatus(status: number): ShopifyClientError {
  if (status === 401) {
    return new ShopifyClientError(
      "SHOPIFY_AUTH_FAILED",
      "Shopify authentication failed. Check the Admin API access token.",
      status,
    );
  }
  if (status === 403) {
    return new ShopifyClientError(
      "SHOPIFY_PERMISSION_DENIED",
      "The Shopify access token does not have the required scope for this operation.",
      status,
    );
  }
  if (status === 404) {
    return new ShopifyClientError(
      "SHOPIFY_NOT_FOUND",
      "The Shopify store or resource was not found.",
      status,
    );
  }
  if (status === 429) {
    return new ShopifyClientError(
      "SHOPIFY_RATE_LIMITED",
      "The Shopify API rate limit was reached.",
      status,
    );
  }
  if (status === 400 || status === 422) {
    return new ShopifyClientError(
      "SHOPIFY_VALIDATION_FAILED",
      "Shopify rejected the request as invalid.",
      status,
    );
  }
  if (status >= 500) {
    return new ShopifyClientError(
      "SHOPIFY_UNAVAILABLE",
      "Shopify is currently unavailable.",
      status,
    );
  }
  return new ShopifyClientError(
    "SHOPIFY_REQUEST_FAILED",
    "The Shopify request was rejected.",
    status,
  );
}

function errorForGraphqlErrors(errors: readonly unknown[]): ShopifyClientError {
  const codes = errors.map((error) =>
    asString(asRecord(asRecord(error)?.extensions)?.code),
  );
  if (codes.includes("ACCESS_DENIED")) {
    return new ShopifyClientError(
      "SHOPIFY_PERMISSION_DENIED",
      "The Shopify access token does not have the required scope for this operation.",
    );
  }
  if (codes.includes("THROTTLED")) {
    return new ShopifyClientError(
      "SHOPIFY_RATE_LIMITED",
      "The Shopify API rate limit was reached.",
    );
  }
  return new ShopifyClientError(
    "SHOPIFY_REQUEST_FAILED",
    "The Shopify GraphQL request was rejected.",
  );
}

function notFound(kind: string): ShopifyClientError {
  return new ShopifyClientError(
    "SHOPIFY_NOT_FOUND",
    `The requested Shopify ${kind} was not found.`,
  );
}

function assertGid(id: string, type: string): void {
  const match = typeof id === "string" ? GID_PATTERN.exec(id) : null;
  if (!match || match[1] !== type) {
    throw new ShopifyClientError(
      "SHOPIFY_VALIDATION_FAILED",
      `A valid Shopify ${type} ID (gid://shopify/${type}/...) is required.`,
    );
  }
}

function assertSameId(actual: string, expected: string, kind: string): void {
  if (actual !== expected) {
    throw new ShopifyClientError(
      "SHOPIFY_STORE_MISMATCH",
      `Shopify returned a different ${kind} than the one requested. ` +
        "Refusing to use it.",
    );
  }
}

function assertTitle(title: string, kind: string): void {
  if (typeof title !== "string" || title.trim().length === 0) {
    throw new ShopifyClientError(
      "SHOPIFY_VALIDATION_FAILED",
      `A non-empty Shopify ${kind} title is required.`,
    );
  }
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 50;
  return Math.min(250, Math.max(1, Math.trunc(limit)));
}

function parseList<T>(
  value: unknown,
  parse: (item: unknown) => T,
  kind: string,
): ShopifyList<T> {
  const record = asRecord(value);
  const nodes = Array.isArray(record?.nodes)
    ? record.nodes
    : Array.isArray(record?.edges)
      ? record.edges.map((edge) => asRecord(edge)?.node)
      : undefined;
  if (!nodes) {
    throw new ShopifyClientError(
      "SHOPIFY_INVALID_RESPONSE",
      `Shopify returned an invalid ${kind} list.`,
    );
  }
  const pageInfo = asRecord(record?.pageInfo);
  return {
    items: nodes.map(parse),
    hasNextPage: pageInfo?.hasNextPage === true,
    endCursor: asString(pageInfo?.endCursor) ?? null,
  };
}

function parseShop(value: unknown): ShopifyShop {
  const record = asRecord(value);
  const id = asString(record?.id);
  const myshopifyDomain = asString(record?.myshopifyDomain);
  if (!record || !id || !myshopifyDomain) {
    throw new ShopifyClientError(
      "SHOPIFY_INVALID_RESPONSE",
      "Shopify returned an invalid shop record.",
    );
  }
  return {
    id,
    name: asString(record.name) ?? "",
    myshopifyDomain,
    primaryDomainUrl: asString(asRecord(record.primaryDomain)?.url) ?? null,
    currencyCode: asString(record.currencyCode) ?? null,
    planName: asString(asRecord(record.plan)?.displayName) ?? null,
  };
}

function parseProduct(value: unknown): ShopifyProduct {
  const record = asRecord(value);
  const id = asString(record?.id);
  const status = asString(record?.status);
  if (
    !record ||
    !id ||
    (status !== "ACTIVE" && status !== "DRAFT" && status !== "ARCHIVED")
  ) {
    throw new ShopifyClientError(
      "SHOPIFY_INVALID_RESPONSE",
      "Shopify returned an invalid product record.",
    );
  }
  return {
    id,
    title: asString(record.title) ?? "",
    handle: asString(record.handle) ?? null,
    status,
    vendor: asString(record.vendor) ?? null,
    productType: asString(record.productType) ?? null,
    tags: asStringArray(record.tags),
    descriptionHtml: asString(record.descriptionHtml) ?? null,
    createdAt: asString(record.createdAt) ?? null,
    updatedAt: asString(record.updatedAt) ?? null,
  };
}

function parseCollection(value: unknown): ShopifyCollection {
  const record = asRecord(value);
  const id = asString(record?.id);
  if (!record || !id) {
    throw new ShopifyClientError(
      "SHOPIFY_INVALID_RESPONSE",
      "Shopify returned an invalid collection record.",
    );
  }
  return {
    id,
    title: asString(record.title) ?? "",
    handle: asString(record.handle) ?? null,
    descriptionHtml: asString(record.descriptionHtml) ?? null,
    updatedAt: asString(record.updatedAt) ?? null,
  };
}

function parsePage(value: unknown): ShopifyPage {
  const record = asRecord(value);
  const id = asString(record?.id);
  if (!record || !id) {
    throw new ShopifyClientError(
      "SHOPIFY_INVALID_RESPONSE",
      "Shopify returned an invalid page record.",
    );
  }
  return {
    id,
    title: asString(record.title) ?? "",
    handle: asString(record.handle) ?? null,
    body: asString(record.body) ?? null,
    isPublished: record.isPublished === true,
    publishedAt: asString(record.publishedAt) ?? null,
    createdAt: asString(record.createdAt) ?? null,
    updatedAt: asString(record.updatedAt) ?? null,
  };
}

function parseMenu(value: unknown): ShopifyMenu {
  const record = asRecord(value);
  const id = asString(record?.id);
  if (!record || !id) {
    throw new ShopifyClientError(
      "SHOPIFY_INVALID_RESPONSE",
      "Shopify returned an invalid menu record.",
    );
  }
  return {
    id,
    title: asString(record.title) ?? "",
    handle: asString(record.handle) ?? null,
    items: parseMenuItems(record.items),
  };
}

function parseMenuItems(value: unknown): readonly ShopifyMenuItem[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    const record = asRecord(item);
    return {
      id: asString(record?.id) ?? "",
      title: asString(record?.title) ?? "",
      type: asString(record?.type) ?? null,
      url: asString(record?.url) ?? null,
      items: parseMenuItems(record?.items),
    };
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asStringArray(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

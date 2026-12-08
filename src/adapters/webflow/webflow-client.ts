/**
 * Webflow Data API v2 client (https://api.webflow.com/v2) with Bearer
 * site-token auth.
 *
 * Credential rules (blueprint §17): the API token (and optional site ID)
 * are supplied by config/environment injection, held in memory only, and
 * never written to connection metadata, logs, errors, or tool outputs.
 * Every error this client throws uses a fixed, safe message — provider
 * response bodies are never echoed, because they can contain account or
 * site detail. The API base URL is fixed; there is no configurable host,
 * so the token can only ever be sent to api.webflow.com.
 */

export interface WebflowCredentials {
  readonly apiToken: string;
  /**
   * Optional site ID. When set, it must appear in the token's
   * GET /sites list or resolution fails closed. When unset, the token
   * must reach exactly one site, otherwise resolution fails closed as
   * ambiguous instead of guessing.
   */
  readonly siteId?: string;
}

export type WebflowErrorCode =
  | "WEBFLOW_NOT_CONFIGURED"
  | "WEBFLOW_AUTH_FAILED"
  | "WEBFLOW_PERMISSION_DENIED"
  | "WEBFLOW_NOT_FOUND"
  | "WEBFLOW_RATE_LIMITED"
  | "WEBFLOW_UNAVAILABLE"
  | "WEBFLOW_INVALID_RESPONSE"
  | "WEBFLOW_VALIDATION_FAILED"
  | "WEBFLOW_SITE_AMBIGUOUS"
  | "WEBFLOW_SITE_MISMATCH"
  | "WEBFLOW_REQUEST_FAILED";

export class WebflowClientError extends Error {
  constructor(
    readonly code: WebflowErrorCode,
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "WebflowClientError";
  }
}

export interface WebflowSite {
  readonly id: string;
  readonly displayName: string;
  readonly shortName: string | null;
  readonly previewUrl: string | null;
  readonly customDomainUrls: readonly string[];
  readonly lastPublishedAt: string | null;
  readonly lastUpdatedAt: string | null;
}

export interface WebflowPage {
  readonly id: string;
  readonly siteId: string | null;
  readonly title: string;
  readonly slug: string | null;
  readonly publishedPath: string | null;
  readonly draft: boolean;
  readonly archived: boolean;
  readonly collectionId: string | null;
  readonly parentId: string | null;
  readonly seoTitle: string | null;
  readonly seoDescription: string | null;
}

export interface WebflowCollectionField {
  readonly id: string;
  readonly displayName: string;
  readonly slug: string | null;
  readonly type: string;
  readonly isRequired: boolean;
  readonly isEditable: boolean;
}

export interface WebflowCollection {
  readonly id: string;
  readonly displayName: string;
  readonly singularName: string | null;
  readonly slug: string | null;
  readonly fields: readonly WebflowCollectionField[];
  readonly lastUpdatedAt: string | null;
}

export interface WebflowItem {
  readonly id: string;
  readonly isDraft: boolean;
  readonly isArchived: boolean;
  readonly lastPublishedAt: string | null;
  readonly lastUpdatedAt: string | null;
  readonly createdAt: string | null;
  readonly fieldData: Readonly<Record<string, unknown>>;
}

export interface WebflowItemList {
  readonly items: readonly WebflowItem[];
  readonly limit: number;
  readonly offset: number;
  readonly total: number | null;
}

export interface WebflowPublishResult {
  readonly itemId: string;
  readonly publishedItemIds: readonly string[];
}

export type WebflowFetch = typeof fetch;

const API_BASE_URL = "https://api.webflow.com/v2";
const DEFAULT_TIMEOUT_MS = 30_000;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Validates config without ever echoing the secret values back. */
export function validateWebflowCredentials(
  credentials: WebflowCredentials | undefined,
): WebflowCredentials {
  if (!credentials || !credentials.apiToken?.trim()) {
    throw new WebflowClientError(
      "WEBFLOW_NOT_CONFIGURED",
      "Webflow credentials are not configured for this connection. " +
        "Set WEBFLOW_API_TOKEN in the server environment " +
        "(WEBFLOW_SITE_ID is optional).",
    );
  }
  const apiToken = credentials.apiToken.trim();
  if (/\s/.test(apiToken)) {
    throw new WebflowClientError(
      "WEBFLOW_NOT_CONFIGURED",
      "The configured Webflow API token is not valid.",
    );
  }
  const siteId = credentials.siteId?.trim();
  if (siteId !== undefined && siteId !== "" && !ID_PATTERN.test(siteId)) {
    throw new WebflowClientError(
      "WEBFLOW_NOT_CONFIGURED",
      "The configured Webflow site ID is not valid.",
    );
  }
  return siteId ? { apiToken, siteId } : { apiToken };
}

/** Reads the single-site Webflow config from the process environment. */
export function webflowCredentialsFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): WebflowCredentials | undefined {
  const apiToken = env.WEBFLOW_API_TOKEN;
  const siteId = env.WEBFLOW_SITE_ID;
  if (!apiToken && !siteId) return undefined;
  return validateWebflowCredentials({
    apiToken: apiToken ?? "",
    ...(siteId ? { siteId } : {}),
  });
}

export class WebflowClient {
  private readonly authorization: string;
  private readonly configuredSiteId: string | undefined;
  private readonly fetchImpl: WebflowFetch;
  private readonly timeoutMs: number;
  private resolvedSiteId: string | undefined;
  private resolvingSiteId: Promise<string> | undefined;

  constructor(
    credentials: WebflowCredentials,
    options: { fetchImpl?: WebflowFetch; timeoutMs?: number } = {},
  ) {
    const validated = validateWebflowCredentials(credentials);
    this.authorization = `Bearer ${validated.apiToken}`;
    this.configuredSiteId = validated.siteId;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Sites the token can reach (GET /sites). */
  async listSites(signal?: AbortSignal): Promise<readonly WebflowSite[]> {
    const body = await this.request("/sites", { signal });
    const record = asRecord(body);
    const sites = Array.isArray(body)
      ? body
      : Array.isArray(record?.sites)
        ? record.sites
        : undefined;
    if (!sites) {
      throw new WebflowClientError(
        "WEBFLOW_INVALID_RESPONSE",
        "Webflow returned an invalid site list.",
      );
    }
    return sites.map(parseSite);
  }

  /**
   * Resolves the one site this connection operates on, fail closed:
   * a configured site ID must be in the token's site list; without one
   * the token must reach exactly one site (zero or several is an error,
   * never a guess). A successful resolution is cached for the client's
   * lifetime; failures are not cached.
   */
  async resolveSiteId(signal?: AbortSignal): Promise<string> {
    if (this.resolvedSiteId !== undefined) return this.resolvedSiteId;
    if (this.resolvingSiteId === undefined) {
      this.resolvingSiteId = this.resolveSiteIdUncached(signal)
        .then((siteId) => {
          this.resolvedSiteId = siteId;
          return siteId;
        })
        .finally(() => {
          this.resolvingSiteId = undefined;
        });
    }
    return this.resolvingSiteId;
  }

  private async resolveSiteIdUncached(
    signal?: AbortSignal,
  ): Promise<string> {
    const sites = await this.listSites(signal);
    if (this.configuredSiteId !== undefined) {
      if (!sites.some((site) => site.id === this.configuredSiteId)) {
        throw new WebflowClientError(
          "WEBFLOW_SITE_MISMATCH",
          "The configured Webflow site ID is not accessible with this " +
            "API token. Refusing to operate on a different site.",
        );
      }
      return this.configuredSiteId;
    }
    if (sites.length === 0) {
      throw new WebflowClientError(
        "WEBFLOW_NOT_FOUND",
        "The Webflow API token does not reach any site.",
      );
    }
    if (sites.length > 1) {
      throw new WebflowClientError(
        "WEBFLOW_SITE_AMBIGUOUS",
        "The Webflow API token reaches more than one site. " +
          "Set WEBFLOW_SITE_ID to select exactly one site.",
      );
    }
    return sites[0]!.id;
  }

  /** Site detail (GET /sites/{id}); defaults to the resolved site. */
  async getSite(
    siteId?: string,
    signal?: AbortSignal,
  ): Promise<WebflowSite> {
    const id = siteId ?? (await this.resolveSiteId(signal));
    assertId(id, "site");
    const body = await this.request(`/sites/${encodeURIComponent(id)}`, {
      signal,
    });
    const site = parseSite(body);
    if (site.id !== id) {
      throw new WebflowClientError(
        "WEBFLOW_SITE_MISMATCH",
        "Webflow returned a different site than the one requested. " +
          "Refusing to use it.",
      );
    }
    return site;
  }

  /** Pages of the resolved site (GET /sites/{id}/pages). Read-only. */
  async listPages(signal?: AbortSignal): Promise<readonly WebflowPage[]> {
    const siteId = await this.resolveSiteId(signal);
    const body = await this.request(
      `/sites/${encodeURIComponent(siteId)}/pages`,
      { signal },
    );
    const record = asRecord(body);
    const pages = Array.isArray(body)
      ? body
      : Array.isArray(record?.pages)
        ? record.pages
        : undefined;
    if (!pages) {
      throw new WebflowClientError(
        "WEBFLOW_INVALID_RESPONSE",
        "Webflow returned an invalid page list.",
      );
    }
    return pages.map(parsePage);
  }

  /**
   * One page (GET /pages/{id}). When the response carries a siteId it
   * must match the resolved site, otherwise the page belongs to another
   * site and is refused.
   */
  async getPage(
    pageId: string,
    signal?: AbortSignal,
  ): Promise<WebflowPage> {
    assertId(pageId, "page");
    const siteId = await this.resolveSiteId(signal);
    const body = await this.request(`/pages/${encodeURIComponent(pageId)}`, {
      signal,
    });
    const page = parsePage(body);
    if (page.siteId !== null && page.siteId !== siteId) {
      throw new WebflowClientError(
        "WEBFLOW_SITE_MISMATCH",
        "The requested Webflow page belongs to a different site. " +
          "Refusing to use it.",
      );
    }
    return page;
  }

  /** CMS collections of the resolved site (GET /sites/{id}/collections). */
  async listCollections(
    signal?: AbortSignal,
  ): Promise<readonly WebflowCollection[]> {
    const siteId = await this.resolveSiteId(signal);
    const body = await this.request(
      `/sites/${encodeURIComponent(siteId)}/collections`,
      { signal },
    );
    const record = asRecord(body);
    const collections = Array.isArray(body)
      ? body
      : Array.isArray(record?.collections)
        ? record.collections
        : undefined;
    if (!collections) {
      throw new WebflowClientError(
        "WEBFLOW_INVALID_RESPONSE",
        "Webflow returned an invalid collection list.",
      );
    }
    return collections.map(parseCollection);
  }

  /** One collection with its field schema (GET /collections/{id}). */
  async getCollection(
    collectionId: string,
    signal?: AbortSignal,
  ): Promise<WebflowCollection> {
    assertId(collectionId, "collection");
    const siteId = await this.resolveSiteId(signal);
    const body = await this.request(
      `/collections/${encodeURIComponent(collectionId)}`,
      { signal },
    );
    const record = asRecord(body);
    const ownerSiteId = asString(record?.siteId);
    if (ownerSiteId !== undefined && ownerSiteId !== siteId) {
      throw new WebflowClientError(
        "WEBFLOW_SITE_MISMATCH",
        "The requested Webflow collection belongs to a different site. " +
          "Refusing to use it.",
      );
    }
    return parseCollection(body);
  }

  /** Staged CMS items (GET /collections/{id}/items?limit&offset). */
  async listItems(
    collectionId: string,
    options: { limit?: number; offset?: number; signal?: AbortSignal } = {},
  ): Promise<WebflowItemList> {
    assertId(collectionId, "collection");
    const limit = clampLimit(options.limit);
    const offset = clampOffset(options.offset);
    const params = new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
    });
    const body = await this.request(
      `/collections/${encodeURIComponent(collectionId)}/items?${params.toString()}`,
      { signal: options.signal },
    );
    const record = asRecord(body);
    const items = Array.isArray(body)
      ? body
      : Array.isArray(record?.items)
        ? record.items
        : undefined;
    if (!items) {
      throw new WebflowClientError(
        "WEBFLOW_INVALID_RESPONSE",
        "Webflow returned an invalid item list.",
      );
    }
    const pagination = asRecord(record?.pagination);
    return {
      items: items.map(parseItem),
      limit: asNumber(pagination?.limit) ?? limit,
      offset: asNumber(pagination?.offset) ?? offset,
      total: asNumber(pagination?.total) ?? null,
    };
  }

  /** One staged CMS item (GET /collections/{id}/items/{itemId}). */
  async getItem(
    collectionId: string,
    itemId: string,
    signal?: AbortSignal,
  ): Promise<WebflowItem> {
    assertId(collectionId, "collection");
    assertId(itemId, "item");
    const body = await this.request(
      `/collections/${encodeURIComponent(collectionId)}/items/${encodeURIComponent(itemId)}`,
      { signal },
    );
    return parseItem(body);
  }

  /**
   * Creates a staged draft item. Hard rule: isDraft is always true and
   * isArchived always false; publishing is a separate, explicitly
   * approved operation and is never a default.
   */
  async createDraftItem(
    collectionId: string,
    fieldData: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<WebflowItem> {
    assertId(collectionId, "collection");
    assertFieldData(fieldData);
    const body = await this.request(
      `/collections/${encodeURIComponent(collectionId)}/items`,
      {
        method: "POST",
        signal,
        json: { isDraft: true, isArchived: false, fieldData },
      },
    );
    return parseItem(body);
  }

  /**
   * Updates a staged item, always sending isDraft: true so the change
   * stays staged. Callers must check the current item first (the
   * adapter refuses already-published items); this client method alone
   * does not decide that policy.
   */
  async updateDraftItem(
    collectionId: string,
    itemId: string,
    fieldData: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<WebflowItem> {
    assertId(collectionId, "collection");
    assertId(itemId, "item");
    assertFieldData(fieldData);
    const body = await this.request(
      `/collections/${encodeURIComponent(collectionId)}/items/${encodeURIComponent(itemId)}`,
      {
        method: "PATCH",
        signal,
        json: { isDraft: true, fieldData },
      },
    );
    return parseItem(body);
  }

  /**
   * Publishes exactly one staged item
   * (POST /collections/{id}/items/publish). The tool layer must run
   * this only under its own connection-bound approval.
   */
  async publishItem(
    collectionId: string,
    itemId: string,
    signal?: AbortSignal,
  ): Promise<WebflowPublishResult> {
    assertId(collectionId, "collection");
    assertId(itemId, "item");
    const body = await this.request(
      `/collections/${encodeURIComponent(collectionId)}/items/publish`,
      {
        method: "POST",
        signal,
        json: { itemIds: [itemId] },
      },
    );
    const record = asRecord(body);
    const errors = record?.errors;
    if (Array.isArray(errors) && errors.length > 0) {
      // Provider error detail is never echoed.
      throw new WebflowClientError(
        "WEBFLOW_REQUEST_FAILED",
        "Webflow did not publish the item.",
      );
    }
    const publishedItemIds = asStringArray(record?.publishedItemIds);
    if (
      record !== undefined &&
      Array.isArray(record.publishedItemIds) &&
      !publishedItemIds.includes(itemId)
    ) {
      throw new WebflowClientError(
        "WEBFLOW_REQUEST_FAILED",
        "Webflow did not confirm publishing the requested item.",
      );
    }
    return { itemId, publishedItemIds };
  }

  private async request(
    path: string,
    options: {
      method?: string;
      json?: Readonly<Record<string, unknown>>;
      signal?: AbortSignal | undefined;
    } = {},
  ): Promise<unknown> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeout])
      : timeout;
    let response: Response;
    try {
      response = await this.fetchImpl(`${API_BASE_URL}${path}`, {
        method: options.method ?? "GET",
        headers: {
          authorization: this.authorization,
          accept: "application/json",
          ...(options.json ? { "content-type": "application/json" } : {}),
        },
        ...(options.json ? { body: JSON.stringify(options.json) } : {}),
        signal,
        redirect: "error",
      });
    } catch {
      // Network/DNS/TLS/abort detail is never echoed.
      throw new WebflowClientError(
        "WEBFLOW_UNAVAILABLE",
        "Webflow could not be reached.",
      );
    }
    if (!response.ok) {
      // Drain without reading provider detail into any output.
      await response.body?.cancel().catch(() => undefined);
      throw errorForStatus(response.status);
    }
    try {
      return await response.json();
    } catch {
      throw new WebflowClientError(
        "WEBFLOW_INVALID_RESPONSE",
        "Webflow returned a non-JSON response.",
        response.status,
      );
    }
  }
}

function errorForStatus(status: number): WebflowClientError {
  if (status === 401) {
    return new WebflowClientError(
      "WEBFLOW_AUTH_FAILED",
      "Webflow authentication failed. Check the API token.",
      status,
    );
  }
  if (status === 403) {
    return new WebflowClientError(
      "WEBFLOW_PERMISSION_DENIED",
      "The Webflow API token does not have permission or scope for this operation.",
      status,
    );
  }
  if (status === 404) {
    return new WebflowClientError(
      "WEBFLOW_NOT_FOUND",
      "The requested Webflow resource was not found.",
      status,
    );
  }
  if (status === 429) {
    return new WebflowClientError(
      "WEBFLOW_RATE_LIMITED",
      "The Webflow API rate limit was reached.",
      status,
    );
  }
  if (status === 400 || status === 422) {
    return new WebflowClientError(
      "WEBFLOW_VALIDATION_FAILED",
      "Webflow rejected the request as invalid. " +
        "Check the field data against the collection schema.",
      status,
    );
  }
  if (status >= 500) {
    return new WebflowClientError(
      "WEBFLOW_UNAVAILABLE",
      "Webflow is currently unavailable.",
      status,
    );
  }
  return new WebflowClientError(
    "WEBFLOW_REQUEST_FAILED",
    "The Webflow request was rejected.",
    status,
  );
}

function assertId(id: string, kind: string): void {
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    throw new WebflowClientError(
      "WEBFLOW_VALIDATION_FAILED",
      `A valid Webflow ${kind} ID is required.`,
    );
  }
}

function assertFieldData(
  fieldData: Readonly<Record<string, unknown>>,
): void {
  if (
    fieldData === null ||
    typeof fieldData !== "object" ||
    Array.isArray(fieldData) ||
    Object.keys(fieldData).length === 0
  ) {
    throw new WebflowClientError(
      "WEBFLOW_VALIDATION_FAILED",
      "Non-empty Webflow field data is required.",
    );
  }
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 100;
  return Math.min(100, Math.max(1, Math.trunc(limit)));
}

function clampOffset(offset: number | undefined): number {
  if (offset === undefined || !Number.isFinite(offset)) return 0;
  return Math.max(0, Math.trunc(offset));
}

function parseSite(value: unknown): WebflowSite {
  const record = asRecord(value);
  const id = asString(record?.id);
  if (!record || !id) {
    throw new WebflowClientError(
      "WEBFLOW_INVALID_RESPONSE",
      "Webflow returned an invalid site record.",
    );
  }
  const customDomains = Array.isArray(record.customDomains)
    ? record.customDomains
        .map((domain) => asString(asRecord(domain)?.url))
        .filter((url): url is string => url !== undefined)
    : [];
  return {
    id,
    displayName: asString(record.displayName) ?? "",
    shortName: asString(record.shortName) ?? null,
    previewUrl: asString(record.previewUrl) ?? null,
    customDomainUrls: customDomains,
    lastPublishedAt: asString(record.lastPublished) ?? null,
    lastUpdatedAt: asString(record.lastUpdated) ?? null,
  };
}

function parsePage(value: unknown): WebflowPage {
  const record = asRecord(value);
  const id = asString(record?.id);
  if (!record || !id) {
    throw new WebflowClientError(
      "WEBFLOW_INVALID_RESPONSE",
      "Webflow returned an invalid page record.",
    );
  }
  const seo = asRecord(record.seo);
  return {
    id,
    siteId: asString(record.siteId) ?? null,
    title: asString(record.title) ?? "",
    slug: asString(record.slug) ?? null,
    publishedPath: asString(record.publishedPath) ?? null,
    draft: record.draft === true,
    archived: record.archived === true,
    collectionId: asString(record.collectionId) ?? null,
    parentId: asString(record.parentId) ?? null,
    seoTitle: asString(seo?.title) ?? null,
    seoDescription: asString(seo?.description) ?? null,
  };
}

function parseCollection(value: unknown): WebflowCollection {
  const record = asRecord(value);
  const id = asString(record?.id);
  if (!record || !id) {
    throw new WebflowClientError(
      "WEBFLOW_INVALID_RESPONSE",
      "Webflow returned an invalid collection record.",
    );
  }
  const fields = Array.isArray(record.fields)
    ? record.fields.map(parseCollectionField)
    : [];
  return {
    id,
    displayName: asString(record.displayName) ?? "",
    singularName: asString(record.singularName) ?? null,
    slug: asString(record.slug) ?? null,
    fields,
    lastUpdatedAt: asString(record.lastUpdated) ?? null,
  };
}

function parseCollectionField(value: unknown): WebflowCollectionField {
  const record = asRecord(value);
  const id = asString(record?.id);
  if (!record || !id) {
    throw new WebflowClientError(
      "WEBFLOW_INVALID_RESPONSE",
      "Webflow returned an invalid collection field record.",
    );
  }
  return {
    id,
    displayName: asString(record.displayName) ?? "",
    slug: asString(record.slug) ?? null,
    type: asString(record.type) ?? "unknown",
    isRequired: record.isRequired === true,
    isEditable: record.isEditable !== false,
  };
}

function parseItem(value: unknown): WebflowItem {
  const record = asRecord(value);
  const id = asString(record?.id);
  if (!record || !id) {
    throw new WebflowClientError(
      "WEBFLOW_INVALID_RESPONSE",
      "Webflow returned an invalid CMS item record.",
    );
  }
  const fieldData = asRecord(record.fieldData);
  return {
    id,
    isDraft: record.isDraft === true,
    isArchived: record.isArchived === true,
    lastPublishedAt: asString(record.lastPublished) ?? null,
    lastUpdatedAt: asString(record.lastUpdated) ?? null,
    createdAt: asString(record.createdOn) ?? null,
    fieldData: fieldData ?? {},
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function asStringArray(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

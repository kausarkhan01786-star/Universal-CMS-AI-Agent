/**
 * Wix REST API client (https://www.wixapis.com) with API-key auth.
 *
 * Credential rules (blueprint §17): the API key, site ID, and optional
 * account ID are supplied by config/environment injection, held in memory
 * only, and never written to connection metadata, logs, errors, or tool
 * outputs. Every error this client throws uses a fixed, safe message —
 * provider response bodies are never echoed, because they can contain
 * account detail or other sensitive information.
 *
 * Header rule (Wix API-key docs): the raw API key goes in `Authorization`
 * (no `Bearer` prefix) plus exactly one of `wix-site-id` (site-level
 * calls) or `wix-account-id` (account-level calls) — never both.
 *
 * Scope honesty: this client covers Wix CMS data collections/items only.
 * It does not read or edit Wix site pages/design. Draft writes go only to
 * the `{collectionId}__drafts` shadow collection that exists when a
 * collection has the draft-items plugin enabled. Publishing a draft is
 * deliberately NOT implemented: the draft lifecycle methods were in Wix
 * Developer Preview when this was written and the single-item publish
 * endpoint shape was not verified, so no guessed endpoint is called.
 */

export interface WixCredentials {
  readonly apiKey: string;
  readonly siteId: string;
  /** Optional; enables account-level site identity verification. */
  readonly accountId?: string;
}

export type WixErrorCode =
  | "WIX_NOT_CONFIGURED"
  | "WIX_AUTH_FAILED"
  | "WIX_PERMISSION_DENIED"
  | "WIX_NOT_FOUND"
  | "WIX_RATE_LIMITED"
  | "WIX_UNAVAILABLE"
  | "WIX_INVALID_RESPONSE"
  | "WIX_IDENTITY_MISMATCH"
  | "WIX_REQUEST_FAILED";

export class WixClientError extends Error {
  constructor(
    readonly code: WixErrorCode,
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "WixClientError";
  }
}

export interface WixSiteIdentity {
  readonly siteId: string;
  /** Null when identity could not be read (no account ID configured). */
  readonly name: string | null;
  readonly url: string | null;
  /**
   * "verified" only when the account-level site query returned exactly
   * the configured site. Without an account ID, a successful site-level
   * collections call proves the key can reach the site, but the account
   * principal itself is not verified, so this stays "unavailable".
   */
  readonly principalVerification: "verified" | "unavailable";
}

export interface WixCollectionField {
  readonly key: string;
  readonly displayName: string | null;
  readonly type: string | null;
}

export interface WixCollection {
  readonly id: string;
  readonly displayName: string | null;
  readonly displayField: string | null;
  readonly collectionType: string | null;
  readonly fields: readonly WixCollectionField[];
}

export interface WixDataItem {
  readonly id: string;
  readonly dataCollectionId: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export type WixFetch = typeof fetch;

const BASE_URL = "https://www.wixapis.com";
const DEFAULT_TIMEOUT_MS = 30_000;
export const WIX_DRAFTS_SUFFIX = "__drafts";

/** Validates config without ever echoing the secret values back. */
export function validateWixCredentials(
  credentials: WixCredentials | undefined,
): WixCredentials {
  if (
    !credentials ||
    !credentials.apiKey?.trim() ||
    !credentials.siteId?.trim()
  ) {
    throw new WixClientError(
      "WIX_NOT_CONFIGURED",
      "Wix credentials are not configured for this connection. " +
        "Set WIX_API_KEY and WIX_SITE_ID in the server environment " +
        "(WIX_ACCOUNT_ID is optional and enables account-level identity verification).",
    );
  }
  const apiKey = credentials.apiKey.trim();
  const siteId = credentials.siteId.trim();
  const accountId = credentials.accountId?.trim() || undefined;
  // Header values must never contain whitespace/control characters.
  for (const value of [apiKey, siteId, ...(accountId ? [accountId] : [])]) {
    if (/[\s\u0000-\u001f\u007f]/.test(value)) {
      throw new WixClientError(
        "WIX_NOT_CONFIGURED",
        "The configured Wix credentials contain invalid characters.",
      );
    }
  }
  return {
    apiKey,
    siteId,
    ...(accountId ? { accountId } : {}),
  };
}

/** Reads the single-site Wix config from the process environment. */
export function wixCredentialsFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): WixCredentials | undefined {
  const apiKey = env.WIX_API_KEY;
  const siteId = env.WIX_SITE_ID;
  const accountId = env.WIX_ACCOUNT_ID;
  if (!apiKey && !siteId && !accountId) return undefined;
  return validateWixCredentials({
    apiKey: apiKey ?? "",
    siteId: siteId ?? "",
    ...(accountId ? { accountId } : {}),
  });
}

export class WixClient {
  private readonly apiKey: string;
  private readonly siteId: string;
  private readonly accountId: string | undefined;
  private readonly fetchImpl: WixFetch;
  private readonly timeoutMs: number;

  constructor(
    credentials: WixCredentials,
    options: { fetchImpl?: WixFetch; timeoutMs?: number } = {},
  ) {
    const validated = validateWixCredentials(credentials);
    this.apiKey = validated.apiKey;
    this.siteId = validated.siteId;
    this.accountId = validated.accountId;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Whether account-level identity verification is configured. */
  get hasAccountId(): boolean {
    return this.accountId !== undefined;
  }

  /**
   * Site identity. With an account ID this is the account-level
   * POST /site-list/v2/sites/query filtered to exactly the configured
   * site ID; anything other than exactly that one site fails closed.
   * Without an account ID there is no verified site-properties read in
   * this client, so identity is proven only by a successful site-level
   * collections call and name/url stay null (never invented).
   */
  async getSiteIdentity(signal?: AbortSignal): Promise<WixSiteIdentity> {
    if (!this.accountId) {
      await this.listCollections(signal);
      return {
        siteId: this.siteId,
        name: null,
        url: null,
        principalVerification: "unavailable",
      };
    }
    const body = await this.request("/site-list/v2/sites/query", {
      method: "POST",
      scope: "account",
      signal,
      json: {
        query: {
          filter: { id: { $eq: this.siteId } },
          cursorPaging: { limit: 2 },
        },
      },
    });
    const sites = asRecord(body)?.sites;
    if (!Array.isArray(sites)) {
      throw new WixClientError(
        "WIX_INVALID_RESPONSE",
        "Wix did not return a valid site list response.",
      );
    }
    const matches = sites
      .map(asRecord)
      .filter((site) => site !== undefined && asString(site.id) === this.siteId);
    if (sites.length !== 1 || matches.length !== 1) {
      throw new WixClientError(
        "WIX_IDENTITY_MISMATCH",
        "The configured Wix site was not returned as the single matching site for this account. Refusing to continue.",
      );
    }
    const site = matches[0]!;
    return {
      siteId: this.siteId,
      name: asString(site.displayName) ?? asString(site.name) ?? null,
      url:
        asString(site.viewUrl) ??
        asString(site.viewURL) ??
        asString(site.siteUrl) ??
        asString(site.url) ??
        null,
      principalVerification: "verified",
    };
  }

  /** GET /wix-data/v2/collections (site-level). */
  async listCollections(
    signal?: AbortSignal,
  ): Promise<readonly WixCollection[]> {
    const body = await this.request("/wix-data/v2/collections", { signal });
    const collections = asRecord(body)?.collections;
    if (!Array.isArray(collections)) {
      throw new WixClientError(
        "WIX_INVALID_RESPONSE",
        "Wix returned an invalid data collections list.",
      );
    }
    return collections.map(parseCollection);
  }

  /**
   * GET /wix-data/v2/collections/{id} (site-level). App collection IDs
   * contain a slash (e.g. "Stores/Products"); each path segment is
   * encoded separately so the slash stays a path separator.
   */
  async getCollection(
    collectionId: string,
    signal?: AbortSignal,
  ): Promise<WixCollection> {
    const id = assertCollectionId(collectionId);
    const path = id.split("/").map(encodeURIComponent).join("/");
    const body = await this.request(`/wix-data/v2/collections/${path}`, {
      signal,
    });
    const record = asRecord(body);
    return parseCollection(asRecord(record?.collection) ?? record);
  }

  /** POST /wix-data/v2/items/query (site-level, offset paging). */
  async queryItems(
    collectionId: string,
    options: { limit?: number; offset?: number; signal?: AbortSignal } = {},
  ): Promise<readonly WixDataItem[]> {
    const id = assertCollectionId(collectionId);
    const body = await this.request("/wix-data/v2/items/query", {
      method: "POST",
      signal: options.signal,
      json: {
        dataCollectionId: id,
        query: {
          paging: {
            limit: clampLimit(options.limit),
            offset: clampOffset(options.offset),
          },
        },
      },
    });
    const record = asRecord(body);
    const items = record?.dataItems ?? record?.items;
    if (!Array.isArray(items)) {
      throw new WixClientError(
        "WIX_INVALID_RESPONSE",
        "Wix returned an invalid data items list.",
      );
    }
    return items.map((item) => parseDataItem(item, id));
  }

  /** GET /wix-data/v2/items/{itemId}?dataCollectionId= (site-level). */
  async getItem(
    collectionId: string,
    itemId: string,
    signal?: AbortSignal,
  ): Promise<WixDataItem> {
    const id = assertCollectionId(collectionId);
    const item = assertItemId(itemId);
    const params = new URLSearchParams({ dataCollectionId: id });
    const body = await this.request(
      `/wix-data/v2/items/${encodeURIComponent(item)}?${params.toString()}`,
      { signal },
    );
    return parseDataItem(asRecord(body)?.dataItem ?? body, id);
  }

  /**
   * Insert a DRAFT item: writes only into the `{collectionId}__drafts`
   * shadow collection via POST /wix-data/v2/items. The published
   * collection is never written by this method. Requires the collection
   * to have the draft-items plugin enabled, otherwise Wix rejects the
   * shadow-collection write. Refuses a collection ID that already ends
   * in `__drafts` so callers cannot double-shadow or write a draft
   * collection as if it were published.
   */
  async insertDraftItem(
    collectionId: string,
    data: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<WixDataItem> {
    const shadowId = draftsShadowId(collectionId);
    const body = await this.request("/wix-data/v2/items", {
      method: "POST",
      signal,
      json: {
        dataCollectionId: shadowId,
        dataItem: { data: assertDataObject(data) },
      },
    });
    return parseDataItem(asRecord(body)?.dataItem ?? body, shadowId);
  }

  /**
   * Update a DRAFT item: PATCH /wix-data/v2/items/{itemId} against the
   * `{collectionId}__drafts` shadow collection only. `collectionId` is
   * the published collection ID; a `__drafts` ID is refused (see
   * insertDraftItem). Never touches the published item, never publishes.
   */
  async updateDraftItem(
    collectionId: string,
    itemId: string,
    data: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<WixDataItem> {
    const shadowId = draftsShadowId(collectionId);
    const item = assertItemId(itemId);
    const body = await this.request(
      `/wix-data/v2/items/${encodeURIComponent(item)}`,
      {
        method: "PATCH",
        signal,
        json: {
          dataCollectionId: shadowId,
          dataItem: { data: assertDataObject(data) },
        },
      },
    );
    return parseDataItem(asRecord(body)?.dataItem ?? body, shadowId);
  }

  private async request(
    path: string,
    options: {
      method?: string;
      json?: Readonly<Record<string, unknown>>;
      scope?: "site" | "account";
      signal?: AbortSignal | undefined;
    } = {},
  ): Promise<unknown> {
    const scope = options.scope ?? "site";
    if (scope === "account" && !this.accountId) {
      throw new WixClientError(
        "WIX_NOT_CONFIGURED",
        "Wix account-level calls require WIX_ACCOUNT_ID in the server environment.",
      );
    }
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeout])
      : timeout;
    let response: Response;
    try {
      response = await this.fetchImpl(`${BASE_URL}${path}`, {
        method: options.method ?? "GET",
        headers: {
          // Raw API key, exactly one of wix-site-id / wix-account-id.
          authorization: this.apiKey,
          ...(scope === "account"
            ? { "wix-account-id": this.accountId! }
            : { "wix-site-id": this.siteId }),
          accept: "application/json",
          ...(options.json ? { "content-type": "application/json" } : {}),
        },
        ...(options.json ? { body: JSON.stringify(options.json) } : {}),
        signal,
        redirect: "error",
      });
    } catch {
      // Network/DNS/TLS/abort detail can embed request data; never echo.
      throw new WixClientError(
        "WIX_UNAVAILABLE",
        "Wix could not be reached.",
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
      throw new WixClientError(
        "WIX_INVALID_RESPONSE",
        "Wix returned a non-JSON response.",
        response.status,
      );
    }
  }
}

function errorForStatus(status: number): WixClientError {
  if (status === 401) {
    return new WixClientError(
      "WIX_AUTH_FAILED",
      "Wix authentication failed. Check the API key and site/account IDs.",
      status,
    );
  }
  if (status === 403) {
    return new WixClientError(
      "WIX_PERMISSION_DENIED",
      "The Wix API key does not have permission for this operation or site.",
      status,
    );
  }
  if (status === 404) {
    return new WixClientError(
      "WIX_NOT_FOUND",
      "The requested Wix resource was not found.",
      status,
    );
  }
  if (status === 429) {
    return new WixClientError(
      "WIX_RATE_LIMITED",
      "The Wix rate limit was reached.",
      status,
    );
  }
  if (status >= 500) {
    return new WixClientError(
      "WIX_UNAVAILABLE",
      "Wix is currently unavailable.",
      status,
    );
  }
  return new WixClientError(
    "WIX_REQUEST_FAILED",
    "The Wix request was rejected.",
    status,
  );
}

function assertCollectionId(collectionId: string): string {
  const id = typeof collectionId === "string" ? collectionId.trim() : "";
  if (!id || id.length > 256 || /[\u0000-\u001f\u007f]/.test(id)) {
    throw new WixClientError(
      "WIX_REQUEST_FAILED",
      "A valid Wix data collection ID is required.",
    );
  }
  return id;
}

function assertItemId(itemId: string): string {
  const id = typeof itemId === "string" ? itemId.trim() : "";
  if (!id || id.length > 256 || /[\u0000-\u001f\u007f]/.test(id)) {
    throw new WixClientError(
      "WIX_REQUEST_FAILED",
      "A valid Wix data item ID is required.",
    );
  }
  return id;
}

function draftsShadowId(collectionId: string): string {
  const id = assertCollectionId(collectionId);
  if (id.endsWith(WIX_DRAFTS_SUFFIX)) {
    throw new WixClientError(
      "WIX_REQUEST_FAILED",
      "Pass the published Wix collection ID, not its __drafts shadow collection. No change was made.",
    );
  }
  return `${id}${WIX_DRAFTS_SUFFIX}`;
}

function assertDataObject(
  data: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new WixClientError(
      "WIX_REQUEST_FAILED",
      "Wix draft item data must be an object of field values.",
    );
  }
  return { ...data };
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 20;
  return Math.min(100, Math.max(1, Math.trunc(limit)));
}

function clampOffset(offset: number | undefined): number {
  if (offset === undefined || !Number.isFinite(offset)) return 0;
  return Math.max(0, Math.trunc(offset));
}

function parseCollection(value: unknown): WixCollection {
  const record = asRecord(value);
  const id = asString(record?.id);
  if (!record || !id) {
    throw new WixClientError(
      "WIX_INVALID_RESPONSE",
      "Wix returned an invalid data collection record.",
    );
  }
  const fields = Array.isArray(record.fields) ? record.fields : [];
  return {
    id,
    displayName: asString(record.displayName) ?? null,
    displayField: asString(record.displayField) ?? null,
    collectionType: asString(record.collectionType) ?? null,
    fields: fields.flatMap((field) => {
      const fieldRecord = asRecord(field);
      const key = asString(fieldRecord?.key);
      if (!fieldRecord || !key) return [];
      return [
        {
          key,
          displayName: asString(fieldRecord.displayName) ?? null,
          type: asString(fieldRecord.type) ?? null,
        },
      ];
    }),
  };
}

function parseDataItem(
  value: unknown,
  dataCollectionId: string,
): WixDataItem {
  const record = asRecord(value);
  const id = asString(record?.id);
  const data = asRecord(record?.data);
  if (!record || !id || !data) {
    throw new WixClientError(
      "WIX_INVALID_RESPONSE",
      "Wix returned an invalid data item record.",
    );
  }
  return { id, dataCollectionId, data };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * WordPress REST API (wp-json) client with Application Password auth.
 *
 * Credential rules (blueprint §17): the site URL, username, and
 * application password are supplied by config/environment injection, held
 * in memory only, and never written to connection metadata, logs, errors,
 * or tool outputs. Every error this client throws uses a fixed, safe
 * message — provider response bodies are never echoed, because they can
 * contain usernames, URLs with credentials, or other sensitive detail.
 */

export interface WordPressCredentials {
  readonly siteUrl: string;
  readonly username: string;
  readonly applicationPassword: string;
}

export type WordPressErrorCode =
  | "WORDPRESS_NOT_CONFIGURED"
  | "WORDPRESS_AUTH_FAILED"
  | "WORDPRESS_PERMISSION_DENIED"
  | "WORDPRESS_NOT_FOUND"
  | "WORDPRESS_RATE_LIMITED"
  | "WORDPRESS_UNAVAILABLE"
  | "WORDPRESS_INVALID_RESPONSE"
  | "WORDPRESS_REQUEST_FAILED";

export class WordPressClientError extends Error {
  constructor(
    readonly code: WordPressErrorCode,
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "WordPressClientError";
  }
}

export interface WordPressSiteIdentity {
  readonly name: string;
  readonly url: string;
  readonly description: string;
}

export interface WordPressCurrentUser {
  readonly id: number;
  readonly username: string;
  readonly name: string;
  readonly roles: readonly string[];
}

export type WordPressContentType = "pages" | "posts";
export type WordPressContentStatus =
  | "draft"
  | "pending"
  | "private"
  | "publish"
  | "future"
  | "trash";

export interface WordPressContentItem {
  readonly id: number;
  readonly type: WordPressContentType;
  readonly status: string;
  readonly slug: string;
  readonly link: string | null;
  readonly title: string;
  readonly content: string;
  readonly modifiedAt: string | null;
}

export interface WordPressMediaItem {
  readonly id: number;
  readonly slug: string;
  readonly title: string;
  readonly mediaType: string;
  readonly mimeType: string | null;
  readonly sourceUrl: string | null;
}

export type WordPressFetch = typeof fetch;

const DEFAULT_TIMEOUT_MS = 30_000;

/** Validates config without ever echoing the secret values back. */
export function validateWordPressCredentials(
  credentials: WordPressCredentials | undefined,
): WordPressCredentials {
  if (
    !credentials ||
    !credentials.siteUrl?.trim() ||
    !credentials.username?.trim() ||
    !credentials.applicationPassword?.trim()
  ) {
    throw new WordPressClientError(
      "WORDPRESS_NOT_CONFIGURED",
      "WordPress credentials are not configured for this connection. " +
        "Set WORDPRESS_SITE_URL, WORDPRESS_USERNAME, and " +
        "WORDPRESS_APPLICATION_PASSWORD in the server environment.",
    );
  }
  let url: URL;
  try {
    url = new URL(credentials.siteUrl.trim());
  } catch {
    throw new WordPressClientError(
      "WORDPRESS_NOT_CONFIGURED",
      "The configured WordPress site URL is not a valid URL.",
    );
  }
  const isLoopback =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "[::1]" ||
    url.hostname === "::1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
    // Basic auth over plain http would send the application password in
    // cleartext; only loopback development sites may use http.
    throw new WordPressClientError(
      "WORDPRESS_NOT_CONFIGURED",
      "The configured WordPress site URL must use https (http is allowed only for localhost).",
    );
  }
  if (url.username || url.password) {
    throw new WordPressClientError(
      "WORDPRESS_NOT_CONFIGURED",
      "The configured WordPress site URL must not embed credentials.",
    );
  }
  return {
    siteUrl: url.toString().replace(/\/+$/, ""),
    username: credentials.username.trim(),
    // Application passwords are shown with spaces for readability; the
    // REST API accepts them with or without. Keep the exact value.
    applicationPassword: credentials.applicationPassword,
  };
}

/** Reads the single-site WordPress config from the process environment. */
export function wordPressCredentialsFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): WordPressCredentials | undefined {
  const siteUrl = env.WORDPRESS_SITE_URL;
  const username = env.WORDPRESS_USERNAME;
  const applicationPassword = env.WORDPRESS_APPLICATION_PASSWORD;
  if (!siteUrl && !username && !applicationPassword) return undefined;
  return validateWordPressCredentials({
    siteUrl: siteUrl ?? "",
    username: username ?? "",
    applicationPassword: applicationPassword ?? "",
  });
}

export class WordPressClient {
  private readonly baseUrl: string;
  private readonly authorization: string;
  private readonly fetchImpl: WordPressFetch;
  private readonly timeoutMs: number;

  constructor(
    credentials: WordPressCredentials,
    options: { fetchImpl?: WordPressFetch; timeoutMs?: number } = {},
  ) {
    const validated = validateWordPressCredentials(credentials);
    this.baseUrl = validated.siteUrl;
    this.authorization = `Basic ${Buffer.from(
      `${validated.username}:${validated.applicationPassword}`,
      "utf8",
    ).toString("base64")}`;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Site identity from the REST index (name/url), no auth data returned. */
  async getSiteIdentity(signal?: AbortSignal): Promise<WordPressSiteIdentity> {
    const body = await this.request("/wp-json/", { signal });
    const record = asRecord(body);
    const name = asString(record?.name);
    const url = asString(record?.url);
    if (!name || !url) {
      throw new WordPressClientError(
        "WORDPRESS_INVALID_RESPONSE",
        "The WordPress site did not return a valid REST index identity.",
      );
    }
    return { name, url, description: asString(record?.description) ?? "" };
  }

  /** Authenticated principal via /users/me (Application Password check). */
  async getCurrentUser(signal?: AbortSignal): Promise<WordPressCurrentUser> {
    const body = await this.request("/wp-json/wp/v2/users/me?context=edit", {
      signal,
    });
    const record = asRecord(body);
    const id = asNumber(record?.id);
    const username = asString(record?.username) ?? asString(record?.slug);
    if (id === undefined || !username) {
      throw new WordPressClientError(
        "WORDPRESS_INVALID_RESPONSE",
        "The WordPress site did not return a valid current-user record.",
      );
    }
    return {
      id,
      username,
      name: asString(record?.name) ?? username,
      roles: asStringArray(record?.roles),
    };
  }

  async listContent(
    type: WordPressContentType,
    options: { status?: string; perPage?: number; signal?: AbortSignal } = {},
  ): Promise<readonly WordPressContentItem[]> {
    const params = new URLSearchParams({
      context: "edit",
      per_page: String(clampPerPage(options.perPage)),
      status: options.status ?? "draft,pending,private,publish,future",
      _fields: "id,type,status,slug,link,title,content,modified",
    });
    const body = await this.request(
      `/wp-json/wp/v2/${type}?${params.toString()}`,
      { signal: options.signal },
    );
    if (!Array.isArray(body)) {
      throw new WordPressClientError(
        "WORDPRESS_INVALID_RESPONSE",
        "The WordPress site returned an invalid content list.",
      );
    }
    return body.map((item) => parseContentItem(item, type));
  }

  async getContent(
    type: WordPressContentType,
    id: number,
    signal?: AbortSignal,
  ): Promise<WordPressContentItem> {
    assertContentId(id);
    const body = await this.request(
      `/wp-json/wp/v2/${type}/${id}?context=edit`,
      { signal },
    );
    return parseContentItem(body, type);
  }

  async listMedia(
    options: { perPage?: number; signal?: AbortSignal } = {},
  ): Promise<readonly WordPressMediaItem[]> {
    const params = new URLSearchParams({
      context: "edit",
      per_page: String(clampPerPage(options.perPage)),
      _fields: "id,slug,title,media_type,mime_type,source_url",
    });
    const body = await this.request(
      `/wp-json/wp/v2/media?${params.toString()}`,
      { signal: options.signal },
    );
    if (!Array.isArray(body)) {
      throw new WordPressClientError(
        "WORDPRESS_INVALID_RESPONSE",
        "The WordPress site returned an invalid media list.",
      );
    }
    return body.map(parseMediaItem);
  }

  async createDraft(
    type: WordPressContentType,
    input: { title: string; content?: string; slug?: string },
    signal?: AbortSignal,
  ): Promise<WordPressContentItem> {
    const body = await this.request(`/wp-json/wp/v2/${type}`, {
      method: "POST",
      signal,
      json: {
        title: input.title,
        content: input.content ?? "",
        ...(input.slug ? { slug: input.slug } : {}),
        // Hard rule: creation is always a draft. Publishing is a separate,
        // explicitly approved operation and is never a default.
        status: "draft",
      },
    });
    return parseContentItem(body, type);
  }

  async updateContent(
    type: WordPressContentType,
    id: number,
    input: {
      title?: string;
      content?: string;
      slug?: string;
      status?: WordPressContentStatus;
    },
    signal?: AbortSignal,
  ): Promise<WordPressContentItem> {
    assertContentId(id);
    const body = await this.request(`/wp-json/wp/v2/${type}/${id}`, {
      method: "POST",
      signal,
      json: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.content !== undefined ? { content: input.content } : {}),
        ...(input.slug !== undefined ? { slug: input.slug } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
      },
    });
    return parseContentItem(body, type);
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
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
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
      // Network/DNS/TLS/abort detail can embed the configured URL; never echo.
      throw new WordPressClientError(
        "WORDPRESS_UNAVAILABLE",
        "The WordPress site could not be reached.",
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
      throw new WordPressClientError(
        "WORDPRESS_INVALID_RESPONSE",
        "The WordPress site returned a non-JSON response.",
        response.status,
      );
    }
  }
}

function errorForStatus(status: number): WordPressClientError {
  if (status === 401) {
    return new WordPressClientError(
      "WORDPRESS_AUTH_FAILED",
      "WordPress authentication failed. Check the username and application password.",
      status,
    );
  }
  if (status === 403) {
    return new WordPressClientError(
      "WORDPRESS_PERMISSION_DENIED",
      "The WordPress user does not have permission for this operation.",
      status,
    );
  }
  if (status === 404) {
    return new WordPressClientError(
      "WORDPRESS_NOT_FOUND",
      "The requested WordPress resource was not found.",
      status,
    );
  }
  if (status === 429) {
    return new WordPressClientError(
      "WORDPRESS_RATE_LIMITED",
      "The WordPress site rate limit was reached.",
      status,
    );
  }
  if (status >= 500) {
    return new WordPressClientError(
      "WORDPRESS_UNAVAILABLE",
      "The WordPress site is currently unavailable.",
      status,
    );
  }
  return new WordPressClientError(
    "WORDPRESS_REQUEST_FAILED",
    "The WordPress request was rejected.",
    status,
  );
}

function assertContentId(id: number): void {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new WordPressClientError(
      "WORDPRESS_REQUEST_FAILED",
      "A valid WordPress content ID is required.",
    );
  }
}

function clampPerPage(perPage: number | undefined): number {
  if (perPage === undefined || !Number.isFinite(perPage)) return 20;
  return Math.min(100, Math.max(1, Math.trunc(perPage)));
}

function parseContentItem(
  value: unknown,
  expectedType: WordPressContentType,
): WordPressContentItem {
  const record = asRecord(value);
  const id = asNumber(record?.id);
  if (!record || id === undefined) {
    throw new WordPressClientError(
      "WORDPRESS_INVALID_RESPONSE",
      "The WordPress site returned an invalid content record.",
    );
  }
  return {
    id,
    type: expectedType,
    status: asString(record.status) ?? "unknown",
    slug: asString(record.slug) ?? "",
    link: asString(record.link) ?? null,
    title: renderedText(record.title),
    content: renderedText(record.content),
    modifiedAt: asString(record.modified) ?? null,
  };
}

function parseMediaItem(value: unknown): WordPressMediaItem {
  const record = asRecord(value);
  const id = asNumber(record?.id);
  if (!record || id === undefined) {
    throw new WordPressClientError(
      "WORDPRESS_INVALID_RESPONSE",
      "The WordPress site returned an invalid media record.",
    );
  }
  return {
    id,
    slug: asString(record.slug) ?? "",
    title: renderedText(record.title),
    mediaType: asString(record.media_type) ?? "unknown",
    mimeType: asString(record.mime_type) ?? null,
    sourceUrl: asString(record.source_url) ?? null,
  };
}

function renderedText(value: unknown): string {
  if (typeof value === "string") return value;
  const record = asRecord(value);
  // Prefer raw (edit context) so verification compares what was saved.
  return asString(record?.raw) ?? asString(record?.rendered) ?? "";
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

import {
  getCapabilitiesForCms,
} from "../../capabilities/capability-registry.js";
import type { RegisteredCapability } from "../../capabilities/capability-types.js";
import {
  ConnectionRegistryError,
  type ConnectionContext,
  type ConnectionId,
  type ConnectionValidation,
} from "../../connections/connection-types.js";
import type { AdapterCapabilityDeclaration } from "../adapter-capability.js";
import type { Page, Site } from "../adapter-contract.js";
import {
  operationError,
  operationSuccess,
  unsupportedOperation,
  type OperationResult,
} from "../adapter-result.js";
import type {
  AdapterDiscovery,
  AdapterExecution,
  AdapterExecutionContext,
  AdapterExecutionEvidence,
  AdapterInspection,
  AdapterOperationRequest,
  AdapterVerification,
  UniversalCmsAdapter,
} from "../sdk.js";
import { ADAPTER_SDK_CONTRACT_VERSION } from "../sdk.js";
import {
  validateWordPressCredentials,
  WordPressClient,
  WordPressClientError,
  wordPressCredentialsFromEnv,
  type WordPressContentItem,
  type WordPressContentType,
  type WordPressCredentials,
  type WordPressFetch,
  type WordPressMediaItem,
  type WordPressSiteIdentity,
} from "./wordpress-client.js";

export interface WordPressConnectionAdapterOptions {
  /**
   * Per-connection credentials (config injection). Held in memory only;
   * never persisted to connection metadata or returned in any output.
   */
  readonly credentialsByConnectionId?:
    | ReadonlyMap<ConnectionId, WordPressCredentials>
    | Readonly<Record<ConnectionId, WordPressCredentials>>;
  /**
   * Single-site credentials from the environment. They bind to the first
   * connection that claims them; any other WordPress connection fails
   * closed instead of silently sharing the same site/account.
   */
  readonly defaultCredentials?: WordPressCredentials;
  readonly fetchImpl?: WordPressFetch;
}

const ADAPTER_ID = "wordpress-rest";

/**
 * WordPress adapter (Milestone 7, first version): REST API (wp-json) with
 * Application Password auth. Draft-first: creation/update never publish;
 * publishing is a separate operation that the tool layer only runs under
 * its own connection-bound human approval.
 */
export class WordPressConnectionAdapter {
  readonly cms = "wordpress" as const;
  readonly metadata = {
    cms: "wordpress" as const,
    adapterId: ADAPTER_ID,
    contractVersion: ADAPTER_SDK_CONTRACT_VERSION,
  };

  private readonly clients = new Map<ConnectionId, WordPressClient>();
  private claimedBy: ConnectionId | undefined;

  constructor(private readonly options: WordPressConnectionAdapterOptions = {}) {}

  /** Production wiring: single-site credentials from the environment. */
  static fromEnvironment(
    env: Readonly<Record<string, string | undefined>> = process.env,
  ): WordPressConnectionAdapter {
    const credentials = wordPressCredentialsFromEnv(env);
    return new WordPressConnectionAdapter(
      credentials ? { defaultCredentials: credentials } : {},
    );
  }

  // -- Connection lifecycle (CmsConnectionAdapter) -------------------------

  async startLogin(connectionId: ConnectionId): Promise<void> {
    // No browser and no credential prompt: configuration must already be
    // present, otherwise fail closed before any state claims "connecting"
    // can be validated. Network auth is checked in validate().
    this.clientFor(connectionId);
  }

  async validate(connectionId: ConnectionId): Promise<ConnectionValidation> {
    const client = this.clientFor(connectionId);
    try {
      await client.getSiteIdentity();
      await client.getCurrentUser();
      return { status: "connected", principalVerification: "verified" };
    } catch (error) {
      if (
        error instanceof WordPressClientError &&
        (error.code === "WORDPRESS_AUTH_FAILED" ||
          error.code === "WORDPRESS_PERMISSION_DENIED")
      ) {
        return { status: "expired", principalVerification: "unavailable" };
      }
      throw error;
    }
  }

  async cancelLogin(connectionId: ConnectionId): Promise<void> {
    this.release(connectionId);
  }

  async disconnect(connectionId: ConnectionId): Promise<void> {
    // Local only: Application Passwords are not revoked server-side here.
    this.release(connectionId);
  }

  // -- Capability declaration ----------------------------------------------

  declareCapabilities(): AdapterCapabilityDeclaration {
    const descriptor = (
      capabilityId: string,
      operationId: "read" | "create" | "update" | "delete",
      support: "supported" | "unsupported",
      access: "none" | "read_only" | "write" | "read_write",
      approvalRequirement: "none" | "required",
    ) => ({
      capabilityId,
      operationId,
      support,
      access,
      executionMechanism: "official_api" as const,
      verification: "synthetic_only" as const,
      approvalRequirement,
      permissionRequirement: {
        kind: "required" as const,
        permissions: ["authenticated WordPress REST access"],
      },
      evidence: [],
    });
    return {
      cms: "wordpress",
      adapterId: ADAPTER_ID,
      contractVersion: ADAPTER_SDK_CONTRACT_VERSION,
      descriptors: [
        descriptor("website.pages", "read", "supported", "read_only", "none"),
        descriptor("website.pages", "create", "supported", "write", "required"),
        descriptor("website.pages", "update", "supported", "read_write", "required"),
        descriptor("website.pages", "delete", "unsupported", "none", "required"),
        descriptor("website.content", "read", "supported", "read_only", "none"),
        descriptor("website.content", "create", "supported", "write", "required"),
        descriptor("website.content", "update", "supported", "read_write", "required"),
        descriptor("website.content", "delete", "unsupported", "none", "required"),
      ],
    };
  }

  registeredCapabilities(): readonly RegisteredCapability[] {
    return getCapabilitiesForCms("wordpress").filter((capability) =>
      Object.values(capability.operations).some(
        (operation) => operation?.status === "IMPLEMENTED_AND_TESTED",
      ),
    );
  }

  // -- Discovery / inspection (typed, used by the MCP tools) ---------------

  async siteIdentity(
    context: ConnectionContext,
    signal?: AbortSignal,
  ): Promise<WordPressSiteIdentity & { username: string; roles: readonly string[] }> {
    const client = this.clientForContext(context);
    const [site, user] = await Promise.all([
      client.getSiteIdentity(signal),
      client.getCurrentUser(signal),
    ]);
    return { ...site, username: user.username, roles: user.roles };
  }

  async listContent(
    context: ConnectionContext,
    type: WordPressContentType,
    options: { status?: string; perPage?: number; signal?: AbortSignal } = {},
  ): Promise<readonly WordPressContentItem[]> {
    return this.clientForContext(context).listContent(type, options);
  }

  async inspectContent(
    context: ConnectionContext,
    type: WordPressContentType,
    id: number,
    signal?: AbortSignal,
  ): Promise<WordPressContentItem> {
    return this.clientForContext(context).getContent(type, id, signal);
  }

  async listMedia(
    context: ConnectionContext,
    options: { perPage?: number; signal?: AbortSignal } = {},
  ): Promise<readonly WordPressMediaItem[]> {
    return this.clientForContext(context).listMedia(options);
  }

  // -- Execution / verification (typed) ------------------------------------

  async createDraft(
    context: ConnectionContext,
    type: WordPressContentType,
    input: { title: string; content?: string; slug?: string },
    signal?: AbortSignal,
  ): Promise<WordPressContentItem> {
    const created = await this.clientForContext(context).createDraft(
      type,
      input,
      signal,
    );
    if (created.status !== "draft") {
      throw new WordPressClientError(
        "WORDPRESS_REQUEST_FAILED",
        "WordPress did not save the new content as a draft; refusing to treat it as a draft creation.",
      );
    }
    return created;
  }

  /** Draft-only update: refuses non-draft content, never changes status. */
  async updateDraft(
    context: ConnectionContext,
    type: WordPressContentType,
    id: number,
    input: { title?: string; content?: string; slug?: string },
    signal?: AbortSignal,
  ): Promise<WordPressContentItem> {
    const client = this.clientForContext(context);
    const current = await client.getContent(type, id, signal);
    if (current.status !== "draft") {
      throw new WordPressClientError(
        "WORDPRESS_REQUEST_FAILED",
        `Only draft WordPress content can be updated by this operation; the target is '${current.status}'. No change was made.`,
      );
    }
    return client.updateContent(type, id, input, signal);
  }

  /**
   * Publish transition. The tool layer must run this only inside a
   * connection-bound approval with the content.publish scope; this method
   * additionally refuses already-published/trashed targets.
   */
  async publishContent(
    context: ConnectionContext,
    type: WordPressContentType,
    id: number,
    signal?: AbortSignal,
  ): Promise<WordPressContentItem> {
    const client = this.clientForContext(context);
    const current = await client.getContent(type, id, signal);
    if (current.status === "publish") {
      throw new WordPressClientError(
        "WORDPRESS_REQUEST_FAILED",
        "The WordPress content is already published. No change was made.",
      );
    }
    if (current.status === "trash") {
      throw new WordPressClientError(
        "WORDPRESS_REQUEST_FAILED",
        "Trashed WordPress content cannot be published. No change was made.",
      );
    }
    return client.updateContent(type, id, { status: "publish" }, signal);
  }

  async verifyContent(
    context: ConnectionContext,
    type: WordPressContentType,
    id: number,
    expected: { title?: string; content?: string; status?: string },
    signal?: AbortSignal,
  ): Promise<{ verified: boolean; actual: WordPressContentItem }> {
    const actual = await this.inspectContent(context, type, id, signal);
    const verified =
      (expected.title === undefined || actual.title === expected.title) &&
      (expected.content === undefined || actual.content === expected.content) &&
      (expected.status === undefined || actual.status === expected.status);
    return { verified, actual };
  }

  // -- SDK composition ------------------------------------------------------

  asUniversalAdapter(): UniversalCmsAdapter {
    const discovery: AdapterDiscovery = {
      listWebsites: async (context) => {
        try {
          const site = await this.siteIdentity(
            context.connection,
            context.signal,
          );
          const value: Site = {
            id: site.url,
            name: site.name,
            url: site.url,
            providerData: {
              providerId: ADAPTER_ID,
              originalPayload: null,
              sourceMetadata: { description: site.description },
            },
          };
          return operationSuccess([value]);
        } catch (error) {
          return toOperationError(error);
        }
      },
    };
    const inspection: AdapterInspection = {
      listPages: async (context) => {
        try {
          const pages = await this.listContent(
            context.connection,
            "pages",
            { signal: context.signal },
          );
          return operationSuccess(pages.map(toSdkPage));
        } catch (error) {
          return toOperationError(error);
        }
      },
      inspectPage: async (context, pageId) => {
        try {
          const page = await this.inspectContent(
            context.connection,
            "pages",
            Number(pageId),
            context.signal,
          );
          return operationSuccess(toSdkPage(page));
        } catch (error) {
          return toOperationError(error);
        }
      },
    };
    const execution: AdapterExecution = {
      execute: async (context, request) => this.executeOperation(context, request),
    };
    const verification: AdapterVerification = {
      verify: async (context, request, expected) => {
        try {
          const type = contentTypeFromPayload(request.payload);
          const id = Number(request.targetId);
          const { verified } = await this.verifyContent(
            context.connection,
            type,
            id,
            {
              ...(typeof expected.title === "string" ? { title: expected.title } : {}),
              ...(typeof expected.content === "string"
                ? { content: expected.content }
                : {}),
              ...(typeof expected.status === "string"
                ? { status: expected.status }
                : {}),
            },
            context.signal,
          );
          return operationSuccess(
            evidence(context, request.operation, {
              executed: false,
              saved: verified,
              published: expected.status === "publish" && verified,
              verification: verified ? "passed" : "failed",
            }),
          );
        } catch (error) {
          return toOperationError(error);
        }
      },
    };
    return {
      metadata: this.metadata,
      lifecycle: this,
      capabilities: {
        metadata: this.metadata,
        declareCapabilities: () => this.declareCapabilities(),
        registeredCapabilities: () => this.registeredCapabilities(),
      },
      discovery,
      inspection,
      execution,
      verification,
    };
  }

  private async executeOperation(
    context: AdapterExecutionContext,
    request: AdapterOperationRequest,
  ): Promise<OperationResult<AdapterExecutionEvidence>> {
    try {
      const type = contentTypeFromPayload(request.payload);
      switch (request.operation) {
        case "wordpress.draft.create": {
          const created = await this.createDraft(
            context.connection,
            type,
            {
              title: String(request.payload.title ?? ""),
              ...(typeof request.payload.content === "string"
                ? { content: request.payload.content }
                : {}),
            },
            context.signal,
          );
          const { verified } = await this.verifyContent(
            context.connection,
            type,
            created.id,
            { status: "draft" },
            context.signal,
          );
          return operationSuccess(
            evidence(context, request.operation, {
              executed: true,
              saved: verified,
              published: false,
              verification: verified ? "passed" : "failed",
              details: { contentId: created.id, status: created.status },
            }),
          );
        }
        case "wordpress.draft.update": {
          const id = Number(request.targetId);
          const updated = await this.updateDraft(
            context.connection,
            type,
            id,
            {
              ...(typeof request.payload.title === "string"
                ? { title: request.payload.title }
                : {}),
              ...(typeof request.payload.content === "string"
                ? { content: request.payload.content }
                : {}),
            },
            context.signal,
          );
          return operationSuccess(
            evidence(context, request.operation, {
              executed: true,
              saved: updated.status === "draft",
              published: false,
              verification: updated.status === "draft" ? "passed" : "failed",
              details: { contentId: updated.id, status: updated.status },
            }),
          );
        }
        default:
          // Includes publish/delete: publishing only happens through the
          // approval-bound MCP tool, never as a generic SDK operation.
          return unsupportedOperation(request.operation);
      }
    } catch (error) {
      return toOperationError(error);
    }
  }

  // -- Credential resolution (memory only, fail closed) ---------------------

  private clientForContext(context: ConnectionContext): WordPressClient {
    if (context.cms !== this.cms) {
      throw new ConnectionRegistryError(
        "CONNECTION_CONTEXT_MISMATCH",
        "The selected connection does not belong to the WordPress adapter.",
      );
    }
    return this.clientFor(context.connectionId);
  }

  private clientFor(connectionId: ConnectionId): WordPressClient {
    const existing = this.clients.get(connectionId);
    if (existing) return existing;
    const credentials = this.resolveCredentials(connectionId);
    const client = new WordPressClient(credentials, {
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
    });
    this.clients.set(connectionId, client);
    return client;
  }

  private resolveCredentials(connectionId: ConnectionId): WordPressCredentials {
    const byId = this.options.credentialsByConnectionId;
    const configured = byId instanceof Map
      ? byId.get(connectionId)
      : (byId as Readonly<Record<ConnectionId, WordPressCredentials>> | undefined)
        ?.[connectionId];
    if (configured) return validateWordPressCredentials(configured);
    if (this.options.defaultCredentials) {
      if (this.claimedBy !== undefined && this.claimedBy !== connectionId) {
        throw new ConnectionRegistryError(
          "CONNECTION_CONTEXT_MISMATCH",
          "The configured WordPress credentials are already bound to a different connection. " +
            "Refusing to share one WordPress site across connections.",
        );
      }
      this.claimedBy = connectionId;
      return validateWordPressCredentials(this.options.defaultCredentials);
    }
    // Throws the fixed not-configured message; no secret detail exists here.
    return validateWordPressCredentials(undefined);
  }

  private release(connectionId: ConnectionId): void {
    this.clients.delete(connectionId);
    if (this.claimedBy === connectionId) this.claimedBy = undefined;
  }
}

function contentTypeFromPayload(
  payload: Readonly<Record<string, unknown>>,
): WordPressContentType {
  return payload.contentType === "posts" ? "posts" : "pages";
}

function toSdkPage(item: WordPressContentItem): Page {
  return {
    id: String(item.id),
    siteId: "wordpress",
    title: item.title,
    slug: item.slug || null,
    url: item.link,
    providerData: {
      providerId: ADAPTER_ID,
      originalPayload: null,
      sourceMetadata: { status: item.status, type: item.type },
    },
  };
}

function evidence(
  context: AdapterExecutionContext,
  operation: string,
  input: {
    executed: boolean;
    saved: boolean;
    published: boolean;
    verification: AdapterExecutionEvidence["verification"];
    details?: Readonly<Record<string, string | number | boolean | null>>;
  },
): AdapterExecutionEvidence {
  return {
    operation,
    connectionId: context.connection.connectionId,
    cms: "wordpress",
    executed: input.executed,
    saved: input.saved,
    published: input.published,
    verification: input.verification,
    details: input.details ?? {},
  };
}

function toOperationError(error: unknown): OperationResult<never> {
  if (error instanceof WordPressClientError) {
    const code = {
      WORDPRESS_NOT_CONFIGURED: "execution_failure",
      WORDPRESS_AUTH_FAILED: "authentication_failure",
      WORDPRESS_PERMISSION_DENIED: "permission_denied",
      WORDPRESS_NOT_FOUND: "execution_failure",
      WORDPRESS_RATE_LIMITED: "rate_limit",
      WORDPRESS_UNAVAILABLE: "provider_unavailable",
      WORDPRESS_INVALID_RESPONSE: "execution_failure",
      WORDPRESS_REQUEST_FAILED: "execution_failure",
    } as const;
    return operationError(code[error.code], error.message);
  }
  return operationError("execution_failure", "WordPress operation failed.");
}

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
  validateWebflowCredentials,
  WebflowClient,
  WebflowClientError,
  webflowCredentialsFromEnv,
  type WebflowCollection,
  type WebflowCredentials,
  type WebflowFetch,
  type WebflowItem,
  type WebflowItemList,
  type WebflowPage,
  type WebflowSite,
} from "./webflow-client.js";

export interface WebflowConnectionAdapterOptions {
  /**
   * Per-connection credentials (config injection). Held in memory only;
   * never persisted to connection metadata or returned in any output.
   */
  readonly credentialsByConnectionId?:
    | ReadonlyMap<ConnectionId, WebflowCredentials>
    | Readonly<Record<ConnectionId, WebflowCredentials>>;
  /**
   * Single-site credentials from the environment. They bind to the first
   * connection that claims them; any other Webflow connection fails
   * closed instead of silently sharing the same site/token.
   */
  readonly defaultCredentials?: WebflowCredentials;
  readonly fetchImpl?: WebflowFetch;
}

const ADAPTER_ID = "webflow-data-api";

/**
 * Webflow adapter (first version): Data API v2 with a Bearer site token.
 * Pages are read-only metadata (the Data API cannot edit static page
 * layout/content); CMS collections/items support draft-first create and
 * update. Publishing one item is a separate operation that the tool
 * layer only runs under its own connection-bound human approval.
 *
 * A site token has no user principal, so validation proves the token
 * reaches exactly the resolved site and reports principalVerification
 * "unavailable" rather than inventing an identity.
 */
export class WebflowConnectionAdapter {
  readonly cms = "webflow" as const;
  readonly metadata = {
    cms: "webflow" as const,
    adapterId: ADAPTER_ID,
    contractVersion: ADAPTER_SDK_CONTRACT_VERSION,
  };

  private readonly clients = new Map<ConnectionId, WebflowClient>();
  private claimedBy: ConnectionId | undefined;

  constructor(private readonly options: WebflowConnectionAdapterOptions = {}) {}

  /** Production wiring: single-site credentials from the environment. */
  static fromEnvironment(
    env: Readonly<Record<string, string | undefined>> = process.env,
  ): WebflowConnectionAdapter {
    const credentials = webflowCredentialsFromEnv(env);
    return new WebflowConnectionAdapter(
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
      // Site token: no principal endpoint is relied on. Validation is
      // "the token lists sites and resolves to exactly one of them".
      await client.listSites();
      await client.resolveSiteId();
      return { status: "connected", principalVerification: "unavailable" };
    } catch (error) {
      if (
        error instanceof WebflowClientError &&
        (error.code === "WEBFLOW_AUTH_FAILED" ||
          error.code === "WEBFLOW_PERMISSION_DENIED")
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
    // Local only: the site token is not revoked server-side here.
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
        permissions: ["Webflow Data API site token"],
      },
      evidence: [],
    });
    return {
      cms: "webflow",
      adapterId: ADAPTER_ID,
      contractVersion: ADAPTER_SDK_CONTRACT_VERSION,
      descriptors: [
        // Static pages are metadata-only through the Data API.
        descriptor("website.pages", "read", "supported", "read_only", "none"),
        descriptor("website.pages", "create", "unsupported", "none", "required"),
        descriptor("website.pages", "update", "unsupported", "none", "required"),
        descriptor("website.pages", "delete", "unsupported", "none", "required"),
        // CMS collections/items carry the content operations.
        descriptor("website.content", "read", "supported", "read_only", "none"),
        descriptor("website.content", "create", "supported", "write", "required"),
        descriptor("website.content", "update", "supported", "read_write", "required"),
        descriptor("website.content", "delete", "unsupported", "none", "required"),
      ],
    };
  }

  registeredCapabilities(): readonly RegisteredCapability[] {
    return getCapabilitiesForCms("webflow").filter((capability) =>
      Object.values(capability.operations).some(
        (operation) => operation?.status === "IMPLEMENTED_AND_TESTED",
      ),
    );
  }

  // -- Discovery / inspection (typed, used by the MCP tools) ---------------

  async siteIdentity(
    context: ConnectionContext,
    signal?: AbortSignal,
  ): Promise<WebflowSite> {
    const client = this.clientForContext(context);
    const siteId = await client.resolveSiteId(signal);
    return client.getSite(siteId, signal);
  }

  async listPages(
    context: ConnectionContext,
    signal?: AbortSignal,
  ): Promise<readonly WebflowPage[]> {
    return this.clientForContext(context).listPages(signal);
  }

  async inspectPage(
    context: ConnectionContext,
    pageId: string,
    signal?: AbortSignal,
  ): Promise<WebflowPage> {
    return this.clientForContext(context).getPage(pageId, signal);
  }

  async listCollections(
    context: ConnectionContext,
    signal?: AbortSignal,
  ): Promise<readonly WebflowCollection[]> {
    return this.clientForContext(context).listCollections(signal);
  }

  async inspectCollection(
    context: ConnectionContext,
    collectionId: string,
    signal?: AbortSignal,
  ): Promise<WebflowCollection> {
    return this.clientForContext(context).getCollection(collectionId, signal);
  }

  async listItems(
    context: ConnectionContext,
    collectionId: string,
    options: { limit?: number; offset?: number; signal?: AbortSignal } = {},
  ): Promise<WebflowItemList> {
    return this.clientForContext(context).listItems(collectionId, options);
  }

  async inspectItem(
    context: ConnectionContext,
    collectionId: string,
    itemId: string,
    signal?: AbortSignal,
  ): Promise<WebflowItem> {
    return this.clientForContext(context).getItem(
      collectionId,
      itemId,
      signal,
    );
  }

  // -- Execution / verification (typed) ------------------------------------

  /** Draft-only creation: refuses a non-draft or archived result. */
  async createDraftItem(
    context: ConnectionContext,
    collectionId: string,
    fieldData: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<WebflowItem> {
    const created = await this.clientForContext(context).createDraftItem(
      collectionId,
      fieldData,
      signal,
    );
    if (!created.isDraft || created.isArchived) {
      throw new WebflowClientError(
        "WEBFLOW_REQUEST_FAILED",
        "Webflow did not save the new CMS item as an unarchived draft; " +
          "refusing to treat it as a draft creation.",
      );
    }
    return created;
  }

  /**
   * Draft-only update. The current item is re-read first and the update
   * is refused unless it is still a draft or has never been published;
   * an already-published item is never silently re-staged or changed.
   */
  async updateDraftItem(
    context: ConnectionContext,
    collectionId: string,
    itemId: string,
    fieldData: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<WebflowItem> {
    const client = this.clientForContext(context);
    const current = await client.getItem(collectionId, itemId, signal);
    if (current.isArchived) {
      throw new WebflowClientError(
        "WEBFLOW_REQUEST_FAILED",
        "Archived Webflow CMS items cannot be updated by this operation. " +
          "No change was made.",
      );
    }
    if (!current.isDraft && current.lastPublishedAt !== null) {
      throw new WebflowClientError(
        "WEBFLOW_REQUEST_FAILED",
        "Only draft or never-published Webflow CMS items can be updated " +
          "by this operation; the target is already published. " +
          "No change was made.",
      );
    }
    const updated = await client.updateDraftItem(
      collectionId,
      itemId,
      fieldData,
      signal,
    );
    if (!updated.isDraft) {
      throw new WebflowClientError(
        "WEBFLOW_REQUEST_FAILED",
        "Webflow did not keep the updated CMS item as a draft; " +
          "refusing to treat it as a draft update.",
      );
    }
    return updated;
  }

  /**
   * Publish transition for exactly one item. The tool layer must run
   * this only inside a connection-bound approval with the
   * content.publish scope; this method additionally refuses archived
   * and already-published (not draft, previously published) targets,
   * then re-reads the item to verify the published state.
   */
  async publishItem(
    context: ConnectionContext,
    collectionId: string,
    itemId: string,
    signal?: AbortSignal,
  ): Promise<WebflowItem> {
    const client = this.clientForContext(context);
    const current = await client.getItem(collectionId, itemId, signal);
    if (current.isArchived) {
      throw new WebflowClientError(
        "WEBFLOW_REQUEST_FAILED",
        "Archived Webflow CMS items cannot be published. No change was made.",
      );
    }
    if (!current.isDraft && current.lastPublishedAt !== null) {
      throw new WebflowClientError(
        "WEBFLOW_REQUEST_FAILED",
        "The Webflow CMS item is already published. No change was made.",
      );
    }
    await client.publishItem(collectionId, itemId, signal);
    const { verified, actual } = await this.verifyItem(
      context,
      collectionId,
      itemId,
      { isDraft: false },
      signal,
    );
    if (!verified || actual.lastPublishedAt === null) {
      throw new WebflowClientError(
        "WEBFLOW_REQUEST_FAILED",
        "Webflow publish could not be verified by re-reading the item.",
      );
    }
    return actual;
  }

  async verifyItem(
    context: ConnectionContext,
    collectionId: string,
    itemId: string,
    expected: {
      isDraft?: boolean;
      fieldData?: Readonly<Record<string, unknown>>;
    },
    signal?: AbortSignal,
  ): Promise<{ verified: boolean; actual: WebflowItem }> {
    const actual = await this.inspectItem(
      context,
      collectionId,
      itemId,
      signal,
    );
    const verified =
      (expected.isDraft === undefined || actual.isDraft === expected.isDraft) &&
      (expected.fieldData === undefined ||
        Object.entries(expected.fieldData).every(([key, value]) =>
          deepEqual(actual.fieldData[key], value),
        ));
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
            id: site.id,
            name: site.displayName,
            url: site.customDomainUrls[0] ?? site.previewUrl ?? "",
            providerData: {
              providerId: ADAPTER_ID,
              originalPayload: null,
              sourceMetadata: {
                shortName: site.shortName,
                lastPublishedAt: site.lastPublishedAt,
              },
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
          const [site, pages] = await Promise.all([
            this.siteIdentity(context.connection, context.signal),
            this.listPages(context.connection, context.signal),
          ]);
          return operationSuccess(
            pages.map((page) => toSdkPage(page, site.id)),
          );
        } catch (error) {
          return toOperationError(error);
        }
      },
      inspectPage: async (context, pageId) => {
        try {
          const [site, page] = await Promise.all([
            this.siteIdentity(context.connection, context.signal),
            this.inspectPage(context.connection, pageId, context.signal),
          ]);
          return operationSuccess(toSdkPage(page, site.id));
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
          const collectionId = String(request.payload.collectionId ?? "");
          const { verified } = await this.verifyItem(
            context.connection,
            collectionId,
            String(request.targetId ?? ""),
            {
              ...(typeof expected.isDraft === "boolean"
                ? { isDraft: expected.isDraft }
                : {}),
              ...(isRecord(expected.fieldData)
                ? { fieldData: expected.fieldData }
                : {}),
            },
            context.signal,
          );
          return operationSuccess(
            evidence(context, request.operation, {
              executed: false,
              saved: verified,
              published: expected.isDraft === false && verified,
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
      const collectionId = String(request.payload.collectionId ?? "");
      const fieldData = isRecord(request.payload.fieldData)
        ? request.payload.fieldData
        : {};
      switch (request.operation) {
        case "webflow.draft.create": {
          const created = await this.createDraftItem(
            context.connection,
            collectionId,
            fieldData,
            context.signal,
          );
          const { verified } = await this.verifyItem(
            context.connection,
            collectionId,
            created.id,
            { isDraft: true, fieldData },
            context.signal,
          );
          return operationSuccess(
            evidence(context, request.operation, {
              executed: true,
              saved: verified,
              published: false,
              verification: verified ? "passed" : "failed",
              details: {
                collectionId,
                itemId: created.id,
                isDraft: created.isDraft,
              },
            }),
          );
        }
        case "webflow.draft.update": {
          const itemId = String(request.targetId ?? "");
          const updated = await this.updateDraftItem(
            context.connection,
            collectionId,
            itemId,
            fieldData,
            context.signal,
          );
          const { verified } = await this.verifyItem(
            context.connection,
            collectionId,
            itemId,
            { isDraft: true, fieldData },
            context.signal,
          );
          return operationSuccess(
            evidence(context, request.operation, {
              executed: true,
              saved: verified,
              published: false,
              verification: verified ? "passed" : "failed",
              details: {
                collectionId,
                itemId: updated.id,
                isDraft: updated.isDraft,
              },
            }),
          );
        }
        default:
          // Includes publish/delete and any page mutation: publishing
          // only happens through the approval-bound MCP tool, never as
          // a generic SDK operation.
          return unsupportedOperation(request.operation);
      }
    } catch (error) {
      return toOperationError(error);
    }
  }

  // -- Credential resolution (memory only, fail closed) ---------------------

  private clientForContext(context: ConnectionContext): WebflowClient {
    if (context.cms !== this.cms) {
      throw new ConnectionRegistryError(
        "CONNECTION_CONTEXT_MISMATCH",
        "The selected connection does not belong to the Webflow adapter.",
      );
    }
    return this.clientFor(context.connectionId);
  }

  private clientFor(connectionId: ConnectionId): WebflowClient {
    const existing = this.clients.get(connectionId);
    if (existing) return existing;
    const credentials = this.resolveCredentials(connectionId);
    const client = new WebflowClient(credentials, {
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
    });
    this.clients.set(connectionId, client);
    return client;
  }

  private resolveCredentials(connectionId: ConnectionId): WebflowCredentials {
    const byId = this.options.credentialsByConnectionId;
    const configured = byId instanceof Map
      ? byId.get(connectionId)
      : (byId as Readonly<Record<ConnectionId, WebflowCredentials>> | undefined)
        ?.[connectionId];
    if (configured) return validateWebflowCredentials(configured);
    if (this.options.defaultCredentials) {
      if (this.claimedBy !== undefined && this.claimedBy !== connectionId) {
        throw new ConnectionRegistryError(
          "CONNECTION_CONTEXT_MISMATCH",
          "The configured Webflow credentials are already bound to a different connection. " +
            "Refusing to share one Webflow site across connections.",
        );
      }
      this.claimedBy = connectionId;
      return validateWebflowCredentials(this.options.defaultCredentials);
    }
    // Throws the fixed not-configured message; no secret detail exists here.
    return validateWebflowCredentials(undefined);
  }

  private release(connectionId: ConnectionId): void {
    this.clients.delete(connectionId);
    if (this.claimedBy === connectionId) this.claimedBy = undefined;
  }
}

function toSdkPage(page: WebflowPage, siteId: string): Page {
  return {
    id: page.id,
    siteId: page.siteId ?? siteId,
    title: page.title,
    slug: page.slug,
    url: page.publishedPath,
    providerData: {
      providerId: ADAPTER_ID,
      originalPayload: null,
      sourceMetadata: {
        draft: page.draft,
        archived: page.archived,
        collectionId: page.collectionId,
      },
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
    cms: "webflow",
    executed: input.executed,
    saved: input.saved,
    published: input.published,
    verification: input.verification,
    details: input.details ?? {},
  };
}

function toOperationError(error: unknown): OperationResult<never> {
  if (error instanceof WebflowClientError) {
    const code = {
      WEBFLOW_NOT_CONFIGURED: "execution_failure",
      WEBFLOW_AUTH_FAILED: "authentication_failure",
      WEBFLOW_PERMISSION_DENIED: "permission_denied",
      WEBFLOW_NOT_FOUND: "execution_failure",
      WEBFLOW_RATE_LIMITED: "rate_limit",
      WEBFLOW_UNAVAILABLE: "provider_unavailable",
      WEBFLOW_INVALID_RESPONSE: "execution_failure",
      WEBFLOW_VALIDATION_FAILED: "validation_failure",
      WEBFLOW_SITE_AMBIGUOUS: "execution_failure",
      WEBFLOW_SITE_MISMATCH: "execution_failure",
      WEBFLOW_REQUEST_FAILED: "execution_failure",
    } as const;
    return operationError(code[error.code], error.message);
  }
  return operationError("execution_failure", "Webflow operation failed.");
}

function isRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return (
      a.length === b.length && a.every((item, index) => deepEqual(item, b[index]))
    );
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    return (
      aKeys.length === bKeys.length &&
      aKeys.every(
        (key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]),
      )
    );
  }
  return false;
}

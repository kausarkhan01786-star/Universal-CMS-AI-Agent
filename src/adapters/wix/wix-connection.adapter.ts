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
import type { Site } from "../adapter-contract.js";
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
  AdapterOperationRequest,
  AdapterVerification,
  UniversalCmsAdapter,
} from "../sdk.js";
import { ADAPTER_SDK_CONTRACT_VERSION } from "../sdk.js";
import {
  validateWixCredentials,
  WixClient,
  WixClientError,
  wixCredentialsFromEnv,
  WIX_DRAFTS_SUFFIX,
  type WixCollection,
  type WixCredentials,
  type WixDataItem,
  type WixFetch,
  type WixSiteIdentity,
} from "./wix-client.js";

export interface WixConnectionAdapterOptions {
  /**
   * Per-connection credentials (config injection). Held in memory only;
   * never persisted to connection metadata or returned in any output.
   */
  readonly credentialsByConnectionId?:
    | ReadonlyMap<ConnectionId, WixCredentials>
    | Readonly<Record<ConnectionId, WixCredentials>>;
  /**
   * Single-site credentials from the environment. They bind to the first
   * connection that claims them; any other Wix connection fails closed
   * instead of silently sharing the same site/account.
   */
  readonly defaultCredentials?: WixCredentials;
  readonly fetchImpl?: WixFetch;
}

const ADAPTER_ID = "wix-rest";

/**
 * Wix adapter (first version): REST API (www.wixapis.com) with API-key
 * auth, scoped to Wix CMS data collections/items. This is not page or
 * design editing — collections are not pages, so the SDK surface omits
 * inspection (`listPages`) rather than mapping collections onto pages.
 *
 * Draft-first: creation/update write only to the
 * `{collectionId}__drafts` shadow collection (requires the draft-items
 * plugin on the collection) and never publish. Publishing is not
 * implemented in this version and returns `unsupported` as a generic
 * SDK operation.
 */
export class WixConnectionAdapter {
  readonly cms = "wix" as const;
  readonly metadata = {
    cms: "wix" as const,
    adapterId: ADAPTER_ID,
    contractVersion: ADAPTER_SDK_CONTRACT_VERSION,
  };

  private readonly clients = new Map<ConnectionId, WixClient>();
  private claimedBy: ConnectionId | undefined;

  constructor(private readonly options: WixConnectionAdapterOptions = {}) {}

  /** Production wiring: single-site credentials from the environment. */
  static fromEnvironment(
    env: Readonly<Record<string, string | undefined>> = process.env,
  ): WixConnectionAdapter {
    const credentials = wixCredentialsFromEnv(env);
    return new WixConnectionAdapter(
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
      // Site-level auth + site check.
      await client.listCollections();
      if (!client.hasAccountId) {
        // The key reaches the configured site, but without an account ID
        // the account principal itself cannot be verified.
        return { status: "connected", principalVerification: "unavailable" };
      }
      // Account-level identity: exactly the configured site must come back.
      const identity = await client.getSiteIdentity();
      return {
        status: "connected",
        principalVerification: identity.principalVerification,
      };
    } catch (error) {
      if (
        error instanceof WixClientError &&
        (error.code === "WIX_AUTH_FAILED" ||
          error.code === "WIX_PERMISSION_DENIED")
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
    // Local only: API keys are not revoked server-side here.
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
        permissions: ["authenticated Wix API key access"],
      },
      evidence: [],
    });
    return {
      cms: "wix",
      adapterId: ADAPTER_ID,
      contractVersion: ADAPTER_SDK_CONTRACT_VERSION,
      descriptors: [
        // website.pages read = site identity + collection discovery only;
        // Wix pages/design are not read or edited by this adapter.
        descriptor("website.pages", "read", "supported", "read_only", "none"),
        descriptor("website.pages", "create", "unsupported", "none", "required"),
        descriptor("website.pages", "update", "unsupported", "none", "required"),
        descriptor("website.pages", "delete", "unsupported", "none", "required"),
        descriptor("website.content", "read", "supported", "read_only", "none"),
        descriptor("website.content", "create", "supported", "write", "required"),
        descriptor("website.content", "update", "supported", "read_write", "required"),
        descriptor("website.content", "delete", "unsupported", "none", "required"),
      ],
    };
  }

  registeredCapabilities(): readonly RegisteredCapability[] {
    return getCapabilitiesForCms("wix").filter((capability) =>
      Object.values(capability.operations).some(
        (operation) => operation?.status === "IMPLEMENTED_AND_TESTED",
      ),
    );
  }

  // -- Discovery / inspection (typed, used by the MCP tools) ---------------

  async siteIdentity(
    context: ConnectionContext,
    signal?: AbortSignal,
  ): Promise<WixSiteIdentity> {
    return this.clientForContext(context).getSiteIdentity(signal);
  }

  async listCollections(
    context: ConnectionContext,
    signal?: AbortSignal,
  ): Promise<readonly WixCollection[]> {
    return this.clientForContext(context).listCollections(signal);
  }

  async inspectCollection(
    context: ConnectionContext,
    collectionId: string,
    signal?: AbortSignal,
  ): Promise<WixCollection> {
    return this.clientForContext(context).getCollection(collectionId, signal);
  }

  async listItems(
    context: ConnectionContext,
    collectionId: string,
    options: { limit?: number; offset?: number; signal?: AbortSignal } = {},
  ): Promise<readonly WixDataItem[]> {
    return this.clientForContext(context).queryItems(collectionId, options);
  }

  async inspectItem(
    context: ConnectionContext,
    collectionId: string,
    itemId: string,
    signal?: AbortSignal,
  ): Promise<WixDataItem> {
    return this.clientForContext(context).getItem(
      collectionId,
      itemId,
      signal,
    );
  }

  // -- Execution / verification (typed) ------------------------------------

  /**
   * Create a draft item in `{collectionId}__drafts` only. The published
   * collection is never written and nothing is published.
   */
  async createDraftItem(
    context: ConnectionContext,
    collectionId: string,
    data: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<WixDataItem> {
    const created = await this.clientForContext(context).insertDraftItem(
      collectionId,
      data,
      signal,
    );
    assertDraftItem(created, collectionId);
    return created;
  }

  /**
   * Update a draft item in `{collectionId}__drafts` only. Refuses a
   * `__drafts` collection ID (pass the published collection ID) and
   * never touches the published item or publishes.
   */
  async updateDraftItem(
    context: ConnectionContext,
    collectionId: string,
    itemId: string,
    data: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<WixDataItem> {
    const updated = await this.clientForContext(context).updateDraftItem(
      collectionId,
      itemId,
      data,
      signal,
    );
    assertDraftItem(updated, collectionId);
    return updated;
  }

  /**
   * Re-read a draft item from the shadow collection and compare the
   * expected field values (subset match; extra saved fields are fine).
   */
  async verifyDraftItem(
    context: ConnectionContext,
    collectionId: string,
    itemId: string,
    expectedData: Readonly<Record<string, unknown>> = {},
    signal?: AbortSignal,
  ): Promise<{ verified: boolean; actual: WixDataItem }> {
    const shadowId = `${collectionId.trim()}${WIX_DRAFTS_SUFFIX}`;
    const actual = await this.inspectItem(context, shadowId, itemId, signal);
    const verified = Object.entries(expectedData).every(([key, value]) =>
      deepEqual(actual.data[key], value),
    );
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
            id: site.siteId,
            name: site.name ?? site.siteId,
            url: site.url ?? "",
            providerData: {
              providerId: ADAPTER_ID,
              originalPayload: null,
              sourceMetadata: {
                principalVerification: site.principalVerification,
              },
            },
          };
          return operationSuccess([value]);
        } catch (error) {
          return toOperationError(error);
        }
      },
    };
    // No inspection piece: Wix CMS collections are not pages, and mapping
    // them onto listPages would be a false capability claim.
    const execution: AdapterExecution = {
      execute: async (context, request) => this.executeOperation(context, request),
    };
    const verification: AdapterVerification = {
      verify: async (context, request, expected) => {
        try {
          const collectionId = collectionIdFromPayload(request.payload);
          const itemId = String(request.targetId ?? "");
          const expectedData = asDataRecord(expected.data) ?? {};
          const { verified } = await this.verifyDraftItem(
            context.connection,
            collectionId,
            itemId,
            expectedData,
            context.signal,
          );
          return operationSuccess(
            evidence(context, request.operation, {
              executed: false,
              saved: verified,
              published: false,
              verification: verified ? "passed" : "failed",
              details: {
                collectionId,
                draftCollectionId: `${collectionId}${WIX_DRAFTS_SUFFIX}`,
                itemId,
              },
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
      execution,
      verification,
    };
  }

  private async executeOperation(
    context: AdapterExecutionContext,
    request: AdapterOperationRequest,
  ): Promise<OperationResult<AdapterExecutionEvidence>> {
    try {
      switch (request.operation) {
        case "wix.draft.create": {
          const collectionId = collectionIdFromPayload(request.payload);
          const data = asDataRecord(request.payload.data) ?? {};
          const created = await this.createDraftItem(
            context.connection,
            collectionId,
            data,
            context.signal,
          );
          const { verified } = await this.verifyDraftItem(
            context.connection,
            collectionId,
            created.id,
            data,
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
                draftCollectionId: created.dataCollectionId,
                itemId: created.id,
              },
            }),
          );
        }
        case "wix.draft.update": {
          const collectionId = collectionIdFromPayload(request.payload);
          const data = asDataRecord(request.payload.data) ?? {};
          const itemId = String(request.targetId ?? "");
          const updated = await this.updateDraftItem(
            context.connection,
            collectionId,
            itemId,
            data,
            context.signal,
          );
          const { verified } = await this.verifyDraftItem(
            context.connection,
            collectionId,
            updated.id,
            data,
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
                draftCollectionId: updated.dataCollectionId,
                itemId: updated.id,
              },
            }),
          );
        }
        default:
          // Includes publish/delete: publishing a Wix draft is not
          // implemented in this version, never fake success.
          return unsupportedOperation(request.operation);
      }
    } catch (error) {
      return toOperationError(error);
    }
  }

  // -- Credential resolution (memory only, fail closed) ---------------------

  private clientForContext(context: ConnectionContext): WixClient {
    if (context.cms !== this.cms) {
      throw new ConnectionRegistryError(
        "CONNECTION_CONTEXT_MISMATCH",
        "The selected connection does not belong to the Wix adapter.",
      );
    }
    return this.clientFor(context.connectionId);
  }

  private clientFor(connectionId: ConnectionId): WixClient {
    const existing = this.clients.get(connectionId);
    if (existing) return existing;
    const credentials = this.resolveCredentials(connectionId);
    const client = new WixClient(credentials, {
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
    });
    this.clients.set(connectionId, client);
    return client;
  }

  private resolveCredentials(connectionId: ConnectionId): WixCredentials {
    const byId = this.options.credentialsByConnectionId;
    const configured = byId instanceof Map
      ? byId.get(connectionId)
      : (byId as Readonly<Record<ConnectionId, WixCredentials>> | undefined)
        ?.[connectionId];
    if (configured) return validateWixCredentials(configured);
    if (this.options.defaultCredentials) {
      if (this.claimedBy !== undefined && this.claimedBy !== connectionId) {
        throw new ConnectionRegistryError(
          "CONNECTION_CONTEXT_MISMATCH",
          "The configured Wix credentials are already bound to a different connection. " +
            "Refusing to share one Wix site across connections.",
        );
      }
      this.claimedBy = connectionId;
      return validateWixCredentials(this.options.defaultCredentials);
    }
    // Throws the fixed not-configured message; no secret detail exists here.
    return validateWixCredentials(undefined);
  }

  private release(connectionId: ConnectionId): void {
    this.clients.delete(connectionId);
    if (this.claimedBy === connectionId) this.claimedBy = undefined;
  }
}

function assertDraftItem(item: WixDataItem, collectionId: string): void {
  const shadowId = `${collectionId.trim()}${WIX_DRAFTS_SUFFIX}`;
  if (item.dataCollectionId !== shadowId) {
    throw new WixClientError(
      "WIX_REQUEST_FAILED",
      "Wix did not save the item in the drafts shadow collection; refusing to treat it as a draft write.",
    );
  }
}

function collectionIdFromPayload(
  payload: Readonly<Record<string, unknown>>,
): string {
  return typeof payload.collectionId === "string" ? payload.collectionId : "";
}

function asDataRecord(
  value: unknown,
): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  const recordA = asDataRecord(a);
  const recordB = asDataRecord(b);
  if (recordA && recordB) {
    const keysA = Object.keys(recordA);
    return (
      keysA.length === Object.keys(recordB).length &&
      keysA.every((key) => key in recordB && deepEqual(recordA[key], recordB[key]))
    );
  }
  return false;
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
    cms: "wix",
    executed: input.executed,
    saved: input.saved,
    published: input.published,
    verification: input.verification,
    details: input.details ?? {},
  };
}

function toOperationError(error: unknown): OperationResult<never> {
  if (error instanceof WixClientError) {
    const code = {
      WIX_NOT_CONFIGURED: "execution_failure",
      WIX_AUTH_FAILED: "authentication_failure",
      WIX_PERMISSION_DENIED: "permission_denied",
      WIX_NOT_FOUND: "execution_failure",
      WIX_RATE_LIMITED: "rate_limit",
      WIX_UNAVAILABLE: "provider_unavailable",
      WIX_INVALID_RESPONSE: "execution_failure",
      WIX_IDENTITY_MISMATCH: "execution_failure",
      WIX_REQUEST_FAILED: "execution_failure",
    } as const;
    return operationError(code[error.code], error.message);
  }
  return operationError("execution_failure", "Wix operation failed.");
}

import { getCapabilitiesForCms } from "../../capabilities/capability-registry.js";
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
  shopifyCredentialsFromEnv,
  ShopifyClient,
  ShopifyClientError,
  validateShopifyCredentials,
  type ShopifyCollection,
  type ShopifyCredentials,
  type ShopifyDraftPageInput,
  type ShopifyDraftProductInput,
  type ShopifyFetch,
  type ShopifyList,
  type ShopifyMenu,
  type ShopifyPage,
  type ShopifyProduct,
  type ShopifyShop,
} from "./shopify-client.js";

export interface ShopifyConnectionAdapterOptions {
  /**
   * Per-connection credentials (config injection). Held in memory only;
   * never persisted to connection metadata or returned in any output.
   */
  readonly credentialsByConnectionId?:
    | ReadonlyMap<ConnectionId, ShopifyCredentials>
    | Readonly<Record<ConnectionId, ShopifyCredentials>>;
  /**
   * Single-store credentials from the environment. They bind to the
   * first connection that claims them; any other Shopify connection
   * fails closed instead of silently sharing the same store/token.
   */
  readonly defaultCredentials?: ShopifyCredentials;
  readonly fetchImpl?: ShopifyFetch;
}

const ADAPTER_ID = "shopify-admin-graphql";

/**
 * Shopify adapter (first version): GraphQL Admin API with an Admin API
 * access token. Products and pages are draft-first: create/update only
 * ever produce DRAFT products / unpublished pages, and publishing is a
 * separate operation the tool layer runs only under its own
 * connection-bound content.publish approval. Price, inventory, checkout,
 * theme-file, order, and delete operations are explicitly unsupported
 * in this version and are never faked.
 *
 * An Admin API token has no user principal, so validation proves the
 * token reaches exactly the configured store (myshopifyDomain match)
 * and reports principalVerification "unavailable".
 */
export class ShopifyConnectionAdapter {
  readonly cms = "shopify" as const;
  readonly metadata = {
    cms: "shopify" as const,
    adapterId: ADAPTER_ID,
    contractVersion: ADAPTER_SDK_CONTRACT_VERSION,
  };

  private readonly clients = new Map<ConnectionId, ShopifyClient>();
  private claimedBy: ConnectionId | undefined;

  constructor(private readonly options: ShopifyConnectionAdapterOptions = {}) {}

  /** Production wiring: single-store credentials from the environment. */
  static fromEnvironment(
    env: Readonly<Record<string, string | undefined>> = process.env,
  ): ShopifyConnectionAdapter {
    const credentials = shopifyCredentialsFromEnv(env);
    return new ShopifyConnectionAdapter(
      credentials ? { defaultCredentials: credentials } : {},
    );
  }

  // -- Connection lifecycle (CmsConnectionAdapter) -------------------------

  async startLogin(connectionId: ConnectionId): Promise<void> {
    // No browser and no credential prompt: configuration must already be
    // present, otherwise fail closed. Network auth is checked in
    // validate().
    this.clientFor(connectionId);
  }

  async validate(connectionId: ConnectionId): Promise<ConnectionValidation> {
    const client = this.clientFor(connectionId);
    try {
      // Store identity is verified inside getShop (domain must match).
      await client.getShop();
      return { status: "connected", principalVerification: "unavailable" };
    } catch (error) {
      if (
        error instanceof ShopifyClientError &&
        (error.code === "SHOPIFY_AUTH_FAILED" ||
          error.code === "SHOPIFY_PERMISSION_DENIED")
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
    // Local only: the Admin API token is not revoked server-side here.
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
      permissions: readonly string[],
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
        permissions: [...permissions],
      },
      evidence: [],
    });
    const productScopes = ["read_products", "write_products"];
    const contentScopes = ["read_content", "write_content"];
    return {
      cms: "shopify",
      adapterId: ADAPTER_ID,
      contractVersion: ADAPTER_SDK_CONTRACT_VERSION,
      descriptors: [
        // Commerce catalog: draft products only, never price/inventory.
        descriptor("commerce.management", "read", "supported", "read_only", "none", ["read_products"]),
        descriptor("commerce.management", "create", "supported", "write", "required", productScopes),
        descriptor("commerce.management", "update", "supported", "read_write", "required", productScopes),
        descriptor("commerce.management", "delete", "unsupported", "none", "required", productScopes),
        // Online-store pages: unpublished drafts only.
        descriptor("website.pages", "read", "supported", "read_only", "none", ["read_content"]),
        descriptor("website.pages", "create", "supported", "write", "required", contentScopes),
        descriptor("website.pages", "update", "supported", "read_write", "required", contentScopes),
        descriptor("website.pages", "delete", "unsupported", "none", "required", contentScopes),
        descriptor("website.content", "read", "supported", "read_only", "none", ["read_content"]),
        descriptor("website.content", "create", "unsupported", "none", "required", contentScopes),
        descriptor("website.content", "update", "unsupported", "none", "required", contentScopes),
        descriptor("website.content", "delete", "unsupported", "none", "required", contentScopes),
      ],
    };
  }

  registeredCapabilities(): readonly RegisteredCapability[] {
    return getCapabilitiesForCms("shopify").filter((capability) =>
      Object.values(capability.operations).some(
        (operation) => operation?.status === "IMPLEMENTED_AND_TESTED",
      ),
    );
  }

  // -- Discovery / inspection (typed, used by the MCP tools) ---------------

  async storeIdentity(
    context: ConnectionContext,
    signal?: AbortSignal,
  ): Promise<ShopifyShop> {
    return this.clientForContext(context).getShop(signal);
  }

  async listProducts(
    context: ConnectionContext,
    options: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<ShopifyList<ShopifyProduct>> {
    return this.clientForContext(context).listProducts(options);
  }

  async inspectProduct(
    context: ConnectionContext,
    productId: string,
    signal?: AbortSignal,
  ): Promise<ShopifyProduct> {
    return this.clientForContext(context).getProduct(productId, signal);
  }

  async listCollections(
    context: ConnectionContext,
    options: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<ShopifyList<ShopifyCollection>> {
    return this.clientForContext(context).listCollections(options);
  }

  async inspectCollection(
    context: ConnectionContext,
    collectionId: string,
    signal?: AbortSignal,
  ): Promise<ShopifyCollection> {
    return this.clientForContext(context).getCollection(collectionId, signal);
  }

  async listPages(
    context: ConnectionContext,
    options: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<ShopifyList<ShopifyPage>> {
    return this.clientForContext(context).listPages(options);
  }

  async inspectPage(
    context: ConnectionContext,
    pageId: string,
    signal?: AbortSignal,
  ): Promise<ShopifyPage> {
    return this.clientForContext(context).getPage(pageId, signal);
  }

  async listMenus(
    context: ConnectionContext,
    options: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<ShopifyList<ShopifyMenu>> {
    return this.clientForContext(context).listMenus(options);
  }

  // -- Execution / verification (typed) ------------------------------------

  /** Draft-only creation: refuses a non-DRAFT result. */
  async createDraftProduct(
    context: ConnectionContext,
    input: ShopifyDraftProductInput,
    signal?: AbortSignal,
  ): Promise<ShopifyProduct> {
    const created = await this.clientForContext(context).createDraftProduct(
      input,
      signal,
    );
    if (created.status !== "DRAFT") {
      throw new ShopifyClientError(
        "SHOPIFY_REQUEST_FAILED",
        "Shopify did not save the new product as a draft; " +
          "refusing to treat it as a draft creation.",
      );
    }
    return created;
  }

  /**
   * Draft-only update. The current product is re-read first and the
   * update is refused unless it is still DRAFT; an ACTIVE or ARCHIVED
   * product is never silently changed. Price/inventory/variant fields
   * do not exist in this input type.
   */
  async updateDraftProduct(
    context: ConnectionContext,
    productId: string,
    input: Partial<ShopifyDraftProductInput>,
    signal?: AbortSignal,
  ): Promise<ShopifyProduct> {
    const client = this.clientForContext(context);
    const current = await client.getProduct(productId, signal);
    if (current.status !== "DRAFT") {
      throw new ShopifyClientError(
        "SHOPIFY_REQUEST_FAILED",
        "Only DRAFT Shopify products can be updated by this operation; " +
          "the target is not a draft. No change was made.",
      );
    }
    const updated = await client.updateDraftProduct(productId, input, signal);
    if (updated.status !== "DRAFT") {
      throw new ShopifyClientError(
        "SHOPIFY_REQUEST_FAILED",
        "Shopify did not keep the updated product as a draft; " +
          "refusing to treat it as a draft update.",
      );
    }
    return updated;
  }

  /** Unpublished-only page creation: refuses a published result. */
  async createDraftPage(
    context: ConnectionContext,
    input: ShopifyDraftPageInput,
    signal?: AbortSignal,
  ): Promise<ShopifyPage> {
    const created = await this.clientForContext(context).createDraftPage(
      input,
      signal,
    );
    if (created.isPublished) {
      throw new ShopifyClientError(
        "SHOPIFY_REQUEST_FAILED",
        "Shopify did not save the new page as unpublished; " +
          "refusing to treat it as a draft creation.",
      );
    }
    return created;
  }

  /** Unpublished-only page update; published pages are refused. */
  async updateDraftPage(
    context: ConnectionContext,
    pageId: string,
    input: Partial<ShopifyDraftPageInput>,
    signal?: AbortSignal,
  ): Promise<ShopifyPage> {
    const client = this.clientForContext(context);
    const current = await client.getPage(pageId, signal);
    if (current.isPublished) {
      throw new ShopifyClientError(
        "SHOPIFY_REQUEST_FAILED",
        "Only unpublished Shopify pages can be updated by this operation; " +
          "the target is already published. No change was made.",
      );
    }
    const updated = await client.updateDraftPage(pageId, input, signal);
    if (updated.isPublished) {
      throw new ShopifyClientError(
        "SHOPIFY_REQUEST_FAILED",
        "Shopify did not keep the updated page unpublished; " +
          "refusing to treat it as a draft update.",
      );
    }
    return updated;
  }

  /**
   * Publish transition for exactly one product or page. The tool layer
   * must run this only inside a connection-bound approval with the
   * content.publish scope; archived products and already-published
   * targets are refused, and the result is verified by re-read.
   */
  async publishContent(
    context: ConnectionContext,
    kind: "product" | "page",
    id: string,
    signal?: AbortSignal,
  ): Promise<ShopifyProduct | ShopifyPage> {
    const client = this.clientForContext(context);
    if (kind === "product") {
      const current = await client.getProduct(id, signal);
      if (current.status === "ARCHIVED") {
        throw new ShopifyClientError(
          "SHOPIFY_REQUEST_FAILED",
          "Archived Shopify products cannot be published. No change was made.",
        );
      }
      if (current.status === "ACTIVE") {
        throw new ShopifyClientError(
          "SHOPIFY_REQUEST_FAILED",
          "The Shopify product is already active/published. No change was made.",
        );
      }
      await client.publishProduct(id, signal);
      const { verified, actual } = await this.verifyProduct(
        context,
        id,
        { status: "ACTIVE" },
        signal,
      );
      if (!verified) {
        throw new ShopifyClientError(
          "SHOPIFY_REQUEST_FAILED",
          "Shopify product publish could not be verified by re-reading it.",
        );
      }
      return actual;
    }
    const current = await client.getPage(id, signal);
    if (current.isPublished) {
      throw new ShopifyClientError(
        "SHOPIFY_REQUEST_FAILED",
        "The Shopify page is already published. No change was made.",
      );
    }
    await client.publishPage(id, signal);
    const { verified, actual } = await this.verifyPage(
      context,
      id,
      { isPublished: true },
      signal,
    );
    if (!verified) {
      throw new ShopifyClientError(
        "SHOPIFY_REQUEST_FAILED",
        "Shopify page publish could not be verified by re-reading it.",
      );
    }
    return actual;
  }

  async verifyProduct(
    context: ConnectionContext,
    productId: string,
    expected: {
      status?: ShopifyProduct["status"];
      title?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ verified: boolean; actual: ShopifyProduct }> {
    const actual = await this.inspectProduct(context, productId, signal);
    const verified =
      (expected.status === undefined || actual.status === expected.status) &&
      (expected.title === undefined || actual.title === expected.title);
    return { verified, actual };
  }

  async verifyPage(
    context: ConnectionContext,
    pageId: string,
    expected: { isPublished?: boolean; title?: string },
    signal?: AbortSignal,
  ): Promise<{ verified: boolean; actual: ShopifyPage }> {
    const actual = await this.inspectPage(context, pageId, signal);
    const verified =
      (expected.isPublished === undefined ||
        actual.isPublished === expected.isPublished) &&
      (expected.title === undefined || actual.title === expected.title);
    return { verified, actual };
  }

  // -- SDK composition ------------------------------------------------------

  asUniversalAdapter(): UniversalCmsAdapter {
    const discovery: AdapterDiscovery = {
      listWebsites: async (context) => {
        try {
          const shop = await this.storeIdentity(
            context.connection,
            context.signal,
          );
          const value: Site = {
            id: shop.id,
            name: shop.name,
            url: shop.primaryDomainUrl ?? `https://${shop.myshopifyDomain}`,
            providerData: {
              providerId: ADAPTER_ID,
              originalPayload: null,
              sourceMetadata: {
                myshopifyDomain: shop.myshopifyDomain,
                currencyCode: shop.currencyCode,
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
          const [shop, pages] = await Promise.all([
            this.storeIdentity(context.connection, context.signal),
            this.listPages(context.connection, { signal: context.signal }),
          ]);
          return operationSuccess(
            pages.items.map((page) => toSdkPage(page, shop.id)),
          );
        } catch (error) {
          return toOperationError(error);
        }
      },
      inspectPage: async (context, pageId) => {
        try {
          const [shop, page] = await Promise.all([
            this.storeIdentity(context.connection, context.signal),
            this.inspectPage(context.connection, pageId, context.signal),
          ]);
          return operationSuccess(toSdkPage(page, shop.id));
        } catch (error) {
          return toOperationError(error);
        }
      },
    };
    const execution: AdapterExecution = {
      execute: async (context, request) =>
        this.executeOperation(context, request),
    };
    const verification: AdapterVerification = {
      verify: async (context, request, expected) => {
        try {
          const targetId = String(request.targetId ?? "");
          const isPage = targetId.includes("/Page/");
          const verified = isPage
            ? (
                await this.verifyPage(
                  context.connection,
                  targetId,
                  {
                    ...(typeof expected.isPublished === "boolean"
                      ? { isPublished: expected.isPublished }
                      : {}),
                    ...(typeof expected.title === "string"
                      ? { title: expected.title }
                      : {}),
                  },
                  context.signal,
                )
              ).verified
            : (
                await this.verifyProduct(
                  context.connection,
                  targetId,
                  {
                    ...(expected.status === "DRAFT" ||
                    expected.status === "ACTIVE" ||
                    expected.status === "ARCHIVED"
                      ? { status: expected.status }
                      : {}),
                    ...(typeof expected.title === "string"
                      ? { title: expected.title }
                      : {}),
                  },
                  context.signal,
                )
              ).verified;
          return operationSuccess(
            evidence(context, request.operation, {
              executed: false,
              saved: verified,
              published:
                verified &&
                (expected.isPublished === true || expected.status === "ACTIVE"),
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
      switch (request.operation) {
        case "shopify.product.draft.create": {
          const input = draftProductInput(request.payload);
          const created = await this.createDraftProduct(
            context.connection,
            input,
            context.signal,
          );
          const { verified } = await this.verifyProduct(
            context.connection,
            created.id,
            { status: "DRAFT", title: input.title },
            context.signal,
          );
          return operationSuccess(
            evidence(context, request.operation, {
              executed: true,
              saved: verified,
              published: false,
              verification: verified ? "passed" : "failed",
              details: { productId: created.id, status: created.status },
            }),
          );
        }
        case "shopify.product.draft.update": {
          const productId = String(request.targetId ?? "");
          const input = draftProductInput(request.payload, true);
          const updated = await this.updateDraftProduct(
            context.connection,
            productId,
            input,
            context.signal,
          );
          const { verified } = await this.verifyProduct(
            context.connection,
            productId,
            { status: "DRAFT" },
            context.signal,
          );
          return operationSuccess(
            evidence(context, request.operation, {
              executed: true,
              saved: verified,
              published: false,
              verification: verified ? "passed" : "failed",
              details: { productId: updated.id, status: updated.status },
            }),
          );
        }
        case "shopify.page.draft.create": {
          const input = draftPageInput(request.payload);
          const created = await this.createDraftPage(
            context.connection,
            input,
            context.signal,
          );
          const { verified } = await this.verifyPage(
            context.connection,
            created.id,
            { isPublished: false, title: input.title },
            context.signal,
          );
          return operationSuccess(
            evidence(context, request.operation, {
              executed: true,
              saved: verified,
              published: false,
              verification: verified ? "passed" : "failed",
              details: { pageId: created.id, isPublished: created.isPublished },
            }),
          );
        }
        case "shopify.page.draft.update": {
          const pageId = String(request.targetId ?? "");
          const input = draftPageInput(request.payload, true);
          const updated = await this.updateDraftPage(
            context.connection,
            pageId,
            input,
            context.signal,
          );
          const { verified } = await this.verifyPage(
            context.connection,
            pageId,
            { isPublished: false },
            context.signal,
          );
          return operationSuccess(
            evidence(context, request.operation, {
              executed: true,
              saved: verified,
              published: false,
              verification: verified ? "passed" : "failed",
              details: { pageId: updated.id, isPublished: updated.isPublished },
            }),
          );
        }
        default:
          // Includes publish, delete, price, inventory, checkout, and
          // theme operations: publishing only happens through the
          // approval-bound MCP tool, and the rest are unsupported in
          // this version — never faked.
          return unsupportedOperation(request.operation);
      }
    } catch (error) {
      return toOperationError(error);
    }
  }

  // -- Credential resolution (memory only, fail closed) ---------------------

  private clientForContext(context: ConnectionContext): ShopifyClient {
    if (context.cms !== this.cms) {
      throw new ConnectionRegistryError(
        "CONNECTION_CONTEXT_MISMATCH",
        "The selected connection does not belong to the Shopify adapter.",
      );
    }
    return this.clientFor(context.connectionId);
  }

  private clientFor(connectionId: ConnectionId): ShopifyClient {
    const existing = this.clients.get(connectionId);
    if (existing) return existing;
    const credentials = this.resolveCredentials(connectionId);
    const client = new ShopifyClient(credentials, {
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
    });
    this.clients.set(connectionId, client);
    return client;
  }

  private resolveCredentials(connectionId: ConnectionId): ShopifyCredentials {
    const byId = this.options.credentialsByConnectionId;
    const configured =
      byId instanceof Map
        ? byId.get(connectionId)
        : (byId as
            | Readonly<Record<ConnectionId, ShopifyCredentials>>
            | undefined)?.[connectionId];
    if (configured) return validateShopifyCredentials(configured);
    if (this.options.defaultCredentials) {
      if (this.claimedBy !== undefined && this.claimedBy !== connectionId) {
        throw new ConnectionRegistryError(
          "CONNECTION_CONTEXT_MISMATCH",
          "The configured Shopify credentials are already bound to a different connection. " +
            "Refusing to share one Shopify store across connections.",
        );
      }
      this.claimedBy = connectionId;
      return validateShopifyCredentials(this.options.defaultCredentials);
    }
    // Throws the fixed not-configured message; no secret detail exists here.
    return validateShopifyCredentials(undefined);
  }

  private release(connectionId: ConnectionId): void {
    this.clients.delete(connectionId);
    if (this.claimedBy === connectionId) this.claimedBy = undefined;
  }
}

function draftProductInput(
  payload: Readonly<Record<string, unknown>>,
  partial = false,
): ShopifyDraftProductInput {
  const title = typeof payload.title === "string" ? payload.title : "";
  if (!partial && title.trim().length === 0) {
    throw new ShopifyClientError(
      "SHOPIFY_VALIDATION_FAILED",
      "A non-empty Shopify product title is required.",
    );
  }
  return {
    title,
    ...(typeof payload.descriptionHtml === "string"
      ? { descriptionHtml: payload.descriptionHtml }
      : {}),
    ...(typeof payload.vendor === "string" ? { vendor: payload.vendor } : {}),
    ...(typeof payload.productType === "string"
      ? { productType: payload.productType }
      : {}),
    ...(Array.isArray(payload.tags)
      ? {
          tags: payload.tags.filter(
            (tag): tag is string => typeof tag === "string",
          ),
        }
      : {}),
  };
}

function draftPageInput(
  payload: Readonly<Record<string, unknown>>,
  partial = false,
): ShopifyDraftPageInput {
  const title = typeof payload.title === "string" ? payload.title : "";
  if (!partial && title.trim().length === 0) {
    throw new ShopifyClientError(
      "SHOPIFY_VALIDATION_FAILED",
      "A non-empty Shopify page title is required.",
    );
  }
  return {
    title,
    ...(typeof payload.body === "string" ? { body: payload.body } : {}),
  };
}

function toSdkPage(page: ShopifyPage, siteId: string): Page {
  return {
    id: page.id,
    siteId,
    title: page.title,
    slug: page.handle,
    url: page.handle ? `/pages/${page.handle}` : null,
    providerData: {
      providerId: ADAPTER_ID,
      originalPayload: null,
      sourceMetadata: {
        isPublished: page.isPublished,
        publishedAt: page.publishedAt,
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
    cms: "shopify",
    executed: input.executed,
    saved: input.saved,
    published: input.published,
    verification: input.verification,
    details: input.details ?? {},
  };
}

function toOperationError(error: unknown): OperationResult<never> {
  if (error instanceof ShopifyClientError) {
    const code = {
      SHOPIFY_NOT_CONFIGURED: "execution_failure",
      SHOPIFY_AUTH_FAILED: "authentication_failure",
      SHOPIFY_PERMISSION_DENIED: "permission_denied",
      SHOPIFY_NOT_FOUND: "execution_failure",
      SHOPIFY_RATE_LIMITED: "rate_limit",
      SHOPIFY_UNAVAILABLE: "provider_unavailable",
      SHOPIFY_INVALID_RESPONSE: "execution_failure",
      SHOPIFY_VALIDATION_FAILED: "validation_failure",
      SHOPIFY_STORE_MISMATCH: "execution_failure",
      SHOPIFY_REQUEST_FAILED: "execution_failure",
    } as const;
    return operationError(code[error.code], error.message);
  }
  if (error instanceof ConnectionRegistryError) {
    return operationError("execution_failure", error.message);
  }
  return operationError("execution_failure", "Shopify operation failed.");
}

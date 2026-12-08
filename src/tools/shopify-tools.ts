import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ShopifyConnectionAdapter } from "../adapters/shopify/shopify-connection.adapter.js";
import {
  runWithConnectionBinding,
  type MutationApprovalGuard,
  type MutationPermissionScope,
} from "../approval/mutation-approval.js";
import {
  ConnectionRegistry,
  ConnectionSelection,
} from "../connections/connection-registry.js";
import {
  ConnectionRegistryError,
  type ConnectionContext,
} from "../connections/connection-types.js";
import { optionalConnectionIdField } from "./connection-bound.js";
import { outputSchema, runTool } from "./tool-helpers.js";

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const mutationAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const publishAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const idField = (description: string) =>
  z.string().trim().min(1).describe(description);

const limitField = z.number().int().min(1).max(250).optional();

/**
 * Shopify MCP tools (first version). Every tool resolves one immutable
 * connection context (explicit connection_id > session selection >
 * unique connected, else fail closed), refuses non-Shopify contexts,
 * asserts the epoch is still current before/after, and scopes results
 * with connectionId + cms. Mutations are draft-only and run under
 * connection-bound human approval; publishing needs its own separate
 * content.publish approval. Price, inventory, checkout, theme, order,
 * and delete operations are not offered and are never faked.
 */
export function registerShopifyTools(
  server: McpServer,
  registry: ConnectionRegistry,
  selection: ConnectionSelection,
  adapter: ShopifyConnectionAdapter,
  approval: MutationApprovalGuard,
): void {
  const resolveContext = async (
    connectionId: string | undefined,
  ): Promise<ConnectionContext> => {
    const context = await selection.capture(connectionId);
    if (context.cms !== "shopify") {
      throw new ConnectionRegistryError(
        "CONNECTION_CONTEXT_MISMATCH",
        "The selected connection is not a Shopify connection. " +
          "Select a Shopify connection or pass its connection_id explicitly.",
      );
    }
    await registry.assertContextCurrent(context);
    return context;
  };

  const scoped = async <T>(
    connectionId: string | undefined,
    operation: (context: ConnectionContext) => Promise<T>,
  ): Promise<unknown> => {
    const context = await resolveContext(connectionId);
    const result = await runWithConnectionBinding(
      {
        connectionId: context.connectionId,
        cms: context.cms,
        epoch: context.epoch,
      },
      () => operation(context),
    );
    await registry.assertContextCurrent(context);
    return { connectionId: context.connectionId, cms: context.cms, result };
  };

  const approvedMutation = async (input: {
    connectionId: string | undefined;
    action: string;
    targetResource: string;
    pageId?: string;
    payload: Readonly<Record<string, unknown>>;
    permissionScopes: readonly MutationPermissionScope[];
    execute: (
      context: ConnectionContext,
      storeId: string,
    ) => Promise<unknown>;
  }): Promise<unknown> => {
    const context = await resolveContext(input.connectionId);
    const binding = {
      connectionId: context.connectionId,
      cms: context.cms,
      epoch: context.epoch,
    };
    return runWithConnectionBinding(binding, async () => {
      const shop = await adapter.storeIdentity(context);
      const authorization = await approval.requestApproval({
        connection: binding,
        provider: "shopify",
        websiteId: shop.id,
        ...(input.pageId ? { pageId: input.pageId } : {}),
        action: input.action,
        targetResource: input.targetResource,
        payload: input.payload,
        permissionScopes: input.permissionScopes,
      });
      try {
        const result = await approval.runAuthorized(
          authorization.proposal,
          authorization.receipt,
          async () => {
            await registry.assertContextCurrent(context);
            approval.assertAuthorized({
              connection: binding,
              scope: input.permissionScopes[0]!,
              provider: "shopify",
              websiteId: shop.id,
              targetResource: input.targetResource,
              ...(input.pageId ? { pageId: input.pageId } : {}),
              action: input.action,
            });
            return input.execute(context, shop.id);
          },
        );
        await registry.assertContextCurrent(context);
        return {
          connectionId: context.connectionId,
          cms: context.cms,
          result,
        };
      } finally {
        approval.revoke(authorization.receipt);
      }
    });
  };

  server.registerTool(
    "shopify_store_identity",
    {
      description:
        "Shopify store identity (shop ID, name, myshopify domain, currency, plan) for the selected Shopify connection. Read-only; the access token is never returned.",
      inputSchema: z.object({ ...optionalConnectionIdField }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id }) =>
      runTool("shopify_store_identity", () =>
        scoped(connection_id, async (context) => {
          const shop = await adapter.storeIdentity(context);
          return {
            storeId: shop.id,
            storeName: shop.name,
            myshopifyDomain: shop.myshopifyDomain,
            primaryDomainUrl: shop.primaryDomainUrl,
            currencyCode: shop.currencyCode,
            planName: shop.planName,
          };
        }),
      ),
  );

  server.registerTool(
    "shopify_list_products",
    {
      description:
        "List Shopify products (title, handle, status, vendor, type, tags) on the selected Shopify connection. Read-only; prices and inventory are not read or changed by this adapter.",
      inputSchema: z.object({ ...optionalConnectionIdField, limit: limitField }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id, limit }) =>
      runTool("shopify_list_products", () =>
        scoped(connection_id, async (context) => {
          const list = await adapter.listProducts(context, { ...(limit !== undefined ? { limit } : {}) });
          return {
            products: list.items,
            hasNextPage: list.hasNextPage,
            endCursor: list.endCursor,
          };
        }),
      ),
  );

  server.registerTool(
    "shopify_inspect_product",
    {
      description:
        "Inspect one Shopify product by its gid://shopify/Product/... ID on the selected Shopify connection. Read-only.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        product_id: idField("Shopify product ID from shopify_list_products."),
      }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id, product_id }) =>
      runTool("shopify_inspect_product", () =>
        scoped(connection_id, (context) =>
          adapter.inspectProduct(context, product_id),
        ),
      ),
  );

  server.registerTool(
    "shopify_list_collections",
    {
      description:
        "List Shopify collections on the selected Shopify connection. Read-only.",
      inputSchema: z.object({ ...optionalConnectionIdField, limit: limitField }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id, limit }) =>
      runTool("shopify_list_collections", () =>
        scoped(connection_id, async (context) => {
          const list = await adapter.listCollections(context, { ...(limit !== undefined ? { limit } : {}) });
          return {
            collections: list.items,
            hasNextPage: list.hasNextPage,
            endCursor: list.endCursor,
          };
        }),
      ),
  );

  server.registerTool(
    "shopify_inspect_collection",
    {
      description:
        "Inspect one Shopify collection by its gid://shopify/Collection/... ID on the selected Shopify connection. Read-only.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        collection_id: idField(
          "Shopify collection ID from shopify_list_collections.",
        ),
      }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id, collection_id }) =>
      runTool("shopify_inspect_collection", () =>
        scoped(connection_id, (context) =>
          adapter.inspectCollection(context, collection_id),
        ),
      ),
  );

  server.registerTool(
    "shopify_list_pages",
    {
      description:
        "List Shopify online-store pages (title, handle, published state) on the selected Shopify connection. Read-only.",
      inputSchema: z.object({ ...optionalConnectionIdField, limit: limitField }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id, limit }) =>
      runTool("shopify_list_pages", () =>
        scoped(connection_id, async (context) => {
          const list = await adapter.listPages(context, { ...(limit !== undefined ? { limit } : {}) });
          return {
            pages: list.items,
            hasNextPage: list.hasNextPage,
            endCursor: list.endCursor,
          };
        }),
      ),
  );

  server.registerTool(
    "shopify_inspect_page",
    {
      description:
        "Inspect one Shopify page by its gid://shopify/Page/... ID on the selected Shopify connection. Read-only.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        page_id: idField("Shopify page ID from shopify_list_pages."),
      }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id, page_id }) =>
      runTool("shopify_inspect_page", () =>
        scoped(connection_id, (context) =>
          adapter.inspectPage(context, page_id),
        ),
      ),
  );

  server.registerTool(
    "shopify_list_menus",
    {
      description:
        "List Shopify navigation menus and their items on the selected Shopify connection. Read-only; menu editing is not supported by this adapter version.",
      inputSchema: z.object({ ...optionalConnectionIdField, limit: limitField }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id, limit }) =>
      runTool("shopify_list_menus", () =>
        scoped(connection_id, async (context) => {
          const list = await adapter.listMenus(context, { ...(limit !== undefined ? { limit } : {}) });
          return {
            menus: list.items,
            hasNextPage: list.hasNextPage,
            endCursor: list.endCursor,
          };
        }),
      ),
  );

  const draftProductFields = {
    title: z.string().trim().min(1).describe("Product title."),
    description_html: z.string().optional().describe("Product description HTML."),
    vendor: z.string().optional(),
    product_type: z.string().optional(),
    tags: z.array(z.string()).optional(),
  };

  server.registerTool(
    "shopify_create_draft_product",
    {
      description:
        "Create a DRAFT Shopify product on the selected Shopify connection. Never publishes/activates and never sets price or inventory. " +
        "Requires connection-bound human approval; the saved draft is re-read and verified.",
      inputSchema: z.object({ ...optionalConnectionIdField, ...draftProductFields }),
      outputSchema,
      annotations: mutationAnnotations,
    },
    async ({ connection_id, title, description_html, vendor, product_type, tags }) =>
      runTool("shopify_create_draft_product", () =>
        approvedMutation({
          connectionId: connection_id,
          action: "shopify.product.draft.create",
          targetResource: "shopify:product:new-draft",
          payload: {
            title,
            ...(description_html !== undefined ? { descriptionHtml: description_html } : {}),
            ...(vendor !== undefined ? { vendor } : {}),
            ...(product_type !== undefined ? { productType: product_type } : {}),
            ...(tags !== undefined ? { tags } : {}),
            status: "DRAFT",
          },
          permissionScopes: ["content.block.create"],
          execute: async (context) => {
            const created = await adapter.createDraftProduct(context, {
              title,
              ...(description_html !== undefined
                ? { descriptionHtml: description_html }
                : {}),
              ...(vendor !== undefined ? { vendor } : {}),
              ...(product_type !== undefined
                ? { productType: product_type }
                : {}),
              ...(tags !== undefined ? { tags } : {}),
            });
            const { verified, actual } = await adapter.verifyProduct(
              context,
              created.id,
              { status: "DRAFT", title },
            );
            return {
              ...actual,
              executed: true,
              saved: verified,
              published: false,
              verification: verified ? "passed" : "failed",
            };
          },
        }),
      ),
  );

  server.registerTool(
    "shopify_update_draft_product",
    {
      description:
        "Update title/description/vendor/type/tags of a DRAFT Shopify product on the selected Shopify connection. " +
        "Refuses ACTIVE/ARCHIVED products, never publishes, and never changes price or inventory. " +
        "Requires connection-bound human approval; re-read and verified after save.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        product_id: idField("Shopify product ID (gid://shopify/Product/...)."),
        title: draftProductFields.title.optional(),
        description_html: draftProductFields.description_html,
        vendor: draftProductFields.vendor,
        product_type: draftProductFields.product_type,
        tags: draftProductFields.tags,
      }),
      outputSchema,
      annotations: mutationAnnotations,
    },
    async ({ connection_id, product_id, title, description_html, vendor, product_type, tags }) =>
      runTool("shopify_update_draft_product", () =>
        approvedMutation({
          connectionId: connection_id,
          action: "shopify.product.draft.update",
          targetResource: `shopify:product:${product_id}`,
          pageId: product_id,
          payload: {
            productId: product_id,
            ...(title !== undefined ? { title } : {}),
            ...(description_html !== undefined ? { descriptionHtml: description_html } : {}),
            ...(vendor !== undefined ? { vendor } : {}),
            ...(product_type !== undefined ? { productType: product_type } : {}),
            ...(tags !== undefined ? { tags } : {}),
            status: "DRAFT",
          },
          permissionScopes: ["content.block.edit"],
          execute: async (context) => {
            await adapter.updateDraftProduct(context, product_id, {
              ...(title !== undefined ? { title } : {}),
              ...(description_html !== undefined
                ? { descriptionHtml: description_html }
                : {}),
              ...(vendor !== undefined ? { vendor } : {}),
              ...(product_type !== undefined
                ? { productType: product_type }
                : {}),
              ...(tags !== undefined ? { tags } : {}),
            });
            const { verified, actual } = await adapter.verifyProduct(
              context,
              product_id,
              { status: "DRAFT", ...(title !== undefined ? { title } : {}) },
            );
            return {
              ...actual,
              executed: true,
              saved: verified,
              published: false,
              verification: verified ? "passed" : "failed",
            };
          },
        }),
      ),
  );

  server.registerTool(
    "shopify_create_draft_page",
    {
      description:
        "Create an UNPUBLISHED Shopify page on the selected Shopify connection. Never publishes. " +
        "Requires connection-bound human approval; the saved page is re-read and verified.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        title: z.string().trim().min(1).describe("Page title."),
        body: z.string().optional().describe("Page body HTML."),
      }),
      outputSchema,
      annotations: mutationAnnotations,
    },
    async ({ connection_id, title, body }) =>
      runTool("shopify_create_draft_page", () =>
        approvedMutation({
          connectionId: connection_id,
          action: "shopify.page.draft.create",
          targetResource: "shopify:page:new-draft",
          payload: {
            title,
            ...(body !== undefined ? { body } : {}),
            isPublished: false,
          },
          permissionScopes: ["page.create"],
          execute: async (context) => {
            const created = await adapter.createDraftPage(context, {
              title,
              ...(body !== undefined ? { body } : {}),
            });
            const { verified, actual } = await adapter.verifyPage(
              context,
              created.id,
              { isPublished: false, title },
            );
            return {
              ...actual,
              executed: true,
              saved: verified,
              published: false,
              verification: verified ? "passed" : "failed",
            };
          },
        }),
      ),
  );

  server.registerTool(
    "shopify_update_draft_page",
    {
      description:
        "Update title/body of an UNPUBLISHED Shopify page on the selected Shopify connection. " +
        "Refuses already-published pages and never publishes. Requires connection-bound human approval; re-read and verified after save.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        page_id: idField("Shopify page ID (gid://shopify/Page/...)."),
        title: z.string().trim().min(1).optional(),
        body: z.string().optional(),
      }),
      outputSchema,
      annotations: mutationAnnotations,
    },
    async ({ connection_id, page_id, title, body }) =>
      runTool("shopify_update_draft_page", () =>
        approvedMutation({
          connectionId: connection_id,
          action: "shopify.page.draft.update",
          targetResource: `shopify:page:${page_id}`,
          pageId: page_id,
          payload: {
            pageId: page_id,
            ...(title !== undefined ? { title } : {}),
            ...(body !== undefined ? { body } : {}),
            isPublished: false,
          },
          permissionScopes: ["page.update"],
          execute: async (context) => {
            await adapter.updateDraftPage(context, page_id, {
              ...(title !== undefined ? { title } : {}),
              ...(body !== undefined ? { body } : {}),
            });
            const { verified, actual } = await adapter.verifyPage(
              context,
              page_id,
              { isPublished: false, ...(title !== undefined ? { title } : {}) },
            );
            return {
              ...actual,
              executed: true,
              saved: verified,
              published: false,
              verification: verified ? "passed" : "failed",
            };
          },
        }),
      ),
  );

  server.registerTool(
    "shopify_publish_content",
    {
      description:
        "Publish exactly one Shopify product (DRAFT to ACTIVE) or page (unpublished to published) on the selected Shopify connection. " +
        "Requires its own separate connection-bound human approval with the content.publish scope; refused without it. " +
        "Draft create/update never publish; archived/already-published targets are refused.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        kind: z.enum(["product", "page"]),
        content_id: idField(
          "Shopify product or page ID (gid://shopify/Product/... or gid://shopify/Page/...).",
        ),
      }),
      outputSchema,
      annotations: publishAnnotations,
    },
    async ({ connection_id, kind, content_id }) =>
      runTool("shopify_publish_content", () =>
        approvedMutation({
          connectionId: connection_id,
          action: `shopify.${kind}.publish`,
          targetResource: `shopify:${kind}:${content_id}`,
          pageId: content_id,
          payload: { kind, contentId: content_id, publish: true },
          permissionScopes: ["content.publish"],
          execute: async (context) => {
            const published = await adapter.publishContent(
              context,
              kind,
              content_id,
            );
            const verified =
              kind === "product"
                ? (
                    await adapter.verifyProduct(context, content_id, {
                      status: "ACTIVE",
                    })
                  ).verified
                : (
                    await adapter.verifyPage(context, content_id, {
                      isPublished: true,
                    })
                  ).verified;
            return {
              ...published,
              kind,
              executed: true,
              saved: verified,
              published: verified,
              verification: verified ? "passed" : "failed",
            };
          },
        }),
      ),
  );
}

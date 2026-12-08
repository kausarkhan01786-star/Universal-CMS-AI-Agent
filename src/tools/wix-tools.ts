import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WixConnectionAdapter } from "../adapters/wix/wix-connection.adapter.js";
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

const collectionIdField = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .describe(
    "Wix CMS data collection ID (not the display name). For draft create/update pass the published collection ID; the write goes to its __drafts shadow collection.",
  );

const itemIdField = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .describe("Wix CMS data item ID.");

const dataField = z
  .record(z.string(), z.unknown())
  .describe("Field values for the draft item, keyed by collection field key.");

/**
 * Wix MCP tools (first version). Every tool resolves one immutable
 * connection context (explicit connection_id > session selection > unique
 * connected, else fail closed), refuses non-Wix contexts, asserts the
 * epoch is still current before/after, and scopes results with
 * connectionId + cms. Mutations run under connection-bound human
 * approval and write only to the `{collectionId}__drafts` shadow
 * collection; nothing here publishes, and publishing a draft is not
 * implemented in this version. Collections/items are Wix CMS data, not
 * site pages or design.
 */
export function registerWixTools(
  server: McpServer,
  registry: ConnectionRegistry,
  selection: ConnectionSelection,
  adapter: WixConnectionAdapter,
  approval: MutationApprovalGuard,
): void {
  const resolveContext = async (
    connectionId: string | undefined,
  ): Promise<ConnectionContext> => {
    const context = await selection.capture(connectionId);
    if (context.cms !== "wix") {
      throw new ConnectionRegistryError(
        "CONNECTION_CONTEXT_MISMATCH",
        "The selected connection is not a Wix connection. " +
          "Select a Wix connection or pass its connection_id explicitly.",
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
      websiteId: string,
    ) => Promise<unknown>;
  }): Promise<unknown> => {
    const context = await resolveContext(input.connectionId);
    const binding = {
      connectionId: context.connectionId,
      cms: context.cms,
      epoch: context.epoch,
    };
    return runWithConnectionBinding(binding, async () => {
      const site = await adapter.siteIdentity(context);
      const authorization = await approval.requestApproval({
        connection: binding,
        provider: "wix",
        websiteId: site.siteId,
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
              provider: "wix",
              websiteId: site.siteId,
              targetResource: input.targetResource,
              ...(input.pageId ? { pageId: input.pageId } : {}),
              action: input.action,
            });
            return input.execute(context, site.siteId);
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
    "wix_site_identity",
    {
      description:
        "Wix site identity for the selected Wix connection. With WIX_ACCOUNT_ID configured, the account-level site query verifies exactly the configured site and returns its name/URL; without it, only the configured site ID is reported after a site-level auth check (name/URL null, principalVerification unavailable). Read-only; credentials are never returned.",
      inputSchema: z.object({ ...optionalConnectionIdField }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id }) =>
      runTool("wix_site_identity", () =>
        scoped(connection_id, async (context) => {
          const site = await adapter.siteIdentity(context);
          return {
            siteId: site.siteId,
            siteName: site.name,
            siteUrl: site.url,
            principalVerification: site.principalVerification,
          };
        }),
      ),
  );

  server.registerTool(
    "wix_list_collections",
    {
      description:
        "List Wix CMS data collections (ID, display name, fields) on the selected Wix connection. Read-only. Collections are CMS data, not site pages.",
      inputSchema: z.object({ ...optionalConnectionIdField }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id }) =>
      runTool("wix_list_collections", () =>
        scoped(connection_id, async (context) => ({
          collections: await adapter.listCollections(context),
        })),
      ),
  );

  server.registerTool(
    "wix_inspect_collection",
    {
      description:
        "Inspect one Wix CMS data collection (display name, display field, field structure) on the selected Wix connection. Read-only.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        collection_id: collectionIdField,
      }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id, collection_id }) =>
      runTool("wix_inspect_collection", () =>
        scoped(connection_id, async (context) =>
          adapter.inspectCollection(context, collection_id),
        ),
      ),
  );

  server.registerTool(
    "wix_list_items",
    {
      description:
        "List items in a Wix CMS data collection on the selected Wix connection. Read-only. Pass a __drafts collection ID to list pending drafts.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        collection_id: collectionIdField,
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id, collection_id, limit, offset }) =>
      runTool("wix_list_items", () =>
        scoped(connection_id, async (context) => ({
          items: await adapter.listItems(context, collection_id, {
            ...(limit !== undefined ? { limit } : {}),
            ...(offset !== undefined ? { offset } : {}),
          }),
        })),
      ),
  );

  server.registerTool(
    "wix_inspect_item",
    {
      description:
        "Inspect one item in a Wix CMS data collection on the selected Wix connection. Read-only. Pass a __drafts collection ID to inspect a pending draft.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        collection_id: collectionIdField,
        item_id: itemIdField,
      }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id, collection_id, item_id }) =>
      runTool("wix_inspect_item", () =>
        scoped(connection_id, async (context) =>
          adapter.inspectItem(context, collection_id, item_id),
        ),
      ),
  );

  server.registerTool(
    "wix_create_draft_item",
    {
      description:
        "Create a DRAFT item in a Wix CMS data collection on the selected Wix connection. " +
        "Writes only to the {collection_id}__drafts shadow collection (requires the draft-items plugin on the collection); " +
        "the published collection is never written and nothing is published. Publishing a draft is not implemented. " +
        "Requires connection-bound human approval; the saved draft is re-read and verified.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        collection_id: collectionIdField,
        data: dataField,
      }),
      outputSchema,
      annotations: mutationAnnotations,
    },
    async ({ connection_id, collection_id, data }) =>
      runTool("wix_create_draft_item", () =>
        approvedMutation({
          connectionId: connection_id,
          action: "wix.draft.create",
          targetResource: `wix:${collection_id}__drafts:new-draft`,
          payload: {
            collectionId: collection_id,
            draftCollectionId: `${collection_id}__drafts`,
            data,
            published: false,
          },
          permissionScopes: ["content.block.create"],
          execute: async (context) => {
            const created = await adapter.createDraftItem(
              context,
              collection_id,
              data,
            );
            const { verified, actual } = await adapter.verifyDraftItem(
              context,
              collection_id,
              created.id,
              data,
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
    "wix_update_draft_item",
    {
      description:
        "Update a DRAFT item in a Wix CMS data collection on the selected Wix connection. " +
        "Writes only to the {collection_id}__drafts shadow collection (pass the published collection ID, not __drafts); " +
        "the published item is never touched and nothing is published. Publishing a draft is not implemented. " +
        "Requires connection-bound human approval; re-read and verified after save.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        collection_id: collectionIdField,
        item_id: itemIdField,
        data: dataField,
      }),
      outputSchema,
      annotations: mutationAnnotations,
    },
    async ({ connection_id, collection_id, item_id, data }) =>
      runTool("wix_update_draft_item", () =>
        approvedMutation({
          connectionId: connection_id,
          action: "wix.draft.update",
          targetResource: `wix:${collection_id}__drafts:${item_id}`,
          pageId: item_id,
          payload: {
            collectionId: collection_id,
            draftCollectionId: `${collection_id}__drafts`,
            itemId: item_id,
            data,
            published: false,
          },
          permissionScopes: ["content.block.edit"],
          execute: async (context) => {
            const updated = await adapter.updateDraftItem(
              context,
              collection_id,
              item_id,
              data,
            );
            const { verified, actual } = await adapter.verifyDraftItem(
              context,
              collection_id,
              item_id,
              data,
            );
            void updated;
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
}

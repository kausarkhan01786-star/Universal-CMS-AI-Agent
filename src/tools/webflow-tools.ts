import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WebflowConnectionAdapter } from "../adapters/webflow/webflow-connection.adapter.js";
import type { WebflowItem } from "../adapters/webflow/webflow-client.js";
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

const fieldDataField = z
  .record(z.string(), z.unknown())
  .refine((value) => Object.keys(value).length > 0, {
    message: "field_data must not be empty",
  })
  .describe(
    "CMS field data matching the collection schema (inspect the collection first), e.g. { name: \"...\", slug: \"...\" }.",
  );

/**
 * Webflow MCP tools (first version). Every tool resolves one immutable
 * connection context (explicit connection_id > session selection >
 * unique connected, else fail closed), refuses non-Webflow contexts,
 * asserts the epoch is still current before/after, and scopes results
 * with connectionId + cms. Mutations run under connection-bound human
 * approval; publishing needs its own separate approval.
 */
export function registerWebflowTools(
  server: McpServer,
  registry: ConnectionRegistry,
  selection: ConnectionSelection,
  adapter: WebflowConnectionAdapter,
  approval: MutationApprovalGuard,
): void {
  const resolveContext = async (
    connectionId: string | undefined,
  ): Promise<ConnectionContext> => {
    const context = await selection.capture(connectionId);
    if (context.cms !== "webflow") {
      throw new ConnectionRegistryError(
        "CONNECTION_CONTEXT_MISMATCH",
        "The selected connection is not a Webflow connection. " +
          "Select a Webflow connection or pass its connection_id explicitly.",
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
        provider: "webflow",
        websiteId: site.id,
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
              provider: "webflow",
              websiteId: site.id,
              targetResource: input.targetResource,
              ...(input.pageId ? { pageId: input.pageId } : {}),
              action: input.action,
            });
            return input.execute(context, site.id);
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
    "webflow_site_identity",
    {
      description:
        "Webflow site identity (site ID, name, domains) for the selected Webflow connection. Read-only; the API token is never returned.",
      inputSchema: z.object({ ...optionalConnectionIdField }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id }) =>
      runTool("webflow_site_identity", () =>
        scoped(connection_id, async (context) => {
          const site = await adapter.siteIdentity(context);
          return {
            siteId: site.id,
            siteName: site.displayName,
            shortName: site.shortName,
            previewUrl: site.previewUrl,
            customDomainUrls: site.customDomainUrls,
            lastPublishedAt: site.lastPublishedAt,
          };
        }),
      ),
  );

  server.registerTool(
    "webflow_list_pages",
    {
      description:
        "List Webflow pages (metadata/SEO only) on the selected Webflow connection. Read-only; static page layout/content is not editable through the Data API.",
      inputSchema: z.object({ ...optionalConnectionIdField }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id }) =>
      runTool("webflow_list_pages", () =>
        scoped(connection_id, async (context) => ({
          pages: await adapter.listPages(context),
        })),
      ),
  );

  server.registerTool(
    "webflow_inspect_page",
    {
      description:
        "Inspect one Webflow page (title, slug, path, SEO metadata) on the selected Webflow connection. Read-only; refused if the page belongs to a different site.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        page_id: idField("Webflow page ID from webflow_list_pages."),
      }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id, page_id }) =>
      runTool("webflow_inspect_page", () =>
        scoped(connection_id, (context) =>
          adapter.inspectPage(context, page_id),
        ),
      ),
  );

  server.registerTool(
    "webflow_list_collections",
    {
      description:
        "List CMS collections on the selected Webflow connection. Read-only.",
      inputSchema: z.object({ ...optionalConnectionIdField }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id }) =>
      runTool("webflow_list_collections", () =>
        scoped(connection_id, async (context) => ({
          collections: await adapter.listCollections(context),
        })),
      ),
  );

  server.registerTool(
    "webflow_inspect_collection",
    {
      description:
        "Inspect one Webflow CMS collection including its field schema. Read-only; inspect before creating or updating items.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        collection_id: idField(
          "Webflow collection ID from webflow_list_collections.",
        ),
      }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id, collection_id }) =>
      runTool("webflow_inspect_collection", () =>
        scoped(connection_id, (context) =>
          adapter.inspectCollection(context, collection_id),
        ),
      ),
  );

  server.registerTool(
    "webflow_list_items",
    {
      description:
        "List staged CMS items in a Webflow collection on the selected Webflow connection. Read-only.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        collection_id: idField("Webflow collection ID."),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id, collection_id, limit, offset }) =>
      runTool("webflow_list_items", () =>
        scoped(connection_id, (context) =>
          adapter.listItems(context, collection_id, {
            ...(limit !== undefined ? { limit } : {}),
            ...(offset !== undefined ? { offset } : {}),
          }),
        ),
      ),
  );

  server.registerTool(
    "webflow_inspect_item",
    {
      description:
        "Inspect one staged Webflow CMS item (draft state, field data) on the selected Webflow connection. Read-only.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        collection_id: idField("Webflow collection ID."),
        item_id: idField("Webflow CMS item ID."),
      }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id, collection_id, item_id }) =>
      runTool("webflow_inspect_item", () =>
        scoped(connection_id, (context) =>
          adapter.inspectItem(context, collection_id, item_id),
        ),
      ),
  );

  server.registerTool(
    "webflow_create_draft_item",
    {
      description:
        "Create a DRAFT CMS item in a Webflow collection on the selected Webflow connection. " +
        "Never publishes. Requires connection-bound human approval; the saved draft is re-read and verified.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        collection_id: idField("Webflow collection ID."),
        field_data: fieldDataField,
      }),
      outputSchema,
      annotations: mutationAnnotations,
    },
    async ({ connection_id, collection_id, field_data }) =>
      runTool("webflow_create_draft_item", () =>
        approvedMutation({
          connectionId: connection_id,
          action: "webflow.item.draft.create",
          targetResource: `webflow:collection:${collection_id}:new-draft-item`,
          payload: { collectionId: collection_id, fieldData: field_data, isDraft: true },
          permissionScopes: ["content.block.create"],
          execute: async (context) => {
            const created = await adapter.createDraftItem(
              context,
              collection_id,
              field_data,
            );
            const { verified, actual } = await adapter.verifyItem(
              context,
              collection_id,
              created.id,
              { isDraft: true, fieldData: field_data },
            );
            return {
              ...summarize(actual),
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
    "webflow_update_draft_item",
    {
      description:
        "Update field data of a DRAFT or never-published Webflow CMS item on the selected Webflow connection. " +
        "Refuses already-published items and never publishes. Requires connection-bound human approval; re-read and verified after save.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        collection_id: idField("Webflow collection ID."),
        item_id: idField("Webflow CMS item ID."),
        field_data: fieldDataField,
      }),
      outputSchema,
      annotations: mutationAnnotations,
    },
    async ({ connection_id, collection_id, item_id, field_data }) =>
      runTool("webflow_update_draft_item", () =>
        approvedMutation({
          connectionId: connection_id,
          action: "webflow.item.draft.update",
          targetResource: `webflow:collection:${collection_id}:item:${item_id}`,
          pageId: item_id,
          payload: {
            collectionId: collection_id,
            itemId: item_id,
            fieldData: field_data,
            isDraft: true,
          },
          permissionScopes: ["content.block.edit"],
          execute: async (context) => {
            await adapter.updateDraftItem(
              context,
              collection_id,
              item_id,
              field_data,
            );
            const { verified, actual } = await adapter.verifyItem(
              context,
              collection_id,
              item_id,
              { isDraft: true, fieldData: field_data },
            );
            return {
              ...summarize(actual),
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
    "webflow_publish_item",
    {
      description:
        "Publish exactly one Webflow CMS item on the selected Webflow connection. " +
        "Requires its own separate connection-bound human approval with the content.publish scope; " +
        "refused without it. Draft create/update never publish; site-wide publish is not performed.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        collection_id: idField("Webflow collection ID."),
        item_id: idField("Webflow CMS item ID."),
      }),
      outputSchema,
      annotations: publishAnnotations,
    },
    async ({ connection_id, collection_id, item_id }) =>
      runTool("webflow_publish_item", () =>
        approvedMutation({
          connectionId: connection_id,
          action: "webflow.item.publish",
          targetResource: `webflow:collection:${collection_id}:item:${item_id}`,
          pageId: item_id,
          payload: { collectionId: collection_id, itemId: item_id, publish: true },
          permissionScopes: ["content.publish"],
          execute: async (context) => {
            await adapter.publishItem(context, collection_id, item_id);
            const { verified, actual } = await adapter.verifyItem(
              context,
              collection_id,
              item_id,
              { isDraft: false },
            );
            return {
              ...summarize(actual),
              executed: true,
              saved: verified,
              published: verified && actual.lastPublishedAt !== null,
              verification: verified ? "passed" : "failed",
            };
          },
        }),
      ),
  );
}

function summarize(item: WebflowItem) {
  return {
    id: item.id,
    isDraft: item.isDraft,
    isArchived: item.isArchived,
    lastPublishedAt: item.lastPublishedAt,
    lastUpdatedAt: item.lastUpdatedAt,
    fieldData: item.fieldData,
  };
}

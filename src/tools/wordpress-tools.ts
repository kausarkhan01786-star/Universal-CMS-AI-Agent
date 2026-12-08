import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WordPressConnectionAdapter } from "../adapters/wordpress/wordpress-connection.adapter.js";
import type {
  WordPressContentItem,
  WordPressContentType,
} from "../adapters/wordpress/wordpress-client.js";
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

const contentTypeField = z
  .enum(["pages", "posts"])
  .describe("WordPress content type: pages or posts.");

/**
 * WordPress MCP tools (Milestone 7). Every tool resolves one immutable
 * connection context (explicit connection_id > session selection > unique
 * connected, else fail closed), refuses non-WordPress contexts, asserts
 * the epoch is still current before/after, and scopes results with
 * connectionId + cms. Mutations run under connection-bound human
 * approval; publishing needs its own separate approval.
 */
export function registerWordPressTools(
  server: McpServer,
  registry: ConnectionRegistry,
  selection: ConnectionSelection,
  adapter: WordPressConnectionAdapter,
  approval: MutationApprovalGuard,
): void {
  const resolveContext = async (
    connectionId: string | undefined,
  ): Promise<ConnectionContext> => {
    const context = await selection.capture(connectionId);
    if (context.cms !== "wordpress") {
      throw new ConnectionRegistryError(
        "CONNECTION_CONTEXT_MISMATCH",
        "The selected connection is not a WordPress connection. " +
          "Select a WordPress connection or pass its connection_id explicitly.",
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
        provider: "wordpress",
        websiteId: site.url,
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
              provider: "wordpress",
              websiteId: site.url,
              targetResource: input.targetResource,
              ...(input.pageId ? { pageId: input.pageId } : {}),
              action: input.action,
            });
            return input.execute(context, site.url);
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
    "wordpress_site_identity",
    {
      description:
        "WordPress site identity (name, URL) and authenticated user for the selected WordPress connection. Read-only; credentials are never returned.",
      inputSchema: z.object({ ...optionalConnectionIdField }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id }) =>
      runTool("wordpress_site_identity", () =>
        scoped(connection_id, async (context) => {
          const site = await adapter.siteIdentity(context);
          return {
            siteName: site.name,
            siteUrl: site.url,
            description: site.description,
            username: site.username,
            roles: site.roles,
          };
        }),
      ),
  );

  const registerList = (
    name: "wordpress_list_pages" | "wordpress_list_posts",
    type: WordPressContentType,
  ) => {
    server.registerTool(
      name,
      {
        description: `List WordPress ${type} on the selected WordPress connection (drafts included, edit context). Read-only.`,
        inputSchema: z.object({
          ...optionalConnectionIdField,
          status: z.string().optional().describe(
            "Optional comma-separated status filter, e.g. draft or draft,publish.",
          ),
          per_page: z.number().int().min(1).max(100).optional(),
        }),
        outputSchema,
        annotations: readOnlyAnnotations,
      },
      async ({ connection_id, status, per_page }) =>
        runTool(name, () =>
          scoped(connection_id, async (context) => {
            const items = await adapter.listContent(context, type, {
              ...(status ? { status } : {}),
              ...(per_page ? { perPage: per_page } : {}),
            });
            return { [type]: items.map((item) => summarize(item)) };
          }),
        ),
    );
  };
  registerList("wordpress_list_pages", "pages");
  registerList("wordpress_list_posts", "posts");

  server.registerTool(
    "wordpress_list_media",
    {
      description:
        "List media library items on the selected WordPress connection. Read-only.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        per_page: z.number().int().min(1).max(100).optional(),
      }),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ connection_id, per_page }) =>
      runTool("wordpress_list_media", () =>
        scoped(connection_id, async (context) => ({
          media: await adapter.listMedia(context, {
            ...(per_page ? { perPage: per_page } : {}),
          }),
        })),
      ),
  );

  const registerInspect = (
    name: "wordpress_inspect_page" | "wordpress_inspect_post",
    type: WordPressContentType,
    idField: "page_id" | "post_id",
  ) => {
    server.registerTool(
      name,
      {
        description: `Inspect one WordPress ${type === "pages" ? "page" : "post"} (title, content, status, slug) on the selected WordPress connection. Read-only.`,
        inputSchema: z.object({
          ...optionalConnectionIdField,
          [idField]: z.number().int().positive(),
        }),
        outputSchema,
        annotations: readOnlyAnnotations,
      },
      async (input) =>
        runTool(name, () =>
          scoped(
            (input as { connection_id?: string }).connection_id,
            async (context) =>
              summarize(
                await adapter.inspectContent(
                  context,
                  type,
                  (input as Record<string, number>)[idField]!,
                ),
                true,
              ),
          ),
        ),
    );
  };
  registerInspect("wordpress_inspect_page", "pages", "page_id");
  registerInspect("wordpress_inspect_post", "posts", "post_id");

  const registerCreateDraft = (
    name: "wordpress_create_draft_page" | "wordpress_create_draft_post",
    type: WordPressContentType,
  ) => {
    server.registerTool(
      name,
      {
        description:
          `Create a DRAFT WordPress ${type === "pages" ? "page" : "post"} on the selected WordPress connection. ` +
          "Never publishes. Requires connection-bound human approval; the saved draft is re-read and verified.",
        inputSchema: z.object({
          ...optionalConnectionIdField,
          title: z.string().trim().min(1),
          content: z.string().optional(),
          slug: z.string().trim().min(1).optional(),
        }),
        outputSchema,
        annotations: mutationAnnotations,
      },
      async ({ connection_id, title, content, slug }) =>
        runTool(name, () =>
          approvedMutation({
            connectionId: connection_id,
            action: `wordpress.${type}.draft.create`,
            targetResource: `wordpress:${type}:new-draft`,
            payload: { title, content: content ?? "", slug: slug ?? null, status: "draft" },
            permissionScopes: [
              type === "pages" ? "page.create" : "content.block.create",
            ],
            execute: async (context) => {
              const created = await adapter.createDraft(context, type, {
                title,
                ...(content !== undefined ? { content } : {}),
                ...(slug ? { slug } : {}),
              });
              const { verified, actual } = await adapter.verifyContent(
                context,
                type,
                created.id,
                {
                  title,
                  ...(content !== undefined ? { content } : {}),
                  status: "draft",
                },
              );
              return {
                ...summarize(actual, true),
                executed: true,
                saved: verified,
                published: false,
                verification: verified ? "passed" : "failed",
              };
            },
          }),
        ),
    );
  };
  registerCreateDraft("wordpress_create_draft_page", "pages");
  registerCreateDraft("wordpress_create_draft_post", "posts");

  server.registerTool(
    "wordpress_update_draft",
    {
      description:
        "Update title/content/slug of a DRAFT WordPress page or post on the selected WordPress connection. " +
        "Refuses non-draft content and never changes status or publishes. Requires connection-bound human approval; re-read and verified after save.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        content_type: contentTypeField,
        content_id: z.number().int().positive(),
        title: z.string().trim().min(1).optional(),
        content: z.string().optional(),
        slug: z.string().trim().min(1).optional(),
      }),
      outputSchema,
      annotations: mutationAnnotations,
    },
    async ({ connection_id, content_type, content_id, title, content, slug }) =>
      runTool("wordpress_update_draft", () =>
        approvedMutation({
          connectionId: connection_id,
          action: `wordpress.${content_type}.draft.update`,
          targetResource: `wordpress:${content_type}:${content_id}`,
          pageId: String(content_id),
          payload: {
            title: title ?? null,
            content: content ?? null,
            slug: slug ?? null,
            status: "draft",
          },
          permissionScopes: [
            content_type === "pages" ? "page.update" : "content.block.edit",
          ],
          execute: async (context) => {
            const updated = await adapter.updateDraft(
              context,
              content_type,
              content_id,
              {
                ...(title !== undefined ? { title } : {}),
                ...(content !== undefined ? { content } : {}),
                ...(slug !== undefined ? { slug } : {}),
              },
            );
            const { verified, actual } = await adapter.verifyContent(
              context,
              content_type,
              content_id,
              {
                ...(title !== undefined ? { title } : {}),
                ...(content !== undefined ? { content } : {}),
                status: "draft",
              },
            );
            void updated;
            return {
              ...summarize(actual, true),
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
    "wordpress_publish_content",
    {
      description:
        "Publish a WordPress page or post on the selected WordPress connection. " +
        "Requires its own separate connection-bound human approval with the content.publish scope; " +
        "refused without it. Draft create/update never publish.",
      inputSchema: z.object({
        ...optionalConnectionIdField,
        content_type: contentTypeField,
        content_id: z.number().int().positive(),
      }),
      outputSchema,
      annotations: publishAnnotations,
    },
    async ({ connection_id, content_type, content_id }) =>
      runTool("wordpress_publish_content", () =>
        approvedMutation({
          connectionId: connection_id,
          action: `wordpress.${content_type}.publish`,
          targetResource: `wordpress:${content_type}:${content_id}`,
          pageId: String(content_id),
          payload: { status: "publish" },
          permissionScopes: ["content.publish"],
          execute: async (context) => {
            await adapter.publishContent(context, content_type, content_id);
            const { verified, actual } = await adapter.verifyContent(
              context,
              content_type,
              content_id,
              { status: "publish" },
            );
            return {
              ...summarize(actual, true),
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

function summarize(item: WordPressContentItem, withContent = false) {
  return {
    id: item.id,
    type: item.type,
    status: item.status,
    slug: item.slug,
    link: item.link,
    title: item.title,
    ...(withContent ? { content: item.content } : {}),
    modifiedAt: item.modifiedAt,
  };
}

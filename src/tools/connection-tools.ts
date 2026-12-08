import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CMS_IDS } from "../capabilities/capability-types.js";
import { ConnectionRegistry, ConnectionSelection } from "../connections/connection-registry.js";
import { ConnectionRegistryError } from "../connections/connection-types.js";
import { SquarespaceConnectionAdapter } from "../adapters/squarespace/squarespace-connection.adapter.js";
import { outputSchema, runTool } from "./tool-helpers.js";

const connectionIdSchema = z.object({
  connection_id: z.string().uuid().describe("Connection ID returned by create_connection or list_connections."),
});

const mutationAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const destructiveAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export function registerConnectionTools(
  server: McpServer,
  registry: ConnectionRegistry,
  selection: ConnectionSelection,
  adapter?: SquarespaceConnectionAdapter,
): void {
  server.registerTool(
    "list_connections",
    {
      description: "List connection metadata only. Authentication secrets and browser profile paths are never returned.",
      inputSchema: z.object({}),
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async () => runTool("list_connections", async () => ({
      connections: (await registry.list()).map((connection) => ({
        connectionId: connection.id,
        cms: connection.cms,
        status: connection.status,
        createdAt: connection.createdAt,
        updatedAt: connection.updatedAt,
        lastValidatedAt: connection.lastValidatedAt,
        legacyProfile: adapter !== undefined && connection.id === adapter.legacyId,
        selected: connection.id === selection.selectedId,
      })),
    })),
  );

  server.registerTool(
    "create_connection",
    {
      description:
        "Create a new connection record for the given CMS (defaults to squarespace). " +
        "Fails closed if no adapter is registered for that CMS; it never silently " +
        "creates a connection for a different CMS. This does not open a browser or modify a website.",
      inputSchema: z.object({
        cms: z.enum(CMS_IDS).optional().describe(
          "CMS for the new connection. Defaults to squarespace for backward compatibility.",
        ),
      }),
      outputSchema,
      annotations: mutationAnnotations,
    },
    async ({ cms }) => runTool("create_connection", async () => {
      const targetCms = cms ?? "squarespace";
      if (!registry.hasAdapter(targetCms)) {
        const supported = registry.registeredCms();
        throw new ConnectionRegistryError(
          "CONNECTION_ADAPTER_UNAVAILABLE",
          `No connection adapter is registered for '${targetCms}'. ` +
            `Supported CMS: ${supported.length > 0 ? supported.join(", ") : "none"}. ` +
            "No connection was created.",
        );
      }
      const connection = await registry.create(targetCms);
      return {
        connectionId: connection.id,
        cms: connection.cms,
        status: connection.status,
      };
    }),
  );

  server.registerTool(
    "connect_connection",
    {
      description: "Start connecting this connection. Squarespace: open the visible login browser and complete sign-in manually. WordPress/Wix/Webflow/Shopify: use the configured API credentials from the server environment (no browser); missing configuration fails closed. Then call validate_connection. Discovery/inspection and editing tools are connection-bound to the selected connection; commerce API reads remain legacy-guarded.",
      inputSchema: connectionIdSchema,
      outputSchema,
      annotations: mutationAnnotations,
    },
    async ({ connection_id }) => runTool("connect_connection", async () => {
      const connection = await registry.startConnect(connection_id);
      return {
        connectionId: connection.id,
        cms: connection.cms,
        status: connection.status,
        manualLoginRequired: connection.cms === "squarespace",
      };
    }),
  );

  server.registerTool(
    "validate_connection",
    {
      description: "Explicitly validate the connection's authenticated session. WordPress validation verifies the REST principal via /users/me; Wix/Webflow/Shopify validation verifies the configured site/store identity via their APIs; Squarespace validation reports an authenticated browser session only and does not independently verify the account principal.",
      inputSchema: connectionIdSchema,
      outputSchema,
      annotations: mutationAnnotations,
    },
    async ({ connection_id }) => runTool("validate_connection", async () => {
      const connection = await registry.validate(connection_id);
      return {
        connectionId: connection.id,
        cms: connection.cms,
        status: connection.status,
        sessionAuthenticated: connection.status === "connected",
        principalVerification: connection.cms === "wordpress" && connection.status === "connected" ? "verified" : "unavailable",
      };
    }),
  );

  server.registerTool(
    "cancel_connection",
    {
      description: "Cancel an in-progress login attempt and close its local browser context without deleting the profile.",
      inputSchema: connectionIdSchema,
      outputSchema,
      annotations: mutationAnnotations,
    },
    async ({ connection_id }) => runTool("cancel_connection", async () => {
      const connection = await registry.cancel(connection_id);
      return { connectionId: connection.id, cms: connection.cms, status: connection.status };
    }),
  );

  server.registerTool(
    "disconnect_connection",
    {
      description: "Close a connection's local browser context and invalidate its session. This does not claim Squarespace server-side sign-out or affect legacy editing tools.",
      inputSchema: connectionIdSchema,
      outputSchema,
      annotations: mutationAnnotations,
    },
    async ({ connection_id }) => runTool("disconnect_connection", async () => {
      const connection = await registry.disconnect(connection_id);
      if (selection.selectedId === connection.id) selection.clear();
      return { connectionId: connection.id, cms: connection.cms, status: connection.status };
    }),
  );

  server.registerTool(
    "reconnect_connection",
    {
      description:
        "Reconnect a connection in needs_reconnect, expired, failed, or disconnected state: " +
        "opens the visible login browser again, then call validate_connection. " +
        "Other states fail with guidance (use connect_connection for a first login). " +
        "Discovery/inspection and editing tools are connection-bound to the selected connection; commerce API reads remain legacy-guarded.",
      inputSchema: connectionIdSchema,
      outputSchema,
      annotations: mutationAnnotations,
    },
    async ({ connection_id }) => runTool("reconnect_connection", async () => {
      const connection = await registry.reconnect(connection_id);
      return {
        connectionId: connection.id,
        cms: connection.cms,
        status: connection.status,
        manualLoginRequired: connection.cms === "squarespace",
      };
    }),
  );

  server.registerTool(
    "remove_connection",
    {
      description:
        "Remove a connection's metadata record only. The browser profile directory and any " +
        "saved session data are NOT deleted. Only created, cancelled, failed, or disconnected " +
        "connections can be removed; disconnect first otherwise. The legacy-bound connection " +
        "cannot be removed through this tool.",
      inputSchema: connectionIdSchema,
      outputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ connection_id }) => runTool("remove_connection", async () => {
      if (adapter?.legacyId !== undefined && connection_id === adapter.legacyId) {
        throw new ConnectionRegistryError(
          "CONNECTION_LEGACY_PROTECTED",
          "The legacy-bound connection cannot be removed through remove_connection; " +
            "its profile binding would be left dangling. No record was removed.",
        );
      }
      const removed = await registry.remove(connection_id);
      if (selection.selectedId === removed.id) selection.clear();
      return {
        connectionId: removed.id,
        cms: removed.cms,
        removed: true,
        profileDeleted: false,
        note: "Metadata record removed only; the browser profile directory was not deleted.",
      };
    }),
  );

  server.registerTool(
    "select_connection",
    {
      description: "Select a validated connection for this MCP session only. Discovery/inspection and editing tools use this selection; approvals cannot be replayed under another connection.",
      inputSchema: connectionIdSchema,
      outputSchema,
      annotations: mutationAnnotations,
    },
    async ({ connection_id }) => runTool("select_connection", async () => {
      const connection = await selection.select(connection_id);
      return {
        connectionId: connection.id,
        cms: connection.cms,
        selectedForThisSession: true,
        websiteEditingToolsBound: true,
      };
    }),
  );

  server.registerTool(
    "clear_connection_selection",
    {
      description: "Clear this MCP session's connection selection.",
      inputSchema: z.object({}),
      outputSchema,
      annotations: mutationAnnotations,
    },
    async () => runTool("clear_connection_selection", async () => {
      selection.clear();
      return { selected: false };
    }),
  );
}

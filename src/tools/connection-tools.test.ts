import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { BrowserOperationLock } from "../browser/browser-operation-lock.js";
import { ConnectionRegistry } from "../connections/connection-registry.js";
import { SharedBrowserRuntime } from "../runtime/shared-browser-runtime.js";
import { createMcpClientSession } from "../runtime/mcp-client-session.js";
import { JsonLegacyProfileBindingStore } from "../adapters/squarespace/legacy-profile-binding-store.js";
import { SquarespaceConnectionAdapter } from "../adapters/squarespace/squarespace-connection.adapter.js";
import { SquarespaceConnectionRuntimeManager } from "../adapters/squarespace/squarespace-connection-runtime-manager.js";

test("connection tools expose only redacted metadata and isolate selections per MCP session", async () => {
  const root = await mkdtemp(join(tmpdir(), "connection-tools-"));
  const legacyProfile = join(root, "legacy-profile");
  const legacyRuntime = new SharedBrowserRuntime({ profileDirectory: legacyProfile });
  legacyRuntime.browserService.close = async () => {};
  const authStates = new Map<string, boolean>();
  const runtimeManager = new SquarespaceConnectionRuntimeManager({
    legacyRuntime,
    legacyOperationLock: new BrowserOperationLock(),
    profileRoot: join(root, "profiles"),
    runtimeFactory: (profileDirectory) => {
      const runtime = new SharedBrowserRuntime({ profileDirectory });
      runtime.browserService.openLoginPage = async () => {
        authStates.set(profileDirectory, false);
      };
      runtime.browserService.getAuthenticationDiagnostics = async () => ({
        pageCount: 1,
        hostname: authStates.get(profileDirectory)
          ? "account.squarespace.com"
          : "login.squarespace.com",
        pathname: "/",
        url: "https://account.squarespace.com/",
        title: "Squarespace",
        loginFormVisible: !authStates.get(profileDirectory),
        dashboardEvidenceVisible: false,
        dashboardMarkerPresent: Boolean(authStates.get(profileDirectory)),
        websiteCardCount: 0,
        authenticationState: authStates.get(profileDirectory)
          ? "authenticated"
          : "not_logged_in",
        authenticated: Boolean(authStates.get(profileDirectory)),
      });
      runtime.browserService.close = async () => {};
      return runtime;
    },
  });
  const adapter = new SquarespaceConnectionAdapter({
    runtimeManager,
    legacyProfileDirectory: legacyProfile,
    bindingStore: new JsonLegacyProfileBindingStore(join(root, "legacy-binding.json")),
  });
  const registry = ConnectionRegistry.inMemory();
  registry.registerAdapter(adapter);
  const sharedRuntime = new SharedBrowserRuntime({ profileDirectory: legacyProfile });
  sharedRuntime.browserService.close = async () => {};
  const transportA = InMemoryTransport.createLinkedPair();
  const transportB = InMemoryTransport.createLinkedPair();
  const sessionA = createMcpClientSession(sharedRuntime, transportA[1], {
    connectionRegistry: registry,
    squarespaceConnectionAdapter: adapter,
  });
  const sessionB = createMcpClientSession(sharedRuntime, transportB[1], {
    connectionRegistry: registry,
    squarespaceConnectionAdapter: adapter,
  });
  const clientA = new Client({ name: "connection-client-a", version: "1.0.0" });
  const clientB = new Client({ name: "connection-client-b", version: "1.0.0" });

  try {
    await sessionA.server.connect(transportA[1]);
    await sessionB.server.connect(transportB[1]);
    await clientA.connect(transportA[0]);
    await clientB.connect(transportB[0]);

    const created = await clientA.callTool({
      name: "create_connection",
      arguments: {},
    });
    const connectionId = (created.structuredContent as {
      result: { connectionId: string };
    }).result.connectionId;
    const connecting = await clientA.callTool({
      name: "connect_connection",
      arguments: { connection_id: connectionId },
    });
    assert.equal((connecting.structuredContent as {
      result: { status: string };
    }).result.status, "connecting");

    const pending = await clientA.callTool({
      name: "validate_connection",
      arguments: { connection_id: connectionId },
    });
    assert.equal((pending.structuredContent as {
      result: { status: string };
    }).result.status, "connecting");
    const profilePath = [...authStates.keys()].find((path) => path.endsWith(connectionId));
    assert.ok(profilePath);
    authStates.set(profilePath, true);

    const validated = await clientA.callTool({
      name: "validate_connection",
      arguments: { connection_id: connectionId },
    });
    assert.equal((validated.structuredContent as {
      result: { status: string; principalVerification: string };
    }).result.status, "connected");
    assert.equal((validated.structuredContent as {
      result: { status: string; principalVerification: string };
    }).result.principalVerification, "unavailable");

    const selected = await clientA.callTool({
      name: "select_connection",
      arguments: { connection_id: connectionId },
    });
    assert.equal((selected.structuredContent as {
      result: { websiteEditingToolsBound: boolean };
    }).result.websiteEditingToolsBound, false);
    const listedByA = await clientA.callTool({ name: "list_connections", arguments: {} });
    const listedByB = await clientB.callTool({ name: "list_connections", arguments: {} });
    assert.equal((listedByA.structuredContent as {
      result: { connections: Array<{ selected: boolean }> };
    }).result.connections[0]?.selected, true);
    assert.equal((listedByB.structuredContent as {
      result: { connections: Array<{ selected: boolean }> };
    }).result.connections[0]?.selected, false);
    assert.ok(!JSON.stringify(listedByA).includes(root));

    await clientA.callTool({
      name: "disconnect_connection",
      arguments: { connection_id: connectionId },
    });
    assert.equal((await registry.get(connectionId)).status, "disconnected");
  } finally {
    await clientA.close();
    await clientB.close();
    await sessionA.close();
    await sessionB.close();
    await runtimeManager.closeAll();
    await sharedRuntime.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("connection lifecycle over MCP: create, connect, validate, select, disconnect, reconnect, remove", async () => {
  const root = await mkdtemp(join(tmpdir(), "connection-lifecycle-"));
  const legacyProfile = join(root, "legacy-profile");
  const legacyRuntime = new SharedBrowserRuntime({ profileDirectory: legacyProfile });
  legacyRuntime.browserService.close = async () => {};
  const authStates = new Map<string, boolean>();
  const runtimeManager = new SquarespaceConnectionRuntimeManager({
    legacyRuntime,
    legacyOperationLock: new BrowserOperationLock(),
    profileRoot: join(root, "profiles"),
    runtimeFactory: (profileDirectory) => {
      const runtime = new SharedBrowserRuntime({ profileDirectory });
      runtime.browserService.openLoginPage = async () => {
        authStates.set(profileDirectory, false);
      };
      runtime.browserService.getAuthenticationDiagnostics = async () => ({
        pageCount: 1,
        hostname: authStates.get(profileDirectory)
          ? "account.squarespace.com"
          : "login.squarespace.com",
        pathname: "/",
        url: "https://account.squarespace.com/",
        title: "Squarespace",
        loginFormVisible: !authStates.get(profileDirectory),
        dashboardEvidenceVisible: false,
        dashboardMarkerPresent: Boolean(authStates.get(profileDirectory)),
        websiteCardCount: 0,
        authenticationState: authStates.get(profileDirectory)
          ? "authenticated"
          : "not_logged_in",
        authenticated: Boolean(authStates.get(profileDirectory)),
      });
      runtime.browserService.close = async () => {};
      return runtime;
    },
  });
  const adapter = new SquarespaceConnectionAdapter({
    runtimeManager,
    legacyProfileDirectory: legacyProfile,
    bindingStore: new JsonLegacyProfileBindingStore(join(root, "legacy-binding.json")),
  });
  const registry = ConnectionRegistry.inMemory();
  registry.registerAdapter(adapter);
  await mkdir(legacyProfile, { recursive: true });
  const legacyId = await adapter.adoptLegacyConnection(registry);
  const sharedRuntime = new SharedBrowserRuntime({ profileDirectory: legacyProfile });
  sharedRuntime.browserService.close = async () => {};
  const transportA = InMemoryTransport.createLinkedPair();
  const transportB = InMemoryTransport.createLinkedPair();
  const sessionA = createMcpClientSession(sharedRuntime, transportA[1], {
    connectionRegistry: registry,
    squarespaceConnectionAdapter: adapter,
  });
  const sessionB = createMcpClientSession(sharedRuntime, transportB[1], {
    connectionRegistry: registry,
    squarespaceConnectionAdapter: adapter,
  });
  const clientA = new Client({ name: "lifecycle-client-a", version: "1.0.0" });
  const clientB = new Client({ name: "lifecycle-client-b", version: "1.0.0" });

  const resultOf = (response: Awaited<ReturnType<Client["callTool"]>>) =>
    (response.structuredContent as { result: Record<string, unknown> }).result;
  const errorOf = (response: Awaited<ReturnType<Client["callTool"]>>) => {
    assert.equal(response.isError, true);
    const text = (response.content as Array<{ type: string; text: string }>)[0]?.text;
    return (JSON.parse(text ?? "{}") as { error: { code: string; message: string } }).error;
  };

  try {
    await sessionA.server.connect(transportA[1]);
    await sessionB.server.connect(transportB[1]);
    await clientA.connect(transportA[0]);
    await clientB.connect(transportB[0]);

    // Unsupported CMS fails closed and creates nothing.
    const unsupported = await clientA.callTool({
      name: "create_connection",
      arguments: { cms: "wordpress" },
    });
    assert.equal(errorOf(unsupported).code, "CONNECTION_ADAPTER_UNAVAILABLE");
    assert.equal((await registry.list()).length, 1); // legacy only

    // Explicit CMS and backward-compatible default both work.
    const created = resultOf(await clientA.callTool({
      name: "create_connection",
      arguments: { cms: "squarespace" },
    }));
    const connectionId = created.connectionId as string;
    assert.equal(created.cms, "squarespace");
    assert.equal(created.status, "created");

    // Reconnect before first connect is invalid; connect is the right path.
    const earlyReconnect = await clientA.callTool({
      name: "reconnect_connection",
      arguments: { connection_id: connectionId },
    });
    assert.equal(errorOf(earlyReconnect).code, "CONNECTION_INVALID_TRANSITION");

    const connecting = resultOf(await clientA.callTool({
      name: "connect_connection",
      arguments: { connection_id: connectionId },
    }));
    assert.equal(connecting.status, "connecting");
    const profilePath = [...authStates.keys()].find((path) => path.endsWith(connectionId));
    assert.ok(profilePath);
    authStates.set(profilePath, true);
    const validated = resultOf(await clientA.callTool({
      name: "validate_connection",
      arguments: { connection_id: connectionId },
    }));
    assert.equal(validated.status, "connected");

    // Remove while connected and legacy removal both fail closed.
    const removeLive = await clientA.callTool({
      name: "remove_connection",
      arguments: { connection_id: connectionId },
    });
    assert.equal(errorOf(removeLive).code, "CONNECTION_NOT_REMOVABLE");
    const removeLegacy = await clientA.callTool({
      name: "remove_connection",
      arguments: { connection_id: legacyId },
    });
    assert.equal(errorOf(removeLegacy).code, "CONNECTION_LEGACY_PROTECTED");
    assert.equal((await registry.list()).length, 2);

    // Selection is isolated per MCP session.
    await clientA.callTool({
      name: "select_connection",
      arguments: { connection_id: connectionId },
    });
    const listedByA = resultOf(await clientA.callTool({
      name: "list_connections",
      arguments: {},
    })).connections as Array<{ connectionId: string; selected: boolean }>;
    const listedByB = resultOf(await clientB.callTool({
      name: "list_connections",
      arguments: {},
    })).connections as Array<{ connectionId: string; selected: boolean }>;
    assert.equal(listedByA.find((c) => c.connectionId === connectionId)?.selected, true);
    assert.equal(listedByB.find((c) => c.connectionId === connectionId)?.selected, false);

    // Disconnect, then explicit reconnect + validate returns to connected.
    await clientA.callTool({
      name: "disconnect_connection",
      arguments: { connection_id: connectionId },
    });
    assert.equal((await registry.get(connectionId)).status, "disconnected");
    const reconnecting = resultOf(await clientA.callTool({
      name: "reconnect_connection",
      arguments: { connection_id: connectionId },
    }));
    assert.equal(reconnecting.status, "connecting");
    assert.equal(reconnecting.manualLoginRequired, true);
    authStates.set(profilePath, true);
    const revalidated = resultOf(await clientA.callTool({
      name: "validate_connection",
      arguments: { connection_id: connectionId },
    }));
    assert.equal(revalidated.status, "connected");

    // Final disconnect (from the other session, so A's selection survives)
    // + remove deletes metadata only and clears A's stale selection.
    await clientA.callTool({
      name: "select_connection",
      arguments: { connection_id: connectionId },
    });
    await clientB.callTool({
      name: "disconnect_connection",
      arguments: { connection_id: connectionId },
    });
    const removed = resultOf(await clientA.callTool({
      name: "remove_connection",
      arguments: { connection_id: connectionId },
    }));
    assert.equal(removed.removed, true);
    assert.equal(removed.profileDeleted, false);
    const remaining = await registry.list();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]?.id, legacyId);
    const listedAfter = resultOf(await clientA.callTool({
      name: "list_connections",
      arguments: {},
    })).connections as Array<{ connectionId: string; selected: boolean }>;
    assert.ok(listedAfter.every((c) => !c.selected));
    assert.ok(!JSON.stringify(listedAfter).includes(root));
  } finally {
    await clientA.close();
    await clientB.close();
    await sessionA.close();
    await sessionB.close();
    await runtimeManager.closeAll();
    await sharedRuntime.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

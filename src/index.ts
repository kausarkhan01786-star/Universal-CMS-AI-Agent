import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BrowserOperationLock } from "./browser/browser-operation-lock.js";
import { createMcpClientSession, type McpClientSession } from "./runtime/mcp-client-session.js";
import { SharedBrowserRuntime } from "./runtime/shared-browser-runtime.js";
import { logError } from "./utils/logger.js";
import { ConnectionRegistry } from "./connections/connection-registry.js";
import {
  defaultConnectionMetadataPath,
  JsonFileConnectionMetadataStore,
} from "./connections/connection-metadata-store.js";
import type { ConnectionMetadataStore } from "./connections/connection-types.js";
import {
  defaultSquarespaceProfileRoot,
  SquarespaceConnectionAdapter,
} from "./adapters/squarespace/squarespace-connection.adapter.js";
import {
  JsonLegacyProfileBindingStore,
  type LegacyProfileBindingStore,
} from "./adapters/squarespace/legacy-profile-binding-store.js";
import { SquarespaceConnectionRuntimeManager } from "./adapters/squarespace/squarespace-connection-runtime-manager.js";
import { WordPressConnectionAdapter } from "./adapters/wordpress/wordpress-connection.adapter.js";
import { WixConnectionAdapter } from "./adapters/wix/wix-connection.adapter.js";
import { WebflowConnectionAdapter } from "./adapters/webflow/webflow-connection.adapter.js";
import { ShopifyConnectionAdapter } from "./adapters/shopify/shopify-connection.adapter.js";

export interface StdioFactories {
  createRuntime(): SharedBrowserRuntime;
  createTransport(): StdioServerTransport;
  createSession(
    runtime: SharedBrowserRuntime,
    transport: StdioServerTransport,
    connectionRegistry?: ConnectionRegistry,
    squarespaceConnectionAdapter?: SquarespaceConnectionAdapter,
    operationLock?: BrowserOperationLock,
    wordpressConnectionAdapter?: WordPressConnectionAdapter,
    wixConnectionAdapter?: WixConnectionAdapter,
    webflowConnectionAdapter?: WebflowConnectionAdapter,
    shopifyConnectionAdapter?: ShopifyConnectionAdapter,
  ): McpClientSession;
}

export interface StartStdioOptions {
  factories?: StdioFactories;
  connectionRegistry?: ConnectionRegistry;
  connectionMetadataStore?: ConnectionMetadataStore;
  squarespaceBindingStore?: LegacyProfileBindingStore;
  squarespaceProfileRoot?: string;
  wordpressConnectionAdapter?: WordPressConnectionAdapter;
  wixConnectionAdapter?: WixConnectionAdapter;
  webflowConnectionAdapter?: WebflowConnectionAdapter;
  shopifyConnectionAdapter?: ShopifyConnectionAdapter;
  installSignalHandlers?: boolean;
  loadEnvFile?: boolean;
}

const defaultFactories: StdioFactories = {
  createRuntime: () => new SharedBrowserRuntime(),
  createTransport: () => new StdioServerTransport(),
  createSession: (runtime, transport, connectionRegistry, squarespaceConnectionAdapter, operationLock, wordpressConnectionAdapter, wixConnectionAdapter, webflowConnectionAdapter, shopifyConnectionAdapter) =>
    createMcpClientSession(
      runtime,
      transport,
      {
        connectionRegistry,
        squarespaceConnectionAdapter,
        operationLock,
        wordpressConnectionAdapter,
        wixConnectionAdapter,
        webflowConnectionAdapter,
        shopifyConnectionAdapter,
      },
    ),
};

/** Starts the legacy stdio composition. This remains an explicit, backward-compatible entry point. */
export async function startStdioServer(options: StartStdioOptions = {}): Promise<{
  runtime: SharedBrowserRuntime;
  transport: StdioServerTransport;
  session: McpClientSession;
  connectionRegistry: ConnectionRegistry;
  connectionRuntimeManager?: SquarespaceConnectionRuntimeManager;
  shutdown(): Promise<void>;
}> {
  if (options.loadEnvFile ?? true) {
    try {
      process.loadEnvFile?.();
    } catch {
      // .env file is optional for the legacy stdio host.
    }
  }
  const factories = options.factories ?? defaultFactories;
  const connectionRegistry = options.connectionRegistry ??
    (options.connectionMetadataStore
      ? await ConnectionRegistry.open({ store: options.connectionMetadataStore })
      : options.factories
        ? ConnectionRegistry.inMemory()
        : await ConnectionRegistry.open({
            store: new JsonFileConnectionMetadataStore(defaultConnectionMetadataPath()),
          }));
  const ownsConnectionRegistry = !options.connectionRegistry;
  let runtime: SharedBrowserRuntime | undefined;
  let transport: StdioServerTransport | undefined;
  let session: McpClientSession | undefined;
  let connectionRuntimeManager: SquarespaceConnectionRuntimeManager | undefined;
  let squarespaceConnectionAdapter: SquarespaceConnectionAdapter | undefined;
  let operationLock: BrowserOperationLock | undefined;
  try {
    runtime = factories.createRuntime();
    const bindingStore = options.squarespaceBindingStore ??
      (!options.factories && !options.connectionRegistry && !options.connectionMetadataStore
        ? new JsonLegacyProfileBindingStore(
            join(dirname(defaultConnectionMetadataPath()), "squarespace-legacy-profile.json"),
          )
        : undefined);
    if (bindingStore) {
      operationLock = new BrowserOperationLock();
      connectionRuntimeManager = new SquarespaceConnectionRuntimeManager({
        legacyRuntime: runtime,
        legacyOperationLock: operationLock,
        profileRoot: options.squarespaceProfileRoot ??
          defaultSquarespaceProfileRoot(defaultConnectionMetadataPath()),
      });
      squarespaceConnectionAdapter = new SquarespaceConnectionAdapter({
        runtimeManager: connectionRuntimeManager,
        legacyProfileDirectory: runtime.profileDirectory,
        bindingStore,
      });
      await runtime.initialize();
      connectionRegistry.registerAdapter(squarespaceConnectionAdapter);
      await squarespaceConnectionAdapter.adoptLegacyConnection(connectionRegistry);
    }
    // WordPress adapter: credentials come from the environment only and
    // bind to a single connection; missing config fails closed at
    // connect/validate time, never silently.
    const wordpressConnectionAdapter = options.wordpressConnectionAdapter ??
      WordPressConnectionAdapter.fromEnvironment();
    connectionRegistry.registerAdapter(wordpressConnectionAdapter);
    // Wix/Webflow adapters: environment credentials only, each bound to
    // a single connection; missing config fails closed at connect time.
    const wixConnectionAdapter = options.wixConnectionAdapter ??
      WixConnectionAdapter.fromEnvironment();
    connectionRegistry.registerAdapter(wixConnectionAdapter);
    const webflowConnectionAdapter = options.webflowConnectionAdapter ??
      WebflowConnectionAdapter.fromEnvironment();
    connectionRegistry.registerAdapter(webflowConnectionAdapter);
    // Shopify adapter: environment credentials only, bound to one
    // connection; missing config fails closed at connect time.
    const shopifyConnectionAdapter = options.shopifyConnectionAdapter ??
      ShopifyConnectionAdapter.fromEnvironment();
    connectionRegistry.registerAdapter(shopifyConnectionAdapter);
    transport = factories.createTransport();
    session = factories.createSession(
      runtime,
      transport,
      connectionRegistry,
      squarespaceConnectionAdapter,
      operationLock,
      wordpressConnectionAdapter,
      wixConnectionAdapter,
      webflowConnectionAdapter,
      shopifyConnectionAdapter,
    );
    await session.server.connect(transport);
  } catch (startupError) {
    const cleanupErrors: unknown[] = [];
    if (session) {
      try {
        await session.close();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (connectionRuntimeManager) {
      try {
        await connectionRuntimeManager.closeAll();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (runtime) {
      try {
        await runtime.shutdown();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length === 0 && ownsConnectionRegistry) {
      try {
        await connectionRegistry.close();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [startupError, ...cleanupErrors],
        "Stdio startup failed and one or more resources could not be released.",
      );
    }
    throw startupError;
  }
  const activeRuntime = runtime;
  const activeTransport = transport;
  const activeSession = session;
  if (!activeRuntime || !activeTransport || !activeSession) {
    throw new Error("Stdio composition did not initialize its required resources.");
  }
  let shutdownPromise: Promise<void> | undefined;
  const activeConnectionRuntimeManager = connectionRuntimeManager;
  const shutdown = (): Promise<void> => {
    if (!shutdownPromise) {
      const current = Promise.resolve().then(async () => {
        await activeSession.close();
        await activeConnectionRuntimeManager?.closeAll();
        await activeRuntime.shutdown();
        if (ownsConnectionRegistry) await connectionRegistry.close();
      });
      shutdownPromise = current;
      void current.catch(() => {
        if (shutdownPromise === current) shutdownPromise = undefined;
      });
    }
    return shutdownPromise;
  };
  activeTransport.onclose = () => {
    void shutdown().catch((error: unknown) => logError("stdio_session_close_failed", error));
  };
  if (!options.factories) {
    process.stdin.once("end", () => {
      void shutdown().catch((error: unknown) => logError("stdio_input_close_failed", error));
    });
  }

  if (options.installSignalHandlers ?? true) {
    const onSignal = (): void => {
      void shutdown().catch((error: unknown) => {
        logError("server_shutdown_failed", error);
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }
  return {
    runtime: activeRuntime,
    transport: activeTransport,
    session: activeSession,
    connectionRegistry,
    ...(activeConnectionRuntimeManager
      ? { connectionRuntimeManager: activeConnectionRuntimeManager }
      : {}),
    shutdown,
  };
}

export { ConnectionRegistry, ConnectionSelection } from "./connections/connection-registry.js";
export {
  JsonFileConnectionMetadataStore,
  defaultConnectionMetadataPath,
} from "./connections/connection-metadata-store.js";
export {
  CONNECTION_STATUSES,
  ConnectionRegistryError,
  type CmsConnectionAdapter,
  type ConnectionErrorCode,
  type ConnectionId,
  type ConnectionMetadata,
  type ConnectionMetadataStore,
  type ConnectionMetadataWriter,
  type ConnectionStatus,
  type ConnectionContext,
  type ConnectionValidation,
  type ConnectionValidationStatus,
} from "./connections/connection-types.js";

async function main(): Promise<void> {
  await startStdioServer();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error: unknown) => {
    logError("server_start_failed", error);
    process.exitCode = 1;
  });
}

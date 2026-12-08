import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { BrowserOperationLock } from "../browser/browser-operation-lock.js";
import { BrowserProfileOwnership } from "../browser/browser-profile-ownership.js";
import { resolveProfileDirectory } from "../browser/browser-security.js";
import {
  type InstanceOwnershipLease,
  type InstanceOwnershipProvider,
} from "../instance-ownership/instance-ownership.types.js";
import { NativeWindowsInstanceOwnershipProvider } from "../instance-ownership/native-instance-ownership.js";
import { SharedBrowserRuntime, type SharedBrowserRuntimeOptions } from "../runtime/shared-browser-runtime.js";
import { McpClientSession } from "../runtime/mcp-client-session.js";
import { ConnectionRegistry } from "../connections/connection-registry.js";
import {
  defaultConnectionMetadataPath,
  JsonFileConnectionMetadataStore,
} from "../connections/connection-metadata-store.js";
import type { ConnectionMetadataStore } from "../connections/connection-types.js";
import {
  defaultSquarespaceProfileRoot,
  SquarespaceConnectionAdapter,
} from "../adapters/squarespace/squarespace-connection.adapter.js";
import {
  JsonLegacyProfileBindingStore,
  type LegacyProfileBindingStore,
} from "../adapters/squarespace/legacy-profile-binding-store.js";
import { SquarespaceConnectionRuntimeManager } from "../adapters/squarespace/squarespace-connection-runtime-manager.js";
import { WordPressConnectionAdapter } from "../adapters/wordpress/wordpress-connection.adapter.js";
import { WixConnectionAdapter } from "../adapters/wix/wix-connection.adapter.js";
import { WebflowConnectionAdapter } from "../adapters/webflow/webflow-connection.adapter.js";
import { ShopifyConnectionAdapter } from "../adapters/shopify/shopify-connection.adapter.js";
import { StreamableHttpGateway, type StreamableHttpGatewayOptions } from "../http/streamable-http-gateway.js";
import { logError, logInfo } from "../utils/logger.js";

export type ServiceStatus = "unstarted" | "running" | "shutting_down" | "shutdown_failed" | "stopped";

export interface ServiceOptions {
  ownershipIdentity?: string | undefined;
  profileDirectory?: string | undefined;
  ownershipProvider?: InstanceOwnershipProvider | undefined;
  browserRuntimeFactory?: ((options: SharedBrowserRuntimeOptions) => SharedBrowserRuntime) | undefined;
  gatewayFactory?: ((options: StreamableHttpGatewayOptions) => StreamableHttpGateway) | undefined;
  browserOptions?: Partial<SharedBrowserRuntimeOptions> | undefined;
  gatewayOptions?: Partial<StreamableHttpGatewayOptions> | undefined;
  simulateRuntimeShutdownFailure?: boolean | undefined;
  simulateGatewayShutdownFailure?: boolean | undefined;
  operationLock?: BrowserOperationLock | undefined;
  connectionRegistry?: ConnectionRegistry | undefined;
  connectionMetadataStore?: ConnectionMetadataStore | undefined;
  squarespaceBindingStore?: LegacyProfileBindingStore | undefined;
  squarespaceProfileRoot?: string | undefined;
  wordpressConnectionAdapter?: WordPressConnectionAdapter | undefined;
  wixConnectionAdapter?: WixConnectionAdapter | undefined;
  webflowConnectionAdapter?: WebflowConnectionAdapter | undefined;
  shopifyConnectionAdapter?: ShopifyConnectionAdapter | undefined;
}

export class ServiceLifecycleCoordinator {
  private lease: InstanceOwnershipLease | undefined = undefined;
  private runtime: SharedBrowserRuntime | undefined = undefined;
  private gateway: StreamableHttpGateway | undefined = undefined;
  private connectionRegistry: ConnectionRegistry | undefined = undefined;
  private connectionRuntimeManager: SquarespaceConnectionRuntimeManager | undefined = undefined;
  private squarespaceConnectionAdapter: SquarespaceConnectionAdapter | undefined = undefined;
  private wordpressConnectionAdapter: WordPressConnectionAdapter | undefined = undefined;
  private wixConnectionAdapter: WixConnectionAdapter | undefined = undefined;
  private webflowConnectionAdapter: WebflowConnectionAdapter | undefined = undefined;
  private shopifyConnectionAdapter: ShopifyConnectionAdapter | undefined = undefined;
  private ownsConnectionRegistry = false;
  private status: ServiceStatus = "unstarted";
  private shutdownPromise: Promise<void> | undefined = undefined;

  constructor(private readonly options: ServiceOptions = {}) {}

  getStatus(): ServiceStatus {
    return this.status;
  }

  getLease(): InstanceOwnershipLease | undefined {
    return this.lease;
  }

  getRuntime(): SharedBrowserRuntime | undefined {
    return this.runtime;
  }

  getGateway(): StreamableHttpGateway | undefined {
    return this.gateway;
  }

  getConnectionRegistry(): ConnectionRegistry | undefined {
    return this.connectionRegistry;
  }

  getConnectionRuntimeManager(): SquarespaceConnectionRuntimeManager | undefined {
    return this.connectionRuntimeManager;
  }

  async start(): Promise<void> {
    if (this.status !== "unstarted") {
      throw new Error(`Cannot start service: current status is '${this.status}'.`);
    }

    const ownershipProvider =
      this.options.ownershipProvider ?? new NativeWindowsInstanceOwnershipProvider();

    // 1. Acquire native single-instance ownership lease FIRST
    // If acquisition fails, startup aborts immediately before any runtime construction.
    this.lease = await ownershipProvider.acquire(this.options.ownershipIdentity);

    try {
      if (this.options.connectionRegistry) {
        this.connectionRegistry = this.options.connectionRegistry;
      } else {
        this.connectionRegistry = this.options.connectionMetadataStore
          ? await ConnectionRegistry.open({ store: this.options.connectionMetadataStore })
          : ConnectionRegistry.inMemory();
        this.ownsConnectionRegistry = true;
      }

      // 2. Validate browser profile ownership marker
      const profileDir = resolveProfileDirectory(this.options.profileDirectory);
      await BrowserProfileOwnership.assertProfileAvailable(profileDir);

      // 3. Construct SharedBrowserRuntime AFTER ownership lease is acquired
      const runtimeOptions: SharedBrowserRuntimeOptions = {
        profileDirectory: profileDir,
        simulateShutdownFailure: this.options.simulateRuntimeShutdownFailure,
        ...this.options.browserOptions,
      };

      this.runtime = this.options.browserRuntimeFactory
        ? this.options.browserRuntimeFactory(runtimeOptions)
        : new SharedBrowserRuntime(runtimeOptions);
      await this.runtime.initialize();

      // 4. Construct and start HTTP MCP Gateway
      const gatewayOptions: StreamableHttpGatewayOptions = {
        simulateShutdownFailure: this.options.simulateGatewayShutdownFailure,
        ...this.options.gatewayOptions,
      };

      const operationLock = this.options.operationLock ?? new BrowserOperationLock();
      if (this.options.squarespaceBindingStore) {
        this.connectionRuntimeManager = new SquarespaceConnectionRuntimeManager({
          legacyRuntime: this.runtime,
          legacyOperationLock: operationLock,
          profileRoot: this.options.squarespaceProfileRoot ??
            defaultSquarespaceProfileRoot(defaultConnectionMetadataPath()),
        });
        this.squarespaceConnectionAdapter = new SquarespaceConnectionAdapter({
          runtimeManager: this.connectionRuntimeManager,
          legacyProfileDirectory: this.runtime.profileDirectory,
          bindingStore: this.options.squarespaceBindingStore,
        });
        this.connectionRegistry!.registerAdapter(this.squarespaceConnectionAdapter);
        await this.squarespaceConnectionAdapter.adoptLegacyConnection(this.connectionRegistry!);
      }
      // WordPress adapter: environment credentials only, bound to one
      // connection; missing config fails closed at connect/validate.
      this.wordpressConnectionAdapter = this.options.wordpressConnectionAdapter ??
        WordPressConnectionAdapter.fromEnvironment();
      this.connectionRegistry!.registerAdapter(this.wordpressConnectionAdapter);
      // Wix/Webflow adapters: environment credentials only, each bound
      // to one connection; missing config fails closed at connect time.
      this.wixConnectionAdapter = this.options.wixConnectionAdapter ??
        WixConnectionAdapter.fromEnvironment();
      this.connectionRegistry!.registerAdapter(this.wixConnectionAdapter);
      this.webflowConnectionAdapter = this.options.webflowConnectionAdapter ??
        WebflowConnectionAdapter.fromEnvironment();
      this.connectionRegistry!.registerAdapter(this.webflowConnectionAdapter);
      // Shopify adapter: environment credentials only, bound to one
      // connection; missing config fails closed at connect time.
      this.shopifyConnectionAdapter = this.options.shopifyConnectionAdapter ??
        ShopifyConnectionAdapter.fromEnvironment();
      this.connectionRegistry!.registerAdapter(this.shopifyConnectionAdapter);
      const sharedRuntime = this.runtime;
      const connectionRegistry = this.connectionRegistry;
      const connectionAdapter = this.squarespaceConnectionAdapter;
      const wordpressAdapter = this.wordpressConnectionAdapter;
      const wixAdapter = this.wixConnectionAdapter;
      const webflowAdapter = this.webflowConnectionAdapter;
      const shopifyAdapter = this.shopifyConnectionAdapter;

      this.gateway = this.options.gatewayFactory
        ? this.options.gatewayFactory(gatewayOptions)
        : new StreamableHttpGateway({
            ...gatewayOptions,
            sessionFactory: async () => {
              return new McpClientSession({
                sharedRuntime,
                operationLock,
                connectionRegistry,
                squarespaceConnectionAdapter: connectionAdapter,
                wordpressConnectionAdapter: wordpressAdapter,
                wixConnectionAdapter: wixAdapter,
                webflowConnectionAdapter: webflowAdapter,
                shopifyConnectionAdapter: shopifyAdapter,
              });
            },
          });

      // Ensure session factory is attached if gateway supports it and was not explicitly configured
      if (
        this.gateway &&
        typeof (this.gateway as any).setSessionFactory === "function" &&
        !this.options.gatewayOptions?.sessionFactory
      ) {
        this.gateway.setSessionFactory(async () => {
          return new McpClientSession({
            sharedRuntime,
            operationLock,
            connectionRegistry,
            squarespaceConnectionAdapter: connectionAdapter,
            wordpressConnectionAdapter: wordpressAdapter,
            wixConnectionAdapter: wixAdapter,
            webflowConnectionAdapter: webflowAdapter,
            shopifyConnectionAdapter: shopifyAdapter,
          });
        });
      }

      await this.gateway.start();

      this.status = "running";
      logInfo("squarespace_service_started", {
        ownershipIdentity: this.lease.identity,
        pipeName: this.lease.pipeName,
      });
    } catch (startupError) {
      const cleanupErrors: unknown[] = [];
      if (this.gateway && !this.gateway.isStopped) {
        try {
          await this.gateway.stop();
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
      }
      if (this.connectionRuntimeManager) {
        try {
          await this.connectionRuntimeManager.closeAll();
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
      }
      if (this.runtime && !this.runtime.isShutDown) {
        try {
          await this.runtime.shutdown();
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
      }
      if (cleanupErrors.length === 0 && this.ownsConnectionRegistry && this.connectionRegistry) {
        try {
          await this.connectionRegistry.close();
          this.ownsConnectionRegistry = false;
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
      }
      if (cleanupErrors.length === 0 && this.lease) {
        try {
          await this.lease.release();
          this.lease = undefined;
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
      }
      this.status = cleanupErrors.length === 0 ? "stopped" : "shutdown_failed";
      if (cleanupErrors.length > 0) {
        throw new AggregateError(
          [startupError, ...cleanupErrors],
          "Service startup failed and cleanup could not safely release all ownership.",
        );
      }
      throw startupError;
    }
  }

  async shutdown(): Promise<void> {
    if (this.status === "stopped") {
      return; // Idempotent shutdown
    }
    if (this.status === "unstarted") {
      throw new Error("Cannot shut down an unstarted service.");
    }

    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.status = "shutting_down";

    this.shutdownPromise = (async () => {
      try {
        // 1. Gateway shutdown: stop accepting work, drain in-flight, close MCP sessions
        if (this.gateway && !this.gateway.isStopped) {
          await this.gateway.stop();
        }

        if (this.connectionRuntimeManager) {
          await this.connectionRuntimeManager.closeAll();
        }

        // 2. Browser runtime shutdown: close the legacy browser and remove its marker.
        if (this.runtime && !this.runtime.isShutDown) {
          await this.runtime.shutdown();
        }

        if (this.ownsConnectionRegistry && this.connectionRegistry) {
          await this.connectionRegistry.close();
          this.ownsConnectionRegistry = false;
        }

        // 3. ONLY after BOTH gateway and runtime shutdown succeed:
        // Notice: Do NOT release in a finally block!
        if (this.lease) {
          await this.lease.release();
          this.lease = undefined;
        }

        this.status = "stopped";
        logInfo("squarespace_service_shutdown_clean");
      } catch (error) {
        // Retain ownership when either shutdown operation fails!
        this.status = "shutdown_failed";
        logError("squarespace_service_shutdown_failed", error);
        throw error;
      } finally {
        this.shutdownPromise = undefined;
      }
    })();

    return this.shutdownPromise;
  }

  async retryShutdown(options?: {
    fixGatewayFailure?: boolean | undefined;
    fixRuntimeFailure?: boolean | undefined;
  }): Promise<void> {
    if (this.status !== "shutdown_failed") {
      return;
    }

    if (options?.fixGatewayFailure && this.gateway) {
      (this.gateway as any).options.simulateShutdownFailure = false;
    }
    if (options?.fixRuntimeFailure && this.runtime) {
      (this.runtime as any).options.simulateShutdownFailure = false;
    }

    await this.shutdown();
  }
}

export interface ProductionServiceOptions extends ServiceOptions {
  installSignalHandlers?: boolean | undefined;
}

export async function createProductionService(
  options: ProductionServiceOptions = {},
): Promise<ServiceLifecycleCoordinator> {
  const defaultMetadataPath = defaultConnectionMetadataPath();
  const useDefaultStore = !options.connectionRegistry && !options.connectionMetadataStore;
  const defaultMetadataStore =
    !useDefaultStore
      ? {}
      : { connectionMetadataStore: new JsonFileConnectionMetadataStore(defaultMetadataPath) };
  const defaultBindingStore = useDefaultStore && !options.squarespaceBindingStore
    ? {
        squarespaceBindingStore: new JsonLegacyProfileBindingStore(
          join(dirname(defaultMetadataPath), "squarespace-legacy-profile.json"),
        ),
      }
    : {};
  const coordinator = new ServiceLifecycleCoordinator({
    ...options,
    ...defaultMetadataStore,
    ...defaultBindingStore,
    squarespaceProfileRoot: options.squarespaceProfileRoot ??
      defaultSquarespaceProfileRoot(defaultMetadataPath),
    // Production requires real native ownership - no silent fallback
    ownershipProvider: options.ownershipProvider ?? new NativeWindowsInstanceOwnershipProvider(),
  });

  await coordinator.start();
  return coordinator;
}

export async function runService(
  options: ProductionServiceOptions = {},
): Promise<ServiceLifecycleCoordinator> {
  try {
    process.loadEnvFile?.();
  } catch {
    // .env is optional
  }

  logInfo("squarespace_production_service_starting");
  const coordinator = await createProductionService(options);

  if (options.installSignalHandlers !== false) {
    let isShuttingDown = false;
    const handleSignal = async (signal: string) => {
      if (isShuttingDown) {
        logInfo("service_shutdown_already_in_progress", { signal });
        return;
      }
      isShuttingDown = true;
      logInfo("service_shutdown_signal_received", { signal });

      try {
        await coordinator.shutdown();
        logInfo("service_shutdown_complete");
        process.exit(0);
      } catch (error) {
        logError("service_shutdown_failed", error);
        console.error(
          "FATAL: Service shutdown failed. Native instance ownership remains retained to prevent profile corruption.",
        );
        process.exitCode = 1;
      }
    };

    process.once("SIGINT", () => void handleSignal("SIGINT"));
    process.once("SIGTERM", () => void handleSignal("SIGTERM"));
  }

  return coordinator;
}

function isExecutedDirectly(): boolean {
  try {
    if (!process.argv[1]) return false;
    const entryPath = resolve(process.argv[1]);
    const currentPath = fileURLToPath(import.meta.url);
    // Compare the resolved argv[1] against this exact file (source or compiled).
    // The loose "endsWith" fallback is intentionally omitted to prevent false positives
    // when any other file named main.js is on the argv.
    return (
      entryPath === currentPath ||
      entryPath === currentPath.replace(/\.ts$/, ".js")
    );
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  runService().catch((error: unknown) => {
    logError("service_startup_fatal", error);
    process.exit(1);
  });
}

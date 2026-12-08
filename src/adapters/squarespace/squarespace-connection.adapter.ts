import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { ConnectionRegistry } from "../../connections/connection-registry.js";
import {
  ConnectionRegistryError,
  type CmsConnectionAdapter,
  type ConnectionContext,
  type ConnectionId,
  type ConnectionValidation,
} from "../../connections/connection-types.js";
import type { SquarespaceBrowserService } from "../../browser/squarespace-browser.service.js";
import {
  canonicalProfileDigest,
  JsonLegacyProfileBindingStore,
  type LegacyProfileBindingStore,
} from "./legacy-profile-binding-store.js";
import { SquarespaceConnectionRuntimeManager } from "./squarespace-connection-runtime-manager.js";

export interface SquarespaceConnectionAdapterOptions {
  readonly runtimeManager: SquarespaceConnectionRuntimeManager;
  readonly legacyProfileDirectory: string;
  readonly bindingStore?: LegacyProfileBindingStore;
  readonly metadataPath?: string;
  readonly idFactory?: () => ConnectionId;
}

export function defaultSquarespaceBindingPath(metadataPath: string): string {
  return join(dirname(metadataPath), "squarespace-legacy-profile.json");
}

export function defaultSquarespaceProfileRoot(metadataPath: string): string {
  return join(dirname(metadataPath), "squarespace-profiles");
}

export class SquarespaceConnectionAdapter implements CmsConnectionAdapter {
  readonly cms = "squarespace" as const;
  private readonly bindingStore: LegacyProfileBindingStore;
  private readonly idFactory: () => ConnectionId;
  private legacyConnectionId: ConnectionId | undefined;

  constructor(private readonly options: SquarespaceConnectionAdapterOptions) {
    if (!options.bindingStore && !options.metadataPath) {
      throw new TypeError("A metadata path or adapter-private binding store is required.");
    }
    this.bindingStore = options.bindingStore ??
      new JsonLegacyProfileBindingStore(defaultSquarespaceBindingPath(options.metadataPath!));
    this.idFactory = options.idFactory ?? randomUUID;
  }

  get legacyId(): ConnectionId | undefined {
    return this.legacyConnectionId;
  }

  async adoptLegacyConnection(registry: ConnectionRegistry): Promise<ConnectionId> {
    const writer = await this.bindingStore.openWriter();
    let result: ConnectionId | undefined;
    let operationError: unknown;
    try {
      const digest = await canonicalProfileDigest(this.options.legacyProfileDirectory);
      let binding = await writer.load();
      if (!binding) {
        const existing = (await registry.list()).filter((connection) =>
          connection.cms === this.cms
        );
        if (existing.length > 0) {
          throw new ConnectionRegistryError(
            "CONNECTION_AMBIGUOUS",
            "Existing Squarespace connections require an explicit legacy profile binding.",
          );
        }
        binding = { connectionId: this.idFactory(), profileDigest: digest };
        await writer.save(binding);
      } else if (binding.profileDigest !== digest) {
        throw new ConnectionRegistryError(
          "CONNECTION_METADATA_INVALID",
          "The configured legacy profile changed; automatic rebinding is not allowed.",
        );
      }

      await registry.ensure(this.cms, binding.connectionId);
      await this.options.runtimeManager.bindLegacyConnection(binding.connectionId);
      this.legacyConnectionId = binding.connectionId;
      result = binding.connectionId;
    } catch (error) {
      operationError = error;
    }

    try {
      await writer.close();
    } catch (closeError) {
      if (operationError !== undefined) {
        throw new AggregateError(
          [operationError, closeError],
          "Legacy Squarespace profile adoption failed and binding ownership could not be released.",
        );
      }
      throw closeError;
    }
    if (operationError !== undefined) throw operationError;
    if (!result) {
      throw new ConnectionRegistryError(
        "CONNECTION_OPERATION_FAILED",
        "Legacy Squarespace profile adoption did not produce a connection.",
      );
    }
    return result;
  }

  async startLogin(connectionId: ConnectionId): Promise<void> {
    await this.options.runtimeManager.startLogin(connectionId);
  }

  async validate(connectionId: ConnectionId): Promise<ConnectionValidation> {
    const status = await this.options.runtimeManager.validate(connectionId);
    return {
      status,
      principalVerification: "unavailable",
    };
  }

  async cancelLogin(connectionId: ConnectionId): Promise<void> {
    await this.options.runtimeManager.closeConnection(connectionId);
  }

  async disconnect(connectionId: ConnectionId): Promise<void> {
    await this.options.runtimeManager.closeConnection(connectionId);
  }

  /**
   * Runs an operation against the isolated browser runtime that belongs to
   * the immutable connection context. The context is asserted current
   * before and after the operation by the runtime manager, under that
   * connection's operation lock. This is the only supported path for
   * connection-bound discovery/inspection work.
   */
  async runBound<T>(
    context: ConnectionContext,
    assertContextCurrent: (context: ConnectionContext) => Promise<void>,
    operation: (browser: SquarespaceBrowserService, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (context.cms !== this.cms) {
      throw new ConnectionRegistryError(
        "CONNECTION_CONTEXT_MISMATCH",
        "The selected connection does not belong to the Squarespace adapter.",
      );
    }
    return this.options.runtimeManager.withContext(
      context,
      assertContextCurrent,
      operation,
    );
  }
}

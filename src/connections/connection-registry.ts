import { randomUUID } from "node:crypto";
import { CMS_IDS, type CmsId } from "../capabilities/capability-types.js";
import { logError } from "../utils/logger.js";
import {
  ConnectionRegistryError,
  type CmsConnectionAdapter,
  type ConnectionContext,
  type ConnectionId,
  type ConnectionMetadata,
  type ConnectionMetadataStore,
  type ConnectionMetadataWriter,
  type ConnectionStatus,
  type ConnectionValidation,
} from "./connection-types.js";

export interface ConnectionRegistryOptions {
  readonly adapters?: readonly CmsConnectionAdapter[];
  readonly idFactory?: () => ConnectionId;
  readonly now?: () => Date;
  readonly connectTimeoutMs?: number;
}

export interface PersistentConnectionRegistryOptions extends ConnectionRegistryOptions {
  readonly store: ConnectionMetadataStore;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 5 * 60_000;

const allowedTransitions: Readonly<Record<ConnectionStatus, readonly ConnectionStatus[]>> = {
  created: ["connecting", "disconnecting", "disconnected"],
  connecting: ["connected", "cancelled", "disconnecting", "failed", "needs_reconnect"],
  connected: ["expired", "disconnecting", "needs_reconnect"],
  expired: ["connecting", "disconnecting"],
  cancelled: ["connecting", "disconnecting", "disconnected"],
  disconnecting: ["cancelled", "disconnected", "failed", "needs_reconnect"],
  disconnected: ["connecting"],
  failed: ["connecting", "disconnecting"],
  needs_reconnect: ["connecting", "disconnecting"],
};

class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.tail;
    this.tail = previous.then(() => next, () => next);
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

export class ConnectionRegistry {
  private readonly records = new Map<ConnectionId, ConnectionMetadata>();
  private readonly adapters = new Map<CmsId, CmsConnectionAdapter>();
  private readonly idFactory: () => ConnectionId;
  private readonly now: () => Date;
  private readonly connectTimeoutMs: number;
  private readonly stateMutex = new AsyncMutex();
  private readonly connectionMutexes = new Map<ConnectionId, AsyncMutex>();
  private readonly activeEpochs = new Map<ConnectionId, string>();
  private readonly connectionTimeouts = new Map<ConnectionId, NodeJS.Timeout>();
  private readonly connectionDeadlines = new Map<ConnectionId, number>();
  private readonly connectionAttempts = new Map<ConnectionId, string>();
  private initialized = false;
  private closed = false;

  private constructor(
    private readonly writer: ConnectionMetadataWriter | undefined,
    options: ConnectionRegistryOptions,
  ) {
    this.idFactory = options.idFactory ?? randomUUID;
    this.now = options.now ?? (() => new Date());
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.connectTimeoutMs) || this.connectTimeoutMs <= 0) {
      throw new RangeError("connectTimeoutMs must be a positive safe integer.");
    }
    for (const adapter of options.adapters ?? []) {
      if (this.adapters.has(adapter.cms)) {
        throw new TypeError(`A connection adapter is already registered for '${adapter.cms}'.`);
      }
      this.adapters.set(adapter.cms, adapter);
    }
    this.initialized = writer === undefined;
  }

  static inMemory(options: ConnectionRegistryOptions = {}): ConnectionRegistry {
    return new ConnectionRegistry(undefined, options);
  }

  static async open(options: PersistentConnectionRegistryOptions): Promise<ConnectionRegistry> {
    const writer = await options.store.openWriter();
    const registry = new ConnectionRegistry(writer, options);
    try {
      await registry.restore();
      return registry;
    } catch (error) {
      try {
        await writer.close();
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "Connection registry initialization failed and writer ownership could not be released.",
        );
      }
      throw error;
    }
  }

  registerAdapter(adapter: CmsConnectionAdapter): void {
    this.assertInitialized();
    const existing = this.adapters.get(adapter.cms);
    if (existing && existing !== adapter) {
      throw new TypeError(`A connection adapter is already registered for '${adapter.cms}'.`);
    }
    this.adapters.set(adapter.cms, adapter);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.stateMutex.runExclusive(async () => {
      if (this.closed) return;
      for (const timer of this.connectionTimeouts.values()) clearTimeout(timer);
      this.connectionTimeouts.clear();
      this.connectionDeadlines.clear();
      this.activeEpochs.clear();
      await this.writer?.close();
      this.closed = true;
    });
  }

  async create(cms: CmsId): Promise<ConnectionMetadata> {
    this.assertCms(cms);
    const id = this.idFactory();
    return this.createWithId(cms, id, "created");
  }

  /**
   * Ensures an adapter-owned stable connection ID exists without exposing any
   * adapter metadata to the CMS-neutral registry.
   */
  async ensure(cms: CmsId, id: ConnectionId): Promise<ConnectionMetadata> {
    this.assertCms(cms);
    if (!isUuid(id)) {
      throw new ConnectionRegistryError(
        "CONNECTION_OPERATION_FAILED",
        "A valid connection identifier is required.",
      );
    }
    this.assertInitialized();

    return this.stateMutex.runExclusive(async () => {
      const current = this.records.get(id);
      if (current) {
        if (current.cms !== cms) {
          throw new ConnectionRegistryError(
            "CONNECTION_METADATA_INVALID",
            "The existing connection identifier belongs to a different CMS.",
          );
        }
        return copyMetadata(current);
      }
      const timestamp = this.timestamp();
      const record: ConnectionMetadata = {
        id,
        cms,
        status: "needs_reconnect",
        createdAt: timestamp,
        updatedAt: timestamp,
        lastValidatedAt: null,
      };
      const next = new Map(this.records);
      next.set(id, record);
      await this.persist(next);
      this.replaceRecords(next);
      return copyMetadata(record);
    });
  }

  async get(connectionId: ConnectionId): Promise<ConnectionMetadata> {
    this.assertInitialized();
    const record = this.records.get(connectionId);
    if (!record) throw connectionNotFoundError();
    return copyMetadata(record);
  }

  async list(): Promise<readonly ConnectionMetadata[]> {
    this.assertInitialized();
    return [...this.records.values()].map(copyMetadata);
  }

  /** Whether a connection adapter is registered for the given CMS. */
  hasAdapter(cms: CmsId): boolean {
    return this.adapters.has(cms);
  }

  /** CMS identifiers with a registered connection adapter, in registration order. */
  registeredCms(): readonly CmsId[] {
    return [...this.adapters.keys()];
  }

  async startConnect(connectionId: ConnectionId): Promise<ConnectionMetadata> {
    return this.withConnectionLock(connectionId, () =>
      this.startConnectLocked(connectionId),
    );
  }

  /**
   * Explicit reconnect for a connection that was previously established or
   * attempted. Only needs_reconnect, expired, failed, and disconnected may
   * reconnect; every other state fails closed with guidance instead of
   * silently behaving like a first-time connect.
   */
  async reconnect(connectionId: ConnectionId): Promise<ConnectionMetadata> {
    return this.withConnectionLock(connectionId, async () => {
      const current = await this.get(connectionId);
      const reconnectable: readonly ConnectionStatus[] = [
        "needs_reconnect",
        "expired",
        "failed",
        "disconnected",
      ];
      if (!reconnectable.includes(current.status)) {
        throw new ConnectionRegistryError(
          "CONNECTION_INVALID_TRANSITION",
          reconnectGuidance(current.status),
        );
      }
      return this.startConnectLocked(connectionId);
    });
  }

  /**
   * Removes the connection metadata record only. Adapter-owned browser
   * profiles and session data are never deleted here. Only created,
   * cancelled, failed, and disconnected records may be removed; anything
   * with a live or uncertain runtime must be disconnected first.
   */
  async remove(connectionId: ConnectionId): Promise<ConnectionMetadata> {
    return this.withConnectionLock(connectionId, async () => {
      const current = await this.get(connectionId);
      assertRemovable(current.status);
      return this.stateMutex.runExclusive(async () => {
        const record = this.records.get(connectionId);
        if (!record) throw connectionNotFoundError();
        assertRemovable(record.status);
        const next = new Map(this.records);
        next.delete(connectionId);
        await this.persist(next);
        this.replaceRecords(next);
        this.clearConnectTimeout(connectionId);
        this.invalidateEpoch(connectionId);
        return copyMetadata(record);
      });
    });
  }

  private async startConnectLocked(
    connectionId: ConnectionId,
  ): Promise<ConnectionMetadata> {
    const current = await this.get(connectionId);
    const adapter = this.adapterFor(current.cms);
    if (!canTransition(current.status, "connecting")) {
      throw invalidTransitionError(current.status, "connecting");
    }

    this.invalidateEpoch(connectionId);
    const connecting = await this.transition(connectionId, "connecting");
    const deadline = Date.now() + this.connectTimeoutMs;
    this.connectionDeadlines.set(connectionId, deadline);
    const attemptId = randomUUID();
    this.connectionAttempts.set(connectionId, attemptId);
    this.scheduleConnectTimeout(connectionId, this.connectTimeoutMs, attemptId);

    try {
      await adapter.startLogin(connectionId);
      return connecting;
    } catch {
      this.clearConnectTimeout(connectionId);
      await this.transition(connectionId, "disconnecting");
      try {
        await adapter.cancelLogin(connectionId);
        await this.transition(connectionId, "failed");
        throw operationFailedError("The login context could not be started.");
      } catch {
        const currentStatus = (await this.get(connectionId)).status;
        if (currentStatus === "disconnecting") {
          await this.transition(connectionId, "needs_reconnect");
          throw operationFailedError("The login context could not be started or cleaned up.");
        }
        throw operationFailedError("The login context could not be started.");
      }
    }
  }

  async validate(connectionId: ConnectionId): Promise<ConnectionMetadata> {
    return this.withConnectionLock(connectionId, async () => {
      const current = await this.get(connectionId);
      if (current.status !== "connecting" && current.status !== "connected") {
        throw errorForStatus(current.status);
      }
      const adapter = this.adapterFor(current.cms);

      if (
        current.status === "connecting" &&
        (this.connectionDeadlines.get(connectionId) ?? 0) <= Date.now()
      ) {
        await this.expireLoginAttempt(connectionId, adapter);
        throw new ConnectionRegistryError(
          "CONNECTION_TIMEOUT",
          "The login attempt timed out. Start the connection again to retry.",
        );
      }

      let validation: ConnectionValidation;
      try {
        validation = await adapter.validate(connectionId);
      } catch {
        this.clearConnectTimeout(connectionId);
        this.invalidateEpoch(connectionId);
        if (canTransition(current.status, "disconnecting")) {
          await this.transition(connectionId, "disconnecting");
        }
        try {
          await adapter.disconnect(connectionId);
        } catch {
          // Keep the connection unavailable and let the sanitized error below
          // report that cleanup could not be confirmed.
        }
        await this.transition(connectionId, "needs_reconnect");
        throw operationFailedError("The connection could not be validated.");
      }

      if (validation.status === "pending" && current.status === "connecting") return current;
      if (validation.status === "connected") {
        const updated = await this.transition(connectionId, "connected", {
          validatedAt: this.timestamp(),
        });
        if (current.status === "connecting") {
          this.clearConnectTimeout(connectionId);
          this.activeEpochs.set(connectionId, randomUUID());
        }
        return updated;
      }

      this.clearConnectTimeout(connectionId);
      this.invalidateEpoch(connectionId);
      if (
        validation.status === "expired" ||
        validation.status === "disconnected" ||
        (validation.status === "pending" && current.status === "connected")
      ) {
        const status = current.status === "connecting" ? "failed" : "expired";
        const updated = await this.transition(connectionId, status);
        try {
          await adapter.disconnect(connectionId);
        } catch {
          await this.transition(connectionId, "needs_reconnect");
          throw operationFailedError("The expired login context could not be closed safely.");
        }
        if (status === "failed") throw errorForStatus(status);
        return updated;
      }

      if (canTransition(current.status, "disconnecting")) {
        await this.transition(connectionId, "disconnecting");
      }
      try {
        await adapter.disconnect(connectionId);
      } catch {
        await this.transition(connectionId, "needs_reconnect");
        throw operationFailedError("The uncertain login context could not be closed safely.");
      }
      await this.transition(connectionId, "needs_reconnect");
      throw operationFailedError("The authentication state could not be established.");
    });
  }

  async cancel(connectionId: ConnectionId): Promise<ConnectionMetadata> {
    return this.withConnectionLock(connectionId, async () => {
      const current = await this.get(connectionId);
      if (current.status !== "connecting") throw errorForStatus(current.status);
      const adapter = this.adapterFor(current.cms);
      this.clearConnectTimeout(connectionId);
      this.invalidateEpoch(connectionId);
      await this.transition(connectionId, "disconnecting");
      try {
        await adapter.cancelLogin(connectionId);
        return await this.transition(connectionId, "cancelled");
      } catch {
        await this.transition(connectionId, "needs_reconnect");
        throw operationFailedError("The login context could not be cancelled safely.");
      }
    });
  }

  async disconnect(connectionId: ConnectionId): Promise<ConnectionMetadata> {
    return this.withConnectionLock(connectionId, async () => {
      const current = await this.get(connectionId);
      if (current.status === "disconnected") return current;
      this.clearConnectTimeout(connectionId);
      this.invalidateEpoch(connectionId);
      if (current.status === "created") return this.transition(connectionId, "disconnected");

      const adapter = this.adapterFor(current.cms);
      await this.transition(connectionId, "disconnecting");
      try {
        if (current.status === "connecting") {
          await adapter.cancelLogin(connectionId);
        } else {
          await adapter.disconnect(connectionId);
        }
      } catch {
        await this.transition(connectionId, "needs_reconnect");
        throw operationFailedError("The connection could not be closed safely.");
      }
      return this.transition(connectionId, "disconnected");
    });
  }

  async requireConnected(connectionId: ConnectionId): Promise<ConnectionMetadata> {
    const record = await this.get(connectionId);
    if (record.status !== "connected") throw errorForStatus(record.status);
    return record;
  }

  async getContext(connectionId: ConnectionId): Promise<ConnectionContext> {
    const record = await this.requireConnected(connectionId);
    const epoch = this.activeEpochs.get(connectionId);
    if (!epoch) {
      throw new ConnectionRegistryError(
        "CONNECTION_CONTEXT_STALE",
        "The selected connection context is no longer current. Validate and select it again.",
      );
    }
    return { cms: record.cms, connectionId, epoch };
  }

  async assertContextCurrent(context: ConnectionContext): Promise<void> {
    const current = await this.getContext(context.connectionId);
    if (current.cms !== context.cms || current.epoch !== context.epoch) {
      throw new ConnectionRegistryError(
        "CONNECTION_CONTEXT_STALE",
        "The selected connection context is no longer current. Select the connection again.",
      );
    }
  }

  async resolveUniqueConnected(): Promise<ConnectionMetadata> {
    this.assertInitialized();
    const records = [...this.records.values()];
    const connected = records.filter((record) => record.status === "connected");
    if (connected.length === 1) return copyMetadata(connected[0]!);
    if (connected.length > 1 || records.length > 1) {
      throw new ConnectionRegistryError(
        "CONNECTION_AMBIGUOUS",
        "More than one connection is available; select a connection explicitly.",
      );
    }
    if (records.length === 1) throw errorForStatus(records[0]!.status);
    throw new ConnectionRegistryError(
      "CONNECTION_REQUIRED",
      "No connected account is available; connect and select an account first.",
    );
  }

  private async createWithId(
    cms: CmsId,
    id: ConnectionId,
    status: ConnectionStatus,
  ): Promise<ConnectionMetadata> {
    this.assertInitialized();
    if (!isUuid(id)) {
      throw new ConnectionRegistryError(
        "CONNECTION_OPERATION_FAILED",
        "A unique connection identifier could not be allocated.",
      );
    }
    const createdAt = this.timestamp();
    const record: ConnectionMetadata = {
      id,
      cms,
      status,
      createdAt,
      updatedAt: createdAt,
      lastValidatedAt: null,
    };

    return this.stateMutex.runExclusive(async () => {
      if (this.records.has(id)) {
        throw new ConnectionRegistryError(
          "CONNECTION_OPERATION_FAILED",
          "A unique connection identifier could not be allocated.",
        );
      }
      const next = new Map(this.records);
      next.set(id, record);
      await this.persist(next);
      this.replaceRecords(next);
      return copyMetadata(record);
    });
  }

  private async restore(): Promise<void> {
    const loaded = await this.writer!.load();
    const loadedIds = new Set<string>();
    for (const record of loaded) {
      if (loadedIds.has(record.id)) {
        throw new ConnectionRegistryError(
          "CONNECTION_METADATA_INVALID",
          "Connection metadata contains duplicate identifiers.",
        );
      }
      loadedIds.add(record.id);
      this.records.set(record.id, copyMetadata(record));
    }

    const recovered = [...this.records.values()].map((record) => {
      if (
        record.status !== "connected" &&
        record.status !== "connecting" &&
        record.status !== "disconnecting"
      ) {
        return record;
      }
      return {
        ...record,
        status: "needs_reconnect" as const,
        updatedAt: this.timestamp(),
      };
    });
    if (recovered.some((record, index) => record.status !== loaded[index]?.status)) {
      const next = new Map(recovered.map((record) => [record.id, record]));
      await this.persist(next);
      this.replaceRecords(next);
    }
    this.initialized = true;
  }

  private async transition(
    connectionId: ConnectionId,
    status: ConnectionStatus,
    options: { validatedAt?: string | undefined } = {},
  ): Promise<ConnectionMetadata> {
    return this.stateMutex.runExclusive(async () => {
      const current = this.records.get(connectionId);
      if (!current) throw connectionNotFoundError();
      if (!canTransition(current.status, status)) {
        throw invalidTransitionError(current.status, status);
      }
      const updated: ConnectionMetadata = {
        ...current,
        status,
        updatedAt: this.timestamp(),
        ...(options.validatedAt === undefined
          ? {}
          : { lastValidatedAt: options.validatedAt }),
      };
      const next = new Map(this.records);
      next.set(connectionId, updated);
      await this.persist(next);
      this.replaceRecords(next);
      return copyMetadata(updated);
    });
  }

  private async expireLoginAttempt(
    connectionId: ConnectionId,
    adapter: CmsConnectionAdapter,
  ): Promise<void> {
    this.clearConnectTimeout(connectionId);
    this.invalidateEpoch(connectionId);
    await this.transition(connectionId, "disconnecting");
    try {
      await adapter.cancelLogin(connectionId);
      await this.transition(connectionId, "failed");
    } catch {
      await this.transition(connectionId, "needs_reconnect");
      throw operationFailedError("The timed-out login context could not be closed safely.");
    }
  }

  private scheduleConnectTimeout(
    connectionId: ConnectionId,
    timeoutMs: number,
    attemptId: string,
  ): void {
    const previousTimer = this.connectionTimeouts.get(connectionId);
    if (previousTimer) clearTimeout(previousTimer);
    const timer = setTimeout(() => {
      if (this.connectionAttempts.get(connectionId) !== attemptId) return;
      void this.withConnectionLock(connectionId, async () => {
        if (this.connectionAttempts.get(connectionId) !== attemptId) return;
        const current = await this.get(connectionId);
        if (current.status !== "connecting") return;
        const adapter = this.adapterFor(current.cms);
        await this.expireLoginAttempt(connectionId, adapter);
      }).catch((error: unknown) => {
        logError("connection_login_timeout_cleanup_failed", error, {
          code: error instanceof ConnectionRegistryError ? error.code : "UNKNOWN",
        });
      });
    }, timeoutMs);
    timer.unref();
    this.connectionTimeouts.set(connectionId, timer);
  }

  private clearConnectTimeout(connectionId: ConnectionId): void {
    const timer = this.connectionTimeouts.get(connectionId);
    if (timer) clearTimeout(timer);
    this.connectionTimeouts.delete(connectionId);
    this.connectionDeadlines.delete(connectionId);
    this.connectionAttempts.delete(connectionId);
  }

  private invalidateEpoch(connectionId: ConnectionId): void {
    this.activeEpochs.delete(connectionId);
  }

  private assertCms(cms: CmsId): void {
    if (!(CMS_IDS as readonly string[]).includes(cms)) {
      throw new TypeError("The CMS identifier is not supported by the connection contract.");
    }
  }

  private async persist(records: ReadonlyMap<ConnectionId, ConnectionMetadata>): Promise<void> {
    if (this.writer) await this.writer.save([...records.values()].map(copyMetadata));
  }

  private replaceRecords(records: ReadonlyMap<ConnectionId, ConnectionMetadata>): void {
    this.records.clear();
    for (const [id, record] of records) this.records.set(id, record);
  }

  private adapterFor(cms: CmsId): CmsConnectionAdapter {
    const adapter = this.adapters.get(cms);
    if (!adapter) {
      throw new ConnectionRegistryError(
        "CONNECTION_ADAPTER_UNAVAILABLE",
        `No connection adapter is available for '${cms}'.`,
      );
    }
    return adapter;
  }

  private async withConnectionLock<T>(
    connectionId: ConnectionId,
    operation: () => Promise<T>,
  ): Promise<T> {
    this.assertInitialized();
    let mutex = this.connectionMutexes.get(connectionId);
    if (!mutex) {
      mutex = new AsyncMutex();
      this.connectionMutexes.set(connectionId, mutex);
    }
    return mutex.runExclusive(operation);
  }

  private assertInitialized(): void {
    if (this.closed) {
      throw new ConnectionRegistryError(
        "CONNECTION_WRITER_UNAVAILABLE",
        "The connection registry has been closed.",
      );
    }
    if (!this.initialized) {
      throw new Error("The connection registry has not been initialized.");
    }
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}

export class ConnectionSelection {
  private selectedContext: ConnectionContext | undefined;

  constructor(private readonly registry: ConnectionRegistry) {}

  get selectedId(): ConnectionId | undefined {
    return this.selectedContext?.connectionId;
  }

  async select(connectionId: ConnectionId): Promise<ConnectionMetadata> {
    const context = await this.registry.getContext(connectionId);
    this.selectedContext = context;
    return this.registry.get(connectionId);
  }

  async capture(connectionId?: ConnectionId): Promise<ConnectionContext> {
    if (connectionId !== undefined) return this.registry.getContext(connectionId);
    if (this.selectedContext) {
      await this.registry.assertContextCurrent(this.selectedContext);
      return { ...this.selectedContext };
    }
    const connection = await this.registry.resolveUniqueConnected();
    const context = await this.registry.getContext(connection.id);
    this.selectedContext = context;
    return { ...context };
  }

  async resolve(connectionId?: ConnectionId): Promise<ConnectionMetadata> {
    const context = await this.capture(connectionId);
    return this.registry.get(context.connectionId);
  }

  clear(): void {
    this.selectedContext = undefined;
  }
}

const REMOVABLE_STATUSES: readonly ConnectionStatus[] = [
  "created",
  "cancelled",
  "failed",
  "disconnected",
];

function assertRemovable(status: ConnectionStatus): void {
  if (REMOVABLE_STATUSES.includes(status)) return;
  throw new ConnectionRegistryError(
    "CONNECTION_NOT_REMOVABLE",
    `A connection in '${status}' state cannot be removed. ` +
      "Disconnect or cancel it first; removal deletes only the metadata " +
      "record, never the browser profile.",
  );
}

function reconnectGuidance(status: ConnectionStatus): string {
  switch (status) {
    case "created":
      return "This connection has never been connected; use connect_connection for the first login.";
    case "connecting":
      return "A login attempt is already in progress; validate or cancel it instead of reconnecting.";
    case "connected":
      return "This connection is already connected; disconnect it before reconnecting.";
    case "cancelled":
      return "The previous login was cancelled; use connect_connection to start a new login.";
    case "disconnecting":
      return "This connection is still disconnecting; wait for it to finish before reconnecting.";
    default:
      return `A connection in '${status}' state cannot be reconnected.`;
  }
}

function canTransition(from: ConnectionStatus, to: ConnectionStatus): boolean {
  return from === to || allowedTransitions[from].includes(to);
}

function errorForStatus(status: ConnectionStatus): ConnectionRegistryError {
  switch (status) {
    case "connected":
      return operationFailedError("The connection operation failed.");
    case "expired":
      return new ConnectionRegistryError("CONNECTION_EXPIRED", "The selected connection has expired; reconnect it.");
    case "cancelled":
      return new ConnectionRegistryError("CONNECTION_CANCELLED", "The login attempt was cancelled.");
    case "disconnecting":
      return new ConnectionRegistryError("CONNECTION_DISCONNECTING", "The connection is closing.");
    case "disconnected":
      return new ConnectionRegistryError("CONNECTION_DISCONNECTED", "The selected connection is disconnected.");
    case "connecting":
      return new ConnectionRegistryError("CONNECTION_CONNECTING", "The selected connection is still connecting.");
    case "failed":
      return new ConnectionRegistryError("CONNECTION_FAILED", "The selected connection failed; reconnect it.");
    case "needs_reconnect":
      return new ConnectionRegistryError("CONNECTION_RECONNECT_REQUIRED", "Reconnect the selected connection before use.");
    case "created":
      return new ConnectionRegistryError("CONNECTION_REQUIRED", "The selected connection has not been connected.");
  }
}

function connectionNotFoundError(): ConnectionRegistryError {
  return new ConnectionRegistryError("CONNECTION_NOT_FOUND", "The selected connection does not exist.");
}

function operationFailedError(message: string): ConnectionRegistryError {
  return new ConnectionRegistryError("CONNECTION_OPERATION_FAILED", message);
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function invalidTransitionError(
  from: ConnectionStatus,
  to: ConnectionStatus,
): ConnectionRegistryError {
  return new ConnectionRegistryError(
    "CONNECTION_INVALID_TRANSITION",
    `Connection state cannot transition from '${from}' to '${to}'.`,
  );
}

function copyMetadata(metadata: ConnectionMetadata): ConnectionMetadata {
  return { ...metadata };
}

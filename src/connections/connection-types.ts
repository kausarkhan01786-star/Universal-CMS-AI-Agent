import type { CmsId } from "../capabilities/capability-types.js";

export const CONNECTION_STATUSES = [
  "created",
  "connecting",
  "connected",
  "expired",
  "cancelled",
  "disconnecting",
  "disconnected",
  "failed",
  "needs_reconnect",
] as const;

export type ConnectionStatus = typeof CONNECTION_STATUSES[number];
export type ConnectionValidationStatus =
  | "connected"
  | "pending"
  | "expired"
  | "disconnected"
  | "unknown";
export type ConnectionId = string;

export interface ConnectionContext {
  readonly cms: CmsId;
  readonly connectionId: ConnectionId;
  readonly epoch: string;
}

export interface ConnectionValidation {
  readonly status: ConnectionValidationStatus;
  readonly principalVerification: "verified" | "unavailable";
}

export interface ConnectionMetadata {
  readonly id: ConnectionId;
  readonly cms: CmsId;
  readonly status: ConnectionStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastValidatedAt: string | null;
}

export interface ConnectionMetadataStore {
  /**
   * Acquires the sole writer for the store's backing data and fails closed if
   * another process owns it. Closing the writer releases that ownership.
   */
  openWriter(): Promise<ConnectionMetadataWriter>;
}

export interface ConnectionMetadataWriter {
  load(): Promise<readonly ConnectionMetadata[]>;
  save(connections: readonly ConnectionMetadata[]): Promise<void>;
  close(): Promise<void>;
}

/**
 * Authentication and session material remain adapter-owned and are resolved
 * privately from the opaque connection ID.
 */
export interface CmsConnectionAdapter {
  readonly cms: CmsId;
  startLogin(connectionId: ConnectionId): Promise<void>;
  validate(connectionId: ConnectionId): Promise<ConnectionValidation>;
  cancelLogin(connectionId: ConnectionId): Promise<void>;
  disconnect(connectionId: ConnectionId): Promise<void>;
}

export type ConnectionErrorCode =
  | "CONNECTION_NOT_FOUND"
  | "CONNECTION_REQUIRED"
  | "CONNECTION_AMBIGUOUS"
  | "CONNECTION_DISCONNECTED"
  | "CONNECTION_EXPIRED"
  | "CONNECTION_RECONNECT_REQUIRED"
  | "CONNECTION_CONNECTING"
  | "CONNECTION_CANCELLED"
  | "CONNECTION_DISCONNECTING"
  | "CONNECTION_CONTEXT_STALE"
  | "CONNECTION_TIMEOUT"
  | "CONNECTION_FAILED"
  | "CONNECTION_ADAPTER_UNAVAILABLE"
  | "CONNECTION_INVALID_TRANSITION"
  | "CONNECTION_OPERATION_FAILED"
  | "CONNECTION_METADATA_INVALID"
  | "CONNECTION_PERSISTENCE_FAILED"
  | "CONNECTION_WRITER_UNAVAILABLE"
  | "CONNECTION_NOT_REMOVABLE"
  | "CONNECTION_LEGACY_PROTECTED"
  | "CONNECTION_CONTEXT_MISMATCH";

export class ConnectionRegistryError extends Error {
  constructor(
    readonly code: ConnectionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ConnectionRegistryError";
  }
}

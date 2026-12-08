import { z } from "zod";
import type { SquarespaceBrowserService } from "../browser/squarespace-browser.service.js";
import type { SquarespaceConnectionAdapter } from "../adapters/squarespace/squarespace-connection.adapter.js";
import {
  ConnectionRegistry,
  ConnectionSelection,
} from "../connections/connection-registry.js";
import { runWithConnectionBinding } from "../approval/mutation-approval.js";
import {
  ConnectionRegistryError,
  type ConnectionContext,
  type ConnectionId,
} from "../connections/connection-types.js";

/**
 * Optional explicit connection selector for connection-bound tools.
 * Resolution order: explicit connection_id, then this session's selection,
 * then the unique connected connection. Anything ambiguous fails closed
 * with CONNECTION_AMBIGUOUS / CONNECTION_REQUIRED from the registry.
 * An explicit connection_id never mutates the session selection.
 */
export const optionalConnectionIdField = {
  connection_id: z
    .string()
    .uuid()
    .optional()
    .describe(
      "Optional connection ID from list_connections. Defaults to this session's selected connection, or the unique connected connection.",
    ),
};

export interface BoundResult<T> {
  readonly connectionId: ConnectionId;
  readonly cms: ConnectionContext["cms"];
  readonly result: T;
}

/**
 * Executes discovery/inspection work against the browser runtime that
 * belongs to one immutable connection context, and guards legacy
 * (not-yet-connection-bound) tools against cross-account misuse.
 */
export interface BoundConnectionRunner {
  readonly legacyConnectionId: ConnectionId | undefined;
  /** Resolve the immutable context without running browser work. */
  resolve(connectionId?: ConnectionId): Promise<ConnectionContext>;
  /** Fail closed if the context epoch is no longer current. */
  assertCurrent(context: ConnectionContext): Promise<void>;
  /** Run under the context's approval binding without browser work
   * (e.g. requesting human approval before execution). */
  withBinding<T>(
    context: ConnectionContext,
    operation: () => Promise<T>,
  ): Promise<T>;
  /** Execute against a previously resolved immutable context. */
  runContext<T>(
    context: ConnectionContext,
    operation: (
      browser: SquarespaceBrowserService,
      context: ConnectionContext,
    ) => Promise<T>,
  ): Promise<BoundResult<T>>;
  run<T>(
    connectionId: ConnectionId | undefined,
    operation: (
      browser: SquarespaceBrowserService,
      context: ConnectionContext,
    ) => Promise<T>,
  ): Promise<BoundResult<T>>;
  /**
   * Fail-closed guard for tools that still operate on the shared legacy
   * browser (mutations until Milestone 4, plus unbound read paths).
   * If this session has selected a non-legacy connection, running such a
   * tool would silently act on the legacy account, so it is refused.
   */
  assertLegacyToolAllowed(toolName: string): void;
}

export class ConnectionBoundRunner implements BoundConnectionRunner {
  constructor(
    private readonly registry: ConnectionRegistry,
    private readonly selection: ConnectionSelection,
    private readonly adapter: SquarespaceConnectionAdapter,
  ) {}

  get legacyConnectionId(): ConnectionId | undefined {
    return this.adapter.legacyId;
  }

  async resolve(connectionId?: ConnectionId): Promise<ConnectionContext> {
    return this.selection.capture(connectionId);
  }

  async assertCurrent(context: ConnectionContext): Promise<void> {
    await this.registry.assertContextCurrent(context);
  }

  async withBinding<T>(
    context: ConnectionContext,
    operation: () => Promise<T>,
  ): Promise<T> {
    await this.assertCurrent(context);
    const result = await runWithConnectionBinding(
      {
        connectionId: context.connectionId,
        cms: context.cms,
        epoch: context.epoch,
      },
      operation,
    );
    await this.assertCurrent(context);
    return result;
  }

  async runContext<T>(
    context: ConnectionContext,
    operation: (
      browser: SquarespaceBrowserService,
      context: ConnectionContext,
    ) => Promise<T>,
  ): Promise<BoundResult<T>> {
    const result = await this.adapter.runBound(
      context,
      (candidate) => this.registry.assertContextCurrent(candidate),
      (browser) =>
        runWithConnectionBinding(
          {
            connectionId: context.connectionId,
            cms: context.cms,
            epoch: context.epoch,
          },
          () => operation(browser, context),
        ),
    );
    return { connectionId: context.connectionId, cms: context.cms, result };
  }

  async run<T>(
    connectionId: ConnectionId | undefined,
    operation: (
      browser: SquarespaceBrowserService,
      context: ConnectionContext,
    ) => Promise<T>,
  ): Promise<BoundResult<T>> {
    const context = await this.selection.capture(connectionId);
    return this.runContext(context, operation);
  }

  assertLegacyToolAllowed(toolName: string): void {
    const selectedId = this.selection.selectedId;
    if (selectedId === undefined) return;
    if (this.adapter.legacyId !== undefined && selectedId === this.adapter.legacyId) {
      return;
    }
    throw new ConnectionRegistryError(
      "CONNECTION_CONTEXT_MISMATCH",
      `'${toolName}' is not yet connection-bound and would act on the legacy account, but a different connection is selected for this session. Select the legacy connection or clear the selection first; connection-bound execution for this tool arrives in a later milestone.`,
    );
  }
}

/**
 * Merges connection identity into a tool result so every bound result is
 * scoped and auditable. Object results keep their existing fields
 * (additive only); arrays/scalars are wrapped under `result`.
 */
export function scopedResult<T>(bound: BoundResult<T>): unknown {
  const identity = { connectionId: bound.connectionId, cms: bound.cms };
  if (
    bound.result !== null &&
    typeof bound.result === "object" &&
    !Array.isArray(bound.result)
  ) {
    return { ...identity, ...(bound.result as Record<string, unknown>) };
  }
  return { ...identity, result: bound.result };
}

export const LEGACY_UNBOUND_NOTE =
  "Not yet connection-bound: this operates on the legacy account and is refused while a different connection is selected for this session.";

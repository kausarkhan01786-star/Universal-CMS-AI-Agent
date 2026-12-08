/**
 * Universal CMS Adapter SDK — the stable, CMS-neutral surface every adapter
 * implements against. See docs/adapter-sdk.md for the full guide.
 *
 * Design rules (blueprint §5, §7, §13):
 * - Contracts are split into small pieces. An adapter implements only the
 *   pieces it can really perform; it must never add a fake method that
 *   returns success for unsupported work. Unsupported operations return an
 *   explicit `unsupported` OperationResult (see adapter-result.ts).
 * - Every operation receives an immutable connection context. Adapters must
 *   fail closed on ambiguous, stale, or mismatched identity and must never
 *   silently fall back to another account.
 * - Capability declarations are the source of truth: declared support must
 *   match what the adapter actually exposes (MCP tools vs workflow actions
 *   are distinguished by `invocationKind`).
 * - Outputs and errors are normalized and redacted: no credentials, cookies,
 *   tokens, or browser-profile filesystem paths may leave the adapter.
 */
import type { ConnectionBinding } from "../approval/mutation-approval.js";
import type { CmsId, RegisteredCapability } from "../capabilities/capability-types.js";
import type {
  CmsConnectionAdapter,
  ConnectionContext,
  ConnectionId,
  ConnectionValidation,
} from "../connections/connection-types.js";
import type { AdapterCapabilityDeclaration } from "./adapter-capability.js";
import type { AdapterMetadata, Page, Site } from "./adapter-contract.js";
import type { OperationResult } from "./adapter-result.js";

export type {
  AdapterCapabilityDeclaration,
  AdapterCapabilityDescriptor,
} from "./adapter-capability.js";
export {
  adapterCapabilityDeclarationSchema,
  adapterCapabilityDescriptorSchema,
} from "./adapter-capability.js";
export type {
  AdapterContext,
  AdapterMetadata,
  AdapterSiteIdentity,
  Asset,
  AssetInput,
  AssetOperations,
  Block,
  BlockContent,
  BlockInput,
  BlockOperations,
  CMSAdapter,
  DesignOperations,
  DesignSystem,
  DesignSystemUpdate,
  Layout,
  Page,
  PageInput,
  PageOperations,
  PageUpdate,
  ProviderSpecificData,
  PublishingOperations,
  Section,
  SectionInput,
  SectionOperations,
  SEOConfiguration,
  SEOOperations,
  Site,
  SiteInspector,
  Snapshot,
  SnapshotOperations,
} from "./adapter-contract.js";
export {
  operationError,
  operationSuccess,
  PROVIDER_ERROR_CODES,
  redactSensitiveText,
  serializeOperationResult,
  unsupportedOperation,
} from "./adapter-result.js";
export type {
  OperationMetadata,
  OperationResult,
  ProviderError,
  ProviderErrorCode,
  SerializedOperationResult,
  UnsupportedOperationError,
} from "./adapter-result.js";
export type {
  CapabilityInvocationKind,
  CapabilityOperation,
  CapabilityOperationBinding,
  CapabilityStatus,
  CapabilityWorkflowOperation,
  CmsId,
  RegisteredCapability,
} from "../capabilities/capability-types.js";
export type {
  CmsConnectionAdapter,
  ConnectionContext,
  ConnectionId,
  ConnectionValidation,
} from "../connections/connection-types.js";

/** Current SDK contract version. Bump only on breaking contract changes. */
export const ADAPTER_SDK_CONTRACT_VERSION = "1" as const;

/**
 * Immutable execution context handed to every adapter operation. The
 * connection identity (id + cms + epoch) is resolved once by the Universal
 * Core; adapters must assert it is still current before mutating and must
 * never substitute another connection.
 */
export interface AdapterExecutionContext {
  readonly connection: ConnectionContext;
  readonly siteId?: string;
  readonly requestId: string;
  readonly signal: AbortSignal;
}

/** Approval binding derived from an execution context (connection+epoch). */
export function connectionBindingFromContext(
  context: AdapterExecutionContext,
): ConnectionBinding {
  return {
    connectionId: context.connection.connectionId,
    cms: context.connection.cms,
    epoch: context.connection.epoch,
  };
}

/**
 * Connection lifecycle: start login, explicitly validate, cancel, and
 * disconnect. Authentication material stays adapter-owned, resolved
 * privately from the opaque connection ID; it is never returned.
 */
export interface AdapterConnectionLifecycle extends CmsConnectionAdapter {
  readonly cms: CmsId;
  startLogin(connectionId: ConnectionId): Promise<void>;
  validate(connectionId: ConnectionId): Promise<ConnectionValidation>;
  cancelLogin(connectionId: ConnectionId): Promise<void>;
  disconnect(connectionId: ConnectionId): Promise<void>;
}

/** Capability declaration: what this adapter can and cannot do, truthfully. */
export interface AdapterCapabilityProvider {
  readonly metadata: AdapterMetadata;
  /** Normalized capability descriptors (support/access/mechanism/evidence). */
  declareCapabilities(): AdapterCapabilityDeclaration;
  /** Registry view used by the planner; toolNames are callable MCP tools only. */
  registeredCapabilities(): readonly RegisteredCapability[];
}

/** Discovery: enumerate websites/resources inside one connection. */
export interface AdapterDiscovery {
  listWebsites(
    context: AdapterExecutionContext,
  ): Promise<OperationResult<readonly Site[]>>;
}

/** Inspection: read-only page discovery and inspection inside one site. */
export interface AdapterInspection {
  listPages(
    context: AdapterExecutionContext,
  ): Promise<OperationResult<readonly Page[]>>;
  inspectPage(
    context: AdapterExecutionContext,
    pageId: string,
  ): Promise<OperationResult<Page>>;
}

/** One approved, exact operation the adapter is asked to execute. */
export interface AdapterOperationRequest {
  /** Stable normalized operation id, e.g. "website.content.create". */
  readonly operation: string;
  readonly targetId?: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

/** Evidence an adapter returns after execution; never a bare "clicked" claim. */
export interface AdapterExecutionEvidence {
  readonly operation: string;
  readonly connectionId: ConnectionId;
  readonly cms: CmsId;
  readonly executed: boolean;
  readonly saved: boolean;
  readonly published: boolean;
  readonly verification: "passed" | "failed" | "partial" | "not_run";
  readonly details: Readonly<Record<string, string | number | boolean | null>>;
}

/**
 * Execution: perform one approved operation. Implementations must re-check
 * identity/preconditions immediately before mutating, must not publish
 * unless the approved operation explicitly says so, and must return
 * `unsupported` — never fake success — for operations they cannot perform.
 */
export interface AdapterExecution {
  execute(
    context: AdapterExecutionContext,
    request: AdapterOperationRequest,
  ): Promise<OperationResult<AdapterExecutionEvidence>>;
}

/**
 * Verification: re-read CMS state and compare it with the expected state.
 * Verification is based on observable evidence, not on the execution claim.
 */
export interface AdapterVerification {
  verify(
    context: AdapterExecutionContext,
    request: AdapterOperationRequest,
    expected: Readonly<Record<string, unknown>>,
  ): Promise<OperationResult<AdapterExecutionEvidence>>;
}

/**
 * The full adapter shape. Every piece is optional except metadata,
 * lifecycle, and capability declaration: an adapter advertises only what it
 * implements, and the conformance suite (src/adapters/conformance/) checks
 * that the advertisement is truthful.
 */
export interface UniversalCmsAdapter {
  readonly metadata: AdapterMetadata;
  readonly lifecycle: AdapterConnectionLifecycle;
  readonly capabilities: AdapterCapabilityProvider;
  readonly discovery?: AdapterDiscovery;
  readonly inspection?: AdapterInspection;
  readonly execution?: AdapterExecution;
  readonly verification?: AdapterVerification;
}

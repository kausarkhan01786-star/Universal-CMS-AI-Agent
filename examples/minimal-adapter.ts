/**
 * Minimal example adapter skeleton (Milestone 6 SDK illustration).
 *
 * This is documentation-by-code only: it is NOT registered as a real CMS
 * adapter, performs no network/browser access, and must not be described as
 * supporting any platform. Copy this shape when starting a real adapter,
 * then make it pass src/adapters/conformance/ before claiming support.
 */
import {
  ADAPTER_SDK_CONTRACT_VERSION,
  operationSuccess,
  unsupportedOperation,
  type AdapterExecutionContext,
  type AdapterOperationRequest,
  type UniversalCmsAdapter,
} from "../src/adapters/sdk.js";

export function createMinimalExampleAdapter(): UniversalCmsAdapter {
  const metadata = {
    cms: "wordpress" as const,
    adapterId: "example-minimal-adapter",
    contractVersion: ADAPTER_SDK_CONTRACT_VERSION,
  };

  return {
    metadata,
    lifecycle: {
      cms: metadata.cms,
      // A real adapter opens its authorized login flow here. The example
      // has no account access, so validation honestly stays "pending".
      startLogin: async () => {},
      validate: async () => ({
        status: "pending",
        principalVerification: "unavailable",
      }),
      cancelLogin: async () => {},
      disconnect: async () => {},
    },
    capabilities: {
      metadata,
      declareCapabilities: () => ({
        cms: metadata.cms,
        adapterId: metadata.adapterId,
        contractVersion: metadata.contractVersion,
        descriptors: [
          {
            capabilityId: "website.pages",
            operationId: "read",
            support: "not_verified",
            access: "read_only",
            executionMechanism: "unknown",
            verification: "not_verified",
            approvalRequirement: "none",
            permissionRequirement: { kind: "unknown" },
            evidence: [],
          },
        ],
      }),
      // No registry binding yet: claiming none is the truthful declaration.
      registeredCapabilities: () => [],
    },
    discovery: {
      listWebsites: async (context: AdapterExecutionContext) => {
        assertContext(context);
        return operationSuccess([]);
      },
    },
    execution: {
      // Unsupported work returns explicit unsupported, never fake success.
      execute: async (
        _context: AdapterExecutionContext,
        request: AdapterOperationRequest,
      ) => unsupportedOperation(request.operation),
    },
  };
}

function assertContext(context: AdapterExecutionContext): void {
  if (!context.connection.connectionId || !context.connection.epoch) {
    throw new Error("A current connection context is required.");
  }
  if (context.signal.aborted) {
    throw new Error("The operation was cancelled.");
  }
}

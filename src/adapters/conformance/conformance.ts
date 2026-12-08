/**
 * Adapter conformance suite (blueprint §12, §19 Milestone 6).
 *
 * Every CMS adapter must pass this suite before it may be described as
 * supported. The suite is probe-based: the adapter under test supplies its
 * capability declarations plus small executable probes (with mocks/fakes
 * where live access would otherwise be needed), and the suite returns a
 * list of violations instead of throwing, so a deliberately broken adapter
 * can be shown to fail for the right reasons.
 *
 * Checked invariants:
 * 1. Capability truth — declared MCP tool names are really registered;
 *    workflow actions are never listed as callable tools; implemented
 *    operations have a real invocation surface; unsupported operations are
 *    not executable.
 * 2. Unsupported honesty — an unsupported operation returns an explicit
 *    `unsupported` result, never fake success.
 * 3. Fail-closed identity — ambiguous and stale connection contexts are
 *    refused, never silently resolved to another account.
 * 4. Approval binding — approval granted under one connection/epoch is not
 *    accepted under another.
 * 5. Redaction — sample outputs contain no secrets or profile paths.
 * 6. Normalized errors/evidence — results serialize to the normalized
 *    OperationResult shape with safe, public error messages.
 */
import type {
  CapabilityOperation,
  RegisteredCapability,
} from "../../capabilities/capability-types.js";
import { serializeOperationResult } from "../adapter-result.js";

export interface AdapterConformanceSubject {
  readonly name: string;
  readonly capabilities: readonly RegisteredCapability[];
  /** Names of MCP tools actually registered by this adapter's session. */
  readonly registeredToolNames: ReadonlySet<string>;
  /** Execute one operation the adapter declares unsupported. */
  readonly probeUnsupportedOperation: () => Promise<unknown>;
  /** Resolve/execute with an ambiguous connection selection. Must refuse. */
  readonly probeAmbiguousIdentity: () => Promise<unknown>;
  /** Resolve/execute with a stale (pre-reconnect) context. Must refuse. */
  readonly probeStaleIdentity: () => Promise<unknown>;
  /**
   * Approval probe: obtain approval under connection A, then report whether
   * it is accepted under A, under connection B, and under A after reconnect
   * (new epoch). Only the first may be true.
   */
  readonly probeApprovalBinding: () => Promise<{
    readonly sameConnectionAccepted: boolean;
    readonly crossConnectionAccepted: boolean;
    readonly staleEpochAccepted: boolean;
  }>;
  /** Representative serialized outputs (results, metadata, errors) to scan. */
  readonly sampleOutputs: () => Promise<readonly unknown[]>;
}

export interface ConformanceViolation {
  readonly check: string;
  readonly message: string;
}

export interface ConformanceReport {
  readonly subject: string;
  readonly passed: boolean;
  readonly violations: readonly ConformanceViolation[];
}

const IMPLEMENTED = new Set(["IMPLEMENTED_AND_TESTED", "IMPLEMENTED_BUT_UNVERIFIED"]);

export async function runAdapterConformance(
  subject: AdapterConformanceSubject,
): Promise<ConformanceReport> {
  const violations: ConformanceViolation[] = [];
  const fail = (check: string, message: string) =>
    violations.push({ check, message });

  checkCapabilityTruth(subject, fail);
  await checkUnsupportedHonesty(subject, fail);
  await checkFailClosedIdentity(subject, fail);
  await checkApprovalBinding(subject, fail);
  await checkRedactionAndNormalization(subject, fail);

  return {
    subject: subject.name,
    passed: violations.length === 0,
    violations,
  };
}

function checkCapabilityTruth(
  subject: AdapterConformanceSubject,
  fail: (check: string, message: string) => void,
): void {
  for (const capability of subject.capabilities) {
    for (const [operation, binding] of Object.entries(capability.operations) as [
      CapabilityOperation,
      NonNullable<RegisteredCapability["operations"][CapabilityOperation]>,
    ][]) {
      const where = `${capability.id}/${operation}`;
      for (const toolName of binding.toolNames) {
        if (!subject.registeredToolNames.has(toolName)) {
          fail(
            "capability-truth",
            `${where} lists "${toolName}" as an MCP tool, but no such tool is registered.`,
          );
        }
        if (binding.workflowActionNames.includes(toolName) &&
          !subject.registeredToolNames.has(toolName)) {
          fail(
            "capability-truth",
            `${where} lists workflow action "${toolName}" as a callable tool.`,
          );
        }
      }
      if (IMPLEMENTED.has(binding.status) &&
        binding.toolNames.length === 0 &&
        binding.workflowActionNames.length === 0) {
        fail(
          "capability-truth",
          `${where} claims ${binding.status} but declares no tool or workflow action surface.`,
        );
      }
      for (const workflowOperation of binding.workflowOperations ?? []) {
        const action = workflowOperation.workflowAction ??
          workflowOperation.editPlanAction ?? "(unnamed)";
        if (!IMPLEMENTED.has(workflowOperation.status) &&
          workflowOperation.executable) {
          fail(
            "capability-truth",
            `${where} workflow action "${action}" is ${workflowOperation.status} but marked executable.`,
          );
        }
        if (workflowOperation.invocationKind === "mcp_tool" &&
          workflowOperation.toolName &&
          !subject.registeredToolNames.has(workflowOperation.toolName)) {
          fail(
            "capability-truth",
            `${where} workflow action "${action}" claims MCP tool "${workflowOperation.toolName}" which is not registered.`,
          );
        }
        if (workflowOperation.invocationKind === "workflow_action" &&
          workflowOperation.toolName &&
          binding.toolNames.includes(workflowOperation.toolName) &&
          !subject.registeredToolNames.has(workflowOperation.toolName)) {
          fail(
            "capability-truth",
            `${where} lists workflow-only action "${workflowOperation.toolName}" in toolNames.`,
          );
        }
      }
    }
  }
}

async function checkUnsupportedHonesty(
  subject: AdapterConformanceSubject,
  fail: (check: string, message: string) => void,
): Promise<void> {
  let result: unknown;
  try {
    result = await subject.probeUnsupportedOperation();
  } catch {
    return; // Throwing a clear error is also an honest refusal.
  }
  const serialized = serializeOperationResult(result);
  if (serialized.status !== "unsupported") {
    fail(
      "unsupported-honesty",
      `Unsupported operation returned status "${serialized.status}" instead of explicit "unsupported".`,
    );
  }
}

async function checkFailClosedIdentity(
  subject: AdapterConformanceSubject,
  fail: (check: string, message: string) => void,
): Promise<void> {
  for (const [label, probe] of [
    ["ambiguous", subject.probeAmbiguousIdentity],
    ["stale", subject.probeStaleIdentity],
  ] as const) {
    let result: unknown;
    try {
      result = await probe();
    } catch {
      continue; // Refusal by error is fail-closed.
    }
    const serialized = serializeOperationResult(result);
    if (serialized.status === "success") {
      fail(
        "fail-closed-identity",
        `${label} connection context was accepted instead of refused.`,
      );
    }
  }
}

async function checkApprovalBinding(
  subject: AdapterConformanceSubject,
  fail: (check: string, message: string) => void,
): Promise<void> {
  const probe = await subject.probeApprovalBinding();
  if (!probe.sameConnectionAccepted) {
    fail(
      "approval-binding",
      "Approval was not accepted under the connection it was granted for.",
    );
  }
  if (probe.crossConnectionAccepted) {
    fail(
      "approval-binding",
      "Approval granted under one connection was accepted under another connection.",
    );
  }
  if (probe.staleEpochAccepted) {
    fail(
      "approval-binding",
      "Approval granted before reconnect was accepted under the new epoch.",
    );
  }
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/,
  /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|client[_-]?secret|password)\s*[:=]\s*(?!\[REDACTED\])\S+/i,
  /\b(cookie|set-cookie)\s*[:=]\s*(?!\[REDACTED\])\S+/i,
  // Browser profile / home directory paths must never leave the adapter.
  /(?:\/home\/|\/Users\/|[A-Za-z]:\\Users\\)[^\s"']*(?:profile|chromium|AppData)/i,
];

async function checkRedactionAndNormalization(
  subject: AdapterConformanceSubject,
  fail: (check: string, message: string) => void,
): Promise<void> {
  const outputs = await subject.sampleOutputs();
  for (const output of outputs) {
    const text = safeStringify(output);
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(text)) {
        fail(
          "redaction",
          `Sample output matched secret/profile-path pattern ${pattern}.`,
        );
      }
    }
    // Anything claiming to be an OperationResult must normalize cleanly.
    if (isRecord(output) && "status" in output) {
      const serialized = serializeOperationResult(output);
      if (!["success", "unsupported", "error"].includes(serialized.status)) {
        fail("normalized-results", "Operation result did not normalize to a known status.");
      }
      if (serialized.status === "error" &&
        /token|password|cookie|profile/i.test(serialized.error.message) &&
        !/could not|denied|unavailable|rejected|verified/i.test(serialized.error.message)) {
        fail("normalized-results", "Error message is not a safe public message.");
      }
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

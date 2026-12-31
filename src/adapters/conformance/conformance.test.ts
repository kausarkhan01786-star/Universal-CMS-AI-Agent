import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMinimalExampleAdapter } from "../../../examples/minimal-adapter.js";
import {
  MutationApprovalGuard,
  runWithConnectionBinding,
  type ConnectionBinding,
} from "../../approval/mutation-approval.js";
import {
  capabilityRegistry,
  getCapabilitiesForCms,
} from "../../capabilities/capability-registry.js";
import {
  ConnectionRegistry,
  ConnectionSelection,
} from "../../connections/connection-registry.js";
import type { CmsConnectionAdapter } from "../../connections/connection-types.js";
import { createMcpClientSession } from "../../runtime/mcp-client-session.js";
import { SharedBrowserRuntime } from "../../runtime/shared-browser-runtime.js";
import {
  operationError,
  operationSuccess,
  serializeOperationResult,
  unsupportedOperation,
} from "../adapter-result.js";
import {
  runAdapterConformance,
  type AdapterConformanceSubject,
} from "./conformance.js";

const mockLifecycle: CmsConnectionAdapter = {
  cms: "squarespace",
  startLogin: async () => {},
  validate: async () => ({
    status: "connected",
    principalVerification: "unavailable",
  }),
  cancelLogin: async () => {},
  disconnect: async () => {},
};

async function connectedRegistry() {
  const registry = ConnectionRegistry.inMemory({ adapters: [mockLifecycle] });
  const connect = async () => {
    const created = await registry.create("squarespace");
    await registry.startConnect(created.id);
    await registry.validate(created.id);
    return created.id;
  };
  return { registry, connect };
}

async function approvalProbe() {
  const guard = new MutationApprovalGuard({
    requestApproval: async () => true,
  });
  const bindingA: ConnectionBinding = {
    connectionId: "connection-a",
    cms: "squarespace",
    epoch: "epoch-1",
  };
  const attempt = async (runBinding: ConnectionBinding) => {
    const { proposal, receipt } = await guard.requestApproval({
      connection: bindingA,
      provider: "squarespace",
      websiteId: "site-1",
      pageId: "page-1",
      action: "content.add_text_section",
      targetResource: "section-1",
      payload: { text: "Hello" },
      permissionScopes: ["content.section.create", "content.save"],
    });
    try {
      await runWithConnectionBinding(runBinding, () =>
        guard.runAuthorized(proposal, receipt, async () => "done"));
      return true;
    } catch {
      return false;
    }
  };
  return {
    sameConnectionAccepted: await attempt(bindingA),
    crossConnectionAccepted: await attempt({
      ...bindingA,
      connectionId: "connection-b",
    }),
    staleEpochAccepted: await attempt({ ...bindingA, epoch: "epoch-2" }),
  };
}

async function registeredToolNames(): Promise<ReadonlySet<string>> {
  const profileDirectory = await mkdtemp(join(tmpdir(), "conformance-test-"));
  const runtime = new SharedBrowserRuntime({ profileDirectory });
  runtime.browserService.close = async () => undefined;
  await runtime.initialize();
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const session = createMcpClientSession(runtime, serverTransport, {});
  const client = new Client({ name: "conformance", version: "1.0.0" });
  try {
    await session.server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    return new Set(tools.map((tool) => tool.name));
  } finally {
    await client.close().catch(() => undefined);
    await session.close().catch(() => undefined);
    await runtime.shutdown().catch(() => undefined);
    await rm(profileDirectory, { recursive: true, force: true });
  }
}

test("Squarespace adapter passes the conformance suite (mocked, not live)", async () => {
  const subject: AdapterConformanceSubject = {
    name: "squarespace",
    capabilities: getCapabilitiesForCms("squarespace"),
    registeredToolNames: await registeredToolNames(),
    probeUnsupportedOperation: async () => {
      const eligibility = capabilityRegistry.isOperationEligible(
        "squarespace",
        "website.pages",
        "delete",
        { humanApprovalGranted: true, verificationCompleted: true },
      );
      return eligibility.eligible
        ? operationSuccess("deleted")
        : unsupportedOperation("website.pages.delete");
    },
    probeAmbiguousIdentity: async () => {
      const { registry, connect } = await connectedRegistry();
      await connect();
      await connect();
      return new ConnectionSelection(registry).capture();
    },
    probeStaleIdentity: async () => {
      const { registry, connect } = await connectedRegistry();
      const id = await connect();
      const selection = new ConnectionSelection(registry);
      const stale = await selection.capture(id);
      await registry.disconnect(id);
      await registry.startConnect(id);
      await registry.validate(id);
      return registry.assertContextCurrent(stale);
    },
    probeApprovalBinding: approvalProbe,
    sampleOutputs: async () => [
      serializeOperationResult(
        operationError("provider_unavailable", "token=should-not-leak"),
      ),
      serializeOperationResult(unsupportedOperation("website.pages.delete")),
      getCapabilitiesForCms("squarespace"),
    ],
  };

  const report = await runAdapterConformance(subject);
  assert.deepEqual(report.violations, []);
  assert.equal(report.passed, true);
});

test("registry distinguishes MCP tools from workflow actions", () => {
  const pagesCreate = capabilityRegistry
    .getCapability("squarespace", "website.pages")?.operations.create;
  assert.deepEqual(pagesCreate?.toolNames, []);
  assert.deepEqual(pagesCreate?.workflowActionNames, ["create_page"]);

  const contentCreate = capabilityRegistry
    .getCapability("squarespace", "website.content")?.operations.create;
  assert.deepEqual(contentCreate?.toolNames, ["add_text_section", "execute_design_section"]);
  assert.ok(contentCreate?.workflowActionNames.includes("add_text_block"));

  const contentUpdate = capabilityRegistry
    .getCapability("squarespace", "website.content")?.operations.update;
  assert.deepEqual(contentUpdate?.toolNames, []);
  assert.ok(contentUpdate?.workflowActionNames.includes("edit_text_block"));

  const createPage = capabilityRegistry.getWorkflowOperation(
    "squarespace",
    "create_page",
    "workflowAction",
  );
  assert.equal(createPage?.invocationKind, "workflow_action");

  // Without workflow context, a workflow-only operation is not eligible and
  // the reason says so instead of pretending a tool exists.
  const eligibility = capabilityRegistry.isOperationEligible(
    "squarespace",
    "website.pages",
    "create",
    {
      grantedPermissions: ["page.create"],
      humanApprovalGranted: true,
      verificationCompleted: true,
    },
  );
  assert.equal(eligibility.eligible, false);
  assert.match(eligibility.reason ?? "", /workflow action/);
});

test("minimal example adapter skeleton passes conformance", async () => {
  const adapter = createMinimalExampleAdapter();
  const context = {
    connection: {
      cms: "wordpress" as const,
      connectionId: "example-connection",
      epoch: "epoch-1",
    },
    requestId: "request-1",
    signal: new AbortController().signal,
  };
  const report = await runAdapterConformance({
    name: "example-minimal-adapter",
    capabilities: adapter.capabilities.registeredCapabilities(),
    registeredToolNames: new Set(),
    probeUnsupportedOperation: () =>
      adapter.execution!.execute(context, {
        operation: "website.pages.delete",
        payload: {},
      }),
    probeAmbiguousIdentity: async () => {
      throw new Error("ambiguous connection refused");
    },
    probeStaleIdentity: async () => {
      throw new Error("stale connection refused");
    },
    probeApprovalBinding: approvalProbe,
    sampleOutputs: async () => [
      serializeOperationResult(await adapter.discovery!.listWebsites(context)),
      adapter.capabilities.declareCapabilities(),
    ],
  });
  assert.deepEqual(report.violations, []);
});

test("conformance suite catches a deliberately broken adapter", async () => {
  const brokenCapabilities = getCapabilitiesForCms("squarespace").map(
    (capability) =>
      capability.id === "website.pages"
        ? {
            ...capability,
            operations: {
              ...capability.operations,
              create: {
                ...capability.operations.create!,
                // Lies: create_page is not a registered MCP tool.
                toolNames: ["create_page"],
              },
            },
          }
        : capability,
  );
  const report = await runAdapterConformance({
    name: "broken-fake",
    capabilities: brokenCapabilities,
    registeredToolNames: new Set(["list_pages"]),
    // Fake success for unsupported work.
    probeUnsupportedOperation: async () => operationSuccess("deleted"),
    // Silently accepts ambiguous/stale identity.
    probeAmbiguousIdentity: async () => operationSuccess("some-account"),
    probeStaleIdentity: async () => operationSuccess("old-epoch"),
    // Approval replayable everywhere.
    probeApprovalBinding: async () => ({
      sameConnectionAccepted: true,
      crossConnectionAccepted: true,
      staleEpochAccepted: true,
    }),
    // Leaks a token and a profile path.
    sampleOutputs: async () => [
      { note: "api_key=super-secret-value" },
      { profile: "/home/user/.local/share/app/chromium-profile" },
    ],
  });

  assert.equal(report.passed, false);
  const checks = new Set(report.violations.map((violation) => violation.check));
  assert.deepEqual(
    [...checks].sort(),
    [
      "approval-binding",
      "capability-truth",
      "fail-closed-identity",
      "redaction",
      "unsupported-honesty",
    ],
  );
});

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BrowserOperationLock } from "../browser/browser-operation-lock.js";
import {
  analyzeRequirementsInputSchema,
  approveWorkflowTasksInputSchema,
  executeWorkflowInputSchema,
  planWebsiteWorkflowInputSchema,
  workflowIdInputSchema,
} from "../workflow/workflow-types.js";
import { WebsiteWorkflowService } from "../workflow/website-workflow.service.js";
import {
  outputSchema,
  readOnlyAnnotations,
  runTool as executeTool,
} from "./tool-helpers.js";
import type { SquarespaceBrowserService } from "../browser/squarespace-browser.service.js";
import type { ConnectionContext } from "../connections/connection-types.js";
import { ConnectionRegistryError } from "../connections/connection-types.js";
import {
  LEGACY_UNBOUND_NOTE,
  optionalConnectionIdField,
  scopedResult,
  type BoundConnectionRunner,
} from "./connection-bound.js";

export interface WorkflowToolBinding {
  readonly runner: BoundConnectionRunner;
  /** Per-connection (id+epoch) workflow service on that runtime. */
  readonly forContext: (
    browser: SquarespaceBrowserService,
    context: ConnectionContext,
  ) => WebsiteWorkflowService;
  /** Locate the service+context that owns a workflow, if bound. */
  readonly find: (
    workflowId: string,
  ) => { service: WebsiteWorkflowService; context: ConnectionContext } | undefined;
}


const LEGACY_GUARDED_WORKFLOW_TOOLS = new Set([
  "plan_website_workflow",
  "approve_workflow_tasks",
  "execute_website_workflow",
]);

export function registerWorkflowTools(
  server: McpServer,
  workflow: WebsiteWorkflowService,
  browserOperationLock: BrowserOperationLock,
  binding?: BoundConnectionRunner | WorkflowToolBinding,
): void {
  const bound =
    binding !== undefined && "forContext" in binding ? binding : undefined;
  const guard = bound?.runner ??
    (binding as BoundConnectionRunner | undefined);
  const boundNote = bound
    ? " Connection-bound: runs on the selected connection's runtime; approval cannot be replayed under another connection."
    : " " + LEGACY_UNBOUND_NOTE;
  const resolveOwned = async (
    workflowId: string,
    connectionId: string | undefined,
  ) => {
    const context = await bound!.runner.resolve(connectionId);
    const owned = bound!.find(workflowId);
    if (!owned) {
      throw new ConnectionRegistryError(
        "CONNECTION_CONTEXT_MISMATCH",
        "This workflow was not planned under a bound connection context in this session; replan it under the selected connection.",
      );
    }
    if (
      owned.context.connectionId !== context.connectionId ||
      owned.context.epoch !== context.epoch
    ) {
      throw new ConnectionRegistryError(
        "CONNECTION_CONTEXT_MISMATCH",
        "This workflow belongs to a different connection context and cannot be approved or executed under the selected connection.",
      );
    }
    return { context, service: owned.service };
  };
  // Workflow planning/approval/execution still run on the legacy browser
  // until Milestone 4; refuse them while another connection is selected.
  // Status/QA/cancel stay available so in-flight work can always be
  // inspected and stopped.
  const runTool = (
    toolName: string,
    action: () => Promise<unknown>,
    lock?: BrowserOperationLock,
  ) =>
    executeTool(
      toolName,
      async () => {
        if (LEGACY_GUARDED_WORKFLOW_TOOLS.has(toolName)) {
          guard?.assertLegacyToolAllowed(toolName);
        }
        return action();
      },
      lock,
    );
  server.registerTool(
    "analyze_client_requirements",
    {
      description: "Validate and structure an AI-authored client brief and optional design analysis. This tool does not run an LLM or analyze uploaded images.",
      inputSchema: analyzeRequirementsInputSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async (input) =>
      runTool("analyze_client_requirements", async () =>
        workflow.analyzeRequirements(input)),
  );

  server.registerTool(
    "plan_website_workflow",
    {
      description: "Verify the selected CMS website and plan ordered actions against declared adapter capabilities. Unsupported tasks are clearly marked; planning makes no website changes." + boundNote,
      inputSchema: bound
        ? planWebsiteWorkflowInputSchema.extend(optionalConnectionIdField)
        : planWebsiteWorkflowInputSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async (input) => {
      if (bound) {
        const { connection_id, ...planInput } = input as typeof input & {
          connection_id?: string;
        };
        return executeTool("plan_website_workflow", async () =>
          scopedResult(
            await bound.runner.run(connection_id, (browser, context) =>
              bound.forContext(browser, context).planWorkflow(planInput),
            ),
          ),
        );
      }
      return runTool(
        "plan_website_workflow",
        () => workflow.planWorkflow(input),
        browserOperationLock,
      );
    },
  );

  server.registerTool(
    "approve_workflow_tasks",
    {
      description: "Request one trusted task-scope authorization for the selected operations in the immutable workflow plan. The server binds that authorization to the exact site, plan, targets, proposed changes, and permitted operation scopes." + boundNote,
      inputSchema: bound
        ? approveWorkflowTasksInputSchema.extend(optionalConnectionIdField)
        : approveWorkflowTasksInputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      if (bound) {
        const { connection_id, ...approveInput } = input as typeof input & {
          connection_id?: string;
        };
        return executeTool("approve_workflow_tasks", async () => {
          const { context, service } = await resolveOwned(
            approveInput.workflow_id,
            connection_id,
          );
          const result = await bound.runner.withBinding(context, () =>
            service.approveTasks(approveInput),
          );
          return { ...result, connectionId: context.connectionId, cms: context.cms };
        });
      }
      return runTool("approve_workflow_tasks", async () =>
        workflow.approveTasks(input));
    },
  );

  server.registerTool(
    "execute_website_workflow",
    {
      description: "Execute tasks covered by the active bounded workflow authorization serially within the requested deadline and browser-action budget. Routine Save is included when listed in scope; Publish is never inferred." + boundNote,
      inputSchema: bound
        ? executeWorkflowInputSchema.extend(optionalConnectionIdField)
        : executeWorkflowInputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      if (bound) {
        const { connection_id, ...executeInput } = input as typeof input & {
          connection_id?: string;
        };
        return executeTool("execute_website_workflow", async () => {
          const { context, service } = await resolveOwned(
            executeInput.workflow_id,
            connection_id,
          );
          return scopedResult(
            await bound.runner.runContext(context, () =>
              service.executeWorkflow(executeInput),
            ),
          );
        });
      }
      return runTool("execute_website_workflow", () =>
        workflow.executeWorkflow(input));
    },
  );

  server.registerTool(
    "cancel_website_workflow",
    {
      description: "Request cooperative cancellation at the next safe workflow checkpoint. An in-progress mutation is not automatically replayed and may require website-state inspection.",
      inputSchema: workflowIdInputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workflow_id }) =>
      runTool("cancel_website_workflow", async () => {
        const owned = bound?.find(workflow_id);
        const service = owned?.service ?? workflow;
        const result = service.cancelWorkflow(workflow_id);
        return owned
          ? { ...result, connectionId: owned.context.connectionId, cms: owned.context.cms }
          : result;
      }),
  );

  server.registerTool(
    "get_workflow_status",
    {
      description: "Read a workflow plan and execution status retained in the current MCP process.",
      inputSchema: workflowIdInputSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ workflow_id }) =>
      runTool("get_workflow_status", async () => {
        const owned = bound?.find(workflow_id);
        const service = owned?.service ?? workflow;
        const result = service.getWorkflowStatus(workflow_id);
        return owned
          ? { ...result, connectionId: owned.context.connectionId, cms: owned.context.cms }
          : result;
      }),
  );

  server.registerTool(
    "get_workflow_qa_report",
    {
      description: "Report only QA checks supported by evidence returned from completed workflow tools. Visual comparison is marked unverified unless separately measured.",
      inputSchema: workflowIdInputSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ workflow_id }) =>
      runTool("get_workflow_qa_report", async () => {
        const owned = bound?.find(workflow_id);
        const service = owned?.service ?? workflow;
        const result = service.getQaReport(workflow_id);
        return owned
          ? { ...result, connectionId: owned.context.connectionId, cms: owned.context.cms }
          : result;
      }),
  );

  server.registerTool(
    "list_workflow_adapters",
    {
      description: "List configured CMS workflow adapters and their explicit supported/unsupported capabilities.",
      inputSchema: {},
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async () =>
      runTool("list_workflow_adapters", async () =>
        workflow.getAvailableAdapters()),
  );
}

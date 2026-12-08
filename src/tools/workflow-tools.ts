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
import {
  LEGACY_UNBOUND_NOTE,
  type BoundConnectionRunner,
} from "./connection-bound.js";


const LEGACY_GUARDED_WORKFLOW_TOOLS = new Set([
  "plan_website_workflow",
  "approve_workflow_tasks",
  "execute_website_workflow",
]);

export function registerWorkflowTools(
  server: McpServer,
  workflow: WebsiteWorkflowService,
  browserOperationLock: BrowserOperationLock,
  guard?: BoundConnectionRunner,
): void {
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
      description: "Verify the selected CMS website and plan ordered actions against declared adapter capabilities. Unsupported tasks are clearly marked; planning makes no website changes. " + LEGACY_UNBOUND_NOTE,
      inputSchema: planWebsiteWorkflowInputSchema,
      outputSchema,
      annotations: readOnlyAnnotations,
    },
    async (input) =>
      runTool(
        "plan_website_workflow",
        () => workflow.planWorkflow(input),
        browserOperationLock,
      ),
  );

  server.registerTool(
    "approve_workflow_tasks",
    {
      description: "Request one trusted task-scope authorization for the selected operations in the immutable workflow plan. The server binds that authorization to the exact site, plan, targets, proposed changes, and permitted operation scopes. " + LEGACY_UNBOUND_NOTE,
      inputSchema: approveWorkflowTasksInputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) =>
      runTool("approve_workflow_tasks", async () =>
        workflow.approveTasks(input)),
  );

  server.registerTool(
    "execute_website_workflow",
    {
      description: "Execute tasks covered by the active bounded workflow authorization serially within the requested deadline and browser-action budget. Routine Save is included when listed in scope; Publish is never inferred. " + LEGACY_UNBOUND_NOTE,
      inputSchema: executeWorkflowInputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) =>
      runTool("execute_website_workflow", () =>
        workflow.executeWorkflow(input)),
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
      runTool("cancel_website_workflow", async () =>
        workflow.cancelWorkflow(workflow_id)),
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
      runTool("get_workflow_status", async () =>
        workflow.getWorkflowStatus(workflow_id)),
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
      runTool("get_workflow_qa_report", async () =>
        workflow.getQaReport(workflow_id)),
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

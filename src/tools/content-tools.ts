import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BrowserOperationLock } from "../browser/browser-operation-lock.js";
import type { SquarespaceBrowserService } from "../browser/squarespace-browser.service.js";
import {
  addTextSectionInputSchema,
  SquarespaceContentService,
} from "../browser/squarespace-content.service.js";
import { outputSchema, runTool } from "./tool-helpers.js";
import {
  LEGACY_UNBOUND_NOTE,
  optionalConnectionIdField,
  scopedResult,
  type BoundConnectionRunner,
} from "./connection-bound.js";

export interface ContentToolBinding {
  readonly runner: BoundConnectionRunner;
  readonly makeContent: (
    browser: SquarespaceBrowserService,
  ) => SquarespaceContentService;
}

const boundAddTextSectionInputSchema = addTextSectionInputSchema.extend(
  optionalConnectionIdField,
);

export function registerContentTools(
  server: McpServer,
  content: SquarespaceContentService,
  browserOperationLock: BrowserOperationLock,
  binding?: BoundConnectionRunner | ContentToolBinding,
): void {
  const bound =
    binding !== undefined && "makeContent" in binding ? binding : undefined;
  const guard = bound?.runner ??
    (binding as BoundConnectionRunner | undefined);
  server.registerTool(
    "add_text_section",
    {
      description: bound
        ? "Add a content section with a Text block to any page on the selected connection's Squarespace website. Creates and verifies a backup snapshot first before saving changes. Approval is bound to the exact connection and cannot be replayed under another connection."
        : "Add a content section with a Text block to any page on the legacy Squarespace website. Creates and verifies a backup snapshot first before saving changes. " +
          LEGACY_UNBOUND_NOTE,
      inputSchema: bound
        ? boundAddTextSectionInputSchema
        : addTextSectionInputSchema,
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
        const { connection_id, ...contentInput } = input as typeof input & {
          connection_id?: string;
        };
        return runTool("add_text_section", async () => {
          // Resolve the immutable context once; approval (which checks
          // website identity on this connection's browser) and execution
          // both run on its runtime under its approval binding.
          const context = await bound.runner.resolve(connection_id);
          const result = await bound.runner.runContext(
            context,
            async (browser) => {
              const boundContent = bound.makeContent(browser);
              const authorization =
                await boundContent.requestTextSectionApproval(contentInput);
              try {
                return await boundContent.addTextSection(
                  contentInput,
                  undefined,
                  authorization,
                );
              } finally {
                boundContent.revokeTextSectionApproval(authorization);
              }
            },
          );
          return scopedResult(result);
        });
      }
      // Guard before any approval prompt: never edit the legacy account
      // while a different connection is selected.
      try {
        guard?.assertLegacyToolAllowed("add_text_section");
      } catch (error) {
        return runTool("add_text_section", async () => {
          throw error;
        });
      }
      const authorization = await content.requestTextSectionApproval(input);
      try {
        return await runTool(
          "add_text_section",
          () => content.addTextSection(input, undefined, authorization),
          browserOperationLock,
        );
      } finally {
        content.revokeTextSectionApproval(authorization);
      }
    },
  );
}

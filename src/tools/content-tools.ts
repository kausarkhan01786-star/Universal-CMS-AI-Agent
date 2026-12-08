import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BrowserOperationLock } from "../browser/browser-operation-lock.js";
import {
  addTextSectionInputSchema,
  SquarespaceContentService,
} from "../browser/squarespace-content.service.js";
import { outputSchema, runTool } from "./tool-helpers.js";
import {
  LEGACY_UNBOUND_NOTE,
  type BoundConnectionRunner,
} from "./connection-bound.js";


export function registerContentTools(
  server: McpServer,
  content: SquarespaceContentService,
  browserOperationLock: BrowserOperationLock,
  guard?: BoundConnectionRunner,
): void {
  server.registerTool(
    "add_text_section",
    {
      description:
        "Add a content section with a Text block to any page on the legacy Squarespace website. Creates and verifies a backup snapshot first before saving changes. " +
        LEGACY_UNBOUND_NOTE,
      inputSchema: addTextSectionInputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      // Guard before any approval prompt: never edit the legacy account
      // while a different connection is selected (Milestone 4 binds this).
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

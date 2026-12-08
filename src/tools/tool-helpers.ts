import { z } from "zod";
import { SquarespaceBrowserError } from "../browser/browser-errors.js";
import type { BrowserOperationLock } from "../browser/browser-operation-lock.js";
import { ConnectionRegistryError } from "../connections/connection-types.js";
import { WordPressClientError } from "../adapters/wordpress/wordpress-client.js";
import { WixClientError } from "../adapters/wix/wix-client.js";
import { WebflowClientError } from "../adapters/webflow/webflow-client.js";
import { ShopifyClientError } from "../adapters/shopify/shopify-client.js";
import { MutationApprovalError } from "../approval/mutation-approval.js";
import { logError } from "../utils/logger.js";

export const outputSchema = z.object({ result: z.unknown() });

export const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export async function runTool(
  toolName: string,
  action: () => Promise<unknown>,
  browserOperationLock?: BrowserOperationLock,
): Promise<{
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: { result: unknown };
  isError?: boolean;
}> {
  try {
    const result = browserOperationLock
      ? await browserOperationLock.runExclusive(action)
      : await action();
    return {
      content: [{ type: "text", text: JSON.stringify({ result }) }],
      structuredContent: { result },
    };
  } catch (error) {
    const detail = error instanceof SquarespaceBrowserError
      ? { code: error.code, message: error.message }
      : error instanceof ConnectionRegistryError
        ? { code: error.code, message: error.message }
      : error instanceof WordPressClientError
        ? { code: error.code, message: error.message }
      : error instanceof WixClientError
        ? { code: error.code, message: error.message }
      : error instanceof WebflowClientError
        ? { code: error.code, message: error.message }
      : error instanceof ShopifyClientError
        ? { code: error.code, message: error.message }
      : error instanceof MutationApprovalError
        ? { code: `APPROVAL_${error.reason.toUpperCase()}`, message: error.message }
      : {
          code: "UNEXPECTED_ERROR",
          message: "The operation failed unexpectedly. Check server diagnostics without exposing credentials.",
        };
    logError(
      "mcp_tool_failed",
      error,
      { toolName, code: detail.code },
      // Only our own SquarespaceBrowserError messages go to diagnostics:
      // they are hand-written, pathname-only (no query strings/secrets),
      // and already returned to the MCP caller in the tool result. Other
      // error types keep message-free logging.
      error instanceof SquarespaceBrowserError
        ? { message: error.message }
        : {},
    );
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: detail }) }],
    };
  }
}

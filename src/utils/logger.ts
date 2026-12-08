const SAFE_FIELDS = new Set([
  "action",
  "authenticated",
  "browserActionCount",
  "code",
  "dashboardEvidenceVisible",
  "dashboardMarkerPresent",
  "domInspectionCount",
  "explicitWaitDurationMs",
  "loginFormVisible",
  "operation",
  "pageCount",
  "reason",
  "resultCount",
  "retryCount",
  "screenshotCount",
  "stageDurationsMs",
  "status",
  "toolName",
  "totalDurationMs",
  "websiteCardCount",
]);

const SAFE_ERROR_NAMES = new Set([
  "AggregateError",
  "Error",
  "ExecutionStoppedError",
  "RangeError",
  "SquarespaceBrowserError",
  "TypeError",
]);

/** LOG_LEVEL=error suppresses info diagnostics; anything else keeps them. */
function infoEnabled(): boolean {
  return process.env.LOG_LEVEL?.trim().toLowerCase() !== "error";
}

export function logInfo(event: string, fields: object = {}): void {
  if (!infoEnabled()) return;
  writeDiagnostic("info", event, fields);
}

export function logError(
  event: string,
  error?: unknown,
  fields: object = {},
  options: { message?: string } = {},
): void {
  // A message is logged only when the caller explicitly opts in with one it
  // has already classified as safe (our own hand-written domain errors).
  // Arbitrary error messages are never logged: they can carry credentials
  // or page content. The SAFE_FIELDS string filter cannot be reused here —
  // it would drop every real sentence (<=80 chars, [a-z0-9_.-] only).
  const message = sanitizeMessage(options.message);
  let errorDetails:
    | { name: string; code?: string; message?: string }
    | undefined;
  if (error !== undefined || message !== undefined) {
    const code = getErrorCode(error);
    errorDetails = {
      name: error instanceof Error && SAFE_ERROR_NAMES.has(error.name)
        ? error.name
        : "UnknownError",
      ...(code === undefined ? {} : { code }),
      ...(message === undefined ? {} : { message }),
    };
  }
  writeDiagnostic("error", event, fields, errorDetails);
}

function sanitizeMessage(message: string | undefined): string | undefined {
  if (typeof message !== "string") return undefined;
  const cleaned = message.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return cleaned === "" ? undefined : cleaned.slice(0, 500);
}

function writeDiagnostic(
  level: "info" | "error",
  event: string,
  fields: object,
  error?: { name: string; code?: string; message?: string },
): void {
  const record = {
    level,
    event: /^[a-z0-9_.-]{1,80}$/i.test(event) ? event : "application_diagnostic",
    ...filterFields(fields),
    ...(error ? { error } : {}),
  };
  process.stderr.write(`${JSON.stringify(record)}\n`);
}

function filterFields(fields: object): Record<string, unknown> {
  const safeFields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!SAFE_FIELDS.has(key)) continue;
    if (key === "stageDurationsMs") {
      safeFields[key] = sanitizeStageDurations(value);
    } else if (
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      safeFields[key] = value;
    } else if (
      typeof value === "string" &&
      value.length <= 80 &&
      /^[a-z0-9_.-]+$/i.test(value) &&
      (key !== "code" || /^[A-Z0-9_]+$/.test(value))
    ) {
      safeFields[key] = value;
    }
  }
  return safeFields;
}

function sanitizeStageDurations(value: unknown): Record<string, number> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      ([stage, duration]) =>
        /^[a-z0-9_]{1,80}$/i.test(stage) &&
        typeof duration === "number" &&
        Number.isFinite(duration),
    ),
  );
}

function getErrorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== "object" || !("code" in error)) return undefined;
  const code: unknown = error.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,80}$/.test(code)
    ? code
    : undefined;
}

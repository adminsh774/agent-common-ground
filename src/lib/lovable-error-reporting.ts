type LovableErrorOptions = {
  mechanism?: "manual" | "onerror" | "unhandledrejection" | "react_error_boundary";
  handled?: boolean;
  severity?: "error" | "warning" | "info";
};

type LovableEvents = {
  track?: (event: string, properties?: Record<string, unknown>) => string | null;
  captureException?: (
    error: unknown,
    context?: Record<string, unknown>,
    options?: LovableErrorOptions,
  ) => void;
};

declare global {
  interface Window {
    __lovableEvents?: LovableEvents;
    __lovableReportRuntimeError?: (payload: {
      message: string;
      stack?: string;
      filename?: string;
    }) => void;
  }
}

export function reportLovableError(error: unknown, context: Record<string, unknown> = {}) {
  if (typeof window === "undefined") return;
  window.__lovableEvents?.captureException?.(
    error,
    {
      source: "react_error_boundary",
      route: window.location.pathname,
      ...context,
    },
    {
      mechanism: "react_error_boundary",
      handled: false,
      severity: "error",
    },
  );
  // The Lovable preview injects __lovableReportRuntimeError in its own
  // environment; a standalone deploy has no such hook, so this is a no-op
  // there. The editor overlay also reads the route from `filename`.
  const stack = error instanceof Error ? error.stack : undefined;
  window.__lovableReportRuntimeError?.({
    message: describeThrown(error),
    ...(stack !== undefined && { stack }),
    filename: window.location.pathname,
  });
  // Also report to our own server (POST /api/client-error, logged to
  // Workers Logs): the Lovable hooks above do not exist in production, so
  // without this the real error only ever existed on the visitor's screen.
  try {
    void fetch("/api/client-error", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({
        message: describeThrown(error),
        stack,
        route: window.location.pathname,
        userAgent: navigator.userAgent,
        at: new Date().toISOString(),
        ...context,
      }).slice(0, 4000),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Reporting must never throw into the error boundary.
  }
}

// Error messages and stacks can embed arbitrary user- or model-controlled
// text. Cap each field so a pathological payload can't produce a huge
// report (or be echoed back somewhere unbounded).
const MAX_FIELD = 500;

function truncate(value: string): string {
  return value.length > MAX_FIELD ? `${value.slice(0, MAX_FIELD)}... [truncated]` : value;
}

// `String(error)` is lossy for plain objects ("[object Object]"). Prefer a
// readable rendering without ever throwing from the reporter itself.
function describeThrown(error: unknown): string {
  if (error instanceof Error) return truncate(error.message);
  if (typeof error === "string") return truncate(error);
  if (error != null && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return truncate(message);
  }
  try {
    return truncate(JSON.stringify(error) ?? String(error));
  } catch {
    return "Unknown error";
  }
}

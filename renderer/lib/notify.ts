import { toast } from "sonner";

const lastShownAt = new Map<string, number>();

export function formatErrorDetail(error: unknown): {
  message: string;
  stack?: string;
  name?: string;
  cause?: unknown;
} {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message || error.name,
      stack: error.stack,
      cause: error.cause,
    };
  }
  if (typeof error === "string" && error) {
    return { message: error };
  }
  try {
    return { message: JSON.stringify(error) };
  } catch {
    return { message: String(error) };
  }
}

/**
 * Show an error toast, throttled per `key` so high-frequency failures
 * (e.g. touch/keycode injection in a tight loop) do not flood the UI.
 * Always writes a detailed line to the Chromium/Electron DevTools console.
 */
export function notifyError(
  key: string,
  message: string,
  throttleMs = 4000,
  error?: unknown,
): void {
  const detail = error !== undefined ? formatErrorDetail(error) : null;
  console.error(`[androgame:renderer] ${key}: ${message}`, detail ?? "");

  const now = Date.now();
  const previous = lastShownAt.get(key) ?? 0;
  if (now - previous < throttleMs) return;
  lastShownAt.set(key, now);
  toast.error(message);
}

export function describeError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return fallback;
}

/** Log any unexpected renderer failure with full detail (no toast). */
export function logRendererError(scope: string, error: unknown, context?: unknown): void {
  console.error(`[androgame:renderer:error] ${scope}`, {
    at: new Date().toISOString(),
    error: formatErrorDetail(error),
    context,
  });
}

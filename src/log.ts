/**
 * Logs an error without its extra fields. Errors from Google and other APIs carry the
 * whole request, tokens included, so they must never be printed as objects.
 */
export function logError(context: string, error: unknown): void {
  console.error(`${context}: ${describeError(error)}`);
}

export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  if (/invalid_grant/.test(error.message)) {
    return "Google rejected the saved sign-in (expired or revoked). Run: npm run google:auth -- <agent account>";
  }
  const { status } = error as { status?: unknown };
  // API errors explain themselves; for the rest, the stack shows where the bug is.
  if (typeof status === "number") return `${error.name}: ${error.message} (status ${status})`;
  return error.stack ?? `${error.name}: ${error.message}`;
}

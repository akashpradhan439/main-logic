type RetryableError = {
  code?: unknown;
  message?: unknown;
  cause?: unknown;
};

const RETRYABLE_CODES = new Set([
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "57P01",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
]);

export function isRetryableConnectionError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;

  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const candidate = current as RetryableError;
    const code = typeof candidate.code === "string"
      ? candidate.code.toUpperCase()
      : "";
    if (RETRYABLE_CODES.has(code)) return true;

    const message = typeof candidate.message === "string" ? candidate.message : "";
    if (
      /connection terminated due to connection timeout/i.test(message) ||
      /connection terminated unexpectedly/i.test(message) ||
      /connection reset/i.test(message) ||
      /socket hang up/i.test(message) ||
      /client has encountered a network error/i.test(message) ||
      /timeout exceeded when trying to connect/i.test(message)
    ) {
      return true;
    }
    current = candidate.cause;
  }

  return false;
}

export async function withConnectionRetry<T>(
  operation: () => Promise<T>,
  retries = 1,
  delayMs = 100
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (retries <= 0 || !isRetryableConnectionError(error)) throw error;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return withConnectionRetry(operation, retries - 1, delayMs);
  }
}

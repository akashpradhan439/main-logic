const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Validate and normalize an incoming correlation ID so it stays safe for logs,
 * Loki structured metadata, and AMQP shortstr (<=255 bytes).
 */
export function sanitizeRequestId(value: unknown): string | undefined {
  let raw: string | undefined;
  if (typeof value === "string") {
    raw = value;
  } else if (Buffer.isBuffer(value)) {
    raw = value.toString("utf8");
  }
  if (raw === undefined) return undefined;

  const trimmed = raw.trim();
  return SAFE_REQUEST_ID_RE.test(trimmed) ? trimmed : undefined;
}

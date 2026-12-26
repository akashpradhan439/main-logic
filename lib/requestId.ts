const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export type AppEnv = "dev" | "prod";

const DEV_API_HOST = "dev-api.zuddle.click";
const PROD_API_HOST = "api.zuddle.click";

function readHeaderValue(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    return readHeaderValue(value[0]);
  }
  if (typeof value === "string") {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return value.toString("utf8");
  }
  return undefined;
}

/**
 * Validate and normalize an incoming correlation ID so it stays safe for logs,
 * Loki structured metadata, and AMQP shortstr (<=255 bytes).
 */
export function sanitizeRequestId(value: unknown): string | undefined {
  const raw = readHeaderValue(value);
  if (raw === undefined) return undefined;

  const trimmed = raw.trim();
  return SAFE_REQUEST_ID_RE.test(trimmed) ? trimmed : undefined;
}

/**
 * Normalize an explicit environment tag ("dev" | "prod") from headers or payloads.
 */
export function normalizeAppEnv(value: unknown): AppEnv | undefined {
  const raw = readHeaderValue(value)?.trim().toLowerCase();
  if (raw === "dev" || raw === "prod") {
    return raw;
  }
  return undefined;
}

/**
 * Resolve the request environment from the trusted Nginx-injected X-App-Env header,
 * falling back to the Host header when matching known public API domains.
 */
export function resolveAppEnv(
  headerValue: unknown,
  hostHeader?: unknown
): AppEnv | undefined {
  const explicit = normalizeAppEnv(headerValue);
  if (explicit) return explicit;

  const rawHost = readHeaderValue(hostHeader)?.trim().toLowerCase();
  if (!rawHost) return undefined;

  const hostname = rawHost.split(":")[0];
  if (hostname === DEV_API_HOST) return "dev";
  if (hostname === PROD_API_HOST) return "prod";
  return undefined;
}

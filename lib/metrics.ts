import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest, FastifyServerOptions } from "fastify";
import { Registry, Counter, Histogram } from "prom-client";
import { resolveAppEnv, sanitizeRequestId } from "./requestId.js";

/**
 * Reuse Nginx's X-Request-Id when valid and generate a UUID otherwise so
 * request IDs stay safe for AMQP shortstr (<=255 bytes), logs, and restarts.
 */
export function getRequestIdOptions(): Pick<
  FastifyServerOptions,
  "genReqId"
> {
  return {
    genReqId: (req) => {
      const header = req.headers["x-request-id"];
      const value = Array.isArray(header) ? header[0] : header;
      return sanitizeRequestId(value) ?? randomUUID();
    },
  };
}

/**
 * Bind `env` ("dev" | "prod") on Fastify's per-request child logger from the
 * Nginx-injected `X-App-Env` header (with `Host` fallback) so request and route
 * logs can be filtered by subdomain in Grafana.
 */
export function registerAppEnvLogger(app: FastifyInstance): void {
  app.setChildLoggerFactory((logger, bindings, opts, rawReq) => {
    const env = resolveAppEnv(rawReq.headers["x-app-env"], rawReq.headers.host);
    if (env) {
      bindings.env = env;
    }
    return logger.child(bindings, opts);
  });
}

const registry = new Registry();

export interface HttpMetrics {
  observe(method: string, route: string, statusCode: number, durationSeconds: number): void;
}

export function createHttpMetrics(metricsRegistry: Registry): HttpMetrics {
  const requestsTotal = new Counter({
    name: "http_requests_total",
    help: "Total HTTP requests",
    labelNames: ["method", "route", "status_code"],
    registers: [metricsRegistry],
  });
  const errorsTotal = new Counter({
    name: "http_errors_total",
    help: "Total HTTP responses with a status code outside the 2xx range",
    labelNames: ["method", "route", "status_code"],
    registers: [metricsRegistry],
  });
  const requestDuration = new Histogram({
    name: "http_request_duration_seconds",
    help: "HTTP request duration in seconds",
    labelNames: ["method", "route", "status_code"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 25, 60],
    registers: [metricsRegistry],
  });

  return {
    observe(method, route, statusCode, durationSeconds) {
      const labels = { method, route, status_code: String(statusCode) };
      requestsTotal.inc(labels);
      if (statusCode < 200 || statusCode >= 300) errorsTotal.inc(labels);
      requestDuration.observe(labels, durationSeconds);
    },
  };
}

const httpMetrics = createHttpMetrics(registry);

export function registerHttpMetrics(
  app: FastifyInstance,
  metrics: HttpMetrics = httpMetrics
): void {
  const requestStartedAt = new WeakMap<FastifyRequest, bigint>();

  app.addHook("onRequest", async (request) => {
    requestStartedAt.set(request, process.hrtime.bigint());
  });

  app.addHook("onResponse", async (request, reply) => {
    const route = request.routeOptions.url ?? "unmatched";
    if (route === "/metrics") return;

    const startedAt = requestStartedAt.get(request);
    if (startedAt === undefined) return;

    const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
    metrics.observe(request.method, route, reply.statusCode, durationSeconds);
  });
}

export const locationUpdatesTotal = new Counter({
  name: "location_updates_total",
  help: "Total location updates published to the queue",
  registers: [registry],
});

export const locationUpdatesPublishFailuresTotal = new Counter({
  name: "location_updates_publish_failures_total",
  help: "Total failed attempts to publish location updates to the queue",
  registers: [registry],
});

export const connectionRequestsTotal = new Counter({
  name: "connection_requests_total",
  help: "Total connection requests created",
  registers: [registry],
});

export const connectionAcceptsTotal = new Counter({
  name: "connection_accepts_total",
  help: "Total connection requests accepted",
  registers: [registry],
});

export const connectionBlocksTotal = new Counter({
  name: "connection_blocks_total",
  help: "Total connection blocks created",
  registers: [registry],
});

export const messagesSentTotal = new Counter({
  name: "messages_sent_total",
  help: "Total messages sent",
  registers: [registry],
});

export const messagesPublishFailuresTotal = new Counter({
  name: "messages_publish_failures_total",
  help: "Total failed RabbitMQ publishes for offline message delivery",
  registers: [registry],
});

export function getMetricsRegistry(): Registry {
  return registry;
}

export async function getMetricsContent(): Promise<string> {
  return registry.metrics();
}

export function getContentType(): string {
  return registry.contentType;
}

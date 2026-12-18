import { test } from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import Fastify from "fastify";
import type { Channel, ConsumeMessage } from "amqplib";
import { Registry } from "prom-client";
import {
  createHttpMetrics,
  getRequestIdOptions,
  registerAppEnvLogger,
  registerHttpMetrics,
} from "../lib/metrics.js";
import { resolveAppEnv } from "../lib/requestId.js";
import {
  extractWorkerAppEnv,
  extractWorkerRequestId,
  publishJsonEvent,
} from "../lib/rabbitmq.js";
import { createWorkerMetrics } from "../lib/workerMetrics.js";

test("API HTTP metrics count requests by route template and treat all 2xx as successful", async () => {
  const registry = new Registry();
  const metrics = createHttpMetrics(registry);
  const app = Fastify();
  registerHttpMetrics(app, metrics);
  app.get("/users/:userId", async () => ({ ok: true }));
  app.post("/users", async (_request, reply) => reply.code(201).send({ ok: true }));

  try {
    const response = await app.inject({
      method: "GET",
      url: "/users/alice?private=value",
    });
    assert.equal(response.statusCode, 200);

    const output = await registry.metrics();
    assert.match(
      output,
      /http_requests_total\{method="GET",route="\/users\/:userId",status_code="200"\} 1/
    );
    assert.doesNotMatch(output, /http_errors_total\{[^}]*status_code="200"/);
    assert.match(
      output,
      /http_request_duration_seconds_count\{method="GET",route="\/users\/:userId",status_code="200"\} 1/
    );
    assert.match(output, /http_request_duration_seconds_bucket\{le="25",/);
    assert.match(output, /http_request_duration_seconds_bucket\{le="60",/);
    const created = await app.inject({ method: "POST", url: "/users" });
    assert.equal(created.statusCode, 201);

    const afterCreated = await registry.metrics();
    assert.doesNotMatch(afterCreated, /http_errors_total\{[^}]*status_code="201"/);
    assert.doesNotMatch(output, /alice|private|value/);
  } finally {
    await app.close();
  }
});

test("API metrics count non-2xx responses with exact status and safe route labels", async () => {
  const registry = new Registry();
  const metrics = createHttpMetrics(registry);
  const app = Fastify();
  registerHttpMetrics(app, metrics);
  app.get("/invalid/:itemId", async (_request, reply) => reply.code(400).send());
  app.get("/accepted", async (_request, reply) => reply.code(299).send());
  app.get("/redirect", async (_request, reply) => reply.code(302).send());

  try {
    const response = await app.inject({
      method: "GET",
      url: "/invalid/secret-id?email=private@example.test",
    });
    assert.equal(response.statusCode, 400);

    const notFound = await app.inject({
      method: "GET",
      url: "/does-not-exist/secret-id?email=private@example.test",
    });
    assert.equal(notFound.statusCode, 404);
    const accepted = await app.inject("/accepted");
    assert.equal(accepted.statusCode, 299);
    const redirect = await app.inject("/redirect");
    assert.equal(redirect.statusCode, 302);

    const output = await registry.metrics();
    assert.match(
      output,
      /http_requests_total\{method="GET",route="\/invalid\/:itemId",status_code="400"\} 1/
    );
    assert.match(
      output,
      /http_errors_total\{method="GET",route="\/invalid\/:itemId",status_code="400"\} 1/
    );
    assert.match(
      output,
      /http_requests_total\{method="GET",route="unmatched",status_code="404"\} 1/
    );
    assert.match(
      output,
      /http_errors_total\{method="GET",route="unmatched",status_code="404"\} 1/
    );
    assert.doesNotMatch(output, /http_errors_total\{[^}]*status_code="299"/);
    assert.match(
      output,
      /http_errors_total\{method="GET",route="\/redirect",status_code="302"\} 1/
    );
    assert.doesNotMatch(output, /secret-id|private@example\.test/);
  } finally {
    await app.close();
  }
});

test("API metrics endpoint output is Prometheus format and is excluded from request metrics", async () => {
  const registry = new Registry();
  const metrics = createHttpMetrics(registry);
  const app = Fastify();
  registerHttpMetrics(app, metrics);
  app.get("/metrics", async (_request, reply) =>
    reply.header("Content-Type", registry.contentType).send(await registry.metrics())
  );
  app.get("/ok", async () => "ok");

  try {
    await app.inject("/ok");
    const response = await app.inject("/metrics");
    assert.equal(response.statusCode, 200);
    assert.match(response.headers["content-type"] ?? "", /text\/plain/);
    assert.match(response.body, /# TYPE http_requests_total counter/);
    assert.match(response.body, /# TYPE http_errors_total counter/);
    assert.match(response.body, /# TYPE http_request_duration_seconds histogram/);
    assert.match(response.body, /route="\/ok",status_code="200"/);
    assert.doesNotMatch(response.body, /route="\/metrics"/);

    const output = await registry.metrics();
    assert.doesNotMatch(output, /route="\/metrics"/);
  } finally {
    await app.close();
  }
});

test("worker metrics record queue outcomes and one duration observation per job", async () => {
  const metrics = createWorkerMetrics("location");
  const finishJob = metrics.startQueueJob();
  metrics.incQueueProcessed();
  await new Promise((resolve) => setTimeout(resolve, 5));
  finishJob();
  finishJob();
  metrics.incQueueFailed();

  const output = await metrics.getMetricsContent();
  assert.match(output, /# TYPE queue_jobs_total counter/);
  assert.match(
    output,
    /queue_jobs_total\{worker="location",result="processed"\} 1/
  );
  assert.match(output, /queue_jobs_total\{worker="location",result="failed"\} 1/);
  assert.match(output, /queue_failures_total\{worker="location"\} 1/);
  assert.match(output, /# TYPE queue_job_duration_seconds histogram/);
  assert.match(
    output,
    /queue_job_duration_seconds_count\{worker="location"\} 1/
  );
  assert.match(output, /queue_job_duration_seconds_sum\{worker="location"\} [0-9.]+/);
  assert.match(metrics.getContentType(), /text\/plain/);
});

test("Fastify request ID options reuse X-Request-Id and generate UUID fallback", async () => {
  const app = Fastify({ logger: false, ...getRequestIdOptions() });
  app.get("/trace-test", async (request) => ({ requestId: request.id }));

  try {
    const forwarded = await app.inject({
      method: "GET",
      url: "/trace-test",
      headers: { "x-request-id": "nginx-req-9f8e7d6c" },
    });
    assert.equal(forwarded.json().requestId, "nginx-req-9f8e7d6c");

    const generated = await app.inject({ method: "GET", url: "/trace-test" });
    assert.match(
      generated.json().requestId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );

    const blankHeader = await app.inject({
      method: "GET",
      url: "/trace-test",
      headers: { "x-request-id": "   " },
    });
    assert.match(
      blankHeader.json().requestId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );

    const oversizedHeader = await app.inject({
      method: "GET",
      url: "/trace-test",
      headers: { "x-request-id": "x".repeat(300) },
    });
    assert.match(
      oversizedHeader.json().requestId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );

    const unsafeHeader = await app.inject({
      method: "GET",
      url: "/trace-test",
      headers: { "x-request-id": "bad id with spaces" },
    });
    assert.match(
      unsafeHeader.json().requestId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
  } finally {
    await app.close();
  }
});

test("extractWorkerRequestId resolves headers, correlationId, payload, and UUID fallback", () => {
  const mkMsg = (properties: Partial<ConsumeMessage["properties"]>): Pick<ConsumeMessage, "properties"> => ({
    properties: properties as ConsumeMessage["properties"],
  });

  assert.equal(
    extractWorkerRequestId(mkMsg({ headers: { requestId: "hdr-123" } }), { requestId: "body-456" }),
    "hdr-123"
  );
  assert.equal(
    extractWorkerRequestId(mkMsg({ headers: { requestId: Buffer.from("buf-123") } })),
    "buf-123"
  );
  assert.equal(
    extractWorkerRequestId(mkMsg({ correlationId: "corr-123" }), { requestId: "body-456" }),
    "corr-123"
  );
  assert.equal(
    extractWorkerRequestId(mkMsg({}), { requestId: "body-456" }),
    "body-456"
  );
  assert.equal(
    extractWorkerRequestId(mkMsg({ headers: { requestId: "x".repeat(300) } }), { requestId: "body-456" }),
    "body-456"
  );
  assert.equal(
    extractWorkerRequestId(mkMsg({ headers: { requestId: "bad id\n" } }), { requestId: "body-456" }),
    "body-456"
  );
  assert.match(
    extractWorkerRequestId(mkMsg({})),
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  );
});

test("publishJsonEvent propagates requestId in AMQP properties and logs it on skip, failure, and error", async () => {
  const infoLogs: Array<Record<string, unknown>> = [];
  const errorLogs: Array<Record<string, unknown>> = [];
  const log = {
    info: (obj: object) => infoLogs.push(obj as Record<string, unknown>),
    error: (obj: object) => errorLogs.push(obj as Record<string, unknown>),
  };

  await publishJsonEvent({
    routingKey: "location.updated",
    eventName: "location.updated",
    event: { userId: "u1", requestId: "req-skip-1" },
    logFields: { userId: "u1" },
    log,
    channelOverride: null,
  });
  assert.equal(infoLogs[0]?.event, "rabbit_skip");
  assert.equal(infoLogs[0]?.requestId, "req-skip-1");

  let capturedOptions: Record<string, unknown> | undefined;
  let capturedBody: Record<string, unknown> | undefined;
  const falseChannel = {
    publish(_exchange: string, _rk: string, payload: Buffer, options: Record<string, unknown>) {
      capturedBody = JSON.parse(payload.toString()) as Record<string, unknown>;
      capturedOptions = options;
      return false;
    },
  } as unknown as Channel;

  const ok = await publishJsonEvent({
    routingKey: "messaging.new",
    eventName: "messaging.new",
    event: { messageId: "m1", requestId: "req-fail-2" },
    logFields: { messageId: "m1" },
    log,
    channelOverride: falseChannel,
  });
  assert.equal(ok, false);
  assert.equal(capturedBody?.requestId, "req-fail-2");
  assert.equal(capturedOptions?.correlationId, "req-fail-2");
  assert.deepEqual(capturedOptions?.headers, { requestId: "req-fail-2" });
  assert.equal(errorLogs[0]?.requestId, "req-fail-2");
  assert.equal(errorLogs[0]?.success, false);

  const throwingChannel = {
    publish() {
      throw new Error("channel closed");
    },
  } as unknown as Channel;

  await assert.rejects(
    publishJsonEvent({
      routingKey: "notification.hex_overlap",
      eventName: "notification.hex_overlap",
      event: { recipientUserId: "u2", requestId: "req-err-3" },
      logFields: { recipientUserId: "u2" },
      log,
      channelOverride: throwingChannel,
    }),
    /channel closed/
  );
  assert.equal(errorLogs[1]?.requestId, "req-err-3");
  assert.equal(errorLogs[1]?.success, false);
});

test("resolveAppEnv prefers trusted x-app-env and falls back to known Host headers", () => {
  assert.equal(resolveAppEnv("dev", "api.zuddle.click"), "dev");
  assert.equal(resolveAppEnv("PROD", "dev.api.zuddle.click"), "prod");
  assert.equal(resolveAppEnv("staging", "dev.api.zuddle.click:443"), "dev");
  assert.equal(resolveAppEnv(undefined, "api.zuddle.click"), "prod");
  assert.equal(resolveAppEnv("invalid", "unknown.example.com"), undefined);
});

test("registerAppEnvLogger binds env on Fastify request logs", async () => {
  const logLines: Array<Record<string, unknown>> = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.trim()) {
          logLines.push(JSON.parse(line) as Record<string, unknown>);
        }
      }
      callback();
    },
  });

  const app = Fastify({ logger: { level: "info", stream }, ...getRequestIdOptions() });
  registerAppEnvLogger(app);
  app.get("/env-test", async (request) => {
    request.log.info({ event: "env_probe" }, "Probing env log");
    return { ok: true };
  });

  try {
    const devRes = await app.inject({
      method: "GET",
      url: "/env-test",
      headers: { "x-app-env": "dev", host: "dev.api.zuddle.click" },
    });
    assert.equal(devRes.statusCode, 200);

    const prodRes = await app.inject({
      method: "GET",
      url: "/env-test",
      headers: { "x-app-env": "prod", host: "api.zuddle.click" },
    });
    assert.equal(prodRes.statusCode, 200);

    const probeLogs = logLines.filter((entry) => entry.event === "env_probe");
    assert.equal(probeLogs.length, 2);
    assert.equal(probeLogs[0]?.env, "dev");
    assert.equal(probeLogs[1]?.env, "prod");
  } finally {
    await app.close();
  }
});

test("extractWorkerAppEnv and publishJsonEvent propagate env metadata", async () => {
  const mkMsg = (headers?: Record<string, unknown>): Pick<ConsumeMessage, "properties"> => ({
    properties: { headers } as ConsumeMessage["properties"],
  });

  assert.equal(extractWorkerAppEnv(mkMsg({ env: "dev" }), { env: "prod" }), "dev");
  assert.equal(extractWorkerAppEnv(mkMsg({ env: Buffer.from("prod") })), "prod");
  assert.equal(extractWorkerAppEnv(mkMsg({ env: "invalid" }), { env: "dev" }), "dev");
  assert.equal(extractWorkerAppEnv(mkMsg({}), { env: "unknown" }), undefined);

  const infoLogs: Array<Record<string, unknown>> = [];
  const log = {
    info: (obj: object) => infoLogs.push(obj as Record<string, unknown>),
    error: () => {},
  };

  let capturedOptions: Record<string, unknown> | undefined;
  const channel = {
    publish(_exchange: string, _rk: string, _payload: Buffer, options: Record<string, unknown>) {
      capturedOptions = options;
      return true;
    },
  } as unknown as Channel;

  const ok = await publishJsonEvent({
    routingKey: "location.updated",
    eventName: "location.updated",
    event: { userId: "u1", requestId: "req-dev-1", env: "dev" },
    logFields: { userId: "u1" },
    log,
    channelOverride: channel,
  });

  assert.equal(ok, true);
  assert.deepEqual(capturedOptions?.headers, { requestId: "req-dev-1", env: "dev" });
  assert.equal(infoLogs[0]?.env, "dev");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { Registry } from "prom-client";
import { createHttpMetrics, registerHttpMetrics } from "../lib/metrics.js";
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

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isRetryableConnectionError,
  withConnectionRetry,
} from "../lib/dbRetry.js";
import { InferenceManager } from "../lib/inferenceManager.js";

test("classifies PostgreSQL connection failures as retryable", () => {
  assert.equal(isRetryableConnectionError({ code: "08006" }), true);
  assert.equal(
    isRetryableConnectionError({
      message: "Connection terminated due to connection timeout",
    }),
    true
  );
  assert.equal(isRetryableConnectionError({ message: "syntax error" }), false);
  assert.equal(isRetryableConnectionError({ code: "23505" }), false);
});

test("retries a transient connection failure once", async () => {
  let attempts = 0;
  const result = await withConnectionRetry(async () => {
    attempts++;
    if (attempts === 1) {
      throw new Error("Connection terminated unexpectedly");
    }
    return "ok";
  }, 1, 0);

  assert.equal(result, "ok");
  assert.equal(attempts, 2);
});

test("does not retry non-connection failures", async () => {
  let attempts = 0;
  await assert.rejects(
    withConnectionRetry(async () => {
      attempts++;
      throw new Error("syntax error");
    }, 1, 0),
    /syntax error/
  );
  assert.equal(attempts, 1);
});

test("Azure inference headers use api-key", () => {
  const manager = new InferenceManager({
    providerName: "azure",
    apiKey: "test-key",
    baseURL: "https://example.services.ai.azure.com/models",
  });

  assert.deepEqual(manager.getDefaultHeaders(), { "api-key": "test-key" });
});

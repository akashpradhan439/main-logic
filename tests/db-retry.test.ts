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
  assert.equal(
    isRetryableConnectionError({
      message: "timeout exceeded when trying to connect",
    }),
    true
  );
});

test("retries a transient connection failure once", async () => {
  let attempts = 0;
  const result = await withConnectionRetry(async () => {
    attempts++;
    if (attempts === 1) {
      throw new Error("timeout exceeded when trying to connect");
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

test("uses configured OpenAI-compatible models and headers", () => {
  const manager = new InferenceManager({
    apiKey: "test-key",
    baseURL: "https://api.example-provider.com/v1/",
    model: "reply-deployment",
    toolModel: "tool-deployment",
    defaultHeaders: { "X-Provider": "test" },
  });

  assert.equal(manager.getModel(), "reply-deployment");
  assert.equal(manager.getToolModel(), "tool-deployment");
  assert.deepEqual(manager.getDefaultHeaders(), { "X-Provider": "test" });
});

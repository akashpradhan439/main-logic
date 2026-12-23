import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import type pg from "pg";
import { createAssistantRoutes, type AssistantRouteDeps } from "../routes/assistant.js";
import { getTranslator } from "../lib/i18n.js";

class MockAuthError extends Error {
  status: number;
  constructor(message: string, status = 401) {
    super(message);
    this.name = "AuthError";
    this.status = status;
  }
}

const USER_ID = "11111111-1111-4111-8111-111111111111";
const FRIEND_ID = "22222222-2222-4222-8222-222222222222";

function buildApp(
  queries: string[],
  chatImpl: AssistantRouteDeps["chatWithAssistant"],
  compactImpl?: AssistantRouteDeps["compactAssistantHistory"]
) {
  const app = Fastify();
  app.addHook("onRequest", async (req) => {
    req.t = getTranslator("en");
  });

  const mockPool = {
    async query(sql: string, params?: unknown[]) {
      queries.push(sql);
      if (sql.includes("FROM users WHERE id = $1") && params?.[0] === USER_ID) {
        return {
          rows: [
            {
              first_name: "Asha",
              bio: "Coffee fan",
              interests: ["coffee"],
              language_preference: "en",
              h3_cell: null,
            },
          ],
        };
      }
      if (sql.includes("FROM connections WHERE status = 'accepted'")) {
        return {
          rows: [{ requester_id: USER_ID, addressee_id: FRIEND_ID }],
        };
      }
      if (sql.includes("FROM users WHERE id = $1") && params?.[0] === FRIEND_ID) {
        return {
          rows: [
            {
              id: FRIEND_ID,
              first_name: "Riya",
              last_name: "Sen",
              interests: ["jazz"],
              h3_cell: null,
            },
          ],
        };
      }
      return { rows: [] };
    },
  } as unknown as pg.Pool;

  app.register(
    createAssistantRoutes({
      pool: mockPool,
      verifyAccessToken: () => ({ sub: USER_ID, phone: "+910000000000", type: "access" }) as never,
      AuthError: MockAuthError as never,
      chatWithAssistant: chatImpl,
      ...(compactImpl ? { compactAssistantHistory: compactImpl } : {}),
      foursquareApiKey: "test-key",
    })
  );

  return app;
}

test("POST /assistant/chat forwards client history with placeId refs and never touches assistant_messages", async () => {
  const queries: string[] = [];
  let capturedHistory: Array<{ role: string; content: string }> = [];

  const app = buildApp(queries, async (history) => {
    capturedHistory = history;
    return {
      reply: "Cafe Dori is great for espresso.",
      cards: [],
      rememberedConnections: [],
    };
  });

  const res = await app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: { authorization: "Bearer token" },
    payload: {
      message: "Tell me more about Cafe Dori",
      history: [
        { role: "user", content: "Find cafes nearby" },
        {
          role: "assistant",
          content: "Try Cafe Dori.",
          cards: [
            {
              type: "places",
              data: [{ placeId: "fsq-123", name: "Cafe Dori" }],
            },
          ],
        },
      ],
    },
  });

  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.success, true);
  assert.equal(body.reply, "Cafe Dori is great for espresso.");
  assert.deepEqual(body.rememberedConnectionIds, []);
  assert.equal("messageId" in body, false);

  assert.equal(capturedHistory.length, 2);
  assert.equal(capturedHistory[0]?.content, "Find cafes nearby");
  assert.ok(capturedHistory[1]?.content.includes("Cafe Dori (placeId=fsq-123)"));
  assert.equal(
    queries.some((q) => q.toLowerCase().includes("assistant_messages")),
    false
  );

  await app.close();
});

test("POST /assistant/chat resolves rememberedConnectionIds statelessly", async () => {
  const queries: string[] = [];
  let capturedRemembered: string[] = [];

  const app = buildApp(queries, async (_history, _msg, _ctx, _key, _tap, opts) => {
    capturedRemembered = (opts?.rememberedConnections ?? []).map((c) => c.userId);
    return {
      reply: "How about a park midway with Riya?",
      cards: [],
      rememberedConnections: opts?.rememberedConnections ?? [],
    };
  });

  const res = await app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: { authorization: "Bearer token" },
    payload: {
      message: "What about a park instead?",
      rememberedConnectionIds: [FRIEND_ID],
    },
  });

  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.deepEqual(capturedRemembered, [FRIEND_ID]);
  assert.deepEqual(body.rememberedConnectionIds, [FRIEND_ID]);

  await app.close();
});

test("POST /assistant/chat rejects history over 60 messages and GET /assistant/history is 404", async () => {
  const queries: string[] = [];
  const app = buildApp(queries, async () => ({
    reply: "ok",
    cards: [],
    rememberedConnections: [],
  }));

  const tooLongHistory = Array.from({ length: 61 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: `msg ${i}`,
  }));

  const chatRes = await app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: { authorization: "Bearer token" },
    payload: { message: "hi", history: tooLongHistory },
  });
  assert.equal(chatRes.statusCode, 400);

  const historyRes = await app.inject({
    method: "GET",
    url: "/assistant/history",
    headers: { authorization: "Bearer token" },
  });
  assert.equal(historyRes.statusCode, 404);

  await app.close();
});

test("POST /assistant/chat forwards compacted summary to chatWithAssistant", async () => {
  const queries: string[] = [];
  let capturedSummary: string | undefined;

  const app = buildApp(queries, async (_history, _msg, _ctx, _key, _tap, opts) => {
    capturedSummary = opts?.summary;
    return {
      reply: "Continuing from our earlier coffee plan!",
      cards: [],
      rememberedConnections: [],
    };
  });

  const res = await app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: { authorization: "Bearer token" },
    payload: {
      message: "Any quieter options?",
      summary: "User is looking for quiet espresso bars in Indiranagar.",
    },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(capturedSummary, "User is looking for quiet espresso bars in Indiranagar.");

  await app.close();
});

test("POST /assistant/compact compacts older prefix, keeps recent turns, and preserves placeIds", async () => {
  const queries: string[] = [];
  let capturedToCompact: Array<{ role: string; content: string }> = [];
  let capturedPrevSummary: string | null | undefined;

  const app = buildApp(
    queries,
    async () => ({ reply: "ok", cards: [], rememberedConnections: [] }),
    async (history, previousSummary) => {
      capturedToCompact = history;
      capturedPrevSummary = previousSummary;
      return "Compacted summary including Cafe Dori (placeId=fsq-123).";
    }
  );

  const res = await app.inject({
    method: "POST",
    url: "/assistant/compact",
    headers: { authorization: "Bearer token" },
    payload: {
      previousSummary: "User likes quiet cafes.",
      keepRecentCount: 2,
      history: [
        { role: "user", content: "Find cafes" },
        {
          role: "assistant",
          content: "Try Cafe Dori.",
          cards: [{ type: "places", data: [{ placeId: "fsq-123", name: "Cafe Dori" }] }],
        },
        { role: "user", content: "What about music events?" },
        { role: "assistant", content: "There is a jazz night nearby." },
      ],
    },
  });

  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.success, true);
  assert.equal(body.compactedCount, 2);
  assert.equal(body.keptHistory.length, 2);
  assert.equal(body.keptHistory[0].content, "What about music events?");
  assert.equal(body.summary, "Compacted summary including Cafe Dori (placeId=fsq-123).");

  assert.equal(capturedPrevSummary, "User likes quiet cafes.");
  assert.equal(capturedToCompact.length, 2);
  assert.ok(capturedToCompact[1]?.content.includes("Cafe Dori (placeId=fsq-123)"));
  assert.equal(queries.length, 0);

  // Short-circuit when history.length <= keepRecentCount
  const noopRes = await app.inject({
    method: "POST",
    url: "/assistant/compact",
    headers: { authorization: "Bearer token" },
    payload: {
      previousSummary: "Existing summary",
      keepRecentCount: 4,
      history: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello!" },
      ],
    },
  });
  assert.equal(noopRes.statusCode, 200);
  const noopBody = noopRes.json();
  assert.equal(noopBody.compactedCount, 0);
  assert.equal(noopBody.summary, "Existing summary");
  assert.equal(noopBody.keptHistory.length, 2);

  await app.close();
});

test("POST /assistant/chat streams agent steps, tokens, cards, and completion over SSE", async () => {
  const queries: string[] = [];
  const app = buildApp(queries, async (...args: unknown[]) => {
    const onStep = args[6] as (
      step:
        | { type: "agent"; agent: "planner"; message: string }
        | { type: "token"; delta: string }
        | {
            type: "card";
            card: {
              type: "places";
              data: Array<{
                placeId: string;
                name: string;
                address: string;
                lat: number;
                lng: number;
                types: string[];
              }>;
            };
          }
    ) => void;
    onStep({ type: "agent", agent: "planner", message: "Classifying intent" });
    onStep({ type: "token", delta: "Here " });
    onStep({ type: "token", delta: "is a pick." });
    onStep({
      type: "card",
      card: {
        type: "places",
        data: [{
          placeId: "fsq-123",
          name: "Cafe Dori",
          address: "Test address",
          lat: 1,
          lng: 2,
          types: ["cafe"],
        }],
      },
    });
    return {
      reply: "Here is a pick.",
      cards: [{
        type: "places",
        data: [{
          placeId: "fsq-123",
          name: "Cafe Dori",
          address: "Test address",
          lat: 1,
          lng: 2,
          types: ["cafe"],
        }],
      }],
      rememberedConnections: [],
    };
  });

  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("Test server has no address");

  const response = await fetch(`http://127.0.0.1:${address.port}/assistant/chat`, {
    method: "POST",
    headers: {
      authorization: "Bearer token",
      accept: "text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ message: "Find a cafe" }),
  });

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  const stream = await response.text();
  assert.match(stream, /event: step\ndata:/);
  assert.match(stream, /event: token\ndata:/);
  assert.match(stream, /event: card\ndata:/);
  assert.match(stream, /event: complete\ndata:/);
  assert.ok(stream.includes('"delta":"Here "'));
  assert.ok(stream.includes('"delta":"is a pick."'));
  assert.ok(
    stream.includes(
      '"reply":"Here is a pick.","cards":[{"type":"places","data":[{"placeId":"fsq-123","name":"Cafe Dori","address":"Test address","lat":1,"lng":2,"types":["cafe"]}]}],"rememberedConnectionIds":[]}'
    )
  );

  await app.close();
});

test("POST /assistant/chat does not use SSE when text/event-stream is unacceptable", async () => {
  const queries: string[] = [];
  const app = buildApp(queries, async () => ({
    reply: "JSON reply",
    cards: [],
    rememberedConnections: [],
  }));

  const response = await app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: {
      authorization: "Bearer token",
      accept: "text/event-stream;q=0, application/json",
    },
    payload: { message: "Find a cafe" },
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["content-type"]?.includes("application/json"), true);
  assert.equal(response.json().reply, "JSON reply");
  await app.close();
});

test("POST /assistant/chat does not use SSE for malformed quality values", async () => {
  const queries: string[] = [];
  const app = buildApp(queries, async () => ({
    reply: "JSON reply",
    cards: [],
    rememberedConnections: [],
  }));

  const response = await app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: {
      authorization: "Bearer token",
      accept: "text/event-stream;q=bogus, application/json;q=0.5",
    },
    payload: { message: "Find a cafe" },
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.json().reply, "JSON reply");
  await app.close();
});

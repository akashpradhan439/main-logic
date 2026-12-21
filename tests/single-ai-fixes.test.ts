import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import type pg from "pg";
import { Oprf, OPRFClient } from "@cloudflare/voprf-ts";
import { latLngToCell } from "h3-js";
import { getTranslator } from "../lib/i18n.js";
import { scrapeGoogleEvents } from "../lib/eventsScraper.js";
import { createMeetupRoutes } from "../routes/meetup.js";
import { createMeetupSuggestionsRoutes } from "../routes/meetup-suggestions.js";
import {
  generateOprfSeed,
  oprfEvaluate,
  validateBlindedElement,
  InvalidBlindedElementError,
} from "../lib/oprf.js";

class MockAuthError extends Error {
  status: number;
  constructor(message: string, status = 401) {
    super(message);
    this.name = "AuthError";
    this.status = status;
  }
}

const USER_ID = "11111111-1111-4111-8111-111111111111";
const FRIEND_A = "22222222-2222-4222-8222-222222222222";
const FRIEND_B = "33333333-3333-4333-8333-333333333333";
const USER_H3 = latLngToCell(12.9716, 77.5946, 8);

test("eventsScraper: returns cached events without calling LLM", async () => {
  let llmCalled = false;
  const events = await scrapeGoogleEvents("jazz", "Bengaluru", {
    scraperServiceUrl: "http://scraper.local",
    isConfigured: () => true,
    complete: async () => {
      llmCalled = true;
      return "{}";
    },
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          source: "cache",
          events: [
            { title: "Jazz Night", date: "Dec 24", link: "https://example.com/jazz" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      ),
  });

  assert.equal(llmCalled, false);
  assert.deepEqual(events, [
    { title: "Jazz Night", date: "Dec 24", link: "https://example.com/jazz" },
  ]);
});

test("eventsScraper: extracts from live HTML (capped at 25k) and writes back to /cache", async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  let promptLen = 0;

  const events = await scrapeGoogleEvents("concerts", "Bengaluru", {
    scraperServiceUrl: "http://scraper.local/",
    isConfigured: () => true,
    complete: async (params) => {
      promptLen = params.userPrompt.length;
      return JSON.stringify({
        events: [{ title: "Indie Fest", date: "Dec 30", venue: "Indiranagar" }],
      });
    },
    fetchImpl: async (input, init) => {
      const url = String(input);
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith("/scrape")) {
        return new Response(
          JSON.stringify({ source: "live", status: "OK", html: "x".repeat(40_000) }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  // Allow fire-and-forget cache write microtask to execute
  await new Promise((r) => setImmediate(r));

  assert.equal(promptLen, 25_000);
  assert.deepEqual(events, [
    { title: "Indie Fest", date: "Dec 30", venue: "Indiranagar" },
  ]);
  assert.equal(calls[0]?.url, "http://scraper.local/scrape");
  assert.equal(calls[1]?.url, "http://scraper.local/cache");
});

test("GET /ai/meetup/spots: single user query, grounds against Foursquare, computes distanceMeters", async () => {
  const queries: string[] = [];
  const app = Fastify();
  app.addHook("onRequest", async (req) => {
    req.t = getTranslator("en");
  });

  const mockPool = {
    async query(sql: string) {
      queries.push(sql);
      return {
        rows: [{ h3_cell: USER_H3, bio: "Coffee lover", interests: ["coffee"] }],
      };
    },
  } as unknown as pg.Pool;

  app.register(
    createMeetupRoutes({
      pool: mockPool,
      verifyAccessToken: () => ({ sub: USER_ID, phone: "+910000000000", type: "access" }) as never,
      AuthError: MockAuthError as never,
      redisGet: async () => null,
      redisSet: async () => {},
      searchNearbyPlacesImpl: async () => [
        {
          placeId: "p1",
          name: "Blue Tokai",
          address: "MG Road",
          lat: 12.975,
          lng: 77.6,
          types: ["Cafe"],
        },
      ],
      completeImpl: async () =>
        JSON.stringify({
          spots: [
            { name: "Blue Tokai", address: "Wrong Address", reason: "Great pour-over" },
            { name: "Hallucinated Cafe", address: "Nowhere", reason: "Fake" },
          ],
        }),
    })
  );

  const res = await app.inject({
    method: "GET",
    url: "/ai/meetup/spots?type=coffee",
    headers: { authorization: "Bearer tok" },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(queries.length, 1);
  const body = res.json();
  assert.equal(body.spots.length, 1);
  assert.equal(body.spots[0].name, "Blue Tokai");
  assert.equal(body.spots[0].address, "MG Road");
  assert.ok(body.spots[0].distanceMeters > 0);
});

test("GET /ai/meetup/spots: returns 503 when inference fails", async () => {
  const app = Fastify();
  app.addHook("onRequest", async (req) => {
    req.t = getTranslator("en");
  });

  const mockPool = {
    async query() {
      return { rows: [{ h3_cell: USER_H3, bio: null, interests: [] }] };
    },
  } as unknown as pg.Pool;

  app.register(
    createMeetupRoutes({
      pool: mockPool,
      verifyAccessToken: () => ({ sub: USER_ID, phone: "+910000000000", type: "access" }) as never,
      AuthError: MockAuthError as never,
      redisGet: async () => null,
      redisSet: async () => {},
      searchNearbyPlacesImpl: async () => [
        {
          placeId: "p1",
          name: "Blue Tokai",
          address: "MG Road",
          lat: 12.975,
          lng: 77.6,
          types: ["Cafe"],
        },
      ],
      completeImpl: async () => {
        throw new Error("LLM timeout");
      },
    })
  );

  const res = await app.inject({
    method: "GET",
    url: "/ai/meetup/spots?type=coffee",
    headers: { authorization: "Bearer tok" },
  });

  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.json(), { success: false, error: "suggestions_unavailable" });
});

test("GET /ai/meetup/suggestions: single user query, omits last_name, grounds connectionId", async () => {
  const queries: string[] = [];
  let capturedPrompt = "";
  const app = Fastify();
  app.addHook("onRequest", async (req) => {
    req.t = getTranslator("en");
  });

  const mockPool = {
    async query(sql: string) {
      queries.push(sql);
      if (sql.includes("FROM users WHERE id = $1")) {
        return {
          rows: [
            {
              first_name: "Asha",
              bio: "Likes jazz",
              interests: ["coffee", "jazz"],
              h3_cell: USER_H3,
              language_preference: "en",
            },
          ],
        };
      }
      if (sql.includes("FROM connections")) {
        return {
          rows: [
            { requester_id: USER_ID, addressee_id: FRIEND_A, status: "accepted" },
            { requester_id: FRIEND_B, addressee_id: USER_ID, status: "accepted" },
          ],
        };
      }
      return {
        rows: [
          {
            id: FRIEND_A,
            first_name: "Riya",
            bio: "Coffee fan",
            interests: ["coffee", "jazz"],
            h3_cell: USER_H3,
          },
          {
            id: FRIEND_B,
            first_name: "Dev",
            bio: "",
            interests: ["hiking"],
            h3_cell: null,
          },
        ],
      };
    },
  } as unknown as pg.Pool;

  app.register(
    createMeetupSuggestionsRoutes({
      pool: mockPool,
      verifyAccessToken: () => ({ sub: USER_ID, phone: "+910000000000", type: "access" }) as never,
      AuthError: MockAuthError as never,
      redisGet: async () => null,
      redisSet: async () => {},
      completeImpl: async (params) => {
        capturedPrompt = params.userPrompt;
        return JSON.stringify({
          suggestions: [
            {
              type: "one_liner",
              connectionId: FRIEND_A,
              connectionName: "Spoofed Name",
              text: "Grab espresso with Riya!",
            },
            {
              type: "one_liner",
              connectionId: "99999999-9999-4999-8999-999999999999",
              connectionName: "Ghost",
              text: "Should be dropped",
            },
          ],
        });
      },
    })
  );

  const res = await app.inject({
    method: "GET",
    url: "/ai/meetup/suggestions",
    headers: { authorization: "Bearer tok" },
  });

  assert.equal(res.statusCode, 200);
  const userQueries = queries.filter((q) => q.includes("FROM users WHERE id = $1"));
  assert.equal(userQueries.length, 1);
  assert.equal(queries.some((q) => q.includes("last_name")), false);
  assert.ok(capturedPrompt.includes("sharedInterests"));
  assert.ok(capturedPrompt.includes("timeOfDay"));

  const body = res.json();
  assert.equal(body.suggestions.length, 1);
  assert.equal(body.suggestions[0].connectionId, FRIEND_A);
  assert.equal(body.suggestions[0].connectionName, "Riya");
});

test("GET /ai/meetup/suggestions: returns 503 when inference fails", async () => {
  const app = Fastify();
  app.addHook("onRequest", async (req) => {
    req.t = getTranslator("en");
  });

  const mockPool = {
    async query(sql: string) {
      if (sql.includes("FROM users WHERE id = $1")) {
        return {
          rows: [
            {
              first_name: "Asha",
              bio: null,
              interests: [],
              h3_cell: USER_H3,
              language_preference: "en",
            },
          ],
        };
      }
      if (sql.includes("FROM connections")) {
        return {
          rows: [{ requester_id: USER_ID, addressee_id: FRIEND_A, status: "accepted" }],
        };
      }
      return {
        rows: [
          { id: FRIEND_A, first_name: "Riya", bio: null, interests: [], h3_cell: null },
        ],
      };
    },
  } as unknown as pg.Pool;

  app.register(
    createMeetupSuggestionsRoutes({
      pool: mockPool,
      verifyAccessToken: () => ({ sub: USER_ID, phone: "+910000000000", type: "access" }) as never,
      AuthError: MockAuthError as never,
      redisGet: async () => null,
      redisSet: async () => {},
      completeImpl: async () => {
        throw new Error("provider down");
      },
    })
  );

  const res = await app.inject({
    method: "GET",
    url: "/ai/meetup/suggestions",
    headers: { authorization: "Bearer tok" },
  });

  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.json(), { success: false, error: "suggestions_unavailable" });
});

test("oprf: validates serialized EvaluationRequest, raw 33-byte element, and rejects garbage", async () => {
  const client = new OPRFClient(Oprf.Suite.P256_SHA256);
  const [, evalReq] = await client.blind([new TextEncoder().encode("secret-pin")]);
  const serialized = evalReq.serialize();
  const rawCompressed = serialized.slice(2);
  assert.equal(rawCompressed.length, 33);

  validateBlindedElement(serialized);
  validateBlindedElement(rawCompressed);

  const seed = await generateOprfSeed();
  const out1 = await oprfEvaluate(serialized, seed);
  const out2 = await oprfEvaluate(rawCompressed, seed);
  assert.deepEqual(out1, out2);

  assert.throws(
    () => validateBlindedElement(new Uint8Array([1, 2, 3])),
    InvalidBlindedElementError
  );
  assert.throws(
    () => validateBlindedElement(new Uint8Array(33).fill(0xff)),
    InvalidBlindedElementError
  );
});

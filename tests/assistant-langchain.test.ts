import { test } from "node:test";
import assert from "node:assert/strict";
import { AIMessage, BaseMessage, HumanMessage, SystemMessage, ToolMessage } from "langchain";
import {
  chatWithAssistant,
  classifyTurn,
  compactAssistantHistory,
  completeReply,
  createAssistantTools,
  type AssistantChatModelLike,
  type AssistantDeps,
  type AssistantStep,
  type AssistantUserContext,
} from "../lib/aiClient.js";
import type { Place } from "../lib/foursquareClient.js";
import type { EventResult } from "../lib/eventsScraper.js";
import type { ConnectionContext, NearbyPerson } from "../lib/connectionContext.js";
import { midpoint } from "../lib/connectionContext.js";

function makeUserContext(
  overrides: Partial<AssistantUserContext> = {}
): AssistantUserContext {
  return {
    firstName: "Asha",
    bio: "Coffee and live indie music",
    interests: ["coffee", "live music"],
    language: "en",
    coords: { lat: 12.9716, lng: 77.5946 },
    ...overrides,
  };
}

function makePlace(overrides: Partial<Place> = {}): Place {
  return {
    placeId: "fsq-1",
    name: "Third Wave Coffee",
    address: "100 Indiranagar Rd, Bengaluru",
    lat: 12.9784,
    lng: 77.6408,
    rating: 4.5,
    types: ["Coffee Shop"],
    website: "https://example.com",
    ...overrides,
  };
}

// ─── 1. Classification (classifyTurn) ─────────────────────────────────────────

test("classifyTurn: extracts tools and connection name/UUID via structured output", async () => {
  const friendId = "11111111-2222-4333-8444-555555555555";
  let capturedMessages: BaseMessage[] = [];

  const routingModel: AssistantChatModelLike = {
    async invoke() {
      throw new Error("should use withStructuredOutput");
    },
    withStructuredOutput() {
      return {
        async invoke(messages) {
          capturedMessages = messages;
          return {
            tools: ["search_places", "none"],
            connection: {
              mentioned: true,
              name: "  Riya  ",
              userId: friendId,
            },
          };
        },
      };
    },
  };

  const result = await classifyTurn(
    routingModel,
    `Find coffee with Riya (${friendId})`,
    [{ role: "user", content: "Hey" }, { role: "assistant", content: "Hi!" }]
  );

  assert.equal(capturedMessages.length, 2);
  assert.ok(capturedMessages[0] instanceof SystemMessage);
  assert.ok(capturedMessages[1] instanceof HumanMessage);
  assert.deepEqual(result, {
    toolCalls: ["search_places"],
    connection: {
      mentioned: true,
      name: "Riya",
      userId: friendId,
    },
  });
});

test("classifyTurn: falls back to UUID_RE when structured output errors", async () => {
  const friendId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const failingModel: AssistantChatModelLike = {
    async invoke() {
      throw new Error("boom");
    },
    withStructuredOutput() {
      return {
        async invoke() {
          throw new Error("rate limit");
        },
      };
    },
  };

  const withUuid = await classifyTurn(
    failingModel,
    `Meet ${friendId} for lunch`,
    []
  );
  assert.deepEqual(withUuid, {
    toolCalls: [],
    connection: { mentioned: true, name: null, userId: friendId },
  });

  const withoutUuid = await classifyTurn(failingModel, "Hello there", []);
  assert.deepEqual(withoutUuid, {
    toolCalls: [],
    connection: { mentioned: false, name: null, userId: null },
  });
});

// ─── 2. Zod-validated LangChain tools ─────────────────────────────────────────

test("tools: search_places checks coords and clamps radius to 5000", async () => {
  let called = false;
  const noCoordsTools = createAssistantTools(
    makeUserContext({ coords: null }),
    "fsq-key",
    undefined,
    {
      searchNearbyPlaces: async () => {
        called = true;
        return [];
      },
    }
  );

  const missingCoordsMsg = (await noCoordsTools.search_places.invoke({
    id: "tc-1",
    name: "search_places",
    args: { query: "coffee" },
    type: "tool_call",
  })) as ToolMessage;
  assert.equal(called, false);
  assert.deepEqual(JSON.parse(String(missingCoordsMsg.content)), {
    message: "User location unavailable; cannot search nearby.",
  });
  assert.equal(missingCoordsMsg.artifact, null);

  let seenRadius: number | undefined;
  const place = makePlace();
  const tools = createAssistantTools(makeUserContext(), "fsq-key", undefined, {
    searchNearbyPlaces: async (_key, _lat, _lng, _query, radius) => {
      seenRadius = radius;
      return [place];
    },
  });

  const msg = (await tools.search_places.invoke({
    id: "tc-2",
    name: "search_places",
    args: { query: "coffee", radius: 50000 },
    type: "tool_call",
  })) as ToolMessage;

  assert.equal(seenRadius, 5000);
  assert.deepEqual(msg.artifact, { type: "places", data: [place] });
  const parsed = JSON.parse(String(msg.content)) as { places: Array<{ name: string }> };
  assert.equal(parsed.places[0]?.name, "Third Wave Coffee");
});

test("tools: search_events caps scraped fields and emits events card", async () => {
  const longEvent: EventResult = {
    title: "T".repeat(120),
    date: "D".repeat(70),
    time: "H".repeat(70),
    venue: "V".repeat(120),
    address: "A".repeat(180),
  };

  const tools = createAssistantTools(makeUserContext(), "fsq-key", undefined, {
    scrapeGoogleEvents: async () => [longEvent],
  });

  const msg = (await tools.search_events.invoke({
    id: "tc-ev",
    name: "search_events",
    args: { query: "indie concert Bengaluru" },
    type: "tool_call",
  })) as ToolMessage;

  const parsed = JSON.parse(String(msg.content)) as {
    events: Array<{
      title: string;
      date: string;
      time: string;
      venue: string;
      address: string;
    }>;
  };
  assert.equal(parsed.events[0]?.title.length, 80);
  assert.equal(parsed.events[0]?.date.length, 40);
  assert.equal(parsed.events[0]?.time.length, 40);
  assert.equal(parsed.events[0]?.venue.length, 80);
  assert.equal(parsed.events[0]?.address.length, 120);
  assert.deepEqual(msg.artifact, { type: "events", data: [longEvent] });
});

test("tools: find_nearby_people applies case-insensitive nameFilter and handles missing resolver", async () => {
  const withoutResolver = createAssistantTools(makeUserContext(), "fsq-key");
  const missingMsg = (await withoutResolver.find_nearby_people.invoke({
    id: "tc-p1",
    name: "find_nearby_people",
    args: {},
    type: "tool_call",
  })) as ToolMessage;
  assert.deepEqual(JSON.parse(String(missingMsg.content)), {
    message: "Nearby people resolver not available.",
  });
  assert.equal(missingMsg.artifact, null);

  const nearby: NearbyPerson[] = [
    {
      userId: "u-1",
      name: "Riya Sharma",
      interests: ["coffee"],
      sharedInterests: ["coffee"],
      coords: null,
      isNearby: true,
      proximityCount: 1,
    },
    {
      userId: "u-2",
      name: "Kabir Rao",
      interests: ["jazz"],
      sharedInterests: [],
      coords: null,
      isNearby: true,
      proximityCount: 1,
    },
  ];
  const withResolver = createAssistantTools(
    makeUserContext(),
    "fsq-key",
    async () => nearby
  );
  const filteredMsg = (await withResolver.find_nearby_people.invoke({
    id: "tc-p2",
    name: "find_nearby_people",
    args: { nameFilter: "  RIYA " },
    type: "tool_call",
  })) as ToolMessage;

  const parsed = JSON.parse(String(filteredMsg.content)) as { people: NearbyPerson[] };
  assert.equal(parsed.people.length, 1);
  assert.equal(parsed.people[0]?.userId, "u-1");
  assert.deepEqual(filteredMsg.artifact, { type: "people", data: [nearby[0]] });
});

test("tools: get_place_details returns summary and place_detail card", async () => {
  const detail = makePlace({ placeId: "fsq-detail", name: "Araku Coffee" });
  const tools = createAssistantTools(makeUserContext(), "fsq-key", undefined, {
    getPlaceDetails: async (_key, placeId) => (placeId === "fsq-detail" ? detail : null),
  });

  const msg = (await tools.get_place_details.invoke({
    id: "tc-d1",
    name: "get_place_details",
    args: { placeId: "fsq-detail" },
    type: "tool_call",
  })) as ToolMessage;

  const parsed = JSON.parse(String(msg.content)) as { place: { name: string } };
  assert.equal(parsed.place.name, "Araku Coffee");
  assert.deepEqual(msg.artifact, { type: "place_detail", data: detail });
});

// ─── 3. Streaming + fallback (completeReply) ──────────────────────────────────

test("streaming: emits token deltas, stops early on loop, and falls back to invoke on empty stream", async () => {
  // Case A: normal streaming
  const emitted: string[] = [];
  const streamingModel: AssistantChatModelLike = {
    async invoke() {
      throw new Error("should not fall back to invoke when stream succeeds");
    },
    async stream() {
      async function* gen() {
        yield { content: "Hello " };
        yield { content: "world!" };
      }
      return gen();
    },
  };
  const normalReply = await completeReply(
    streamingModel,
    [new HumanMessage("Hi")],
    (d) => emitted.push(d)
  );
  assert.deepEqual(emitted, ["Hello ", "world!"]);
  assert.equal(normalReply, "Hello world!");

  // Case B: token loop breaks early before yielding all 60 chunks
  let yieldedCount = 0;
  const loopModel: AssistantChatModelLike = {
    async invoke() {
      return { content: "unused" };
    },
    async stream() {
      async function* gen() {
        for (let i = 0; i < 60; i++) {
          yieldedCount++;
          yield { content: "7 " };
        }
      }
      return gen();
    },
  };
  const loopTokens: string[] = [];
  const sanitizedLoop = await completeReply(
    loopModel,
    [new HumanMessage("Hi")],
    (d) => loopTokens.push(d)
  );
  assert.equal(yieldedCount, 40);
  assert.equal(sanitizedLoop, "7");

  // Case C: empty stream falls back to .invoke()
  let invokeCalled = false;
  const emptyStreamModel: AssistantChatModelLike = {
    async invoke() {
      invokeCalled = true;
      return new AIMessage("Fallback reply.");
    },
    async stream() {
      async function* gen() {
        yield { content: "   " };
      }
      return gen();
    },
  };
  const fallbackReply = await completeReply(
    emptyStreamModel,
    [new HumanMessage("Hi")],
    () => {}
  );
  assert.equal(invokeCalled, true);
  assert.equal(fallbackReply, "Fallback reply.");
});

// ─── 4. Ambiguity: multiple matching connections ──────────────────────────────

test("ambiguity: multiple matching connections emit chooser card without running tools", async () => {
  let toolModelCreated = false;
  let placeSearchCalled = false;

  const deps: AssistantDeps = {
    isLLMConfigured: () => true,
    createRoutingModel: () => ({
      async invoke() {
        throw new Error("unused");
      },
      withStructuredOutput() {
        return {
          async invoke() {
            return {
              tools: ["search_places"],
              connection: { mentioned: true, name: "Alex", userId: null },
            };
          },
        };
      },
    }),
    createToolCallingModel: () => {
      toolModelCreated = true;
      return { async invoke() { return { content: "" }; } };
    },
    createReplyModel: () => ({
      async invoke() {
        return new AIMessage("Which Alex did you mean?");
      },
    }),
    searchNearbyPlaces: async () => {
      placeSearchCalled = true;
      return [];
    },
  };

  const matches: ConnectionContext[] = [
    { userId: "c-1", name: "Alex Rivera", interests: ["coffee"], coords: null },
    { userId: "c-2", name: "Alex Chen", interests: ["hiking"], coords: null },
  ];

  const res = await chatWithAssistant(
    [],
    "Find coffee with Alex",
    makeUserContext(),
    "fsq-key",
    null,
    {
      resolveConnections: async () => matches,
    },
    undefined,
    deps
  );

  assert.equal(toolModelCreated, false);
  assert.equal(placeSearchCalled, false);
  assert.equal(res.reply, "Which Alex did you mean?");
  assert.deepEqual(res.rememberedConnections, []);
  assert.deepEqual(res.cards, [
    {
      type: "connections",
      data: [
        { userId: "c-1", name: "Alex Rivera", interests: ["coffee"] },
        { userId: "c-2", name: "Alex Chen", interests: ["hiking"] },
      ],
    },
  ]);
});

// ─── 5. Grounding: tappedPlace, suggestionSeed.place, midpoint ───────────────

test("grounding: tappedPlace short-circuits tools and streams reply with place_detail card", async () => {
  const tapped = makePlace({ placeId: "tap-1", name: "Matteo Coffea" });
  let routingCalled = false;
  const steps: AssistantStep[] = [];

  const deps: AssistantDeps = {
    isLLMConfigured: () => true,
    createRoutingModel: () => {
      routingCalled = true;
      return { async invoke() { return { content: "" }; } };
    },
    createReplyModel: () => ({
      async invoke() {
        return new AIMessage("Matteo Coffea is great.");
      },
      async stream() {
        async function* gen() {
          yield { content: "Matteo Coffea " };
          yield { content: "is a cozy pick!" };
        }
        return gen();
      },
    }),
  };

  const res = await chatWithAssistant(
    [],
    "Tell me about this spot",
    makeUserContext(),
    "fsq-key",
    tapped,
    {},
    (s) => steps.push(s),
    deps
  );

  assert.equal(routingCalled, false);
  assert.equal(res.reply, "Matteo Coffea is a cozy pick!");
  assert.deepEqual(res.cards, [{ type: "place_detail", data: tapped }]);
  assert.ok(steps.some((s) => s.type === "token" && s.delta === "Matteo Coffea "));
  assert.ok(steps.some((s) => s.type === "card" && s.card.type === "place_detail"));
});

test("grounding: suggestionSeed.place resolves exact place around midpoint", async () => {
  const userCtx = makeUserContext({ coords: { lat: 12.9, lng: 77.5 } });
  const friend: ConnectionContext = {
    userId: "friend-1",
    name: "Maya",
    interests: ["espresso"],
    coords: { lat: 13.1, lng: 77.7 },
  };
  const expectedMid = midpoint(userCtx.coords, friend.coords)!;
  const matchedPlace = makePlace({ placeId: "exact-1", name: "Blue Tokai" });
  const enrichedPlace = makePlace({
    placeId: "exact-1",
    name: "Blue Tokai",
    website: "https://bluetokai.example",
  });

  let searchedCoords: { lat: number; lng: number } | null = null;
  let toolModelCreated = false;
  const steps: AssistantStep[] = [];

  const deps: AssistantDeps = {
    isLLMConfigured: () => true,
    createRoutingModel: () => ({
      async invoke() {
        throw new Error("unused");
      },
      withStructuredOutput() {
        return {
          async invoke() {
            return {
              tools: ["none"],
              connection: { mentioned: false, name: null, userId: null },
            };
          },
        };
      },
    }),
    createToolCallingModel: () => {
      toolModelCreated = true;
      return {
        async invoke() { return { content: "" }; },
        bindTools() {
          return {
            async invoke() {
              return {
                content: "",
                tool_calls: [
                  { id: "search-1", name: "search_places", args: { query: "Blue Tokai" } },
                  { id: "details-1", name: "get_place_details", args: { placeId: "exact-1" } },
                ],
              };
            },
          };
        },
      };
    },
    createReplyModel: () => ({
      async invoke() {
        return new AIMessage("Let's meet Maya at Blue Tokai at 5 PM!");
      },
    }),
    searchNearbyPlaces: async (_key, lat, lng) => {
      searchedCoords = { lat, lng };
      return [matchedPlace];
    },
    getPlaceDetails: async (_key, id) =>
      id === "exact-1" ? enrichedPlace : null,
  };

  const res = await chatWithAssistant(
    [],
    "Let's plan it",
    userCtx,
    "fsq-key",
    null,
    {
      rememberedConnections: [friend],
      suggestionSeed: {
        title: "Coffee catch-up",
        place: "Blue Tokai",
        time: "5 PM",
      },
    },
    (s) => steps.push(s),
    deps
  );

  assert.equal(toolModelCreated, true);
  assert.deepEqual(searchedCoords, expectedMid);
  assert.equal(res.reply, "Let's meet Maya at Blue Tokai at 5 PM!");
  assert.ok(res.cards.some((card) => card.type === "place_detail"));
});

test("grounding: activeConnection midpoint is used for deterministic place search", async () => {
  const userCtx = makeUserContext({ coords: { lat: 12.9, lng: 77.5 } });
  const friend: ConnectionContext = {
    userId: "friend-2",
    name: "Dev",
    interests: ["ramen"],
    coords: { lat: 13.1, lng: 77.7 },
  };
  const expectedMid = midpoint(userCtx.coords, friend.coords)!;
  const foundPlace = makePlace({ placeId: "ramen-1", name: "Naru Noodle Bar" });

  let searchLatLng: { lat: number; lng: number } | null = null;

  const deps: AssistantDeps = {
    isLLMConfigured: () => true,
    createToolCallingModel: () => ({
      async invoke() { return { content: "" }; },
      bindTools() {
        return {
          async invoke() {
            return {
              content: "",
              tool_calls: [
                { id: "search-1", name: "search_places", args: { query: "ramen" } },
              ],
            };
          },
        };
      },
    }),
    createReplyModel: () => ({
      async invoke() {
        return new AIMessage("You and Dev can try Naru Noodle Bar halfway between you!");
      },
    }),
    searchNearbyPlaces: async (_key, lat, lng) => {
      searchLatLng = { lat, lng };
      return [foundPlace];
    },
  };

  const res = await chatWithAssistant(
    [],
    "Where can Dev and I grab ramen?",
    userCtx,
    "fsq-key",
    null,
    {
      rememberedConnections: [friend],
    },
    undefined,
    deps
  );

  assert.deepEqual(searchLatLng, expectedMid);
  assert.equal(res.reply, "You and Dev can try Naru Noodle Bar halfway between you!");
  assert.deepEqual(res.cards, [{ type: "places", data: [foundPlace] }]);
  assert.deepEqual(res.rememberedConnections, [friend]);
});

// ─── 5. Compaction & Summary Prefix ───────────────────────────────────────────

test("compactAssistantHistory: merges previousSummary and turns via compaction model", async () => {
  let capturedMessages: BaseMessage[] = [];
  const summary = await compactAssistantHistory(
    [
      { role: "user", content: "Looking for quiet cafes in Indiranagar" },
      { role: "assistant", content: "Try Third Wave Coffee (placeId=fsq-1)." },
    ],
    "User likes pour-over coffee.",
    {
      isLLMConfigured: () => true,
      createCompactionModel: () => ({
        async invoke(messages) {
          capturedMessages = messages;
          return new AIMessage(
            "- Likes pour-over coffee and quiet Indiranagar cafes.\n- Suggested Third Wave Coffee (placeId=fsq-1)."
          );
        },
      }),
    }
  );

  assert.equal(capturedMessages.length, 2);
  assert.ok(capturedMessages[0] instanceof SystemMessage);
  assert.ok(capturedMessages[1] instanceof HumanMessage);
  const promptText = String(capturedMessages[1]!.content);
  assert.ok(promptText.includes("Existing summary:\nUser likes pour-over coffee."));
  assert.ok(promptText.includes("Third Wave Coffee (placeId=fsq-1)"));
  assert.ok(summary.includes("Third Wave Coffee"));
});

test("chatWithAssistant: injects summary right after base system prompt for KV prefix caching", async () => {
  let capturedMessages: BaseMessage[] = [];
  const deps: AssistantDeps = {
    isLLMConfigured: () => true,
    createRoutingModel: () => ({
      async invoke() {
        throw new Error("should use withStructuredOutput");
      },
      withStructuredOutput() {
        return {
          async invoke() {
            return {
              tools: ["none"],
              connection: { mentioned: false, name: null, userId: null },
            };
          },
        };
      },
    }),
    createToolCallingModel: () => ({
      async invoke() {
        return { content: "" };
      },
    }),
    createReplyModel: () => ({
      async invoke(messages) {
        capturedMessages = messages;
        return new AIMessage("Sure, we can check out Third Wave Coffee!");
      },
    }),
  };

  const res = await chatWithAssistant(
    [{ role: "user", content: "Any other tips?" }],
    "Sounds good!",
    makeUserContext(),
    "fsq-key",
    null,
    { summary: "User wants quiet cafes in Indiranagar." },
    undefined,
    deps
  );

  assert.equal(res.reply, "Sure, we can check out Third Wave Coffee!");
  assert.ok(capturedMessages[0] instanceof SystemMessage);
  assert.ok(capturedMessages[1] instanceof SystemMessage);
  assert.ok(
    String(capturedMessages[1]!.content).includes(
      "Summary of earlier conversation:\nUser wants quiet cafes in Indiranagar."
    )
  );
  assert.ok(capturedMessages[2] instanceof HumanMessage);
});

test("chatWithAssistant: strips userId/coords/placeId from LLM context and includes suggestionSeed", async () => {
  let contextMsg = "";
  const friend: ConnectionContext = {
    userId: "secret-friend-uuid",
    name: "Maya",
    interests: ["coffee"],
    coords: { lat: 12.9716, lng: 77.5946 },
  };
  const tapped = makePlace({ placeId: "secret-place-id", name: "Blue Tokai" });

  await chatWithAssistant(
    [],
    "Let's confirm the plan",
    makeUserContext({ coords: { lat: 12.9, lng: 77.5 } }),
    "fsq-key",
    tapped,
    {
      rememberedConnections: [friend],
      suggestionSeed: {
        title: "Coffee catch-up",
        place: "Blue Tokai",
        time: "5 PM",
      },
    },
    undefined,
    {
      isLLMConfigured: () => true,
      createReplyModel: () => ({
        async invoke(messages) {
          contextMsg = messages
            .map((m) => String(m.content))
            .filter((content) =>
              content.includes("Grounded place context") ||
              content.includes("Suggestion seed")
            )
            .join("\n");
          return new AIMessage("Sounds great for 5 PM!");
        },
      }),
    }
  );

  assert.equal(contextMsg.includes("secret-friend-uuid"), false);
  assert.equal(contextMsg.includes("12.9716"), false);
  assert.equal(contextMsg.includes("secret-place-id"), false);
  assert.ok(contextMsg.includes("Coffee catch-up"));
  assert.ok(contextMsg.includes("5 PM"));
});

test("chatWithAssistant: cleans place search query and ignores non-name with/and phrases", async () => {
  let capturedQuery = "";
  let resolveCalls = 0;

  await chatWithAssistant(
    [],
    "Find ramen with Dev tonight",
    makeUserContext({ coords: { lat: 12.9, lng: 77.5 } }),
    "fsq-key",
    null,
    {
      rememberedConnections: [
        { userId: "friend-dev", name: "Dev", interests: ["ramen"], coords: null },
      ],
      resolveConnections: async () => {
        resolveCalls++;
        return [];
      },
    },
    undefined,
    {
      isLLMConfigured: () => true,
      createToolCallingModel: () => ({
        async invoke() { return { content: "" }; },
        bindTools() {
          return {
            async invoke() {
              return {
                content: "",
                tool_calls: [
                  { id: "search-1", name: "search_places", args: { query: "ramen" } },
                ],
              };
            },
          };
        },
      }),
      searchNearbyPlaces: async (_key, _lat, _lng, query) => {
        capturedQuery = query;
        return [];
      },
      createReplyModel: () => ({
        async invoke() {
          return new AIMessage("Here are ramen spots.");
        },
      }),
    }
  );

  assert.equal(capturedQuery, "ramen");
  assert.equal(resolveCalls, 0);

  resolveCalls = 0;
  await chatWithAssistant(
    [],
    "Find coffee with milk",
    makeUserContext({ coords: { lat: 12.9, lng: 77.5 } }),
    "fsq-key",
    null,
    {
      resolveConnections: async () => {
        resolveCalls++;
        return [];
      },
    },
    undefined,
    {
      isLLMConfigured: () => true,
      createToolCallingModel: () => ({
        async invoke() { return { content: "" }; },
        bindTools() {
          return {
            async invoke() {
              return {
                content: "",
                tool_calls: [
                  { id: "search-2", name: "search_places", args: { query: "coffee" } },
                ],
              };
            },
          };
        },
      }),
      searchNearbyPlaces: async (_key, _lat, _lng, query) => {
        capturedQuery = query;
        return [];
      },
      createReplyModel: () => ({
        async invoke() {
          return new AIMessage("Try a local cafe!");
        },
      }),
    }
  );

  assert.equal(resolveCalls, 0);
  assert.equal(capturedQuery, "coffee");
});

test("chatWithAssistant: passes sanitized activeConnection to tool & reply models", async () => {
  let toolCtx = "";
  let replyCtx = "";
  const friend: ConnectionContext = {
    userId: "secret-conn-id",
    name: "Maya",
    interests: ["jazz", "coffee"],
    coords: { lat: 12.9999, lng: 77.8888 },
  };

  await chatWithAssistant(
    [],
    "Find coffee with us",
    makeUserContext({ coords: { lat: 12.9, lng: 77.5 } }),
    "fsq-key",
    null,
    { rememberedConnections: [friend] },
    undefined,
    {
      isLLMConfigured: () => true,
      createToolCallingModel: () => ({
        async invoke() { return { content: "" }; },
        bindTools() {
          return {
            async invoke(messages) {
              toolCtx = messages.map((m) => String(m.content)).join("\n");
              return {
                content: "",
                tool_calls: [
                  { id: "s1", name: "search_places", args: { query: "coffee" } },
                ],
              };
            },
          };
        },
      }),
      searchNearbyPlaces: async () => [],
      createReplyModel: () => ({
        async invoke(messages) {
          replyCtx = messages.map((m) => String(m.content)).join("\n");
          return new AIMessage("Enjoy coffee with Maya!");
        },
      }),
    }
  );

  for (const text of [toolCtx, replyCtx]) {
    assert.ok(text.includes("Maya"));
    assert.ok(text.includes("jazz"));
    assert.equal(text.includes("secret-conn-id"), false);
    assert.equal(text.includes("12.9999"), false);
  }
});

test("chatWithAssistant: direct non-tool reply streams token and empty falls back to reply model", async () => {
  const tokens: string[] = [];
  const direct = await chatWithAssistant(
    [],
    "Hey there!",
    makeUserContext(),
    "fsq-key",
    null,
    {},
    (step) => {
      if (step.type === "token") tokens.push(step.delta);
    },
    {
      isLLMConfigured: () => true,
      createToolCallingModel: () => ({
        async invoke() { return { content: "Hi! How can I help?" }; },
      }),
      createReplyModel: () => ({
        async invoke() {
          throw new Error("should not call reply model when tool model answered");
        },
      }),
    }
  );

  assert.equal(direct.reply, "Hi! How can I help?");
  assert.deepEqual(tokens, ["Hi! How can I help?"]);

  const fallback = await chatWithAssistant(
    [],
    "Hey again!",
    makeUserContext(),
    "fsq-key",
    null,
    {},
    undefined,
    {
      isLLMConfigured: () => true,
      createToolCallingModel: () => ({
        async invoke() { return { content: "" }; },
      }),
      createReplyModel: () => ({
        async invoke() {
          return new AIMessage("Fallback reply.");
        },
      }),
    }
  );

  assert.equal(fallback.reply, "Fallback reply.");
});

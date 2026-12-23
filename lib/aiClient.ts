import {
  AIMessage,
  BaseMessage,
  HumanMessage,
  SystemMessage,
  tool,
  ToolMessage,
} from "langchain";
import { z } from "zod";
import {
  getLLMClient,
  getLLMModel,
  isLLMConfigured,
} from "./inferenceManager.js";
import {
  createCompactionModel,
  createReplyModel,
  createRoutingModel,
  createToolCallingModel,
} from "./assistantLangChain.js";
import {
  searchNearbyPlaces,
  getPlaceDetails,
  type Place,
} from "./foursquareClient.js";
import { scrapeGoogleEvents, type EventResult } from "./eventsScraper.js";
import { midpoint, type ConnectionContext, type NearbyPerson } from "./connectionContext.js";

export type SuggestionCandidate = {
  userId: string;
  firstName: string;
  bio: string | null;
  interests: string[];
  signals: {
    isNearby: boolean;
    proximityCount: number;
    mutualConnections: number;
    sharedInterests: string[];
  };
};

export type SuggestionResult = {
  userId: string;
  reason: string;
};

const LANGUAGE_LABELS: Record<string, string> = {
  en: "English",
  ar: "Arabic",
  bn: "Bangla (Bengali)",
  es: "Spanish",
  fr: "French",
  hi: "Hindi",
  ja: "Japanese",
  pt: "Portuguese",
  ru: "Russian",
  "zh-Hans": "Simplified Chinese",
  "zh-Hant": "Traditional Chinese",
};

function languageLabel(code: string | null | undefined): string {
  if (!code) return "English";
  return LANGUAGE_LABELS[code] ?? "English";
}

function languageInstruction(code: string | null | undefined): string {
  const label = languageLabel(code);
  if (label === "English") {
    return "Write every user-facing text field in English.";
  }
  return `Write every user-facing text field in ${label}. JSON keys and identifiers MUST stay in English; only the human-readable text values are translated.`;
}

function buildConnectionsSystemPrompt(languageCode: string | null | undefined): string {
  return `You are a connection suggestion assistant for a location-based privacy-focused social app.
Rank the candidates and provide a brief friendly reason (1-2 sentences) for each.
Base reasoning on: shared interests, location overlap, mutual connections.
${languageInstruction(languageCode)}
Return ONLY a valid JSON object with this exact shape: {"suggestions":[{"userId":"...","reason":"..."}]}
Sort by best match first. Omit candidates with no meaningful signals.
Do not include markdown, code fences, or any text outside the JSON object.`;
}

function fallbackReasons(candidates: SuggestionCandidate[]): SuggestionResult[] {
  return candidates.map((c) => {
    const parts: string[] = [];
    if (c.signals.sharedInterests.length > 0) {
      parts.push(`You both like ${c.signals.sharedInterests.slice(0, 2).join(" and ")}.`);
    }
    if (c.signals.mutualConnections > 0) {
      parts.push(
        `You have ${c.signals.mutualConnections} mutual connection${c.signals.mutualConnections === 1 ? "" : "s"}.`
      );
    }
    if (c.signals.isNearby || c.signals.proximityCount > 0) {
      parts.push("You've been in the same area recently.");
    }
    return {
      userId: c.userId,
      reason: parts.length > 0 ? parts.join(" ") : "Suggested based on activity nearby.",
    };
  });
}

function buildInterestsSystemPrompt(languageCode: string | null | undefined): string {
  return `You are a helpful assistant for a social app.
Given a user's bio, suggest 5 to 10 relevant personal interests.
${languageInstruction(languageCode)}
Return ONLY a valid JSON object with this exact shape: {"interests":["interest1","interest2",...]}
Each interest should be a short lowercase word or phrase (1-3 words). Be specific and personal.
Do not include markdown, code fences, or any text outside the JSON object.`;
}

export async function suggestInterests(bio: string, languageCode?: string | null): Promise<string[]> {
  const client = getLLMClient();
  if (!client) return [];

  try {
    const completion = await client.chat.completions.create({
      model: getLLMModel(),
      max_tokens: 256,
      temperature: 0.5,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: buildInterestsSystemPrompt(languageCode) },
        { role: "user", content: bio },
      ],
    });

    const text = completion.choices[0]?.message?.content ?? "";
    const parsed = JSON.parse(text) as unknown;

    if (
      parsed &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { interests?: unknown }).interests)
    ) {
      return ((parsed as { interests: unknown[] }).interests)
        .filter((i): i is string => typeof i === "string")
        .map((i) => i.trim())
        .filter((i) => i.length > 0)
        .slice(0, 10);
    }

    return [];
  } catch (err) {
    console.warn(
      "[suggestInterests] Inference failed:",
      err instanceof Error ? err.message : err
    );
    return [];
  }
}

export async function suggestConnections(
  currentUser: { bio: string | null; interests: string[] },
  candidates: SuggestionCandidate[],
  languageCode?: string | null
): Promise<SuggestionResult[]> {
  if (candidates.length === 0) return [];

  const client = getLLMClient();
  if (!client) {
    return fallbackReasons(candidates);
  }

  try {
    const completion = await client.chat.completions.create({
      model: getLLMModel(),
      max_tokens: 1024,
      temperature: 0.5,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: buildConnectionsSystemPrompt(languageCode) },
        {
          role: "user",
          content: JSON.stringify({ currentUser, candidates }),
        },
      ],
    });

    const text = completion.choices[0]?.message?.content ?? "";
    const parsed = JSON.parse(text) as unknown;

    let arr: unknown;
    if (Array.isArray(parsed)) {
      arr = parsed;
    } else if (
      parsed &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { suggestions?: unknown }).suggestions)
    ) {
      arr = (parsed as { suggestions: unknown[] }).suggestions;
    } else {
      return fallbackReasons(candidates);
    }

    const validIds = new Set(candidates.map((c) => c.userId));
    const cleaned: SuggestionResult[] = [];
    for (const item of arr as unknown[]) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { userId?: unknown }).userId === "string" &&
        typeof (item as { reason?: unknown }).reason === "string" &&
        validIds.has((item as { userId: string }).userId)
      ) {
        cleaned.push({
          userId: (item as { userId: string }).userId,
          reason: (item as { reason: string }).reason,
        });
      }
    }

    return cleaned.length > 0 ? cleaned : fallbackReasons(candidates);
  } catch {
    return fallbackReasons(candidates);
  }
}

// ─── AI Assistant: chat with tool calling ─────────────────────────────────────

export type AssistantUserContext = {
  firstName: string;
  bio: string | null;
  interests: string[];
  language: string;
  coords: { lat: number; lng: number } | null;
};

export type ConnectionMatch = {
  userId: string;
  name: string;
  interests: string[];
};

export type AssistantCard =
  | { type: "places"; data: Place[] }
  | { type: "events"; data: EventResult[] }
  | { type: "place_detail"; data: Place }
  | { type: "connections"; data: ConnectionMatch[] }
  | { type: "people"; data: NearbyPerson[] };

/** A function the route injects to resolve a mentioned connection (bound to
 * the database pool + the requesting user id). */
export type ConnectionResolver = (ref: {
  name?: string | null;
  userId?: string | null;
}) => Promise<ConnectionContext[]>;

/** A meet-up suggestion the user tapped "Plan it" on. The fields are free text
 * from the suggestion engine, NOT Foursquare IDs, so the assistant opens
 * the conversation grounded in the idea and searches for the named spot. */
export type SuggestionSeed = {
  title?: string | null | undefined;
  place?: string | null | undefined;
  time?: string | null | undefined;
};

export type AssistantConnectionOptions = {
  /** Connections carried forward from prior turns (seeded from message metadata). */
  rememberedConnections?: ConnectionContext[];
  /** Resolver for connections newly named in this turn. */
  resolveConnections?: ConnectionResolver;
  /** Discover up to 10 people around the user with shared interests (bound to
   * the database pool + the requesting user id). */
  findNearbyPeople?: () => Promise<NearbyPerson[]>;
  /** When the user tapped "Plan it" on a meet-up suggestion, its details so the
   * assistant can open the conversation grounded in that specific idea. */
  suggestionSeed?: SuggestionSeed | undefined;
  /** Compacted summary of earlier turns stored by the client. */
  summary?: string | undefined;
};

/**
 * Optional realtime introspection hook (additive). Lets a UI narrate the
 * assistant's inference as it happens. Steps are mapped onto the same four
 * agent roles used by the swarm so the logs can color them consistently:
 *   planner   → intent classification
 *   researcher→ connection resolution + live tool calls (places/events)
 *   executor  → reply composition
 *   critic    → grounding / no-fabrication note
 * Default is a no-op, so existing callers are unaffected.
 */
export type AssistantStep =
  | { type: "agent"; agent: "planner" | "researcher" | "executor" | "critic"; message: string }
  | { type: "token"; delta: string }
  | { type: "card"; card: AssistantCard };
export type AssistantStepEmit = (step: AssistantStep) => void;

/** Sentinel default so we can tell whether a caller actually wants introspection
 * (and thus live token streaming) vs the production no-op. */
const NOOP_STEP: AssistantStepEmit = () => {};

function buildAssistantSystemPrompt(ctx: AssistantUserContext): string {
  const lines: string[] = [
    `You are a friendly, knowledgeable local guide assistant for ${ctx.firstName}.`,
    `You help them discover places, events, and things to do in their area.`,
  ];

  if (ctx.coords) {
    lines.push(
      `The user is currently near coordinates ${ctx.coords.lat.toFixed(
        4
      )}, ${ctx.coords.lng.toFixed(4)}.`
    );
  } else {
    lines.push(
      `The user's exact location is not available; keep place suggestions general and acknowledge if asked.`
    );
  }

  if (ctx.interests.length > 0) {
    lines.push(`Their stated interests include: ${ctx.interests.join(", ")}.`);
  }
  if (ctx.bio) {
    lines.push(`About the user: ${ctx.bio}`);
  }

  lines.push(
    ``,
    `Tool usage rules — read carefully:`,
    `- Call search_places when the user asks about a category of places to visit, eat, drink, or hang out.`,
    `- Call search_events when the user asks about events, concerts, festivals, meetups, or things happening at a date/time.`,
    `- Call get_place_details when the user asks for more information about a specific place that was already returned by search_places.`,
    `- Call find_nearby_people when the user asks who is nearby or wants to discover people around them.`,
    `- When a tool is available, call it for live place/event/people questions instead of answering from memory, and never invent place names, addresses, venues, events, or people.`,
    `- Tool arguments MUST exactly match the declared schema. Do NOT add extra fields like latitude, longitude, or location — the server already knows the user's (or midpoint) coordinates.`,
    `- search_places.query should be a short phrase (1-3 words) like 'coffee shop', 'rooftop bar', 'park', 'gym'. Do not include location words or people's names.`,
    `- If the user is just chatting or asking general advice, reply directly without calling any tool.`,
    ``,
    `After receiving tool results or grounded context, write a warm, conversational reply that weaves in the specific names returned.`,
    `If no results were found, acknowledge it gracefully (e.g., "I couldn't find any nearby right now") and offer one or two general suggestions based on the user's interests. Do not retry or invent another search.`,
    ``,
    languageInstruction(ctx.language),
    `Keep replies concise (2-4 sentences). Never fabricate place names, addresses, ratings, or events.`,
    `Do not expose raw JSON, IDs, function-call syntax, or any technical details in your reply.`,
    `Never write text that looks like a tool call (no "<function=...>" or "function_call" strings) — your reply is plain conversational text only.`
  );

  return lines.join("\n");
}

export type AssistantToolOverrides = {
  searchNearbyPlaces?: typeof searchNearbyPlaces;
  getPlaceDetails?: typeof getPlaceDetails;
  scrapeGoogleEvents?: typeof scrapeGoogleEvents;
};

export function createAssistantTools(
  ctx: AssistantUserContext,
  foursquareApiKey: string,
  nearbyPeopleResolver?: () => Promise<NearbyPerson[]>,
  overrides: AssistantToolOverrides = {}
) {
  const searchPlacesFn = overrides.searchNearbyPlaces ?? searchNearbyPlaces;
  const getPlaceDetailsFn = overrides.getPlaceDetails ?? getPlaceDetails;
  const scrapeEventsFn = overrides.scrapeGoogleEvents ?? scrapeGoogleEvents;

  const searchPlaces = tool(
    async ({ query, radius }): Promise<[string, AssistantCard | null]> => {
      const clampedRadius =
        typeof radius === "number" && radius > 0 ? Math.min(radius, 5000) : 5000;
      if (!ctx.coords || !query) {
        return [
          JSON.stringify(
            !ctx.coords
              ? { message: "User location unavailable; cannot search nearby." }
              : { message: "No query provided." }
          ),
          null,
        ];
      }

      try {
        const places = await searchPlacesFn(
          foursquareApiKey,
          ctx.coords.lat,
          ctx.coords.lng,
          query,
          clampedRadius
        );
        const summary =
          places.length === 0
            ? { message: "No places found." }
            : {
                places: places.map((p) => ({
                  placeId: p.placeId,
                  name: p.name,
                  address: p.address,
                  rating: p.rating,
                  types: p.types,
                })),
              };
        return [
          JSON.stringify(summary),
          places.length > 0 ? { type: "places", data: places } : null,
        ];
      } catch {
        return [JSON.stringify({ message: "Tool execution failed; no results." }), null];
      }
    },
    {
      name: "search_places",
      description:
        "Search for nearby places (restaurants, cafes, parks, venues, attractions, etc.). " +
        "Use when the user asks where to go, eat, drink, or hang out. " +
        "Returns a list of places with name, address, and coordinates. " +
        "Only call this tool ONCE per turn.",
      schema: z.object({
        query: z
          .string()
          .describe(
            "Short search phrase or category, e.g. 'coffee shop', 'pizza', 'park', 'museum', 'rooftop bar', 'gym'. " +
              "Keep it 1-3 words. Do not include location words — the server already knows the user's coordinates."
          ),
        radius: z
          .number()
          .optional()
          .describe("Search radius in metres (default 5000, max 100000)."),
      }),
      responseFormat: "content_and_artifact",
    }
  );

  const searchEvents = tool(
    async ({ query }): Promise<[string, AssistantCard | null]> => {
      // Google's events search doesn't understand raw lat/lng as a query suffix;
      // it expects a city name. The model is told via the tool description to
      // include a city in the query itself, so we don't pass coords here.
      const locationStr: string | null = null;
      if (!query) {
        return [JSON.stringify({ message: "No query provided." }), null];
      }

      try {
        const events = await scrapeEventsFn(query, locationStr);
        const summary =
          events.length === 0
            ? { message: "No events found." }
            : {
                // Cap field lengths — scraped date/time strings are sometimes
                // malformed (e.g. repeated date ranges) and can seed a model
                // token-loop if passed verbatim.
                events: events.map((e) => ({
                  title: cap(e.title, 80),
                  date: cap(e.date, 40),
                  time: cap(e.time, 40),
                  venue: cap(e.venue, 80),
                  address: cap(e.address, 120),
                })),
              };
        return [
          JSON.stringify(summary),
          events.length > 0 ? { type: "events", data: events } : null,
        ];
      } catch {
        return [JSON.stringify({ message: "Tool execution failed; no results." }), null];
      }
    },
    {
      name: "search_events",
      description:
        "Search for real-world events (concerts, festivals, meetups, sports, exhibitions). " +
        "Use when the user asks what's happening, what to do this weekend, or about specific event types. " +
        "Always include a city name in the query when one is known (the user's city or one mentioned in the conversation).",
      schema: z.object({
        query: z
          .string()
          .describe(
            "Event topic plus a city name when available, e.g. 'live music Delhi', 'food festival Hyderabad', 'tech meetup Bangalore'. If no city is known, just the topic."
          ),
      }),
      responseFormat: "content_and_artifact",
    }
  );

  const findNearbyPeople = tool(
    async ({ nameFilter }): Promise<[string, AssistantCard | null]> => {
      if (!nearbyPeopleResolver) {
        return [
          JSON.stringify({ message: "Nearby people resolver not available." }),
          null,
        ];
      }

      try {
        let people = await nearbyPeopleResolver();
        const normalizedFilter =
          typeof nameFilter === "string" ? nameFilter.trim().toLowerCase() : "";

        if (normalizedFilter) {
          people = people.filter((p) =>
            p.name.toLowerCase().includes(normalizedFilter)
          );
        }

        return [
          JSON.stringify({ people }),
          people.length > 0 ? { type: "people", data: people } : null,
        ];
      } catch {
        return [JSON.stringify({ message: "Tool execution failed; no results." }), null];
      }
    },
    {
      name: "find_nearby_people",
      description:
        "Find people near the user with shared interests. " +
        "Use this when the user wants to know about others who have similar hobbies or preferences or a particular name which will be provided in the nameFilter.",
      schema: z.object({
        nameFilter: z
          .string()
          .optional()
          .describe("The name of the person to search for."),
      }),
      responseFormat: "content_and_artifact",
    }
  );

  const getPlaceDetailsTool = tool(
    async ({ placeId }): Promise<[string, AssistantCard | null]> => {
      if (!placeId) {
        return [JSON.stringify({ message: "No placeId provided." }), null];
      }

      try {
        const detail = await getPlaceDetailsFn(foursquareApiKey, placeId);
        const summary = detail
          ? {
              place: {
                placeId: detail.placeId,
                name: detail.name,
                address: detail.address,
                rating: detail.rating,
                types: detail.types,
              },
            }
          : { message: "Place not found." };
        return [
          JSON.stringify(summary),
          detail ? { type: "place_detail", data: detail } : null,
        ];
      } catch {
        return [JSON.stringify({ message: "Tool execution failed; no results." }), null];
      }
    },
    {
      name: "get_place_details",
      description:
        "Get detailed information about a specific place by its placeId. " +
        "Use this only after a previous search_places call returned a place the user is now asking more about.",
      schema: z.object({
        placeId: z
          .string()
          .describe("The placeId returned from a previous search_places result."),
      }),
      responseFormat: "content_and_artifact",
    }
  );

  return {
    search_places: searchPlaces,
    search_events: searchEvents,
    find_nearby_people: findNearbyPeople,
    get_place_details: getPlaceDetailsTool,
  };
}

export type AssistantToolsMap = ReturnType<typeof createAssistantTools>;

type ModelToolCall = {
  readonly type?: "tool_call";
  id?: string;
  name: string;
  args: Record<string, unknown>;
};

async function runToolCall(
  tc: ModelToolCall,
  toolsByName: AssistantToolsMap
): Promise<{
  toolMessage: ToolMessage;
  card: AssistantCard | null;
}> {
  const toolCallId = tc.id ?? "";
  const selectedTool = toolsByName[tc.name as AssistantToolName] as
    | { invoke: (input: { id: string; name: string; args: Record<string, unknown>; type: "tool_call" }) => Promise<ToolMessage> }
    | undefined;
  if (!selectedTool) {
    return {
      toolMessage: new ToolMessage({
        tool_call_id: toolCallId,
        name: tc.name,
        content: JSON.stringify({ error: `Unknown tool: ${tc.name}` }),
      }),
      card: null,
    };
  }

  try {
    const result = await selectedTool.invoke({
      id: toolCallId,
      name: tc.name,
      args: tc.args,
      type: "tool_call",
    });
    const card = (result.artifact as AssistantCard | null | undefined) ?? null;
    return { toolMessage: result, card };
  } catch {
    return {
      toolMessage: new ToolMessage({
        tool_call_id: toolCallId,
        name: tc.name,
        content: JSON.stringify({ error: "Invalid tool arguments." }),
      }),
      card: null,
    };
  }
}

/** Truncate a possibly-undefined string to a max length (defensive). */
function cap(s: string | undefined, n: number): string | undefined {
  if (typeof s !== "string") return s;
  const t = s.trim();
  return t.length > n ? t.slice(0, n) : t;
}

/** True when the recent output has collapsed into a low-diversity loop. */
function looksLikeLoop(text: string): boolean {
  const toks = text.trim().split(/\s+/);
  if (toks.length < 40) return false;
  const last = toks.slice(-40);
  return new Set(last).size <= 3;
}

/** Collapse runaway repetition and trim a degenerate tail so a looped reply
 * never reaches the user even if the model misbehaves. */
function sanitizeReply(text: string): string {
  if (!text) return text;
  // Collapse 3+ consecutive repeats of the same short token to one.
  const words = text.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < words.length; ) {
    out.push(words[i]!);
    let j = i + 1;
    while (j < words.length && words[j] === words[i]) j++;
    i = j - i >= 3 ? j : i + 1;
  }
  let cleaned = out.join(" ");
  // Drop a trailing low-diversity window (e.g. an alternating "7 2026 7 2026" tail).
  let toks = cleaned.split(/\s+/);
  while (toks.length > 12) {
    const w = toks.slice(-30);
    if (w.length >= 20 && new Set(w).size <= 3) toks = toks.slice(0, -1);
    else break;
  }
  cleaned = toks.join(" ").trim();
  return cleaned;
}

export type AssistantModelMessage = {
  content: unknown;
  tool_calls?: ModelToolCall[];
};

export type AssistantChatModelLike = {
  invoke(messages: BaseMessage[]): Promise<AssistantModelMessage>;
  stream?(messages: BaseMessage[]): Promise<AsyncIterable<{ content: unknown }>>;
  bindTools?(
    tools: Array<AssistantToolsMap[AssistantToolName]>,
    kwargs?: { tool_choice?: "auto" }
  ): { invoke(messages: BaseMessage[]): Promise<AssistantModelMessage> };
  withStructuredOutput?: (
    schema: typeof TurnClassificationSchema
  ) => { invoke(messages: BaseMessage[]): Promise<z.infer<typeof TurnClassificationSchema>> };
};

export type AssistantDeps = {
  isLLMConfigured?: () => boolean;
  createRoutingModel?: () => AssistantChatModelLike;
  createToolCallingModel?: () => AssistantChatModelLike;
  createReplyModel?: () => AssistantChatModelLike;
  createCompactionModel?: () => AssistantChatModelLike;
  searchNearbyPlaces?: typeof searchNearbyPlaces;
  getPlaceDetails?: typeof getPlaceDetails;
  scrapeGoogleEvents?: typeof scrapeGoogleEvents;
};

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (
          part &&
          typeof part === "object" &&
          typeof (part as { text?: unknown }).text === "string"
        ) {
          return (part as { text: string }).text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

function toHistoryMessages(
  history: Array<{ role: "user" | "assistant"; content: string }>
): BaseMessage[] {
  return history.map((h) =>
    h.role === "user" ? new HumanMessage(h.content) : new AIMessage(h.content)
  );
}

export async function completeReply(
  replyModel: AssistantChatModelLike,
  messages: BaseMessage[],
  onToken?: (delta: string) => void
): Promise<string> {
  if (onToken && replyModel.stream) {
    let full = "";
    let hasEmitted = false;
    try {
      const stream = await replyModel.stream(messages);
      for await (const chunk of stream) {
        const delta = extractMessageText(chunk.content);
        if (delta) {
          full += delta;
          hasEmitted = true;
          try {
            onToken(delta);
          } catch {
            /* ignore emitter errors */
          }
          if (looksLikeLoop(full)) break; // stop a degenerate token-loop early
        }
      }
      if (full.trim()) return sanitizeReply(full);
    } catch {
      if (hasEmitted && full.trim()) return sanitizeReply(full);
      // Stream failed before emitting non-empty text — fall through to .invoke().
    }
    // Empty stream — fall through to non-streamed completion below.
  }

  const result = await replyModel.invoke(messages);
  return sanitizeReply(extractMessageText(result.content));
}

type AssistantToolName = "search_places" | "search_events" | "get_place_details" | "find_nearby_people";

export const TurnClassificationSchema = z.object({
  tools: z.array(
    z.enum([
      "search_places",
      "search_events",
      "get_place_details",
      "find_nearby_people",
      "none",
    ])
  ),
  connection: z.object({
    mentioned: z.boolean(),
    name: z.string().nullable(),
    userId: z.string().nullable(),
  }),
});

export type TurnClassification = {
  toolCalls: AssistantToolName[];
  connection: { mentioned: boolean; name: string | null; userId: string | null };
};

const UUID_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

// This Foundry deployment rejects any request that offers more than one tool
// (400 UnsupportedToolUse: "does not support more than one tool call"). So we
// classify the user's intent first and offer at most ONE tool on the main call.
// The same structured pass also extracts any connection the user named, so
// connection awareness costs no extra LLM round-trip.
export async function classifyTurn(
  routingModel: AssistantChatModelLike,
  userMessage: string,
  history: Array<{ role: "user" | "assistant"; content: string }>
): Promise<TurnClassification> {
  const empty: TurnClassification = {
    toolCalls: [],
    connection: { mentioned: false, name: null, userId: null },
  };
  const recent = history
    .slice(-4)
    .map((h) => `${h.role}: ${h.content}`)
    .join("\n");
  const system =
    `Classify the user's latest message for a local-guide assistant.\n` +
    `tools may contain multiple relevant tool names. Use ["none"] when no live data is needed.\n` +
    `- search_places: places to visit, eat, drink, or hang out.\n` +
    `- search_events: events or things happening.\n` +
    `- get_place_details: details about a specific already-known place.\n` +
    `- find_nearby_people: nearby people or people matching a name fragment.\n` +
    `connection: set mentioned=true only for a specific friend/connection; extract name or UUID when present.\n` +
    `Do not treat place names, cities, or venues as connections.`;
  const user = (recent ? `Recent conversation:\n${recent}\n\n` : "") + `Latest message: ${userMessage}`;
  const uuidInMessage = userMessage.match(UUID_RE)?.[0] ?? null;

  try {
    if (!routingModel.withStructuredOutput) {
      throw new Error("Routing model does not support structured output");
    }
    const classifier = routingModel.withStructuredOutput(TurnClassificationSchema);
    const parsed = await classifier.invoke([
      new SystemMessage(system),
      new HumanMessage(user),
    ]);

    const toolCalls = Array.isArray(parsed.tools)
      ? parsed.tools.filter((name): name is AssistantToolName =>
          name === "search_places" ||
          name === "search_events" ||
          name === "get_place_details" ||
          name === "find_nearby_people"
        )
      : [];

    const conn = parsed.connection ?? { mentioned: false, name: null, userId: null };
    const name = typeof conn.name === "string" && conn.name.trim() ? conn.name.trim() : null;
    const userId =
      (typeof conn.userId === "string" && UUID_RE.test(conn.userId) ? conn.userId : null) ??
      uuidInMessage;
    const mentioned = conn.mentioned === true || name !== null || userId !== null;

    return { toolCalls, connection: { mentioned, name, userId } };
  } catch {
    if (uuidInMessage) {
      return {
        toolCalls: [],
        connection: { mentioned: true, name: null, userId: uuidInMessage },
      };
    }
    return empty;
  }
}

async function legacyChatWithAssistant(
  history: Array<{ role: "user" | "assistant"; content: string }>,
  userMessage: string,
  userContext: AssistantUserContext,
  foursquareApiKey: string,
  tappedPlace: Place | null = null,
  connectionOptions: AssistantConnectionOptions = {},
  onStep: AssistantStepEmit = NOOP_STEP,
  deps: AssistantDeps = {}
): Promise<{
  reply: string;
  cards: AssistantCard[];
  rememberedConnections: ConnectionContext[];
}> {
  const checkConfigured = deps.isLLMConfigured ?? isLLMConfigured;
  if (!checkConfigured()) {
    throw new Error(
      "Inference provider not configured. Set LLM_API_KEY, LLM_BASE_URL, and LLM_MODEL."
    );
  }
  const makeRoutingModel = deps.createRoutingModel ?? createRoutingModel;
  const makeToolCallingModel = deps.createToolCallingModel ?? createToolCallingModel;
  const makeReplyModel = deps.createReplyModel ?? createReplyModel;
  const searchPlacesFn = deps.searchNearbyPlaces ?? searchNearbyPlaces;
  const getPlaceDetailsFn = deps.getPlaceDetails ?? getPlaceDetails;
  const scrapeEventsFn = deps.scrapeGoogleEvents ?? scrapeGoogleEvents;

  const systemPrompt = buildAssistantSystemPrompt(userContext);
  const trimmedSummary = connectionOptions.summary?.trim();
  const basePrefix: BaseMessage[] = [new SystemMessage(systemPrompt)];
  if (trimmedSummary) {
    basePrefix.push(
      new SystemMessage(`Summary of earlier conversation:\n${trimmedSummary}`)
    );
  }
  const historyMessages = toHistoryMessages(history);

  // Live token streaming for the user-visible reply — only when a caller actually
  // wants introspection, so production stays on the non-streaming path.
  const uiAttached = onStep !== NOOP_STEP;
  const streamToken: ((delta: string) => void) | undefined = uiAttached
    ? (delta) => onStep({ type: "token", delta })
    : undefined;

  // Connections carried forward from earlier turns (deduped by userId).
  const remembered: ConnectionContext[] = [];
  for (const c of connectionOptions.rememberedConnections ?? []) {
    if (c && typeof c.userId === "string" && !remembered.some((r) => r.userId === c.userId)) {
      remembered.push(c);
    }
  }

  // Tap UX short-circuit: the user tapped a specific place card; the client
  // wants a focused reply about THAT place. Skip the tool-call pass entirely
  // and produce a single prose completion grounded in the pre-fetched detail.
  if (tappedPlace) {
    onStep({ type: "agent", agent: "researcher", message: `Loaded tapped place: ${tappedPlace.name}` });
    onStep({ type: "agent", agent: "executor", message: "Composing reply about the tapped place" });
    const tapSystem =
      `The user just tapped a place card in the app. Detail data already fetched:\n` +
      JSON.stringify({
        placeId: tappedPlace.placeId,
        name: tappedPlace.name,
        address: tappedPlace.address,
        rating: tappedPlace.rating,
        types: tappedPlace.types,
        website: tappedPlace.website,
      }) +
      `\nWrite a short, warm reply (2-3 sentences) about THIS place by name. Do not list other places. Do not call any tool. Do not reveal the placeId.`;

    const tapMessages: BaseMessage[] = [
      ...basePrefix,
      new SystemMessage(tapSystem),
      ...historyMessages,
      new HumanMessage(userMessage),
    ];

    const reply = await completeReply(makeReplyModel(), tapMessages, streamToken);
    onStep({ type: "card", card: { type: "place_detail", data: tappedPlace } });
    return {
      reply,
      cards: [{ type: "place_detail", data: tappedPlace }],
      rememberedConnections: remembered,
    };
  }

  // Classify intent + extract any named connection in a single structured pass.
  onStep({ type: "agent", agent: "planner", message: "Classifying intent (tool + connection)…" });
  let { toolCalls: selectedToolNames, connection } = await classifyTurn(
    makeRoutingModel(),
    userMessage,
    history
  );
  onStep({
    type: "agent",
    agent: "planner",
    message: `Intent → tools=${selectedToolNames.join(", ") || "none"}${connection.mentioned ? `, connection=${connection.name ?? connection.userId ?? "mentioned"}` : ""}`,
  });

  // Resolve a newly named connection against the user's accepted connections.
  const connNotes: string[] = [];
  if (connection.mentioned && connectionOptions.resolveConnections) {
    onStep({ type: "agent", agent: "researcher", message: `Resolving connection "${connection.name ?? connection.userId ?? ""}" against accepted connections…` });
    const matches = await connectionOptions.resolveConnections({
      name: connection.name,
      userId: connection.userId,
    });
    if (matches.length > 1) {
      onStep({ type: "agent", agent: "researcher", message: `Ambiguous — ${matches.length} connections matched; asking user to choose` });
      // Ambiguous — offer a chooser card and ask which one. Don't remember,
      // don't run a place/event search this turn.
      const names = matches.map((m) => m.name).join(", ");
      const chooserMessages: BaseMessage[] = [
        ...basePrefix,
        new SystemMessage(
          `The user referred to a connection, but several accepted connections match: ${names}. ` +
            `Briefly ask which one they mean. Do not assume, and do not list any places or events yet.`
        ),
        ...historyMessages,
        new HumanMessage(userMessage),
      ];
      onStep({ type: "agent", agent: "executor", message: "Composing clarifying question" });
      const reply = await completeReply(makeReplyModel(), chooserMessages, streamToken);
      const chooserCard: AssistantCard = {
        type: "connections",
        data: matches.map((m) => ({ userId: m.userId, name: m.name, interests: m.interests })),
      };
      onStep({ type: "card", card: chooserCard });
      return {
        reply,
        cards: [chooserCard],
        rememberedConnections: remembered,
      };
    }
    const [match] = matches;
    if (match) {
      if (!remembered.some((r) => r.userId === match.userId)) remembered.push(match);
      onStep({ type: "agent", agent: "researcher", message: `Resolved connection: ${match.name}${match.coords ? " (will plan around midpoint)" : ""}` });
    } else {
      onStep({ type: "agent", agent: "researcher", message: "No accepted connection matched" });
      connNotes.push(
        `Note: no accepted connection matched "${connection.name ?? connection.userId}". ` +
          `Tell the user you couldn't find that connection, then keep helping.`
      );
    }
  }

  const suggestionSeed = connectionOptions.suggestionSeed;

  // The connection we plan around this turn is the most recently remembered one.
  const activeConnection = remembered.length > 0 ? remembered[remembered.length - 1] : null;

  // "Plan it" with an exact venue: the suggestion named a real spot (free text,
  // not a placeId). Resolve it to a concrete Foursquare place near the
  // user↔connection midpoint and open the conversation on THAT exact place
  // (deterministic place_detail) instead of a fuzzy search. Falls back to a
  // place search only if the named spot can't be resolved.
  if (suggestionSeed?.place) {
    const center = midpoint(userContext.coords, activeConnection?.coords ?? null);
    let resolved: Place | null = null;
    if (center) {
      onStep({ type: "agent", agent: "researcher", message: `Resolving exact place "${suggestionSeed.place}"…` });
      const matches = await searchPlacesFn(
        foursquareApiKey,
        center.lat,
        center.lng,
        suggestionSeed.place
      );
      const wanted = suggestionSeed.place.trim().toLowerCase();
      // Prefer an exact (case-insensitive) name match; else the top-ranked hit.
      const top = matches.find((p) => p.name.trim().toLowerCase() === wanted) ?? matches[0] ?? null;
      // Enrich to full detail (website/photos) like a card tap would.
      if (top) resolved = (await getPlaceDetailsFn(foursquareApiKey, top.placeId)) ?? top;
    }

    if (resolved) {
      onStep({ type: "agent", agent: "researcher", message: `Resolved to ${resolved.name}` });
      onStep({ type: "agent", agent: "executor", message: "Opening the plan around the exact spot" });
      const planBits: string[] = [];
      if (suggestionSeed.title) planBits.push(`"${suggestionSeed.title}"`);
      if (suggestionSeed.time) planBits.push(`around ${suggestionSeed.time}`);
      const withWhom = activeConnection ? ` with ${activeConnection.name}` : "";
      const seedSystem =
        `The user tapped "Plan it" on a meet-up suggestion${withWhom}` +
        `${planBits.length ? ` (${planBits.join(", ")})` : ""}. ` +
        `The suggested spot resolved to this exact place (already fetched — do NOT call any tool):\n` +
        JSON.stringify({
          name: resolved.name,
          address: resolved.address,
          types: resolved.types,
          rating: resolved.rating,
          website: resolved.website,
        }) +
        `\nWrite a warm 2-3 sentence reply that opens the plan: acknowledge the meet-up${withWhom}, ` +
        `confirm ${resolved.name} as the spot${suggestionSeed.time ? ` ${suggestionSeed.time}` : ""}, ` +
        `and invite them to refine it (time, or pick a different place). ` +
        `Do not list other places and do not reveal any IDs.`;
      const seedMessages: BaseMessage[] = [
        ...basePrefix,
        new SystemMessage(seedSystem),
        ...historyMessages,
        new HumanMessage(userMessage),
      ];
      const reply = await completeReply(makeReplyModel(), seedMessages, streamToken);
      onStep({ type: "card", card: { type: "place_detail", data: resolved } });
      onStep({ type: "agent", agent: "critic", message: `Grounded in exact place: ${resolved.name}` });
      return {
        reply,
        cards: [{ type: "place_detail", data: resolved }],
        rememberedConnections: remembered,
      };
    }

    onStep({ type: "agent", agent: "researcher", message: `Couldn't resolve "${suggestionSeed.place}"; falling back to a place search` });
    if (!selectedToolNames.includes("search_places")) {
      selectedToolNames = [...selectedToolNames, "search_places"];
    }
  } else if (selectedToolNames.length === 0 && suggestionSeed?.title) {
    selectedToolNames = ["search_places"];
  }

  // Place searches center on the midpoint between the user and the connection.
  let effectiveCoords = userContext.coords;
  if (
    activeConnection &&
    selectedToolNames.includes("search_places")
  ) {
    effectiveCoords = midpoint(userContext.coords, activeConnection.coords);
  }
  const toolContext: AssistantUserContext = { ...userContext, coords: effectiveCoords };

  if (activeConnection) {
    const interestText = activeConnection.interests.length
      ? ` Their interests include: ${activeConnection.interests.join(", ")}.`
      : "";
    connNotes.push(
      `Planning context: the user is including their connection ${activeConnection.name} in plans.${interestText} ` +
        `Refer to ${activeConnection.name} by name and factor their interests into suggestions.`
    );
    if (selectedToolNames.includes("search_places") && effectiveCoords) {
      connNotes.push(
        `Place searches this turn are centered on the midpoint between the user and ${activeConnection.name}.`
      );
    }
    if (!selectedToolNames.includes("search_places")) {
      connNotes.push(
        `The user isn't asking for places or events right now — simply confirm you've noted ${activeConnection.name} for future planning.`
      );
    }
  }

  // Ground the opening turn in the tapped suggestion (independent of whether a
  // connection resolved, though one normally will).
  if (suggestionSeed && (suggestionSeed.title || suggestionSeed.place || suggestionSeed.time)) {
    const parts: string[] = [];
    if (suggestionSeed.title) parts.push(`titled "${suggestionSeed.title}"`);
    if (suggestionSeed.place) parts.push(`at ${suggestionSeed.place}`);
    if (suggestionSeed.time) parts.push(`around ${suggestionSeed.time}`);
    connNotes.push(
      `The user tapped "Plan it" on a meet-up suggestion ${parts.join(" ")}. ` +
        `Open the conversation grounded in this idea${activeConnection ? ` with ${activeConnection.name}` : ""} — ` +
        `acknowledge the plan warmly before anything else. ` +
        (suggestionSeed.place
          ? `Call search_places to find "${suggestionSeed.place}" or similar spots near them, and reference the suggested plan naturally.`
          : `Help them turn it into a concrete plan.`)
    );
  }

  const baseSystem: BaseMessage[] = [...basePrefix];
  if (connNotes.length > 0) {
    baseSystem.push(new SystemMessage(connNotes.join("\n")));
  }

  const pass1Messages: BaseMessage[] = [
    ...baseSystem,
    ...historyMessages,
    new HumanMessage(userMessage),
  ];

  // Offer only the tools selected by the classifier. If none are relevant,
  // answer directly without an extra tool-capable request.
  if (selectedToolNames.length === 0) {
    onStep({ type: "agent", agent: "executor", message: "No live data needed — replying directly" });
    const reply = await completeReply(makeReplyModel(), pass1Messages, streamToken);
    return { reply, cards: [], rememberedConnections: remembered };
  }

  onStep({
    type: "agent",
    agent: "researcher",
    message: `Calling tools: ${selectedToolNames.join(", ")}`,
  });

  const toolsByName = createAssistantTools(
    toolContext,
    foursquareApiKey,
    connectionOptions.findNearbyPeople,
    {
      searchNearbyPlaces: searchPlacesFn,
      getPlaceDetails: getPlaceDetailsFn,
      scrapeGoogleEvents: scrapeEventsFn,
    }
  );
  const selectedTools = selectedToolNames.map((name) => toolsByName[name]);
  const toolCaller = makeToolCallingModel();
  const invokableWithTools = toolCaller.bindTools
    ? toolCaller.bindTools(selectedTools, { tool_choice: "auto" })
    : toolCaller;

  let pass1Msg: AssistantModelMessage;
  try {
    pass1Msg = await invokableWithTools.invoke(pass1Messages);
  } catch (err) {
    void err;
    const reply = await completeReply(makeReplyModel(), pass1Messages, streamToken);
    return { reply, cards: [], rememberedConnections: remembered };
  }

  const modelToolCalls = pass1Msg.tool_calls ?? [];

  if (modelToolCalls.length === 0) {
    return {
      reply: extractMessageText(pass1Msg.content),
      cards: [],
      rememberedConnections: remembered,
    };
  }

  const fanOut = await Promise.all(
    modelToolCalls.map((tc) => runToolCall(tc, toolsByName))
  );

  const cards: AssistantCard[] = fanOut
    .map((r) => r.card)
    .filter((c): c is AssistantCard => c !== null);

  for (const card of cards) onStep({ type: "card", card });
  const resultCount = cards.reduce((n, c) => n + (Array.isArray((c as { data?: unknown }).data) ? (c as { data: unknown[] }).data.length : 1), 0);
  onStep({ type: "agent", agent: "researcher", message: `Tool returned ${resultCount} result(s)` });
  onStep({ type: "agent", agent: "executor", message: "Composing grounded reply from tool results" });

  const pass1AiMessage =
    pass1Msg instanceof BaseMessage
      ? pass1Msg
      : new AIMessage({
          content: extractMessageText(pass1Msg.content),
          tool_calls: modelToolCalls.map((tc) => ({
            id: tc.id ?? "",
            name: tc.name,
            args: tc.args,
            type: "tool_call" as const,
          })),
        });

  const pass2Messages: BaseMessage[] = [
    ...pass1Messages,
    pass1AiMessage,
    ...fanOut.map((r) => r.toolMessage),
  ];

  const reply = await completeReply(makeReplyModel(), pass2Messages, streamToken);
  onStep({ type: "agent", agent: "critic", message: `Grounded in ${cards.length} live card(s); no fabricated names` });
  return { reply, cards, rememberedConnections: remembered };
}

// Two-stage assistant flow: pass 1 invokes the tool-calling model (LLM_TOOL_MODEL)
// with all tools bound and runs any returned tool calls in parallel; pass 2 invokes
// the reply model (LLM_MODEL) to produce a grounded, streamed conversational reply.
// Internal IDs and raw coordinates are stripped from connection/place/seed context.

const NON_NAME_WORDS = new Set([
  "a", "an", "the", "my", "our", "your", "their", "his", "her", "me", "us", "you", "i",
  "it", "them", "this", "that", "these", "those", "some", "any", "someone", "anyone",
  "friends", "friend", "people", "everyone", "milk", "sugar", "ice", "oat", "soy",
  "wifi", "parking", "seating", "outdoor", "views", "view", "music", "live", "grill",
  "bar", "cafe", "coffee", "tea", "cake", "food", "dinner", "lunch", "breakfast",
  "drinks", "drink", "ramen", "pizza", "sushi", "good", "great", "nice", "cheap",
  "quiet", "cozy", "fast", "free", "open", "late", "early", "tonight", "today",
  "tomorrow", "weekend", "evening", "morning", "afternoon", "night", "now", "here",
  "there", "nearby", "near", "around", "grab", "find", "eat", "go", "get", "meet",
  "check", "see", "do", "have", "try", "visit", "for", "at", "in", "on", "to", "or",
  "more", "less", "something", "anything", "places", "place", "events", "event",
  "concerts", "concert", "festivals", "festival", "show", "shows", "kids", "family",
  "pets", "dogs", "dog",
]);

function extractMentionedConnectionName(userMessage: string): string | null {
  const re = /\b(?:with|and)\s+([A-Za-z][A-Za-z'’-]*)(?:\s+([A-Za-z][A-Za-z'’-]*))?/giu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(userMessage)) !== null) {
    const first = match[1]?.trim();
    if (!first) continue;
    const firstLower = first.toLowerCase();
    if (first.length < 2 || NON_NAME_WORDS.has(firstLower)) continue;

    // Require an uppercase second token to avoid capturing trailing nouns/time words
    // such as "with Alex tonight" or "with Alex nearby".
    const second = match[2]?.trim();
    if (
      second &&
      /^[A-Z]/.test(second) &&
      !NON_NAME_WORDS.has(second.toLowerCase())
    ) {
      return `${first} ${second}`;
    }
    return first;
  }
  return null;
}

function sanitizePlaceForLLM(place: Place) {
  return {
    name: place.name,
    address: place.address,
    ...(typeof place.rating === "number" ? { rating: place.rating } : {}),
    types: place.types,
    ...(place.website ? { website: place.website } : {}),
  };
}

export async function chatWithAssistant(
  history: Array<{ role: "user" | "assistant"; content: string }>,
  userMessage: string,
  userContext: AssistantUserContext,
  foursquareApiKey: string,
  tappedPlace: Place | null = null,
  connectionOptions: AssistantConnectionOptions = {},
  onStep: AssistantStepEmit = NOOP_STEP,
  deps: AssistantDeps = {}
): Promise<{
  reply: string;
  cards: AssistantCard[];
  rememberedConnections: ConnectionContext[];
}> {
  const checkConfigured = deps.isLLMConfigured ?? isLLMConfigured;
  if (!checkConfigured()) {
    throw new Error(
      "Inference provider not configured. Set LLM_API_KEY, LLM_BASE_URL, and LLM_MODEL."
    );
  }

  const makeReplyModel = deps.createReplyModel ?? createReplyModel;
  const makeToolCallingModel = deps.createToolCallingModel ?? createToolCallingModel;
  const searchPlacesFn = deps.searchNearbyPlaces ?? searchNearbyPlaces;
  const getPlaceDetailsFn = deps.getPlaceDetails ?? getPlaceDetails;
  const scrapeEventsFn = deps.scrapeGoogleEvents ?? scrapeGoogleEvents;
  const remembered: ConnectionContext[] = [];
  for (const connection of connectionOptions.rememberedConnections ?? []) {
    if (connection && typeof connection.userId === "string" &&
        !remembered.some((item) => item.userId === connection.userId)) {
      remembered.push(connection);
    }
  }

  const cards: AssistantCard[] = [];
  if (tappedPlace) cards.push({ type: "place_detail", data: tappedPlace });

  const streamToken = onStep === NOOP_STEP ? undefined : (delta: string) =>
    onStep({ type: "token", delta });

  const suggestionSeed = connectionOptions.suggestionSeed;
  const sanitizedSeed =
    suggestionSeed && (suggestionSeed.title || suggestionSeed.place || suggestionSeed.time)
      ? {
          ...(suggestionSeed.title ? { title: suggestionSeed.title } : {}),
          ...(suggestionSeed.place ? { place: suggestionSeed.place } : {}),
          ...(suggestionSeed.time ? { time: suggestionSeed.time } : {}),
        }
      : null;

  onStep({
    type: "agent",
    agent: "planner",
    message: tappedPlace ? "Analyzing tapped-place context" : "Analyzing your request",
  });

  if (tappedPlace) {
    onStep({
      type: "agent",
      agent: "researcher",
      message: `Using grounded place context: ${tappedPlace.name}`,
    });
    onStep({
      type: "agent",
      agent: "critic",
      message: "Checking the reply against the tapped place",
    });
    onStep({
      type: "agent",
      agent: "executor",
      message: "Composing the final reply",
    });
    const messages: BaseMessage[] = [
      new SystemMessage(buildAssistantSystemPrompt(userContext)),
      ...(connectionOptions.summary?.trim()
        ? [new SystemMessage(`Summary of earlier conversation:\n${connectionOptions.summary.trim()}`)]
        : []),
      ...toHistoryMessages(history),
      new SystemMessage(
        `The user tapped a place card. Grounded place context:\n${JSON.stringify(sanitizePlaceForLLM(tappedPlace))}`
      ),
      ...(sanitizedSeed
        ? [new SystemMessage(`Suggestion seed:\n${JSON.stringify(sanitizedSeed)}`)]
        : []),
      new HumanMessage(userMessage),
    ];
    const reply = await completeReply(makeReplyModel(), messages, streamToken);
    for (const card of cards) onStep({ type: "card", card });
    return { reply, cards, rememberedConnections: remembered };
  }

  let activeConnection = remembered.at(-1) ?? null;
  if (connectionOptions.resolveConnections) {
    const name = extractMentionedConnectionName(userMessage);
    const alreadyActive =
      name !== null &&
      activeConnection !== null &&
      activeConnection.name.toLowerCase().split(/\s+/).includes(name.toLowerCase());
    if (name && !alreadyActive) {
      onStep({
        type: "agent",
        agent: "researcher",
        message: `Resolving the mentioned connection: ${name}`,
      });
      const matches = await connectionOptions.resolveConnections({ name });
      if (matches.length > 1) {
        const chooserCard: AssistantCard = {
          type: "connections",
          data: matches.map((match) => ({
            userId: match.userId,
            name: match.name,
            interests: match.interests,
          })),
        };
        cards.push(chooserCard);
        const messages: BaseMessage[] = [
          new SystemMessage(
            `Several accepted connections match "${name}". Briefly ask the user which one they mean; do not assume or call tools.`
          ),
          new HumanMessage(userMessage),
        ];
        const reply = await completeReply(makeReplyModel(), messages, streamToken);
        for (const card of cards) onStep({ type: "card", card });
        return { reply, cards, rememberedConnections: remembered };
      }
      if (matches.length === 1) {
        const match = matches[0];
        if (match) {
          if (!remembered.some((item) => item.userId === match.userId)) {
            remembered.push(match);
          }
          activeConnection = match;
        }
      }
    }
  }

  const center = midpoint(userContext.coords, activeConnection?.coords ?? null);
  const sanitizedConnection = activeConnection
    ? { name: activeConnection.name, interests: activeConnection.interests }
    : null;
  const toolContext: AssistantUserContext = {
    ...userContext,
    coords: center,
  };
  const toolsByName = createAssistantTools(
    toolContext,
    foursquareApiKey,
    connectionOptions.findNearbyPeople,
    {
      searchNearbyPlaces: searchPlacesFn,
      getPlaceDetails: getPlaceDetailsFn,
      scrapeGoogleEvents: scrapeEventsFn,
    }
  );
  const allTools = Object.values(toolsByName);
  const toolMessages: BaseMessage[] = [
    new SystemMessage(buildAssistantSystemPrompt(userContext)),
    ...(connectionOptions.summary?.trim()
      ? [new SystemMessage(`Summary of earlier conversation:\n${connectionOptions.summary.trim()}`)]
      : []),
    ...toHistoryMessages(history),
    ...(sanitizedConnection
      ? [new SystemMessage(`Active connection context:\n${JSON.stringify(sanitizedConnection)}`)]
      : []),
    ...(sanitizedSeed
      ? [new SystemMessage(`Suggestion seed:\n${JSON.stringify(sanitizedSeed)}`)]
      : []),
    new HumanMessage(userMessage),
  ];

  const toolCaller = makeToolCallingModel();
  const invokableWithTools = toolCaller.bindTools
    ? toolCaller.bindTools(allTools, { tool_choice: "auto" })
    : toolCaller;

  let pass1Msg: AssistantModelMessage;
  try {
    onStep({
      type: "agent",
      agent: "researcher",
      message: "Checking available live information",
    });
    pass1Msg = await invokableWithTools.invoke(toolMessages);
  } catch (err) {
    console.warn(
      "[chatWithAssistant] Tool-calling pass failed, falling back to reply model:",
      err instanceof Error ? err.message : err
    );
    onStep({
      type: "agent",
      agent: "executor",
      message: "Composing a fallback reply",
    });
    const reply = await completeReply(makeReplyModel(), toolMessages, streamToken);
    return { reply, cards: [], rememberedConnections: remembered };
  }

  const modelToolCalls = pass1Msg.tool_calls ?? [];
  if (modelToolCalls.length === 0) {
    const directReply = extractMessageText(pass1Msg.content).trim();
    if (!directReply) {
      onStep({
        type: "agent",
        agent: "executor",
        message: "Composing the final reply",
      });
      const reply = await completeReply(makeReplyModel(), toolMessages, streamToken);
      return { reply, cards: [], rememberedConnections: remembered };
    }
    onStep({
      type: "agent",
      agent: "executor",
      message: "Preparing the direct reply",
    });
    if (streamToken) {
      streamToken(directReply);
    }
    return {
      reply: directReply,
      cards: [],
      rememberedConnections: remembered,
    };
  }

  const fanOut = await Promise.all(
    modelToolCalls.map((toolCall) => runToolCall(toolCall, toolsByName))
  );
  const toolCards = fanOut
    .map((result) => result.card)
    .filter((card): card is AssistantCard => card !== null);
  cards.push(...toolCards);

  const pass1AiMessage =
    pass1Msg instanceof BaseMessage
      ? pass1Msg
      : new AIMessage({
          content: extractMessageText(pass1Msg.content),
          tool_calls: modelToolCalls.map((toolCall) => ({
            id: toolCall.id ?? "",
            name: toolCall.name,
            args: toolCall.args,
            type: "tool_call" as const,
          })),
        });
  const pass2Messages: BaseMessage[] = [
    ...toolMessages,
    pass1AiMessage,
    ...fanOut.map((result) => result.toolMessage),
  ];
  onStep({
    type: "agent",
    agent: "executor",
    message: "Composing the grounded final reply",
  });
  const reply = await completeReply(makeReplyModel(), pass2Messages, streamToken);
  for (const card of cards) onStep({ type: "card", card });
  return { reply, cards, rememberedConnections: remembered };
}

/**
 * Compacts older assistant conversation turns (plus an optional prior summary)
 * into a concise factual summary so the client can trim its local history window.
 */
export async function compactAssistantHistory(
  history: Array<{ role: "user" | "assistant"; content: string }>,
  previousSummary?: string | null,
  deps: AssistantDeps = {}
): Promise<string> {
  const checkConfigured = deps.isLLMConfigured ?? isLLMConfigured;
  if (!checkConfigured()) {
    throw new Error(
      "Inference provider not configured. Set LLM_API_KEY, LLM_BASE_URL, and LLM_MODEL."
    );
  }

  const trimmedPrev = previousSummary?.trim() ?? "";
  if (history.length === 0) return trimmedPrev;

  const makeCompactionModel = deps.createCompactionModel ?? createCompactionModel;
  const transcript = history
    .map((h) => `${h.role === "user" ? "User" : "Assistant"}: ${h.content}`)
    .join("\n\n");

  const system =
    `You compact a local-guide assistant conversation into a concise memory summary.\n` +
    `Preserve:\n` +
    `- User goals, preferences, constraints (vibe, budget, cuisine, dates/times, area).\n` +
    `- Companions/connections discussed and any plans or decisions made.\n` +
    `- Exact names and any placeIds of places or events already shown or chosen.\n` +
    `Rules:\n` +
    `- Never invent facts not present in the transcript or prior summary.\n` +
    `- Write plain, compact bullet points or short sentences (max ~200 words).\n` +
    `- Output only the summary text, with no preamble.`;

  const userParts: string[] = [];
  if (trimmedPrev) {
    userParts.push(`Existing summary:\n${trimmedPrev}`);
  }
  userParts.push(`Conversation turns to merge:\n${transcript}`);

  const result = await makeCompactionModel().invoke([
    new SystemMessage(system),
    new HumanMessage(userParts.join("\n\n")),
  ]);

  const summary = extractMessageText(result.content).trim();
  if (!summary) {
    throw new Error("Compaction model returned an empty summary");
  }
  return summary;
}

export { isLLMConfigured };

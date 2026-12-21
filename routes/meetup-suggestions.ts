import type { FastifyInstance } from "fastify";
import pg from "pg";
import { pool } from "../lib/db.js";
import { verifyAccessToken, AuthError } from "../shared/auth.js";
import { redisGet, redisSet } from "../lib/redis.js";
import { cellToLatLngSafe } from "../shared/h3.js";
import { defaultInferenceManager, type LLMCompletionParams } from "../lib/inferenceManager.js";

const SUGGESTIONS_CACHE_TTL_SECONDS = 1800;

type ConnectionContext = {
  userId: string;
  firstName: string;
  lastName: string;
  bio: string | null;
  interests: string[];
  h3Cell: string | null;
  suggestionType: "detailed" | "one_liner";
  signals: {
    sharedInterests: string[];
    hasRichProfile: boolean;
    nearby: boolean;
    score: number;
  };
};

const DETAILED_LIMIT = 2;
const ONELINER_LIMIT = 3;

type SuggestionsContext = {
  userId: string;
  firstName: string;
  bio: string | null;
  interests: string[];
  language: string;
  languageLabel: string;
  lat: number;
  lng: number;
  h3Cell: string;
  timeOfDay: "morning" | "afternoon" | "evening" | "night";
  dayOfWeek: string;
  date: string;
  connections: ConnectionContext[];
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

function bucketTimeOfDay(d: Date): SuggestionsContext["timeOfDay"] {
  const h = d.getHours();
  if (h >= 6 && h <= 11) return "morning";
  if (h >= 12 && h <= 17) return "afternoon";
  if (h >= 18 && h <= 21) return "evening";
  return "night";
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export type MeetupSuggestionsRouteDeps = {
  pool: pg.Pool;
  verifyAccessToken: typeof verifyAccessToken;
  AuthError: typeof AuthError;
  redisGet: typeof redisGet;
  redisSet: typeof redisSet;
  fetchImpl: typeof fetch;
  completeImpl: (params: LLMCompletionParams) => Promise<string>;
};

export function createMeetupSuggestionsRoutes(
  overrides: Partial<MeetupSuggestionsRouteDeps> = {}
) {
  const deps: MeetupSuggestionsRouteDeps = {
    pool,
    verifyAccessToken,
    AuthError,
    redisGet,
    redisSet,
    fetchImpl: fetch,
    completeImpl: (params) => defaultInferenceManager.complete(params),
    ...overrides,
  };

  return async function meetupSuggestionsRoutes(app: FastifyInstance) {
    const { pool, verifyAccessToken, AuthError, redisGet, redisSet, completeImpl } = deps;

    type ContextBuildResult =
      | { ok: true; context: SuggestionsContext }
      | { ok: false; status: 400 | 500; error: string; userNotFound?: boolean };

    async function buildSuggestionsContext(
      userId: string,
      includeLastName: boolean
    ): Promise<ContextBuildResult> {
      const meResult = await pool.query(
        "SELECT first_name, bio, interests, h3_cell, language_preference FROM users WHERE id = $1",
        [userId]
      );
      const me = meResult.rows[0];
      if (!me) {
        return { ok: false, status: 500, error: "user_not_found", userNotFound: true };
      }

      const h3Cell = (me.h3_cell as string | null) ?? null;
      if (!h3Cell) {
        return { ok: false, status: 400, error: "location_required" };
      }
      const coords = cellToLatLngSafe(h3Cell);
      if (!coords) {
        return { ok: false, status: 400, error: "location_invalid" };
      }

      const connResult = await pool.query(
        "SELECT requester_id, addressee_id, status FROM connections WHERE (requester_id = $1 OR addressee_id = $1) AND status = 'accepted'",
        [userId]
      );
      const partnerIds: string[] = [];
      for (const row of connResult.rows) {
        const partner =
          row.requester_id === userId ? row.addressee_id : row.requester_id;
        if (typeof partner === "string" && partner.length > 0) {
          partnerIds.push(partner);
        }
      }

      let connections: ConnectionContext[] = [];
      if (partnerIds.length > 0) {
        const partnerSelect = includeLastName
          ? "SELECT id, first_name, last_name, bio, interests, h3_cell FROM users WHERE id = ANY($1)"
          : "SELECT id, first_name, bio, interests, h3_cell FROM users WHERE id = ANY($1)";
        const partnerResult = await pool.query(partnerSelect, [partnerIds]);
        const myInterestSet = new Set((me.interests as string[] | null) ?? []);
        const scored = partnerResult.rows.map((p) => {
          const cInterests = (p.interests as string[] | null) ?? [];
          const cBio = (p.bio as string | null) ?? null;
          const cH3 = (p.h3_cell as string | null) ?? null;
          const sharedInterests = cInterests.filter((i) => myInterestSet.has(i));
          const hasRichProfile =
            (cBio?.trim().length ?? 0) > 0 && cInterests.length >= 2;
          const nearby = cH3 !== null && cH3 === h3Cell;
          const score =
            sharedInterests.length * 3 +
            (hasRichProfile ? 2 : 0) +
            (nearby ? 1 : 0);
          return {
            base: {
              userId: p.id as string,
              firstName: p.first_name as string,
              lastName: includeLastName ? ((p.last_name as string | null) ?? "") : "",
              bio: cBio,
              interests: cInterests,
              h3Cell: cH3,
            },
            sharedInterests,
            hasRichProfile,
            nearby,
            score,
          };
        });
        scored.sort((a, b) => b.score - a.score);
        connections = scored
          .slice(0, DETAILED_LIMIT + ONELINER_LIMIT)
          .map((entry, idx) => ({
            ...entry.base,
            suggestionType: idx < DETAILED_LIMIT ? "detailed" : "one_liner",
            signals: {
              sharedInterests: entry.sharedInterests,
              hasRichProfile: entry.hasRichProfile,
              nearby: entry.nearby,
              score: entry.score,
            },
          }));
      }

      const now = new Date();
      const languageCode = (me.language_preference as string | null) ?? "en";
      const languageLabel = LANGUAGE_LABELS[languageCode] ?? "English";
      return {
        ok: true,
        context: {
          userId,
          firstName: me.first_name as string,
          bio: (me.bio as string | null) ?? null,
          interests: (me.interests as string[] | null) ?? [],
          language: languageCode,
          languageLabel,
          lat: coords.lat,
          lng: coords.lng,
          h3Cell,
          timeOfDay: bucketTimeOfDay(now),
          dayOfWeek: DAYS[now.getDay()] ?? "Unknown",
          date: `${DAYS[now.getDay()] ?? "Unknown"}, ${MONTHS[now.getMonth()] ?? ""} ${now.getDate()}`,
          connections,
        },
      };
    }

    // ─── Internal: Deterministic suggestion context ────────────────────────

    app.get("/ai/meetup/suggestions/context", async (req, reply) => {
      const log = req.log;
      try {
        let userId: string;
        try {
          const user = verifyAccessToken(req.headers.authorization);
          userId = user.sub;
        } catch (err) {
          if (err instanceof AuthError) {
            return reply
              .status(err.status)
              .send({ success: false, error: req.t("common.errors.auth_required") });
          }
          throw err;
        }

        const built = await buildSuggestionsContext(userId, true);
        if (!built.ok) {
          if (built.userNotFound) {
            log.error(
              { event: "meetup_suggestions_me_fetch_failure", userId },
              "Failed to fetch user"
            );
            return reply
              .status(500)
              .send({ success: false, error: req.t("common.errors.unable_to_process") });
          }
          return reply.status(built.status).send({ success: false, error: built.error });
        }

        return reply.status(200).send({ success: true, context: built.context });
      } catch (err) {
        log.error(
          { event: "meetup_suggestions_context_error", err },
          "Unexpected error in /ai/meetup/suggestions/context"
        );
        return reply
          .status(500)
          .send({ success: false, error: req.t("common.errors.unable_to_process") });
      }
    });

    // ─── Client-facing: deterministic context + direct inference ────────────

    app.get("/ai/meetup/suggestions", async (req, reply) => {
      const log = req.log;
      try {
        let userId: string;
        try {
          const user = verifyAccessToken(req.headers.authorization);
          userId = user.sub;
        } catch (err) {
          if (err instanceof AuthError) {
            return reply
              .status(err.status)
              .send({ success: false, error: req.t("common.errors.auth_required") });
          }
          throw err;
        }

        const built = await buildSuggestionsContext(userId, false);
        if (!built.ok) {
          if (built.userNotFound) {
            log.error(
              { event: "meetup_suggestions_user_fetch_failure", userId },
              "Failed to fetch user"
            );
            return reply
              .status(500)
              .send({ success: false, error: req.t("common.errors.unable_to_process") });
          }
          return reply.status(built.status).send({ success: false, error: built.error });
        }

        const cacheKey = `meetup:suggestions:${userId}`;
        const cached = await redisGet(cacheKey);
        if (cached) {
          try {
            const parsed = JSON.parse(cached);
            return reply
              .status(200)
              .send({ success: true, cached: true, suggestions: parsed });
          } catch {
            // fall through
          }
        }

        const ctx = built.context;
        if (ctx.connections.length === 0) {
          return reply.status(200).send({
            success: true,
            cached: false,
            suggestions: [],
            supervisor: {
              approved: true,
              attempts: 1,
              lastFeedback: "no_connections",
            },
          });
        }

        const llmConnections = ctx.connections.map((p) => ({
          connectionId: p.userId,
          firstName: p.firstName,
          bio: p.bio,
          interests: p.interests,
          suggestionType: p.suggestionType,
          sharedInterests: p.signals.sharedInterests,
          nearby: p.signals.nearby,
        }));

        let raw: string;
        try {
          raw = await completeImpl({
            systemPrompt:
              `Create personalized meetup suggestions in ${ctx.languageLabel} using only supplied connections. ` +
              `Return JSON {"suggestions":[...]}. detailed items require type, connectionId, connectionName, title, place, time, text; ` +
              `one_liner items require type, connectionId, connectionName, text. Respect each connection's suggestionType.`,
            userPrompt: JSON.stringify({
              user: {
                firstName: ctx.firstName,
                bio: ctx.bio,
                interests: ctx.interests,
                timeOfDay: ctx.timeOfDay,
                dayOfWeek: ctx.dayOfWeek,
                date: ctx.date,
              },
              connections: llmConnections,
            }),
            maxTokens: 1400,
            temperature: 0.3,
            jsonMode: true,
          });
        } catch (err) {
          log.error(
            { event: "meetup_suggestions_llm_failure", userId, err },
            "Meet-up suggestions inference failed"
          );
          return reply.status(503).send({ success: false, error: "suggestions_unavailable" });
        }

        let aiBody: unknown;
        try {
          aiBody = JSON.parse(raw);
        } catch {
          return reply.status(503).send({ success: false, error: "suggestions_unavailable" });
        }
        const result = groundSuggestions(aiBody, ctx.connections);
        if (!result) {
          log.warn(
            { event: "meetup_suggestions_ungrounded", userId },
            "Meet-up suggestions output did not match supplied connections"
          );
          return reply.status(503).send({ success: false, error: "suggestions_unavailable" });
        }

        await redisSet(
          cacheKey,
          JSON.stringify(result.suggestions),
          SUGGESTIONS_CACHE_TTL_SECONDS
        );

        log.info(
          {
            event: "meetup_suggestions_generated",
            userId,
            count: result.suggestions.length,
          },
          "Meet-up suggestions generated"
        );

        return reply.status(200).send({
          success: true,
          cached: false,
          suggestions: result.suggestions,
          supervisor: {
            approved: true,
            attempts: 1,
            lastFeedback: "",
          },
        });
      } catch (err) {
        log.error(
          { event: "meetup_suggestions_error", err },
          "Unexpected error in /ai/meetup/suggestions"
        );
        return reply
          .status(500)
          .send({ success: false, error: req.t("common.errors.unable_to_process") });
      }
    });
  };
}

type DetailedSuggestion = {
  type: "detailed";
  connectionId: string;
  connectionName: string;
  title: string;
  place: string;
  time: string;
  text: string;
};

type OneLinerSuggestion = {
  type: "one_liner";
  connectionId: string;
  connectionName: string;
  text: string;
};

type SuggestionItem = DetailedSuggestion | OneLinerSuggestion;

type ExtractedResult = {
  suggestions: SuggestionItem[];
  attempts: number;
  approved: boolean;
  lastFeedback: string;
};

function groundSuggestions(
  body: unknown,
  connections: ConnectionContext[]
): ExtractedResult | null {
  const extracted = extractSuggestions(body);
  if (!extracted) return null;

  const byId = new Map<string, ConnectionContext>();
  for (const conn of connections) byId.set(conn.userId, conn);

  const suggestions: SuggestionItem[] = [];
  for (const item of extracted.suggestions) {
    const matched = byId.get(item.connectionId);
    if (!matched) continue;
    suggestions.push({
      ...item,
      connectionName: matched.firstName,
    });
  }
  if (suggestions.length === 0) return null;
  return { ...extracted, suggestions };
}

function extractSuggestions(body: unknown): ExtractedResult | null {
  if (!body || typeof body !== "object") return null;
  const obj = body as Record<string, unknown>;
  const raw = obj.suggestions;
  if (!Array.isArray(raw)) return null;
  const suggestions: SuggestionItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const s = item as Record<string, unknown>;
    if (
      s.type === "detailed" &&
      typeof s.connectionId === "string" &&
      typeof s.connectionName === "string" &&
      typeof s.title === "string" &&
      typeof s.place === "string" &&
      typeof s.time === "string" &&
      typeof s.text === "string"
    ) {
      suggestions.push({
        type: "detailed",
        connectionId: s.connectionId,
        connectionName: s.connectionName,
        title: s.title,
        place: s.place,
        time: s.time,
        text: s.text,
      });
    } else if (
      s.type === "one_liner" &&
      typeof s.connectionId === "string" &&
      typeof s.connectionName === "string" &&
      typeof s.text === "string"
    ) {
      suggestions.push({
        type: "one_liner",
        connectionId: s.connectionId,
        connectionName: s.connectionName,
        text: s.text,
      });
    }
  }
  if (suggestions.length === 0) return null;
  const attempts = typeof obj.attempts === "number" ? obj.attempts : 1;
  const approved = obj.approved === true;
  const lastFeedback = typeof obj.lastFeedback === "string" ? obj.lastFeedback : "";
  return { suggestions, attempts, approved, lastFeedback };
}

export default createMeetupSuggestionsRoutes();

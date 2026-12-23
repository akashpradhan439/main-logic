import type { FastifyInstance } from "fastify";
import { z } from "zod";
import pg from "pg";
import { pool } from "../lib/db.js";
import { verifyAccessToken, AuthError } from "../shared/auth.js";
import { redisGet, redisSet } from "../lib/redis.js";
import { cellToLatLngSafe } from "../shared/h3.js";
import { config } from "../config.js";
import { searchNearbyPlaces, type Place } from "../lib/foursquareClient.js";
import { defaultInferenceManager, type LLMCompletionParams } from "../lib/inferenceManager.js";

const MEETUP_CACHE_TTL_SECONDS = 1800; // 30 minutes

const SpotsQuerySchema = z.object({
  type: z
    .enum(["coffee", "food", "outdoor", "bar", "shopping", "fitness", "any"])
    .optional()
    .default("any"),
});

type MeetupContext = {
  userId: string;
  lat: number;
  lng: number;
  h3Cell: string;
  bio: string | null;
  interests: string[];
  timeOfDay: "morning" | "afternoon" | "evening" | "night";
  dayOfWeek: string;
};

type Spot = {
  name: string;
  address: string;
  distanceMeters: number;
  mapsUrl: string;
  reason: string;
};

function bucketTimeOfDay(d: Date): MeetupContext["timeOfDay"] {
  const h = d.getHours();
  if (h >= 6 && h <= 11) return "morning";
  if (h >= 12 && h <= 17) return "afternoon";
  if (h >= 18 && h <= 21) return "evening";
  return "night";
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function haversineDistanceMeters(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number }
): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)));
}

export type MeetupRouteDeps = {
  pool: pg.Pool;
  verifyAccessToken: typeof verifyAccessToken;
  AuthError: typeof AuthError;
  redisGet: typeof redisGet;
  redisSet: typeof redisSet;
  fetchImpl: typeof fetch;
  searchNearbyPlacesImpl: typeof searchNearbyPlaces;
  completeImpl: (params: LLMCompletionParams) => Promise<string>;
};

export function createMeetupRoutes(overrides: Partial<MeetupRouteDeps> = {}) {
  const deps: MeetupRouteDeps = {
    pool,
    verifyAccessToken,
    AuthError,
    redisGet,
    redisSet,
    fetchImpl: fetch,
    searchNearbyPlacesImpl: searchNearbyPlaces,
    completeImpl: (params) => defaultInferenceManager.complete(params),
    ...overrides,
  };

  return async function meetupRoutes(app: FastifyInstance) {
    const {
      pool,
      verifyAccessToken,
      AuthError,
      redisGet,
      redisSet,
      searchNearbyPlacesImpl,
      completeImpl,
    } = deps;

    // ─── Internal: Deterministic meetup context ─────────────────────────────

    app.get("/ai/meetup/spots/context", async (req, reply) => {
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

        const result = await pool.query(
          'SELECT h3_cell, bio, interests FROM users WHERE id = $1',
          [userId]
        );
        const user = result.rows[0];

        if (!user) {
          log.error({ event: "meetup_context_user_fetch_failure", userId }, "Failed to fetch user");
          return reply
            .status(500)
            .send({ success: false, error: req.t("common.errors.unable_to_process") });
        }

        const h3Cell = (user.h3_cell as string | null) ?? null;
        if (!h3Cell) {
          return reply
            .status(400)
            .send({ success: false, error: "location_required" });
        }

        const coords = cellToLatLngSafe(h3Cell);
        if (!coords) {
          return reply
            .status(400)
            .send({ success: false, error: "location_invalid" });
        }

        const now = new Date();
        const context: MeetupContext = {
          userId,
          lat: coords.lat,
          lng: coords.lng,
          h3Cell,
          bio: (user.bio as string | null) ?? null,
          interests: (user.interests as string[] | null) ?? [],
          timeOfDay: bucketTimeOfDay(now),
          dayOfWeek: DAYS[now.getDay()] ?? "Unknown",
        };

        return reply.status(200).send({ success: true, context });
      } catch (err) {
        log.error({ event: "meetup_context_error", err }, "Unexpected error in /ai/meetup/spots/context");
        return reply
          .status(500)
          .send({ success: false, error: req.t("common.errors.unable_to_process") });
      }
    });

    // ─── Client-facing: deterministic context + direct inference ────────────

    app.get("/ai/meetup/spots", async (req, reply) => {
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

        const parsed = SpotsQuerySchema.safeParse(req.query);
        if (!parsed.success) {
          return reply
            .status(400)
            .send({ success: false, error: parsed.error.flatten().fieldErrors });
        }
        const { type } = parsed.data;

        // Single query for location check + profile context.
        const userResult = await pool.query(
          "SELECT h3_cell, bio, interests FROM users WHERE id = $1",
          [userId]
        );
        const user = userResult.rows[0];
        if (!user) {
          log.error({ event: "meetup_spots_user_fetch_failure", userId }, "Failed to fetch user");
          return reply
            .status(500)
            .send({ success: false, error: req.t("common.errors.unable_to_process") });
        }
        if (!user.h3_cell) {
          return reply
            .status(400)
            .send({ success: false, error: "location_required" });
        }
        const coords = cellToLatLngSafe(user.h3_cell as string);
        if (!coords) {
          return reply.status(400).send({ success: false, error: "location_invalid" });
        }

        // Cache check
        const h3Cell = user.h3_cell as string;
        const cacheKey = `meetup:spots:${userId}:${h3Cell}:${type}`;
        try {
          const cached = await redisGet(cacheKey);
          if (cached) {
            try {
              const parsedCache = JSON.parse(cached);
              return reply
                .status(200)
                .send({ success: true, cached: true, type, spots: parsedCache });
            } catch {
              // fall through on parse error
            }
          }
        } catch (err) {
          log.warn({ event: "meetup_spots_cache_read_failure", userId, type, err }, "Meet-up spots cache read failed");
        }

        const queryByType: Record<string, string> = {
          coffee: "coffee cafe",
          food: "restaurant",
          outdoor: "park",
          bar: "bar",
          shopping: "shopping",
          fitness: "gym",
          any: "popular places",
        };
        const places = await searchNearbyPlacesImpl(
          config.foursquareApiKey,
          coords.lat,
          coords.lng,
          queryByType[type] ?? "popular places",
          5000
        );
        if (places.length === 0) {
          return reply.status(503).send({ success: false, error: "suggestions_unavailable" });
        }

        let raw: string;
        try {
          raw = await completeImpl({
            systemPrompt:
              "Select only venues from the supplied list. Return JSON with {\"spots\":[{\"name\":string,\"address\":string,\"reason\":string}]}. Keep 3-5 spots.",
            userPrompt: JSON.stringify({
              type,
              profile: { bio: user.bio ?? null, interests: user.interests ?? [] },
              places: places.map((p) => ({
                name: p.name,
                address: p.address,
                types: p.types,
                ...(typeof p.rating === "number" ? { rating: p.rating } : {}),
              })),
            }),
            maxTokens: 1024,
            temperature: 0.2,
            jsonMode: true,
          });
        } catch (err) {
          log.error(
            { event: "meetup_spots_llm_failure", userId, type, err },
            "Meet-up spots inference failed"
          );
          return reply.status(503).send({ success: false, error: "suggestions_unavailable" });
        }

        let aiBody: unknown;
        try {
          aiBody = JSON.parse(raw);
        } catch {
          return reply.status(503).send({ success: false, error: "suggestions_unavailable" });
        }
        const spots = groundSpots(aiBody, places, coords);
        if (!spots || spots.length === 0) {
          log.warn(
            { event: "meetup_spots_ungrounded", userId, type },
            "Meet-up spots output did not match supplied Foursquare venues"
          );
          return reply.status(503).send({ success: false, error: "suggestions_unavailable" });
        }

        try {
          await redisSet(cacheKey, JSON.stringify(spots), MEETUP_CACHE_TTL_SECONDS);
        } catch (err) {
          log.warn({ event: "meetup_spots_cache_write_failure", userId, type, err }, "Meet-up spots cache write failed");
        }

        log.info(
          { event: "meetup_spots_generated", userId, type, count: spots.length },
          "Meet-up spots generated"
        );

        return reply.status(200).send({ success: true, cached: false, type, spots });
      } catch (err) {
        log.error({ event: "meetup_spots_error", err }, "Unexpected error in /ai/meetup/spots");
        return reply
          .status(500)
          .send({ success: false, error: req.t("common.errors.unable_to_process") });
      }
    });
  };
}

function groundSpots(
  body: unknown,
  places: Place[],
  origin: { lat: number; lng: number }
): Spot[] | null {
  const candidates = extractSpots(body);
  if (!candidates) return null;

  const byExactKey = new Map<string, Place>();
  const byName = new Map<string, Place>();
  for (const place of places) {
    const normName = place.name.trim().toLowerCase();
    const normAddr = place.address.trim().toLowerCase();
    byExactKey.set(`${normName}|${normAddr}`, place);
    if (!byName.has(normName)) byName.set(normName, place);
  }

  const grounded: Spot[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const normName = candidate.name.trim().toLowerCase();
    const normAddr = candidate.address.trim().toLowerCase();
    const matched =
      byExactKey.get(`${normName}|${normAddr}`) ?? byName.get(normName);
    if (!matched) continue;
    if (seen.has(matched.placeId)) continue;
    seen.add(matched.placeId);

    const hasCoords = matched.lat !== 0 || matched.lng !== 0;
    const distanceMeters = hasCoords
      ? haversineDistanceMeters(origin, { lat: matched.lat, lng: matched.lng })
      : 0;

    grounded.push({
      name: matched.name,
      address: matched.address,
      distanceMeters,
      mapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${matched.name} ${matched.address}`)}`,
      reason: candidate.reason.trim(),
    });
    if (grounded.length >= 5) break;
  }

  return grounded;
}

function extractSpots(body: unknown): Spot[] | null {
  if (!body || typeof body !== "object") return null;
  const obj = body as Record<string, unknown>;
  const raw = Array.isArray(obj.spots)
    ? obj.spots
    : Array.isArray((obj as { data?: unknown }).data)
      ? ((obj as { data: unknown }).data as unknown[])
      : null;
  if (!raw) return null;

  const spots: Spot[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (
      typeof r.name === "string" &&
      typeof r.address === "string" &&
      typeof r.reason === "string"
    ) {
      spots.push({
        name: r.name,
        address: r.address,
        distanceMeters: typeof r.distanceMeters === "number" ? r.distanceMeters : 0,
        mapsUrl: typeof r.mapsUrl === "string" ? r.mapsUrl : "",
        reason: r.reason,
      });
    }
  }
  return spots;
}

export default createMeetupRoutes();

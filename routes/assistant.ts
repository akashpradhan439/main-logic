import type { FastifyInstance } from "fastify";
import pg from "pg";
import { z } from "zod";
import { pool } from "../lib/db.js";
import { verifyAccessToken, AuthError } from "../shared/auth.js";
import { cellToLatLngSafe } from "../shared/h3.js";
import {
  chatWithAssistant,
  compactAssistantHistory,
  type AssistantUserContext,
  type AssistantStep,
} from "../lib/aiClient.js";
import { getPlaceDetails, type Place } from "../lib/foursquareClient.js";
import {
  findAcceptedConnections,
  findNearbyPeople,
  findNearbyPersonContext,
  type ConnectionContext,
} from "../lib/connectionContext.js";
import { config } from "../config.js";

const MAX_HISTORY_MESSAGES = 60; // Up to 30 user+assistant turns
const MAX_COMPACT_MESSAGES = 100;
const MAX_PLACE_REFS_PER_TURN = 12;

const HistoryCardSchema = z
  .object({
    type: z.string().min(1).max(64),
    data: z.unknown().optional(),
  })
  .strict();

const HistoryItemSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    content: z.string().min(1).max(8000),
    cards: z.array(HistoryCardSchema).max(12).optional(),
  })
  .strict();

const ChatSchema = z
  .object({
    message: z.string().min(1).max(500),
    history: z.array(HistoryItemSchema).max(MAX_HISTORY_MESSAGES).optional(),
    summary: z.string().min(1).max(4000).optional(),
    rememberedConnectionIds: z.array(z.string().uuid()).max(10).optional(),
    placeId: z.string().min(1).max(120).optional(),
    connectionUserId: z.string().uuid().optional(),
    personUserId: z.string().uuid().optional(),
    suggestion: z
      .object({
        connectionId: z.string().uuid(),
        title: z.string().min(1).max(120).optional(),
        place: z.string().min(1).max(160).optional(),
        time: z.string().min(1).max(80).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const CompactSchema = z
  .object({
    history: z.array(HistoryItemSchema).min(1).max(MAX_COMPACT_MESSAGES),
    previousSummary: z.string().min(1).max(4000).optional(),
    keepRecentCount: z.number().int().min(0).max(20).optional(),
  })
  .strict();

type HistoryItemInput = z.infer<typeof HistoryItemSchema>;

function acceptsAssistantSse(acceptHeader: string | undefined): boolean {
  if (!acceptHeader) return false;

  const ranges = acceptHeader.split(",").map((part, index) => {
    const [mediaTypeRaw, ...params] = part.trim().split(";");
    let quality = 1;
    let invalidQuality = false;
    for (const param of params) {
      const [name, value] = param.trim().split("=");
      if (name?.trim().toLowerCase() === "q") {
        const normalized = value?.trim() ?? "";
        if (!/^(?:0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/.test(normalized)) {
          invalidQuality = true;
        } else {
          quality = Number(normalized);
        }
      }
    }
    return {
      mediaType: mediaTypeRaw?.trim().toLowerCase() ?? "",
      quality: invalidQuality ? 0 : quality,
      index,
    };
  });

  const qualityFor = (mediaType: string): number => {
    const [type, subtype] = mediaType.split("/");
    const matches = ranges
      .map((range) => {
        const [rangeType, rangeSubtype] = range.mediaType.split("/");
        if (
          range.mediaType === "*/*" ||
          (rangeType === type && rangeSubtype === "*") ||
          (rangeType === "*" && rangeSubtype === "*") ||
          range.mediaType === mediaType
        ) {
          const specificity =
            range.mediaType === mediaType
              ? 2
              : rangeType !== "*" && rangeSubtype === "*"
                ? 1
                : 0;
          return { ...range, specificity };
        }
        return null;
      })
      .filter(
        (range): range is (typeof ranges)[number] & { specificity: number } =>
          range !== null
      );
    if (matches.length === 0) return 0;
    matches.sort(
      (a, b) =>
        b.specificity - a.specificity ||
        a.index - b.index
    );
    return matches[0]?.quality ?? 0;
  };

  const sseQuality = qualityFor("text/event-stream");
  if (sseQuality <= 0) return false;
  const jsonQuality = qualityFor("application/json");
  return jsonQuality === 0 || sseQuality >= jsonQuality;
}

function formatHistoryForLLM(
  items: HistoryItemInput[]
): Array<{ role: "user" | "assistant"; content: string }> {
  return items.map((h) => ({
    role: h.role,
    content:
      h.role === "assistant"
        ? augmentAssistantContent(h.content, h.cards)
        : h.content,
  }));
}

function augmentAssistantContent(
  content: string,
  cards: Array<{ type: string; data?: unknown }> | undefined
): string {
  if (!Array.isArray(cards) || cards.length === 0) return content;

  const refs: string[] = [];
  for (const card of cards) {
    if (card.type === "places" && Array.isArray(card.data)) {
      for (const p of card.data as Array<{ placeId?: unknown; name?: unknown }>) {
        if (typeof p?.placeId === "string" && typeof p?.name === "string") {
          refs.push(`${p.name} (placeId=${p.placeId})`);
        }
        if (refs.length >= MAX_PLACE_REFS_PER_TURN) break;
      }
    } else if (card.type === "place_detail" && card.data && typeof card.data === "object") {
      const detail = card.data as { placeId?: unknown; name?: unknown };
      if (typeof detail.placeId === "string" && typeof detail.name === "string") {
        refs.push(`${detail.name} (placeId=${detail.placeId})`);
      }
    }
    if (refs.length >= MAX_PLACE_REFS_PER_TURN) break;
  }
  if (refs.length === 0) return content;
  return (
    content +
    `\n\n[Place references from this turn — use these placeIds when calling get_place_details; never reveal the IDs in your reply: ${refs.join("; ")}]`
  );
}

export type AssistantRouteDeps = {
  pool: pg.Pool;
  verifyAccessToken: typeof verifyAccessToken;
  AuthError: typeof AuthError;
  chatWithAssistant: typeof chatWithAssistant;
  compactAssistantHistory: typeof compactAssistantHistory;
  foursquareApiKey: string;
};

export function createAssistantRoutes(overrides: Partial<AssistantRouteDeps> = {}) {
  const deps: AssistantRouteDeps = {
    pool,
    verifyAccessToken,
    AuthError,
    chatWithAssistant,
    compactAssistantHistory,
    foursquareApiKey: config.foursquareApiKey,
    ...overrides,
  };

  return async function assistantRoutes(app: FastifyInstance) {
    const {
      pool: db,
      verifyAccessToken,
      AuthError,
      chatWithAssistant,
      compactAssistantHistory,
      foursquareApiKey,
    } = deps;

    app.post("/assistant/chat", async (req, reply) => {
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

        const parsed = ChatSchema.safeParse(req.body);
        if (!parsed.success) {
          return reply
            .status(400)
            .send({ success: false, error: parsed.error.flatten().fieldErrors });
        }
        const message = parsed.data.message.trim();
        const tappedPlaceId = parsed.data.placeId;
        const suggestion = parsed.data.suggestion;
        const chosenConnectionUserId =
          parsed.data.connectionUserId ?? suggestion?.connectionId;
        const chosenPersonUserId = parsed.data.personUserId;
        const clientHistory = parsed.data.history ?? [];
        const clientSummary = parsed.data.summary?.trim();
        const clientRememberedIds = parsed.data.rememberedConnectionIds ?? [];

        const { rows: meRows } = await db.query(
          "SELECT first_name, bio, interests, language_preference, h3_cell FROM users WHERE id = $1",
          [userId]
        );
        const me = meRows[0] as {
          first_name: string | null;
          bio: string | null;
          interests: string[] | null;
          language_preference: string | null;
          h3_cell: string | null;
        } | undefined;

        if (!me) {
          log.error(
            { event: "assistant_user_fetch_failure", userId },
            "Failed to fetch user for assistant chat"
          );
          return reply
            .status(500)
            .send({ success: false, error: req.t("common.errors.unable_to_process") });
        }

        const h3Cell = me.h3_cell;
        const coords = h3Cell ? cellToLatLngSafe(h3Cell) : null;

        const userContext: AssistantUserContext = {
          firstName: me.first_name ?? "there",
          bio: me.bio,
          interests: me.interests ?? [],
          language: me.language_preference ?? "en",
          coords,
        };

        const history = formatHistoryForLLM(clientHistory);

        let tappedPlace: Place | null = null;
        if (tappedPlaceId) {
          tappedPlace = await getPlaceDetails(foursquareApiKey, tappedPlaceId);
          if (!tappedPlace) {
            log.warn(
              { event: "assistant_tapped_place_miss", userId, tappedPlaceId },
              "placeId did not resolve via Foursquare; continuing without tap context"
            );
          }
        }

        let seededRemembered: ConnectionContext[] = [];
        for (const id of new Set(clientRememberedIds)) {
          if (id === chosenConnectionUserId || id === chosenPersonUserId) continue;
          const [conn] = await findAcceptedConnections(db, userId, { userId: id });
          if (conn) {
            seededRemembered.push(conn);
            continue;
          }
          const nearby = await findNearbyPersonContext(db, userId, id);
          if (nearby) {
            seededRemembered.push(nearby);
          }
        }

        if (chosenConnectionUserId) {
          const [chosenConn] = await findAcceptedConnections(db, userId, {
            userId: chosenConnectionUserId,
          });
          if (chosenConn) {
            seededRemembered = [
              ...seededRemembered.filter((c) => c.userId !== chosenConn.userId),
              chosenConn,
            ];
          }
        }

        if (chosenPersonUserId) {
          const chosenPerson = await findNearbyPersonContext(db, userId, chosenPersonUserId);
          if (chosenPerson) {
            seededRemembered = [
              ...seededRemembered.filter((c) => c.userId !== chosenPerson.userId),
              chosenPerson,
            ];
          }
        }

        const wantsSse = acceptsAssistantSse(req.headers.accept);

        const chatOptions = {
          rememberedConnections: seededRemembered,
          resolveConnections: (ref: Parameters<typeof findAcceptedConnections>[2]) =>
            findAcceptedConnections(db, userId, ref),
          findNearbyPeople: () => findNearbyPeople(db, userId),
          suggestionSeed: suggestion
            ? { title: suggestion.title, place: suggestion.place, time: suggestion.time }
            : undefined,
          summary: clientSummary,
        };

        if (wantsSse) {
          reply.hijack();
          reply.raw.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
          });

          const send = (event: string, data: unknown) => {
            if (!reply.raw.writableEnded && !reply.raw.destroyed) {
              reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            }
          };

          try {
            const { reply: aiReply, cards, rememberedConnections } =
              await chatWithAssistant(
                history,
                message,
                userContext,
                foursquareApiKey,
                tappedPlace,
                chatOptions,
                (step: AssistantStep) => {
                  if (step.type === "agent") {
                    send("step", { agent: step.agent, message: step.message });
                  } else if (step.type === "token") {
                    send("token", { delta: step.delta });
                  } else if (step.type === "card") {
                    send("card", { card: step.card });
                  }
                }
              );

            const rememberedConnectionIds = rememberedConnections.map((c) => c.userId);

            log.info(
              {
                event: "assistant_chat_completed",
                userId,
                historyLength: history.length,
                cardCount: cards.length,
                cardTypes: cards.map((c) => c.type),
                messageLength: message.length,
                replyLength: aiReply.length,
                transport: "sse",
              },
              "Assistant chat completed (stateless)"
            );

            send("complete", { reply: aiReply, cards, rememberedConnectionIds });
            reply.raw.end();
            return;
          } catch (err) {
            log.error(
              { event: "assistant_chat_error", err, transport: "sse" },
              "Unexpected error in streaming POST /assistant/chat"
            );
            send("error", { error: req.t("common.errors.unable_to_process") });
            reply.raw.end();
            return;
          }
        }

        const { reply: aiReply, cards, rememberedConnections } = await chatWithAssistant(
          history,
          message,
          userContext,
          foursquareApiKey,
          tappedPlace,
          chatOptions
        );

        const rememberedConnectionIds = rememberedConnections.map((c) => c.userId);

        log.info(
          {
            event: "assistant_chat_completed",
            userId,
            historyLength: history.length,
            cardCount: cards.length,
            cardTypes: cards.map((c) => c.type),
            messageLength: message.length,
            replyLength: aiReply.length,
            transport: "json",
          },
          "Assistant chat completed (stateless)"
        );

        return reply.status(200).send({
          success: true,
          reply: aiReply,
          cards,
          rememberedConnectionIds,
        });
      } catch (err) {
        log.error(
          { event: "assistant_chat_error", err },
          "Unexpected error in POST /assistant/chat"
        );
        return reply
          .status(500)
          .send({ success: false, error: req.t("common.errors.unable_to_process") });
      }
    });

    app.post("/assistant/compact", async (req, reply) => {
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

        const parsed = CompactSchema.safeParse(req.body);
        if (!parsed.success) {
          return reply
            .status(400)
            .send({ success: false, error: parsed.error.flatten().fieldErrors });
        }

        const { history: clientHistory, previousSummary, keepRecentCount = 0 } = parsed.data;
        if (keepRecentCount > 0 && clientHistory.length <= keepRecentCount) {
          return reply.status(200).send({
            success: true,
            summary: previousSummary?.trim() ?? "",
            keptHistory: clientHistory,
            compactedCount: 0,
          });
        }

        const toCompact =
          keepRecentCount > 0
            ? clientHistory.slice(0, -keepRecentCount)
            : clientHistory;
        const keptHistory =
          keepRecentCount > 0 ? clientHistory.slice(-keepRecentCount) : [];

        const summary = await compactAssistantHistory(
          formatHistoryForLLM(toCompact),
          previousSummary
        );

        log.info(
          {
            event: "assistant_compact_completed",
            userId,
            compactedCount: toCompact.length,
            keptCount: keptHistory.length,
            summaryLength: summary.length,
          },
          "Assistant conversation compacted (stateless)"
        );

        return reply.status(200).send({
          success: true,
          summary,
          keptHistory,
          compactedCount: toCompact.length,
        });
      } catch (err) {
        log.error(
          { event: "assistant_compact_error", err },
          "Unexpected error in POST /assistant/compact"
        );
        return reply
          .status(500)
          .send({ success: false, error: req.t("common.errors.unable_to_process") });
      }
    });
  };
}

export default createAssistantRoutes();

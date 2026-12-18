import { randomUUID } from "node:crypto";
import amqp, { type Channel, type ChannelModel, type ConsumeMessage } from "amqplib";
import { config } from "../config.js";
import { type AppEnv, normalizeAppEnv, sanitizeRequestId } from "./requestId.js";

export interface LocationUpdatedEvent {
  userId: string;
  centerHex: string;
  neighborHexes: string[];
  previousCenterHex: string | null;
  previousNeighborHexes: string[] | null;
  updatedAt: string;
  requestId?: string;
  env?: AppEnv;
}

export interface HexOverlapNotificationEvent {
  recipientUserId: string;
  otherUserId: string;
  overlapHex: string;
  notificationType: "hex_overlap";
  requestId?: string;
  env?: AppEnv;
}

export interface NewMessageEvent {
  conversationId: string;
  messageId: string;
  senderId: string;
  recipientId: string;
  envelope: unknown;
  attachmentUrl: string | null;
  attachmentType: string | null;
  createdAt: string;
  requestId?: string;
  env?: AppEnv;
}

let connection: ChannelModel | null = null;
let channel: Channel | null = null;

export async function getChannel(): Promise<Channel | null> {
  if (config.skipRabbitMQ) {
    return null;
  }
  if (channel != null) {
    return channel;
  }
  try {
    connection = await amqp.connect(config.rabbitUrl);
    channel = await connection.createChannel();
    await channel.assertExchange(config.rabbitExchange, "topic", { durable: true });
    connection.connection.on("error", () => {
      connection = null;
      channel = null;
    });
    connection.connection.on("close", () => {
      connection = null;
      channel = null;
    });
    return channel;
  } catch (err) {
    connection = null;
    channel = null;
    console.warn("RabbitMQ connection failed, but skipping is not explicitly enabled. Falling back to no-op.");
    return null;
  }
}

type RabbitLogger = {
  info: (obj: object, msg?: string) => void;
  error: (obj: object, msg?: string) => void;
};

/**
 * Resolve a request correlation ID from AMQP headers, correlationId, or payload,
 * falling back to a unique UUID when no valid upstream ID was attached.
 */
export function extractWorkerRequestId(
  msg: Pick<ConsumeMessage, "properties">,
  payload?: unknown,
  fallback?: string
): string {
  const headerId = sanitizeRequestId(msg.properties?.headers?.requestId);
  if (headerId) return headerId;

  const correlationId = sanitizeRequestId(msg.properties?.correlationId);
  if (correlationId) return correlationId;

  if (payload && typeof payload === "object" && "requestId" in payload) {
    const payloadId = sanitizeRequestId((payload as { requestId?: unknown }).requestId);
    if (payloadId) return payloadId;
  }

  return sanitizeRequestId(fallback) ?? randomUUID();
}

/**
 * Resolve an environment tag ("dev" | "prod") from AMQP headers or payload.
 */
export function extractWorkerAppEnv(
  msg: Pick<ConsumeMessage, "properties">,
  payload?: unknown,
  fallback?: AppEnv
): AppEnv | undefined {
  const headerEnv = normalizeAppEnv(msg.properties?.headers?.env);
  if (headerEnv) return headerEnv;

  if (payload && typeof payload === "object" && "env" in payload) {
    const payloadEnv = normalizeAppEnv((payload as { env?: unknown }).env);
    if (payloadEnv) return payloadEnv;
  }

  return normalizeAppEnv(fallback);
}

export async function publishJsonEvent<T extends { requestId?: string; env?: AppEnv }>(params: {
  routingKey: string;
  eventName: string;
  event: T;
  logFields: Record<string, unknown>;
  log: RabbitLogger;
  errorMessage?: string;
  channelOverride?: Channel | null;
}): Promise<boolean> {
  const { routingKey, eventName, event, logFields, log, errorMessage, channelOverride } = params;
  const envFields = event.env ? { env: event.env } : {};
  try {
    const ch = channelOverride !== undefined ? channelOverride : await getChannel();
    if (!ch) {
      log.info(
        { event: "rabbit_skip", ...logFields, ...envFields, requestId: event.requestId },
        `Skipping RabbitMQ publish (${eventName})`
      );
      return true;
    }
    const payload = Buffer.from(JSON.stringify(event));
    const amqpHeaders: Record<string, string> = {};
    if (event.requestId) amqpHeaders.requestId = event.requestId;
    if (event.env) amqpHeaders.env = event.env;
    const published = ch.publish(config.rabbitExchange, routingKey, payload, {
      persistent: true,
      contentType: "application/json",
      ...(event.requestId ? { correlationId: event.requestId } : {}),
      ...(Object.keys(amqpHeaders).length > 0 ? { headers: amqpHeaders } : {}),
    });
    if (published) {
      log.info(
        {
          event: "rabbit_publish",
          routingKey,
          ...logFields,
          ...envFields,
          requestId: event.requestId,
          success: true,
        },
        `${eventName} published`
      );
      return true;
    }
    log.error(
      {
        event: "rabbit_publish",
        routingKey,
        ...logFields,
        ...envFields,
        requestId: event.requestId,
        success: false,
      },
      `Failed to publish ${eventName}`
    );
    return false;
  } catch (err) {
    log.error(
      {
        event: "rabbit_publish",
        routingKey,
        ...logFields,
        ...envFields,
        requestId: event.requestId,
        success: false,
        err,
      },
      errorMessage ?? "RabbitMQ publish error"
    );
    throw err;
  }
}

export async function publishLocationUpdated(
  event: LocationUpdatedEvent,
  log: RabbitLogger
): Promise<boolean> {
  return publishJsonEvent({
    routingKey: config.locationUpdatedRoutingKey,
    eventName: "location.updated",
    event,
    logFields: { userId: event.userId },
    log,
  });
}

export function scheduleLocationUpdatedRetry(
  event: LocationUpdatedEvent,
  log: { info: (obj: object, msg?: string) => void; error: (obj: object, msg?: string) => void },
  attempt = 1,
  maxAttempts = 3,
  baseDelayMs = 500
): void {
  if (attempt > maxAttempts) {
    log.error(
      {
        event: "location_update_publish_retry_exhausted",
        routingKey: config.locationUpdatedRoutingKey,
        userId: event.userId,
        requestId: event.requestId,
        attempt,
        maxAttempts,
      },
      "Exhausted retries for location.updated publish"
    );
    return;
  }

  const delayMs = baseDelayMs * 2 ** (attempt - 1);

  log.info(
    {
      event: "location_update_publish_retry_scheduled",
      routingKey: config.locationUpdatedRoutingKey,
      userId: event.userId,
      requestId: event.requestId,
      attempt,
      maxAttempts,
      delayMs,
    },
    "Scheduling retry for location.updated publish"
  );

  setTimeout(() => {
    publishLocationUpdated(event, log)
      .then((published) => {
        if (published) {
          log.info(
            {
              event: "location_update_publish_retry_success",
              routingKey: config.locationUpdatedRoutingKey,
              userId: event.userId,
              requestId: event.requestId,
              attempt,
            },
            "location.updated publish succeeded on retry"
          );
          return;
        }

        log.error(
          {
            event: "location_update_publish_retry_failed",
            routingKey: config.locationUpdatedRoutingKey,
            userId: event.userId,
            requestId: event.requestId,
            attempt,
          },
          "location.updated publish returned false on retry"
        );
        scheduleLocationUpdatedRetry(event, log, attempt + 1, maxAttempts, baseDelayMs);
      })
      .catch((err) => {
        log.error(
          {
            event: "location_update_publish_retry_error",
            routingKey: config.locationUpdatedRoutingKey,
            userId: event.userId,
            requestId: event.requestId,
            attempt,
            err,
          },
          "RabbitMQ publish error during retry"
        );
        scheduleLocationUpdatedRetry(event, log, attempt + 1, maxAttempts, baseDelayMs);
      });
  }, delayMs);
}

export async function publishHexOverlapNotification(
  event: HexOverlapNotificationEvent,
  log: RabbitLogger
): Promise<boolean> {
  return publishJsonEvent({
    routingKey: config.notificationRoutingKey,
    eventName: "notification.hex_overlap",
    event,
    logFields: {
      recipientUserId: event.recipientUserId,
      otherUserId: event.otherUserId,
    },
    log,
  });
}

export async function publishNewMessage(
  event: NewMessageEvent,
  log: RabbitLogger
): Promise<boolean> {
  return publishJsonEvent({
    routingKey: config.messagingRoutingKey,
    eventName: "messaging.new",
    event,
    logFields: {
      conversationId: event.conversationId,
      messageId: event.messageId,
      senderId: event.senderId,
      recipientId: event.recipientId,
    },
    log,
    errorMessage: "RabbitMQ publish error for messaging.new",
  });
}

export async function closeRabbitMQ(): Promise<void> {
  if (channel != null) {
    await channel.close().catch(() => {});
    channel = null;
  }
  if (connection != null) {
    await connection.close().catch(() => {});
    connection = null;
  }
}

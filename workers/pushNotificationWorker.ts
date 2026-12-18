import "dotenv/config";
import apn from "apn";
import amqp from "amqplib";
import pino from "pino";
import pg from "pg";
import { config } from "../config.js";
import { pool } from "../lib/db.js";
import {
  type HexOverlapNotificationEvent,
  extractWorkerAppEnv,
  extractWorkerRequestId,
} from "../lib/rabbitmq.js";
import type { AppEnv } from "../lib/requestId.js";
import { createWorkerMetrics } from "../lib/workerMetrics.js";

const log = pino({
  level: process.env.LOG_LEVEL || "info",
  formatters: {
    level: (label) => ({ level: label }),
  },
});

let apnProvider: apn.Provider | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getApnProvider(): apn.Provider | null {
  if (apnProvider) return apnProvider;
  if (!config.apnsKeyPath || !config.apnsKeyId || !config.apnsTeamId || !config.apnsBundleId) {
    log.warn(
      { event: "apns_config_missing" },
      "APNs not configured; notifications will be skipped"
    );
    return null;
  }
  try {
    apnProvider = new apn.Provider({
      token: {
        key: config.apnsKeyPath,
        keyId: config.apnsKeyId,
        teamId: config.apnsTeamId,
      },
      production: config.apnsProduction,
    });
    return apnProvider;
  } catch (err) {
    log.error(
      { event: "apns_provider_init_failed" },
      "Failed to initialize APNs provider"
    );
    return null;
  }
}

async function getDeviceToken(userId: string): Promise<string | null> {
  const { rows } = await pool.query("SELECT device_token FROM users WHERE id = $1", [userId]);
  if (rows.length === 0 || !rows[0].device_token) {
    return null;
  }
  return rows[0].device_token as string;
}

function buildHexOverlapAlert(recipientUserId: string, otherUserId: string): string {
  return "Someone you know is nearby";
}

async function sendHexOverlapNotification(
  event: HexOverlapNotificationEvent,
  requestId: string,
  env?: AppEnv
): Promise<{ sent: boolean; reason?: string; statusCode?: number }> {
  const provider = getApnProvider();
  if (!provider) {
    return { sent: false, reason: "apns_not_configured" };
  }

  const envFields = env ? { env } : {};
  const deviceToken = await getDeviceToken(event.recipientUserId);
  if (!deviceToken) {
    log.info(
      {
        event: "notification_skipped",
        requestId,
        ...envFields,
        userId: event.recipientUserId,
        reason: "no_device_token",
      },
      "No device token for user"
    );
    return { sent: false, reason: "no_device_token" };
  }

  const note = new apn.Notification();
  note.expiry = Math.floor(Date.now() / 1000) + 3600;
  note.sound = "default";
  note.alert = buildHexOverlapAlert(event.recipientUserId, event.otherUserId);
  note.topic = config.apnsBundleId;
  note.payload = { type: "hex_overlap", otherUserId: event.otherUserId };

  try {
    const result = await provider.send(note, deviceToken);

    if (result.failed.length > 0) {
      const failure = result.failed[0];
      const rawStatus =
        failure?.response && "status" in failure.response
          ? (failure.response as { status: number }).status
          : undefined;
      log.error(
        {
          event: "notification_failed",
          requestId,
          ...envFields,
          userId: event.recipientUserId,
          provider: "apns",
          statusCode: rawStatus,
        },
        "APNs delivery failed"
      );
      const resultPayload: { sent: boolean; reason?: string; statusCode?: number } =
        { sent: false, reason: "delivery_failed" };
      if (typeof rawStatus === "number") {
        resultPayload.statusCode = rawStatus;
      }
      return resultPayload;
    }

    log.info(
      {
        event: "notification_sent",
        requestId,
        ...envFields,
        userId: event.recipientUserId,
        type: "hex_overlap",
        provider: "apns",
      },
      "Push notification sent"
    );
    return { sent: true };
  } catch (err) {
    log.error(
      {
        event: "notification_error",
        requestId,
        ...envFields,
        userId: event.recipientUserId,
        provider: "apns",
      },
      "Error sending push notification"
    );
    return { sent: false, reason: "send_error" };
  }
}

async function main() {
  const metrics = createWorkerMetrics("notifications");
  const metricsPort = Number(process.env.METRICS_PORT) || 9092;
  metrics.startMetricsServer(metricsPort);
  log.info(
    { event: "worker_start", queue: config.pushNotificationsQueue, metricsPort },
    "Push notification worker starting"
  );

  let connection;
  let attempt = 1;
  const maxAttempts = 10;
  const delayMs = 3000;

  while (attempt <= maxAttempts) {
    try {
      connection = await amqp.connect(config.rabbitUrl);
      break;
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      log.warn(
        { attempt, maxAttempts, delayMs, err: (err as Error).message },
        "Failed to connect to RabbitMQ, retrying..."
      );
      await sleep(delayMs);
      attempt++;
    }
  }

  if (!connection) throw new Error("Could not establish RabbitMQ connection");

  const channel = await connection.createChannel();

  await channel.assertExchange(config.rabbitExchange, "topic", { durable: true });
  await channel.assertQueue(config.pushNotificationsQueue, { durable: true });
  await channel.bindQueue(
    config.pushNotificationsQueue,
    config.rabbitExchange,
    "notification.*"
  );

  await channel.consume(
    config.pushNotificationsQueue,
    async (msg: amqp.ConsumeMessage | null) => {
      if (!msg) return;

      let requestId = extractWorkerRequestId(msg);
      let env = extractWorkerAppEnv(msg);
      const logCtx: { requestId: string; event: string; env?: AppEnv } = {
        requestId,
        event: "notification_received",
        ...(env ? { env } : {}),
      };
      const finishJob = metrics.startQueueJob();

      try {
        const payload = JSON.parse(msg.content.toString()) as unknown;
        requestId = extractWorkerRequestId(msg, payload, requestId);
        env = extractWorkerAppEnv(msg, payload, env);
        logCtx.requestId = requestId;
        if (env) logCtx.env = env;

        if (
          !payload ||
          typeof payload !== "object" ||
          !("recipientUserId" in payload) ||
          !("notificationType" in payload)
        ) {
          log.warn({ ...logCtx, payload }, "Invalid notification payload");
          metrics.incQueueProcessed();
          channel.ack(msg);
          return;
        }

        const event = payload as HexOverlapNotificationEvent;

        log.info(
          {
            ...logCtx,
            userId: event.recipientUserId,
            type: event.notificationType,
            provider: "apns",
          },
          "Processing notification"
        );

        if (event.notificationType === "hex_overlap") {
          const maxAttempts = 3;
          let attempt = 1;
          let delivered = false;

          while (attempt <= maxAttempts) {
            const { sent, reason, statusCode } = await sendHexOverlapNotification(
              event,
              requestId,
              env
            );

            if (sent) {
              metrics.incNotificationsSent();
              if (attempt > 1) {
                log.info(
                  {
                    ...logCtx,
                    userId: event.recipientUserId,
                    attempt,
                    maxAttempts,
                  },
                  "Notification sent after retries"
                );
              }
              delivered = true;
              break;
            }

            const isPermanentFailure =
              reason === "no_device_token" ||
              reason === "apns_not_configured" ||
              (reason === "delivery_failed" &&
                typeof statusCode === "number" &&
                statusCode >= 400 &&
                statusCode < 500 &&
                statusCode !== 429);

            const shouldRetry = !isPermanentFailure && attempt < maxAttempts;

            if (!shouldRetry) {
              metrics.incNotificationsFailed();
              log.info(
                {
                  ...logCtx,
                  userId: event.recipientUserId,
                  attempt,
                  maxAttempts,
                  reason,
                  statusCode,
                },
                "Notification skipped after attempts"
              );
              break;
            }

            const delayMs = 500 * 2 ** (attempt - 1);
            log.info(
              {
                ...logCtx,
                userId: event.recipientUserId,
                attempt,
                maxAttempts,
                delayMs,
                reason,
                statusCode,
              },
              "Scheduling notification retry"
            );
            await sleep(delayMs);
            attempt += 1;
          }

          if (!delivered) {
            // Already counted in metrics and logs above.
          }
        } else {
          log.warn(
            { ...logCtx, type: event.notificationType },
            "Unknown notification type"
          );
        }

        log.info(
          {
            ...logCtx,
            event: "notification_processed",
            userId: event.recipientUserId,
            type: event.notificationType,
          },
          "Processed notification message"
        );
        metrics.incQueueProcessed();
        channel.ack(msg);
      } catch (err) {
        log.error(
          { ...logCtx, err },
          "Error processing notification message"
        );
        metrics.incQueueFailed();
        channel.nack(msg, false, true);
      } finally {
        finishJob();
      }
    },
    { noAck: false }
  );

  connection.on("error", (err) => {
    log.error({ event: "rabbit_connection_error", err }, "RabbitMQ connection error");
  });
  connection.on("close", () => {
    log.warn({ event: "rabbit_connection_closed" }, "RabbitMQ connection closed");
  });
}

main().catch((err: Error) => {
  log.error({ err }, "Push notification worker failed to start");
  process.exit(1);
});

import fs from "node:fs";
import http from "node:http";
import crypto from "node:crypto";
import { execSync } from "node:child_process";

const BASE_HOST = process.env.LOAD_TEST_HOST || "127.0.0.1";
const BASE_PORT = Number(process.env.LOAD_TEST_PORT || 80);
const CONCURRENCY = Number(process.env.LOAD_TEST_CONCURRENCY || 1000);
const SOAK_RPS = Number(process.env.LOAD_TEST_SOAK_RPS || 25);
const MIN_SOAK_MS = Number(process.env.LOAD_TEST_MIN_SOAK_MS || 60000);
const REQ_TIMEOUT_MS = Number(process.env.LOAD_TEST_TIMEOUT_MS || 15000);
const OUT_JSON = process.env.LOAD_TEST_OUT || "load-test-results.json";

const envText = fs.readFileSync(".env", "utf8");
const env = {};
for (const line of envText.split(/\r?\n/)) {
  const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
  if (m) env[m[1]] = m[2];
}

function mintJwt(sub, secret) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const header = b64({ alg: "HS256", typ: "JWT" });
  const now = Math.floor(Date.now() / 1000);
  const payload = b64({
    sub,
    phone: "+910000000000",
    type: "access",
    iat: now,
    exp: now + 3600,
  });
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${sig}`;
}

const AKASH_ID = "00fd59ad-8585-4771-ae08-134064adeddd";
const CONV_ID = "debb02a1-ee12-4920-8138-38fc988c4086";
const FAKE_UUID = "00000000-0000-4000-8000-000000000000";
const token = mintJwt(AKASH_ID, env.JWT_SECRET);

const burstAgent = new http.Agent({ keepAlive: true, maxSockets: Math.max(CONCURRENCY + 100, 1200) });
const soakAgent = new http.Agent({ keepAlive: true, maxSockets: 200 });
const directAgent = new http.Agent({ keepAlive: true, maxSockets: Math.max(CONCURRENCY + 100, 1200) });

function sendOnce({ port = BASE_PORT, method = "GET", path, headers = {}, body = null, agent = burstAgent, closeOnHeaders = false }) {
  return new Promise((resolve) => {
    const start = process.hrtime.bigint();
    const payload = body !== null ? (typeof body === "string" ? body : JSON.stringify(body)) : null;
    const reqHeaders = { Host: "localhost", ...headers };
    if (payload !== null && !reqHeaders["Content-Type"]) {
      reqHeaders["Content-Type"] = "application/json";
    }
    if (payload !== null) {
      reqHeaders["Content-Length"] = Buffer.byteLength(payload);
    }

    let settled = false;
    const done = (status, error = null) => {
      if (settled) return;
      settled = true;
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      resolve({ status, ms, error });
    };

    const req = http.request(
      { hostname: BASE_HOST, port, method, path, headers: reqHeaders, agent, timeout: REQ_TIMEOUT_MS },
      (res) => {
        if (closeOnHeaders) {
          const code = res.statusCode || 0;
          res.destroy();
          done(code);
          return;
        }
        res.resume();
        res.on("end", () => done(res.statusCode || 0));
        res.on("error", (err) => done(0, err.code || err.message));
      }
    );

    req.on("timeout", () => {
      req.destroy();
      done(0, "TIMEOUT");
    });
    req.on("error", (err) => done(0, err.code || err.message));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarize(items, wallMs) {
  const latencies = items.map((x) => x.ms).sort((a, b) => a - b);
  const statuses = {};
  const errors = {};
  for (const x of items) {
    const key = String(x.status);
    statuses[key] = (statuses[key] || 0) + 1;
    if (x.error) errors[x.error] = (errors[x.error] || 0) + 1;
  }
  const avg = latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : 0;
  return {
    total: items.length,
    wallMs: Number(wallMs.toFixed(1)),
    rps: wallMs > 0 ? Number(((items.length / wallMs) * 1000).toFixed(1)) : 0,
    minMs: latencies.length ? Number(latencies[0].toFixed(2)) : 0,
    avgMs: Number(avg.toFixed(2)),
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    maxMs: latencies.length ? Number(latencies[latencies.length - 1].toFixed(2)) : 0,
    statuses,
    errors,
  };
}

function captureSnapshot(label) {
  const snap = { label, ts: new Date().toISOString() };
  try {
    snap.dockerStats = execSync(
      'docker stats --no-stream --format "{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}|{{.PIDs}}"',
      { encoding: "utf8", timeout: 10000 }
    )
      .trim()
      .split(/\r?\n/)
      .filter((l) => l.startsWith("mainlogic-"));
  } catch (e) {
    snap.dockerStatsError = e.message;
  }
  try {
    snap.pgActivity = execSync(
      'docker exec mainlogic-postgres psql -U root_user -d main_logic_db -tAc "SELECT COALESCE(state, \'idle/null\'), count(*) FROM pg_stat_activity WHERE datname = \'main_logic_db\' GROUP BY 1 ORDER BY 1;"',
      { encoding: "utf8", timeout: 5000 }
    )
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
  } catch (e) {
    snap.pgError = e.message;
  }
  try {
    const info = execSync(
      "docker exec mainlogic-redis redis-cli INFO memory stats clients",
      { encoding: "utf8", timeout: 5000 }
    );
    const pick = {};
    for (const line of info.split(/\r?\n/)) {
      const m = line.match(/^(used_memory_human|connected_clients|total_commands_processed|instantaneous_ops_per_sec|keyspace_hits|keyspace_misses):(.+)$/);
      if (m) pick[m[1]] = m[2].trim();
    }
    snap.redis = pick;
  } catch (e) {
    snap.redisError = e.message;
  }
  try {
    snap.rabbitmq = execSync(
      "docker exec mainlogic-rabbitmq rabbitmqctl list_queues -q name consumers messages",
      { encoding: "utf8", timeout: 8000 }
    )
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
  } catch (e) {
    snap.rabbitError = e.message;
  }
  return snap;
}

const auth = { Authorization: `Bearer ${token}` };
const authJson = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

// All 46 API routes (47 entries counting Nginx /metrics + direct :3000/metrics)
// Safe read/DB/cache/crypto/SSE/no-op routes exercise the full handler path.
// Mutating or paid-external routes (SMS/LLM/Foursquare/OPK-consume) exercise validation/auth gates
// so live DB data, OPK pools, and paid third-party quotas are preserved.
const endpoints = [
  // Public & Infra
  { id: "GET /health", mode: "full", method: "GET", path: "/health", expect: [200] },
  { id: "GET /metrics (nginx blocked)", mode: "full", method: "GET", path: "/metrics", expect: [404] },
  { id: "GET /metrics (direct :3000)", mode: "full", method: "GET", path: "/metrics", port: 3000, agent: directAgent, expect: [200] },
  { id: "GET /countries", mode: "full", method: "GET", path: "/countries", expect: [200] },
  { id: "GET /get-countries", mode: "full", method: "GET", path: "/get-countries", expect: [200] },
  { id: "POST /get-countries", mode: "full", method: "POST", path: "/get-countries", body: { search: "ind" }, expect: [200] },

  // Core Authenticated Reads / Crypto / SSE / Same-Hex Write
  { id: "GET /profile", mode: "full", method: "GET", path: "/profile", headers: auth, expect: [200] },
  { id: "GET /connections", mode: "full", method: "GET", path: "/connections", headers: auth, expect: [200] },
  { id: "GET /connections/requests", mode: "full", method: "GET", path: "/connections/requests", headers: auth, expect: [200] },
  { id: "POST /connections/qr/generate", mode: "full", method: "POST", path: "/connections/qr/generate", headers: authJson, body: {}, expect: [200] },
  { id: "GET /messaging/conversations", mode: "full", method: "GET", path: "/messaging/conversations", headers: auth, expect: [200] },
  { id: "GET /messaging/conversations/:id/messages", mode: "full", method: "GET", path: `/messaging/conversations/${CONV_ID}/messages`, headers: auth, expect: [200] },
  { id: "GET /messaging/conversations/:id/bootstrap", mode: "full", method: "GET", path: `/messaging/conversations/${CONV_ID}/bootstrap`, headers: auth, expect: [200] },
  { id: "GET /keys/opk-status", mode: "full", method: "GET", path: "/keys/opk-status", headers: auth, expect: [200] },
  { id: "GET /messaging/stream (SSE)", mode: "full", method: "GET", path: "/messaging/stream", headers: { ...auth, Accept: "text/event-stream" }, closeOnHeaders: true, expect: [200] },
  { id: "GET /ai/meetup/spots/context", mode: "full", method: "GET", path: "/ai/meetup/spots/context", headers: auth, expect: [200] },
  { id: "GET /ai/meetup/suggestions/context", mode: "full", method: "GET", path: "/ai/meetup/suggestions/context", headers: auth, expect: [200] },
  { id: "GET /ai/meetup/suggestions (cached)", mode: "full", method: "GET", path: "/ai/meetup/suggestions", headers: auth, expect: [200] },
  { id: "GET /ai/connections/suggestions (cached)", mode: "full", method: "GET", path: "/ai/connections/suggestions", headers: auth, expect: [200] },
  { id: "POST /svr/restore/evaluate", mode: "full", method: "POST", path: "/svr/restore/evaluate", headers: authJson, body: { blinded_element: "AAAA" }, expect: [404] },
  { id: "POST /location/hex (same hex)", mode: "full", method: "POST", path: "/location/hex", headers: authJson, body: { center_hex: "8428309ffffffff" }, expect: [200] },
  { id: "POST /login (invalid user)", mode: "full", method: "POST", path: "/login", body: { country_code: "+91", phone_number: 1111111111, password: "wrong" }, expect: [401, 429] },

  // External-cost (SMS / LLM / Foursquare) & Mutating / OPK-consuming Routes (validation/auth gate)
  { id: "GET /ai/meetup/spots (validation)", mode: "gate-external", method: "GET", path: "/ai/meetup/spots?type=invalid", headers: auth, expect: [400] },
  { id: "POST /ai/interests/suggestions (validation)", mode: "gate-external", method: "POST", path: "/ai/interests/suggestions", headers: authJson, body: {}, expect: [400] },
  { id: "POST /assistant/chat (validation)", mode: "gate-external", method: "POST", path: "/assistant/chat", headers: { ...authJson, Accept: "application/json" }, body: {}, expect: [400] },
  { id: "POST /assistant/compact (validation)", mode: "gate-external", method: "POST", path: "/assistant/compact", headers: authJson, body: {}, expect: [400] },
  { id: "POST /signup (validation)", mode: "gate-mutating", method: "POST", path: "/signup", body: {}, expect: [400] },
  { id: "POST /logout (auth gate)", mode: "gate-mutating", method: "POST", path: "/logout", expect: [401] },
  { id: "POST /refresh-token (validation)", mode: "gate-mutating", method: "POST", path: "/refresh-token", body: {}, expect: [400] },
  { id: "POST /forgot-password (validation)", mode: "gate-external", method: "POST", path: "/forgot-password", body: {}, expect: [400] },
  { id: "POST /forgot-password-otp-verify (validation)", mode: "gate-external", method: "POST", path: "/forgot-password-otp-verify", body: {}, expect: [400] },
  { id: "POST /reset-password (validation)", mode: "gate-mutating", method: "POST", path: "/reset-password", body: {}, expect: [400] },
  { id: "POST /otp/send (validation)", mode: "gate-external", method: "POST", path: "/otp/send", body: {}, expect: [400] },
  { id: "POST /otp/verify (validation)", mode: "gate-external", method: "POST", path: "/otp/verify", body: {}, expect: [400] },
  { id: "POST /connections/qr/scan (validation)", mode: "gate-mutating", method: "POST", path: "/connections/qr/scan", headers: authJson, body: {}, expect: [400] },
  { id: "POST /connections/requests (validation)", mode: "gate-mutating", method: "POST", path: "/connections/requests", headers: authJson, body: {}, expect: [400] },
  { id: "POST /connections/requests/:id/accept (auth gate)", mode: "gate-mutating", method: "POST", path: `/connections/requests/${FAKE_UUID}/accept`, body: {}, expect: [401] },
  { id: "POST /connections/requests/:id/reject (auth gate)", mode: "gate-mutating", method: "POST", path: `/connections/requests/${FAKE_UUID}/reject`, body: {}, expect: [401] },
  { id: "POST /connections/requests/:id/cancel (auth gate)", mode: "gate-mutating", method: "POST", path: `/connections/requests/${FAKE_UUID}/cancel`, body: {}, expect: [401] },
  { id: "DELETE /connections/:id (auth gate)", mode: "gate-mutating", method: "DELETE", path: `/connections/${FAKE_UUID}`, expect: [401] },
  { id: "POST /connections/block (validation)", mode: "gate-mutating", method: "POST", path: "/connections/block", headers: authJson, body: {}, expect: [400] },
  { id: "POST /connections/unblock (validation)", mode: "gate-mutating", method: "POST", path: "/connections/unblock", headers: authJson, body: {}, expect: [400] },
  { id: "POST /keys/upload (validation)", mode: "gate-mutating", method: "POST", path: "/keys/upload", headers: authJson, body: {}, expect: [400] },
  { id: "GET /keys/bundle/:userId (auth gate)", mode: "gate-mutating", method: "GET", path: `/keys/bundle/${AKASH_ID}`, expect: [401] },
  { id: "PUT /keys/signed-prekey (validation)", mode: "gate-mutating", method: "PUT", path: "/keys/signed-prekey", headers: authJson, body: {}, expect: [400] },
  { id: "PUT /keys/pq-signed-prekey (validation)", mode: "gate-mutating", method: "PUT", path: "/keys/pq-signed-prekey", headers: authJson, body: {}, expect: [400] },
  { id: "POST /messaging/conversations (validation)", mode: "gate-mutating", method: "POST", path: "/messaging/conversations", headers: authJson, body: {}, expect: [400] },
  { id: "POST /messaging/conversations/:id/messages (validation)", mode: "gate-mutating", method: "POST", path: `/messaging/conversations/${CONV_ID}/messages`, headers: authJson, body: {}, expect: [400] },
  { id: "PATCH /profile (validation)", mode: "gate-mutating", method: "PATCH", path: "/profile", headers: authJson, body: {}, expect: [400] },
  { id: "PATCH /profile/language (validation)", mode: "gate-mutating", method: "PATCH", path: "/profile/language", headers: authJson, body: {}, expect: [400] },
  { id: "PUT /svr/backup (validation)", mode: "gate-mutating", method: "PUT", path: "/svr/backup", headers: authJson, body: {}, expect: [400] },
  { id: "POST /svr/backup/evaluate (validation)", mode: "gate-mutating", method: "POST", path: "/svr/backup/evaluate", headers: authJson, body: {}, expect: [400] },
  { id: "DELETE /svr/backup (auth gate)", mode: "gate-mutating", method: "DELETE", path: "/svr/backup", expect: [401] },
];

const soakPool = [
  { id: "GET /health", method: "GET", path: "/health" },
  { id: "GET /countries", method: "GET", path: "/countries" },
  { id: "GET /profile", method: "GET", path: "/profile", headers: auth },
  { id: "GET /connections", method: "GET", path: "/connections", headers: auth },
  { id: "GET /messaging/conversations", method: "GET", path: "/messaging/conversations", headers: auth },
  { id: "GET /messaging/conversations/:id/messages", method: "GET", path: `/messaging/conversations/${CONV_ID}/messages`, headers: auth },
  { id: "GET /keys/opk-status", method: "GET", path: "/keys/opk-status", headers: auth },
  { id: "GET /ai/meetup/suggestions/context", method: "GET", path: "/ai/meetup/suggestions/context", headers: auth },
  { id: "GET /ai/meetup/suggestions", method: "GET", path: "/ai/meetup/suggestions", headers: auth },
];

async function main() {
  console.log(`=== Pre-warming caches & capturing baseline snapshot ===`);
  await sendOnce({ path: "/countries" });
  await sendOnce({ path: "/ai/meetup/suggestions", headers: auth });
  await sendOnce({ path: "/ai/connections/suggestions", headers: auth });

  const baseline = captureSnapshot("baseline");
  const snapshots = [baseline];

  const startTime = Date.now();
  let soakRunning = true;
  const soakResults = [];
  const soakByRoute = {};
  const soakInFlight = new Set();
  const intervalMs = Math.max(10, Math.round(1000 / SOAK_RPS));
  let soakIdx = 0;

  // Background soak generator running concurrently with all 1,000-call bursts
  const soakTimer = setInterval(() => {
    if (!soakRunning) return;
    const ep = soakPool[soakIdx % soakPool.length];
    soakIdx++;
    const p = sendOnce({ method: ep.method, path: ep.path, headers: ep.headers, agent: soakAgent }).then((r) => {
      soakResults.push({ ...r, route: ep.id, tOffsetMs: Date.now() - startTime });
      if (!soakByRoute[ep.id]) soakByRoute[ep.id] = [];
      soakByRoute[ep.id].push(r);
      soakInFlight.delete(p);
    });
    soakInFlight.add(p);
  }, intervalMs);

  const snapTimer = setInterval(() => {
    snapshots.push(captureSnapshot(`t+${Math.round((Date.now() - startTime) / 1000)}s`));
  }, 15000);

  console.log(`=== Running ${CONCURRENCY}-concurrent burst across ${endpoints.length} endpoints alongside ${SOAK_RPS} RPS soak ===`);
  const burstSummaries = [];
  for (let i = 0; i < endpoints.length; i++) {
    const ep = endpoints[i];
    const t0 = performance.now();
    const res = await Promise.all(
      Array.from({ length: CONCURRENCY }, () =>
        sendOnce({
          port: ep.port || BASE_PORT,
          method: ep.method,
          path: ep.path,
          headers: ep.headers,
          body: ep.body ?? null,
          agent: ep.agent || burstAgent,
          closeOnHeaders: ep.closeOnHeaders || false,
        })
      )
    );
    const wallMs = performance.now() - t0;
    const s = summarize(res, wallMs);
    const expectedOk = res.filter((x) => ep.expect.includes(x.status)).length;
    const row = { id: ep.id, mode: ep.mode, expect: ep.expect, expectedOk, ...s };
    burstSummaries.push(row);
    console.log(
      `[${String(i + 1).padStart(2, "0")}/${endpoints.length}] ${ep.id} | ok=${expectedOk}/${CONCURRENCY} | p50=${s.p50Ms}ms p95=${s.p95Ms}ms p99=${s.p99Ms}ms max=${s.maxMs}ms | rps=${s.rps} | statuses=${JSON.stringify(s.statuses)}${Object.keys(s.errors).length ? ` errors=${JSON.stringify(s.errors)}` : ""}`
    );
  }

  // Keep soak running until MIN_SOAK_MS has elapsed (and at least 10s quiet recovery post-burst)
  const burstsDoneAt = Date.now();
  const targetEnd = Math.max(startTime + MIN_SOAK_MS, burstsDoneAt + 10000);
  const waitMs = targetEnd - Date.now();
  if (waitMs > 0) {
    console.log(`=== Continuing soak test (recovery window) for ${Math.round(waitMs / 1000)}s ===`);
    await new Promise((r) => setTimeout(r, waitMs));
  }

  soakRunning = false;
  clearInterval(soakTimer);
  clearInterval(snapTimer);
  await Promise.all(Array.from(soakInFlight));
  const totalSoakMs = Date.now() - startTime;

  const post = captureSnapshot("post");
  snapshots.push(post);

  // Split soak results into during-burst vs post-burst recovery
  const burstOffsetMs = burstsDoneAt - startTime;
  const soakDuringBurst = soakResults.filter((x) => x.tOffsetMs <= burstOffsetMs);
  const soakRecovery = soakResults.filter((x) => x.tOffsetMs > burstOffsetMs);

  const soakSummary = {
    totalDurationMs: totalSoakMs,
    targetRps: SOAK_RPS,
    overall: summarize(soakResults, totalSoakMs),
    duringBursts: summarize(soakDuringBurst, Math.max(1, burstOffsetMs)),
    recovery: summarize(soakRecovery, Math.max(1, totalSoakMs - burstOffsetMs)),
    byRoute: Object.fromEntries(
      Object.entries(soakByRoute).map(([k, v]) => [k, summarize(v, totalSoakMs)])
    ),
  };

  // Cleanup synthetic Redis rate-limit key created by POST /login test
  try {
    execSync('docker exec mainlogic-redis redis-cli DEL "failed_login:+911111111111"', { timeout: 5000 });
  } catch {}

  const report = {
    generatedAt: new Date().toISOString(),
    config: {
      baseUrl: `http://${BASE_HOST}:${BASE_PORT}`,
      concurrencyPerEndpoint: CONCURRENCY,
      endpointCount: endpoints.length,
      soakTargetRps: SOAK_RPS,
      totalSoakDurationSec: Number((totalSoakMs / 1000).toFixed(1)),
    },
    bursts: burstSummaries,
    soak: soakSummary,
    snapshots,
  };

  fs.writeFileSync(OUT_JSON, JSON.stringify(report, null, 2));
  console.log(`\n=== DONE ===`);
  console.log(`Burst total requests: ${burstSummaries.reduce((a, b) => a + b.total, 0)}`);
  console.log(`Soak total requests:  ${soakSummary.overall.total} over ${report.config.totalSoakDurationSec}s (${soakSummary.overall.rps} req/s)`);
  console.log(`Soak overall p50=${soakSummary.overall.p50Ms}ms p95=${soakSummary.overall.p95Ms}ms p99=${soakSummary.overall.p99Ms}ms statuses=${JSON.stringify(soakSummary.overall.statuses)}`);
  console.log(`Soak recovery p50=${soakSummary.recovery.p50Ms}ms p95=${soakSummary.recovery.p95Ms}ms p99=${soakSummary.recovery.p99Ms}ms statuses=${JSON.stringify(soakSummary.recovery.statuses)}`);
  console.log(`Saved JSON report to ${OUT_JSON}`);

  burstAgent.destroy();
  soakAgent.destroy();
  directAgent.destroy();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

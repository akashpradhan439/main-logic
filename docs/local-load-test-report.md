# Local Full-Stack Load & Soak Test Report

Generated: **2026-12-23T18:33:49.275Z**  
Branch: `temp/local-docker-load-test`  
Harness: [`scripts/load-test.mjs`](../scripts/load-test.mjs)  
Target: Local Docker stack via Nginx (`http://127.0.0.1:80`), except `GET /metrics (direct :3000)`

---

## 1. Environment & Stack Architecture

Two independent Docker Compose stacks mirror the Oracle VM layout (all services configured with `restart: unless-stopped`):

1. **API stack** (`docker-compose.local.yml` + `nginx.local.conf`):
   - `mainlogic-postgres` (`postgres:17-alpine`, port `5432`, mirrored from DB VM `140.245.203.37` PostgreSQL 18.7 — 14 tables, exact row counts, plus `20261223000000_connections_composite_indexes.sql` tracked via [`scripts/apply-migrations.mjs`](../scripts/apply-migrations.mjs))
   - `mainlogic-redis` (`redis:7-alpine`, port `6379`)
   - `mainlogic-rabbitmq` (`rabbitmq:3-management`, ports `5672` / `15672`, 3 queues with 1 active consumer each)
   - `mainlogic-api` (`mainlogic-app:latest`, port `3000`, `pg.Pool max: 20`, `env_file: .env` synced from API VM `129.225.120.85`)
   - `mainlogic-worker-location`, `mainlogic-worker-notifications`, `mainlogic-worker-messaging`
   - `mainlogic-nginx` (`nginx:alpine`, ports `80` & `443`, SSL certs mounted from gitignored `certbot/conf`)
   - `mainlogic-scraper` (Playwright sidecar build; events scraping fails soft to `[]` while offline)
2. **Observability stack** (`observability/docker-compose.yml` + `observability/docker-compose.local.yml`):
   - `mainlogic-prometheus` (all 5 scrape targets `UP`: `api`, `node-exporter`, `worker-location`, `worker-messaging`, `worker-notifications`)
   - `mainlogic-grafana` (healthy at `http://localhost/grafana/` and `https://dev.api.zuddle.click/grafana/`)
   - `mainlogic-loki` (`ready`, actively flushing dev log chunks ingested via Alloy)
   - `mainlogic-alloy` & `mainlogic-node-exporter`

---

## 2. Executive Summary

| Metric | Baseline (prod `nginx.conf` defaults) | Tuned (`nginx.local.conf`) |
| --- | ---: | ---: |
| Nginx workers / `worker_connections` | 1 / 1024 | `auto` / 4096 |
| Nginx upstream `keepalive` / backlog | none / 511 | 128 / 2048 |
| Burst requests (53 endpoints × 1,000 concurrent) | 53,000 | 53,000 |
| Burst expected-status responses | 33,306 (62.8%) | 39,200 (74.0%) |
| Burst `ECONNRESET` errors | **19,691** | **0** |
| Burst `EADDRINUSE` (Windows client loopback port exhaustion) | 3 | 13,782 |
| Burst `ECONNREFUSED` | 0 | 18 |
| **HTTP 5xx errors (all bursts + soak)** | **0** | **0** |
| **Container crashes / restarts** | **0** | **0** |
| Soak overall (during bursts + 10s recovery) | 2061/2141 (80 `ECONNRESET`) | **2078/2078 (100.0%)** |
| Soak overall p50 / p95 / p99 (ms) | 1563.78 / 7456.4 / 9943.52 | **69.77** / 4693.2 / 11478.05 |
| Post-burst recovery (10s) p50 / p95 / p99 (ms) | 8.14 / 607.52 / 1099.86 | **8.1 / 23.63 / 40.48** |

### Direct vs Nginx Isolation Test (`1,000 × GET /health`)

| Path | Baseline | After `nginx.local.conf` Tuning |
| --- | --- | --- |
| `DIRECT http://127.0.0.1:3000/health` | `1544ms`, **1000 × 200** | `1444ms`, **1000 × 200** |
| `NGINX http://127.0.0.1:80/health` | `1706ms`, **486 × 200, 514 × ECONNRESET** | `2644ms`, **1000 × 200** |

This isolates the baseline `ECONNRESET` drops exclusively to Nginx's `worker_connections 1024` limit (each proxied request consumes 2 connections: client + upstream, capping concurrent proxied requests at ~512), whereas Nginx-local `GET /metrics` (`return 404;`, 1 connection) already passed `1000/1000` in the baseline run.

---

## 3. Methodology & Safety Notes

- **53 endpoint entries** covering all 46 Fastify routes (plus Nginx-blocked `GET /metrics` and direct `:3000/metrics`).
- **`full` mode (22 entries):** Exercises the full handler path (DB queries, Redis cache, H3 calculation, AES-256-GCM QR encryption, SSE handshake, or `/metrics`) at **1,000 simultaneous requests** each.
- **`gate-external` / `gate-mutating` mode (31 entries):** Exercises Fastify + Zod/auth middleware at **1,000 simultaneous requests** without sending real Twilio SMS OTPs, burning Groq/Foursquare paid quotas, consuming real Signal OPKs, or mutating real user rows. Live single/small-request E2E checks were run separately against Groq, Foursquare, Postgres, Redis, and SSE.
- **Simultaneous soak test:** A continuous 25 RPS target mixed workload across 9 authenticated/public endpoints ran in parallel throughout the entire 53-endpoint burst sequence plus a 10-second quiet recovery window (`185.6s` baseline, `216.3s` tuned). Actual achieved soak RPS (`11.5` / `9.6`) was lower than target because in-flight requests serialized behind the 1,000-way burst latency spikes inside Node's timer loop.
- **Note on `EADDRINUSE` in tuned run (#31–#51):** On Windows loopback, firing 53 consecutive 1,000-socket bursts rapidly from a single client host exhausts the OS ephemeral TCP port pool (`TIME_WAIT` holds closed ports for 120s). Once older sockets aged out, bursts #52 and #53 immediately recovered to `998/1000` and `994/1000`. Zero `ECONNRESET` occurred anywhere in the tuned run.

---

## 4. Per-Endpoint 1,000-Concurrent Burst Results

| Endpoint | Mode | Baseline OK (Errors) | Baseline p50 / p95 / p99 (ms) | Tuned OK (Errors) | Tuned p50 / p95 / p99 (ms) | Tuned RPS |
| --- | --- | --- | --- | --- | --- | ---: |
| `GET /health` | full | 484/1000 (ECONNRESET:516) | 846.93 / 2153.42 / 2267.28 | 1000/1000 (none) | 1681.35 / 2503.28 / 2557.46 | 375.6 |
| `GET /metrics (nginx blocked)` | full | 1000/1000 (none) | 721.52 / 1039.74 / 1095.65 | 1000/1000 (none) | 851.23 / 952.27 / 967.32 | 968.9 |
| `GET /metrics (direct :3000)` | full | 1000/1000 (none) | 7087.07 / 10937.81 / 11145.92 | 1000/1000 (none) | 3809.37 / 5546.46 / 5740.79 | 167.9 |
| `GET /countries` | full | 608/1000 (ECONNRESET:392) | 7188.62 / 8590.5 / 8813.33 | 1000/1000 (none) | 1717.09 / 3083.19 / 3147.98 | 310.9 |
| `GET /get-countries` | full | 464/1000 (ECONNRESET:536) | 726.71 / 1611.66 / 1703.54 | 1000/1000 (none) | 1085.73 / 1845.08 / 1909.08 | 508.9 |
| `POST /get-countries` | full | 531/1000 (ECONNRESET:469) | 831.73 / 2075.61 / 2186.1 | 1000/1000 (none) | 4917.9 / 5900.56 / 5991.19 | 164.5 |
| `GET /profile` | full | 526/1000 (ECONNRESET:474) | 929.63 / 10895.15 / 10923.06 | 1000/1000 (none) | 1400.11 / 2380.13 / 2492.69 | 390.7 |
| `GET /connections` | full | 505/1000 (ECONNRESET:495) | 930.91 / 2437.13 / 2564.96 | 1000/1000 (none) | 1555.21 / 2910.57 / 3024.67 | 322.5 |
| `GET /connections/requests` | full | 522/1000 (ECONNRESET:478) | 919.5 / 3221.25 / 3381.63 | 1000/1000 (none) | 2048.59 / 3399.75 / 3564.36 | 274.2 |
| `POST /connections/qr/generate` | full | 609/1000 (ECONNRESET:391) | 6269.85 / 7244.07 / 7371.98 | 1000/1000 (none) | 14643.03 / 23362.4 / 23403.79 | 42.6 |
| `GET /messaging/conversations` | full | 583/1000 (ECONNRESET:417) | 1918.53 / 5862.87 / 6209.06 | 982/1000 (ECONNREFUSED:18) | 4844.42 / 13788.08 / 13793.3 | 71.8 |
| `GET /messaging/conversations/:id/messages` | full | 474/1000 (ECONNRESET:526) | 1535.08 / 7437.8 / 7440.71 | 1000/1000 (none) | 4177.12 / 6755.08 / 6964.26 | 141 |
| `GET /messaging/conversations/:id/bootstrap` | full | 529/1000 (ECONNRESET:471) | 959.91 / 3900.41 / 4035.01 | 999/1000 (EADDRINUSE:1) | 5944.44 / 6059.84 / 6189.65 | 159.8 |
| `GET /keys/opk-status` | full | 474/1000 (ECONNRESET:526) | 700.76 / 2234.56 / 2405.69 | 999/1000 (EADDRINUSE:1) | 1805.09 / 3300.5 / 3455.62 | 282.4 |
| `GET /messaging/stream (SSE)` | full | 482/1000 (ECONNRESET:518) | 596.08 / 1984.29 / 2170.27 | 1000/1000 (none) | 1191.41 / 2415.1 / 2498.62 | 385.7 |
| `GET /ai/meetup/spots/context` | full | 478/1000 (ECONNRESET:522) | 4353.88 / 5420.47 / 5535.14 | 851/1000 (EADDRINUSE:149) | 2169.11 / 4253.72 / 11515.24 | 86.4 |
| `GET /ai/meetup/suggestions/context` | full | 500/1000 (ECONNRESET:500) | 591.62 / 2031.71 / 2190.77 | 1000/1000 (none) | 5728.31 / 14897.9 / 14901.37 | 66.9 |
| `GET /ai/meetup/suggestions (cached)` | full | 521/1000 (ECONNRESET:479) | 653.92 / 1985.66 / 2107.62 | 1000/1000 (none) | 1789.22 / 3288.13 / 3431.46 | 285.1 |
| `GET /ai/connections/suggestions (cached)` | full | 563/1000 (ECONNRESET:437) | 705.49 / 1834 / 1969.86 | 1000/1000 (none) | 1230.7 / 2312.63 / 2437.4 | 398.8 |
| `POST /svr/restore/evaluate` | full | 516/1000 (ECONNRESET:484) | 764.62 / 2000.05 / 2096.1 | 1000/1000 (none) | 1637.64 / 5487.37 / 5500.25 | 180.2 |
| `POST /location/hex (same hex)` | full | 561/1000 (ECONNRESET:439) | 920.4 / 4539.23 / 4539.91 | 1000/1000 (none) | 2587.3 / 4869.8 / 5119.13 | 186.3 |
| `POST /login (invalid user)` | full | 640/1000 (ECONNRESET:360) | 952.02 / 1806.5 / 1897.46 | 1000/1000 (none) | 2657.46 / 4557.66 / 4800.5 | 202 |
| `GET /ai/meetup/spots (validation)` | gate-external | 691/1000 (ECONNRESET:309) | 1087.13 / 1823.44 / 1931.65 | 1000/1000 (none) | 7448.82 / 9424.37 / 9528.8 | 103.8 |
| `POST /ai/interests/suggestions (validation)` | gate-external | 627/1000 (ECONNRESET:373) | 1183.44 / 2457.14 / 2599.64 | 1000/1000 (none) | 2263.16 / 4175.04 / 4353.69 | 225.6 |
| `POST /assistant/chat (validation)` | gate-external | 622/1000 (ECONNRESET:378) | 1397.34 / 2579.39 / 2708.15 | 1000/1000 (none) | 6654.09 / 6754.61 / 6774.41 | 146.3 |
| `POST /assistant/compact (validation)` | gate-external | 648/1000 (ECONNRESET:351, EADDRINUSE:1) | 1206.39 / 5396.24 / 5397.8 | 1000/1000 (none) | 2103.05 / 3369.89 / 3509.43 | 276.7 |
| `POST /signup (validation)` | gate-mutating | 593/1000 (ECONNRESET:407) | 589.4 / 1291.14 / 1386.87 | 1000/1000 (none) | 1559.92 / 2674.14 / 2807.46 | 345 |
| `POST /logout (auth gate)` | gate-mutating | 626/1000 (ECONNRESET:374) | 635.08 / 1167.39 / 1232.5 | 1000/1000 (none) | 1371.14 / 2188.75 / 2270.31 | 428.3 |
| `POST /refresh-token (validation)` | gate-mutating | 622/1000 (ECONNRESET:378) | 613.62 / 1511.1 / 1612.44 | 1000/1000 (none) | 4898.72 / 4950.4 / 4954.05 | 200.2 |
| `POST /forgot-password (validation)` | gate-external | 565/1000 (ECONNRESET:435) | 725.2 / 1589.75 / 1672.88 | 1000/1000 (none) | 1117.42 / 2099.62 / 2210.25 | 440.6 |
| `POST /forgot-password-otp-verify (validation)` | gate-external | 734/1000 (ECONNRESET:266) | 847.08 / 1551.39 / 1642.53 | 529/1000 (EADDRINUSE:471) | 840.89 / 1084.21 / 1142.14 | 841.1 |
| `POST /reset-password (validation)` | gate-mutating | 713/1000 (ECONNRESET:287) | 844.96 / 1473.33 / 1556.28 | 513/1000 (EADDRINUSE:487) | 682.29 / 864.14 / 901.57 | 1066.9 |
| `POST /otp/send (validation)` | gate-external | 766/1000 (ECONNRESET:234) | 950.62 / 1579.95 / 1671.88 | 256/1000 (EADDRINUSE:744) | 713.32 / 729 / 729.13 | 1271.4 |
| `POST /otp/verify (validation)` | gate-external | 766/1000 (ECONNRESET:234) | 4472.29 / 5075.49 / 5154.22 | 256/1000 (EADDRINUSE:744) | 685.86 / 709.07 / 709.21 | 1353.7 |
| `POST /connections/qr/scan (validation)` | gate-mutating | 698/1000 (ECONNRESET:302) | 1172.6 / 1996.36 / 2075.23 | 256/1000 (EADDRINUSE:744) | 796.78 / 817.66 / 819.38 | 1157.6 |
| `POST /connections/requests (validation)` | gate-mutating | 722/1000 (ECONNRESET:278) | 1251.46 / 2011.57 / 2104.12 | 465/1000 (EADDRINUSE:535) | 889.36 / 1219.89 / 1320.2 | 719.2 |
| `POST /connections/requests/:id/accept (auth gate)` | gate-mutating | 720/1000 (ECONNRESET:279, EADDRINUSE:1) | 1108.98 / 1655.17 / 1729.39 | 465/1000 (EADDRINUSE:535) | 854.74 / 1024.54 / 1096.7 | 888.3 |
| `POST /connections/requests/:id/reject (auth gate)` | gate-mutating | 602/1000 (ECONNRESET:398) | 622.68 / 1450.57 / 1526.92 | 371/1000 (EADDRINUSE:629) | 823.82 / 907.09 / 909.66 | 1067.2 |
| `POST /connections/requests/:id/cancel (auth gate)` | gate-mutating | 593/1000 (ECONNRESET:407) | 748.95 / 1471.3 / 1560.8 | 364/1000 (EADDRINUSE:636) | 813.63 / 892.2 / 894.75 | 1054.3 |
| `DELETE /connections/:id (auth gate)` | gate-mutating | 607/1000 (ECONNRESET:393) | 814.31 / 4843.81 / 4844.97 | 256/1000 (EADDRINUSE:744) | 4221.42 / 4239.43 / 4239.59 | 233.5 |
| `POST /connections/block (validation)` | gate-mutating | 718/1000 (ECONNRESET:282) | 1012.35 / 1707.64 / 1790.22 | 256/1000 (EADDRINUSE:744) | 773.57 / 792.61 / 792.99 | 1209.9 |
| `POST /connections/unblock (validation)` | gate-mutating | 744/1000 (ECONNRESET:256) | 1032.88 / 1929.42 / 2019.71 | 256/1000 (EADDRINUSE:744) | 769.49 / 792.72 / 792.94 | 1209.8 |
| `POST /keys/upload (validation)` | gate-mutating | 676/1000 (ECONNRESET:324) | 1129.17 / 2110.4 / 2201.74 | 342/1000 (EADDRINUSE:658) | 1089.41 / 1194.52 / 1203.33 | 822.7 |
| `GET /keys/bundle/:userId (auth gate)` | gate-mutating | 757/1000 (ECONNRESET:243) | 1169.77 / 1720.39 / 1793.2 | 256/1000 (EADDRINUSE:744) | 690.33 / 708.13 / 708.98 | 1353.1 |
| `PUT /keys/signed-prekey (validation)` | gate-mutating | 630/1000 (ECONNRESET:370) | 1185.12 / 2523.87 / 2634.13 | 256/1000 (EADDRINUSE:744) | 786.37 / 802.13 / 802.87 | 1194.4 |
| `PUT /keys/pq-signed-prekey (validation)` | gate-mutating | 678/1000 (ECONNRESET:322) | 5220.05 / 5902.12 / 5984.74 | 395/1000 (EADDRINUSE:605) | 883.01 / 1001.54 / 1062.52 | 910.1 |
| `POST /messaging/conversations (validation)` | gate-mutating | 751/1000 (ECONNRESET:249) | 1315.61 / 1981.5 / 2066.17 | 524/1000 (EADDRINUSE:476) | 993.68 / 1342.14 / 1473.18 | 653.6 |
| `POST /messaging/conversations/:id/messages (validation)` | gate-mutating | 692/1000 (ECONNRESET:307, EADDRINUSE:1) | 929.23 / 1825.2 / 1941.98 | 549/1000 (EADDRINUSE:451) | 986.37 / 1410.78 / 1527.71 | 625.4 |
| `PATCH /profile (validation)` | gate-mutating | 558/1000 (ECONNRESET:442) | 738.19 / 1687.78 / 1819.91 | 300/1000 (EADDRINUSE:700) | 953.15 / 988.85 / 1035.36 | 953.8 |
| `PATCH /profile/language (validation)` | gate-mutating | 539/1000 (ECONNRESET:461) | 915.03 / 2258.78 / 2432.64 | 256/1000 (EADDRINUSE:744) | 905.42 / 933.51 / 933.9 | 1021.4 |
| `PUT /svr/backup (validation)` | gate-mutating | 616/1000 (ECONNRESET:384) | 1125.96 / 5344.07 / 5350.54 | 256/1000 (EADDRINUSE:744) | 4335.65 / 4348.38 / 4348.48 | 228.1 |
| `POST /svr/backup/evaluate (validation)` | gate-mutating | 686/1000 (ECONNRESET:314) | 1142.5 / 2000.32 / 2118.57 | 998/1000 (EADDRINUSE:2) | 1251.92 / 2453.01 / 2578.34 | 379 |
| `DELETE /svr/backup (auth gate)` | gate-mutating | 776/1000 (ECONNRESET:224) | 1206.16 / 1853 / 1909.34 | 994/1000 (EADDRINUSE:6) | 950.33 / 1815.6 / 1891.61 | 516.9 |

---

## 5. Simultaneous Soak Test Breakdown (By Route)

| Route | Baseline OK | Baseline p50 / p95 (ms) | Tuned OK | Tuned p50 / p95 / p99 (ms) |
| --- | --- | --- | --- | --- |
| `GET /countries` | 232/238 | 1540.37 / 7240.54 | 231/231 | 30.88 / 4156.27 / 10326.3 |
| `GET /health` | 230/238 | 1515.73 / 7280.4 | 231/231 | 31.95 / 4130.56 / 10371.35 |
| `GET /messaging/conversations` | 223/238 | 1511.9 / 7706.88 | 231/231 | 106.29 / 4463.54 / 11273.41 |
| `GET /profile` | 231/238 | 1573.98 / 7200.97 | 231/231 | 89.9 / 4473.48 / 11760.73 |
| `GET /connections` | 226/238 | 1551.88 / 7459.77 | 231/231 | 91.73 / 4044.81 / 7115.31 |
| `GET /keys/opk-status` | 228/238 | 1554.88 / 7414.8 | 231/231 | 79.77 / 5355.81 / 11715.47 |
| `GET /ai/meetup/suggestions/context` | 230/238 | 1576.3 / 7956.59 | 231/231 | 85.79 / 4883.66 / 11109.15 |
| `GET /ai/meetup/suggestions` | 229/237 | 1596.81 / 7722.32 | 230/230 | 105.26 / 4843.83 / 11056.01 |
| `GET /messaging/conversations/:id/messages` | 232/238 | 1594.36 / 7456.4 | 231/231 | 113.02 / 5546.09 / 12688.59 |

---

## 6. Resource & Middleware Telemetry (Baseline / Mid / Post)

### Container Memory Usage

| Container | Baseline Run (Start / Mid / Post) | Tuned Run (Start / Mid / Post) |
| --- | --- | --- |
| `mainlogic-alloy` | — / 56.77MiB / 56.15MiB | 57MiB / 59.14MiB / 58.86MiB |
| `mainlogic-api` | 90.75MiB / 188.3MiB / 95.66MiB | 118.9MiB / 182.9MiB / 106MiB |
| `mainlogic-grafana` | — / 77.73MiB / 78.77MiB | 78.41MiB / 71MiB / 71.27MiB |
| `mainlogic-loki` | — / 89.09MiB / 105.5MiB | 108.8MiB / 131.8MiB / 139.1MiB |
| `mainlogic-nginx` | 3.559MiB / 7.031MiB / 6.668MiB | 13.09MiB / 17.68MiB / 14.84MiB |
| `mainlogic-node-exporter` | — / 9.168MiB / 8.629MiB | 9.082MiB / 8.531MiB / 9.098MiB |
| `mainlogic-postgres` | 44.37MiB / 72.06MiB / 66.61MiB | 43.53MiB / 86.69MiB / 74MiB |
| `mainlogic-prometheus` | — / 22.58MiB / 24.36MiB | 25.22MiB / 25.07MiB / 24.64MiB |
| `mainlogic-rabbitmq` | 142.4MiB / 144.6MiB / 148.5MiB | 147.8MiB / 148.1MiB / 148.2MiB |
| `mainlogic-redis` | 4.332MiB / 12.7MiB / 12.82MiB | 12.61MiB / 12.69MiB / 12.82MiB |
| `mainlogic-worker-location` | 36.94MiB / 36.83MiB / 37.19MiB | 37.37MiB / 37.58MiB / 37.88MiB |
| `mainlogic-worker-messaging` | 40.02MiB / 40.21MiB / 40.53MiB | 40.72MiB / 41.1MiB / 41.55MiB |
| `mainlogic-worker-notifications` | 40.24MiB / 40.18MiB / 41.03MiB | 40.98MiB / 41.09MiB / 41.55MiB |

### Data Stores

- **PostgreSQL (`mainlogic-postgres`):**
  - Baseline run: `active|1, idle|1` → mid `active|1, idle|13` → post `active|1, idle|11` (bounded cleanly by `pg.Pool max: 20`, zero leaked connections).
  - Tuned run: `active|1, idle|1` → mid `active|1, idle|20` → post `active|1, idle|14`.
- **Redis (`mainlogic-redis`):**
  - Baseline run: `1.09M` memory, `1318` hits / `3` misses.
  - Tuned run: `1.11M` memory, `3550` hits / `3` misses.
- **RabbitMQ (`mainlogic-rabbitmq`):**
  - All 3 queues (`location-updated-worker`, `messaging-offline-push`, `push-notifications`) maintained `consumers=1, messages=0` throughout both runs.
- **No memory leaks observed:** `mainlogic-api` peaked at `188.3 MiB` during bursts in the baseline run and reclaimed back to `95.66 MiB` within 10s post-burst.

---

## 7. Real Findings & Recommended Fixes

1. **Nginx connection ceiling (HIGH — affects production `nginx.conf`):**
   - Production `nginx.conf` uses default 1 worker, `worker_connections 1024`, no `backlog` bump, and no upstream `keepalive` pool.
   - Under 1,000 simultaneous proxied requests, it drops ~30–54% of connections (`ECONNRESET`).
   - Applying the tuning from `nginx.local.conf` (`worker_processes auto;`, `worker_rlimit_nofile 8192;`, `worker_connections 4096;`, `multi_accept on;`, `upstream api_backend { server api:3000; keepalive 128; }`, `backlog=2048`) eliminated **100% of `ECONNRESET` drops** and cut simultaneous soak p50 latency from **1,563.78 ms → 69.77 ms** (and recovery p95 from **607.52 ms → 23.63 ms**).
2. **`POST /login` rate-limiter bypass for nonexistent phone numbers (MEDIUM — security/perf):**
   - In `routes/login.ts`, the Redis `failed_login` rate-limit check executes *after* the PostgreSQL user lookup returns a row.
   - All `1,000/1,000` invalid-user attempts returned `401` (zero `429`) and hammered PostgreSQL. Moving the Redis check before the DB lookup closes this enumeration/DoS gap.
3. **`GET /ai/meetup/spots?type=coffee` returns `503 suggestions_unavailable` (HIGH — affects production too):**
   - Verified identical `503` on `https://api.zuddle.click/ai/meetup/spots?type=coffee`.
   - Root cause: `lib/foursquareClient.ts` requests Premium field `photos`, which returns `429` ("Your account has no API credits remaining"); the fallback strips `fields`, but `routes/meetup.ts` passes multi-word `query="coffee cafe"`, which returns `0` results on Foursquare `places-api` free tier (single-word `query="coffee"` returns `200` with results).
4. **`POST /assistant/chat` returns SSE on default `Accept: */*` (MEDIUM):**
   - `acceptsAssistantSse()` in `routes/assistant.ts` checks `sseQuality >= jsonQuality`, so callers sending `Accept: */*` (default in `fetch()`/`curl`) receive `text/event-stream` instead of `application/json`. Callers passing `Accept: application/json` get JSON normally.
5. **`POST /connections/qr/generate` latency under 1,000x concurrency (LOW/MEDIUM):**
   - Passed `1,000/1,000` after Nginx tuning, but `p50=14,643 ms / p95=23,362 ms` (42.6 RPS) due to 1,000 concurrent Redis `SETEX` round-trips + crypto work queued on a single Node process.
6. **DB VM missing latest composite index migration (LOW — applied locally):**
   - `140.245.203.37` did not have `supabase/migrations/20261223000000_connections_composite_indexes.sql` applied (`idx_connections_addressee_status`, `idx_connections_requester_status`). Both indexes are applied locally and tracked in `public.schema_migrations` via `scripts/apply-migrations.mjs`.
7. **Domain cutover & SSL renewal note:**
   - `api.zuddle.click` and `dev.api.zuddle.click` DNS `A` records still point to `129.225.120.85`.
   - Existing Let's Encrypt certs (copied to gitignored `certbot/conf/`, valid until **Feb 24, 2027** and **Mar 18, 2027**) are mounted and verified over TLS locally.
   - To serve external traffic from this machine, update DNS (or use Cloudflare Tunnel if behind CGNAT/dynamic IP) and configure automated renewal before expiry.

---

## 8. Reproducing Locally

```powershell
# 1. Start API stack (PostgreSQL + Redis + RabbitMQ + API + 3 Workers + Nginx + Scraper)
docker network create mainlogic-observability
docker compose -f docker-compose.local.yml up -d --build

# 2. Start observability stack (Prometheus + Grafana + Loki + Alloy + Node Exporter)
docker compose -f observability/docker-compose.yml -f observability/docker-compose.local.yml up -d

# 3. Apply any new supabase/migrations SQL files (from host)
$env:DB_HOST="127.0.0.1"
node scripts/apply-migrations.mjs

# 4. Run 1,000-concurrent burst + soak test
node scripts/load-test.mjs
```

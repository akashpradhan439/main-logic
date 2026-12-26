# Zuddle

Zuddle is a privacy-first proximity network built with Fastify and TypeScript. It provides location-based, end-to-end encrypted social features alongside AI-powered meetup planning and a conversational assistant.

Every AI-backed feature follows a **single-call, deterministic-context architecture**: the server queries authenticated application data, resolves venues/events/connections deterministically, strips internal IDs and precise coordinates before prompting, executes a single inference call against any OpenAI-compatible LLM endpoint, and validates the response against the supplied grounded data.

---

## AI Architecture

```mermaid
flowchart LR
    iOS["iOS Client"] --> NGINX["Nginx :80/:443"]
    NGINX --> API["Fastify 5 API"]

    subgraph AI["Deterministic Context + Single LLM Call"]
        AST["/assistant/chat & /assistant/compact"]
        SPOTS["/ai/meetup/spots"]
        SUGG["/ai/meetup/suggestions"]
        CONN["/ai/connections/suggestions & /ai/interests/suggestions"]
    end

    API --> AI
    AI --> DB[(PostgreSQL)]
    AI --> REDIS[(Redis Cache)]
    AI --> FSQ["Foursquare Places API"]
    AI --> SCRAPER["Scraper Sidecar (scraper-service/)"]
    AI --> LLM["OpenAI-compatible LLM<br/>(LLM_BASE_URL / LLM_MODEL)"]

    API -->|publish| MQ["RabbitMQ (app.events)"]
    MQ --> WL["worker-location"] & WP["worker-notifications"] & WM["worker-messaging"]
```

### Design Principles

- **Single inference call per request** — no multi-agent swarm loop, no n8n orchestration layer, and no multi-pass tool-calling round-trips.
- **Deterministic grounding** — venue searches (Foursquare around user or user↔connection midpoint via Uber H3), accepted-connection resolution/scoring, and event scraping run in application code before the LLM is called.
- **Output validation** — `/ai/meetup/spots` rejects venues not present in the supplied Foursquare results and computes canonical `address`, `mapsUrl`, and haversine `distanceMeters`; `/ai/meetup/suggestions` drops any `connectionId` not in the supplied accepted connections and normalizes `connectionName` to the real `firstName`.
- **Privacy / data minimization** — only coarse context and first names reach the model. `userId`, `placeId`, `last_name`, and raw coordinates are stripped from LLM payloads; only mutually accepted connections are resolvable.
- **Graceful degradation** — meetup endpoints return `503 suggestions_unavailable` when inference fails or returns ungrounded output; the events scraper fails soft to `[]`.

### AI Endpoints

| Endpoint | Purpose |
|---|---|
| `POST /assistant/chat` | Stateless conversational assistant with deterministic connection, place, event, and nearby-people context (supports SSE streaming). |
| `POST /assistant/compact` | Summarizes older conversation turns so clients can trim local history windows. |
| `GET /ai/meetup/spots` | Fetches nearby Foursquare candidates by `type`, selects 3–5 grounded spots in one LLM call, computes `distanceMeters` and `mapsUrl`, and caches in Redis (30 min). |
| `GET /ai/meetup/spots/context` | Returns deterministic user location/profile/time context for meetup spots. |
| `GET /ai/meetup/suggestions` | Scores accepted connections (`sharedInterests`, rich profile, proximity), generates personalized meetup suggestions in one LLM call using the user's language preference, validates `connectionId`s, and caches in Redis (30 min). |
| `GET /ai/meetup/suggestions/context` | Returns deterministic scored-connection and time/language context. |
| `GET /ai/connections/suggestions` | Generates connection suggestions from application data. |
| `POST /ai/interests/suggestions` | Generates interest suggestions from user input/profile. |

### Assistant chat streaming

Send `Accept: text/event-stream` on `POST /assistant/chat` to receive the
assistant's live progress and answer as SSE events. Requests without that
Accept header retain the existing JSON response.

| SSE event | Payload |
|---|---|
| `step` | `{ "agent": "planner" \| "researcher" \| "executor" \| "critic", "message": string }` |
| `token` | `{ "delta": string }` |
| `card` | `{ "card": <assistant card> }` |
| `complete` | `{ "reply": string, "cards": <assistant cards>, "rememberedConnectionIds": string[] }` |
| `error` | `{ "error": string }` |

`token` events are incremental answer text; `complete.reply` is the canonical
full reply. SSE is an assistant-request stream, so no persistent stream
connection or replay cursor is required.

### Events Scraper Sidecar (`scraper-service/`)

Google Events fetching runs in a small Playwright + FastAPI sidecar backed by a persistent SQLite cache (`/data/events_cache.db`):

1. `POST /scrape` checks the SQLite cache first (`4h` TTL). On a hit, `lib/eventsScraper.ts` normalizes and returns the cached events without calling the LLM.
2. On a miss, the sidecar renders the page with bounded retries (45s deadline inside the API's 60s timeout) and returns slimmed HTML (capped at `25,000` chars).
3. `lib/eventsScraper.ts` extracts structured events in one inference call and writes them back best-effort via `POST /cache`.

---

## Configuration

Copy `.env.example` to `.env` and configure the required services. Key AI and sidecar variables:

| Variable | Description |
|---|---|
| `LLM_BASE_URL` | OpenAI-compatible provider base URL (OpenAI, Groq, Gemini-compatible endpoint, local, etc.). |
| `LLM_API_KEY` | API key for the configured LLM provider. |
| `LLM_MODEL` | Model / deployment name used for inference completions. |
| `LLM_TOOL_MODEL` | Optional tool-calling model identifier (defaults to `LLM_MODEL`). |
| `FOURSQUARE_API_KEY` | Foursquare Places API key for venue search and place details. |
| `SCRAPER_SERVICE_URL` | URL for the events scraper sidecar (e.g., `http://localhost:8080` locally or `http://scraper:8080` in Docker Compose). |

`InferenceManager` (`lib/inferenceManager.ts`) uses the configured provider's OpenAI-compatible base URL and API key, with a `25s` timeout and `maxRetries: 0`.

---

## Development

```bash
npm install
npm run dev
```

Typecheck and run unit tests:

```bash
npx tsc --noEmit
npm test
node --test --import tsx tests/assistant-langchain.test.ts tests/assistant-routes.test.ts tests/db-retry.test.ts tests/single-ai-fixes.test.ts
```

## Production

```bash
docker compose -f docker-compose.prod.yml up -d --build
```

---

## Project Structure

```
├── .env.example              ← Environment template (no secrets)
├── config.ts                 ← Environment configuration
├── lib/
│   ├── aiClient.ts           ← Assistant prompt sanitization, deterministic routing & single-call reply
│   ├── assistantLangChain.ts ← LangChain ChatOpenAI factory aligned with InferenceManager
│   ├── inferenceManager.ts   ← OpenAI-compatible LLM client (streaming, JSON mode)
│   ├── connectionContext.ts  ← Accepted-connection resolution + midpoint() helper
│   ├── foursquareClient.ts   ← Foursquare Places API client
│   ├── eventsScraper.ts      ← Scraper sidecar client, cache handling & single-call HTML extraction
│   ├── dbRetry.ts            ← Transient PostgreSQL connection retry helper
│   └── oprf.ts               ← OPRF validation & evaluation for SVR backups
├── routes/
│   ├── assistant.ts          ← /assistant/chat & /assistant/compact
│   ├── meetup.ts             ← /ai/meetup/spots & /context
│   ├── meetup-suggestions.ts ← /ai/meetup/suggestions & /context
│   ├── ai.ts                 ← /ai/connections/suggestions & /ai/interests/suggestions
│   └── ...
├── scraper-service/          ← FastAPI + Playwright Google Events sidecar with SQLite cache
├── shared/                   ← E2EE (PQXDH + ML-KEM-768), H3, auth
├── workers/                  ← RabbitMQ consumers (location, notifications, messaging)
├── tests/                    ← Node test suite
└── supabase/migrations/      ← Database schema
```

---

## Tech Stack

| Layer | Technology |
|---|---|
| API | Fastify 5 + TypeScript (ES2022, strict) |
| AI / LLM | Single-call inference via OpenAI-compatible SDK (`lib/inferenceManager.ts`) & LangChain (`lib/assistantLangChain.ts`) |
| State / Cache | Redis (`rediss://` / local) + SQLite cache in `scraper-service/` |
| Database | PostgreSQL |
| Cryptography | Noble.js — X25519, Ed25519, ML-KEM-768, AES-256-GCM; `@cloudflare/voprf-ts` |
| Messaging | RabbitMQ topic exchange · Server-Sent Events |
| Location / Venues | Uber H3 spatial indexing · Foursquare Places API |
| Events Scraper | FastAPI + Playwright Chromium sidecar (`scraper-service/`) |
| Deploy | Docker Compose (`api` + 3 workers + `rabbitmq` + `scraper` + `nginx`) |

---

## Observability

Prometheus, Node Exporter, Loki, Grafana Alloy, and Grafana run as a separate
Compose project under `observability/`; the app deployment pipeline does not
manage or restart this stack. Create Grafana's env file once (set at least the
required `GF_SECURITY_ADMIN_PASSWORD`), create the shared Docker network, then
start each project independently:

```bash
cp observability/.env.example observability/.env
# edit observability/.env before starting Grafana
docker network create mainlogic-observability
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f observability/docker-compose.yml up -d
```

Prometheus scrapes the API (`api:3000`), location worker
(`worker-location:9091`), notifications worker (`worker-notifications:9092`),
messaging worker (`worker-messaging:9093`), and Node Exporter
(`node-exporter:9100`) on the private shared Docker network. Grafana Alloy
collects logs from `mainlogic-*` containers via the Docker socket and forwards
them to Loki (15-day retention, `request_id` correlation via structured
metadata). Neither metrics endpoints nor Prometheus/Node
Exporter/Loki/Alloy/Grafana ports are published on the host. Nginx denies public
`/metrics` requests and exposes Grafana exclusively on
<https://dev-api.zuddle.click/grafana/> (serving Grafana's built-in login UI).
Nginx injects `X-App-Env` (`dev` on `dev-api.zuddle.click`, `prod` on
`api.zuddle.click`), and Alloy drops all non-`dev` logs so Loki and the
`MainLogic Logs` dashboard store and show **dev logs only** (with a `Status`
filter for `Non-200`, `4xx/5xx`, and `200 only`). Prometheus and Loki
are provisioned as Grafana datasources, and the Git-tracked `MainLogic Overview`
and `MainLogic Logs` dashboards are loaded read-only.

Node Exporter collects host OS metrics, not per-container resource usage.
Application counters are in-memory and reset on process restarts; use
Prometheus `rate()`/`increase()` to account for counter resets. API exports
`http_requests_total`, `http_errors_total` (responses outside the 2xx range), and
`http_request_duration_seconds`, using method, Fastify route template, and
status-code labels only—never raw paths, query strings, or user data. Requests
to `/metrics` are excluded. See [`deploy/README.md`](deploy/README.md) for
lifecycle and operational details.

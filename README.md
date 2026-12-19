# Zuddle — A Privacy-First Proximity Network, Planned by an Agent Swarm

Zuddle is a production-grade Fastify/TypeScript backend for a location-based, end-to-end encrypted social platform. Its centerpiece is a **4-agent AI swarm** — Planner → Researcher → Executor → Critic — that plans safe, specific, real-world meetups. Every suggestion is grounded in real connection and venue data, adversarially validated for safety and specificity, supervised by an optional human, and fully traceable.

Single-model AI hands you a confident answer you can't verify, can't audit, and can't trust. Zuddle's swarm refuses to surface a suggestion until four specialized agents agree it's grounded and safe.

---

## Architecture Diagram

> Rendered natively by GitHub (Mermaid).

```mermaid
flowchart TD
    U([User Request]) -->|"POST /swarm/meetup or /swarm/connections"| P

    subgraph SWARM["🤖 Agent Swarm — lib/agentSwarm.ts"]
        P["🟦 Planner (Orchestrator)<br/>• Decomposes request<br/>• Creates TaskPlan"]
        R["🟨 Researcher<br/>• Connection graph + proximity<br/>• Venues at user↔connection MIDPOINT<br/>• Uber H3 spatial index"]
        E["🟩 Executor<br/>• Azure AI Foundry (Llama-3.3-70B)<br/>• 2–4 suggestions, grounded in ResearchData"]
        C["🟥 Critic (Validator)<br/>• Specificity + grounding check<br/>• Azure AI Content Safety<br/>• Adversarial review"]
        H([👤 Human Approval])

        P -->|TaskPlan| R
        R -->|ResearchData| E
        E -->|SuggestionOutput| C
        C -->|"REJECTED + issues[]"| E
        C -->|"after 3 attempts"| H
        H -->|"approve / reject + feedback"| E
    end

    C -->|APPROVED| F([✅ Final Result + Full Trace])

    subgraph INFRA["Infrastructure"]
        DB[(PostgreSQL)]
        REDIS[(Redis Blackboard<br/>Upstash · rediss://)]
        MQ[RabbitMQ Event Bus]
    end

    R --> DB
    R --> FSQ[Foursquare Places API]
    SWARM <-->|SwarmState| REDIS
```

### System Architecture

```mermaid
flowchart LR
    iOS["📱 iOS Client"] --> NGINX[Nginx :80]
    NGINX --> API

    subgraph API["API Server — Fastify 5"]
        R_SWARM["/swarm/*"]
        R_AST["/assistant/chat"]
        R_AI["/ai/*"]
        R_MSG["/messaging/* (SSE)"]
    end

    subgraph WORKERS["Workers"]
        WL["location overlap"]
        WP["push notifications"]
        WM["offline messaging"]
    end

    API --> DB[(PostgreSQL)]
    API --> REDIS[(Redis)]
    API -->|publish| MQ[RabbitMQ app.events]
    MQ --> WL & WP & WM
    R_SWARM & R_AST & R_AI --> AZURE["Azure AI Foundry<br/>Llama-3.3-70B-Instruct"]
```

---

## Agent Constitution (Rules of Engagement)

The full constitution — each agent's Role, Goal, Tooling, and Handoff rules — lives in **[`agents.md`](agents.md)**. Summary of the rules every run must obey:

1. **No fabrication** — the Executor may only reference `connectionId`s and venue names present in `ResearchData`; the Critic rejects anything else.
2. **Specificity** — every meetup suggestion must name a specific person *and* a specific venue at a specific time. Generic suggestions are rejected.
3. **Privacy / data-minimization** — only first names, interests, and coarse midpoint location reach the model. No last names, contact info, or precise GPS. Only **mutually-accepted** connections are resolvable.
4. **Safety first** — the Critic rejects unsafe/inappropriate content; Azure AI Content Safety is integrated as an additional gate.
5. **Adversarial loop** — on rejection, the Critic returns specific `issues[]`; the Executor must address them. Max 3 attempts.
6. **Human-in-the-loop** — after 3 rejections the swarm pauses (`phase = "awaiting_human"`) for approval via `POST /swarm/:runId/approve`.
7. **Full traceability** — every step appends an `AgentTrace` (agent, timing, input/output summary, status); retrievable via `GET /swarm/trace/:runId`.
8. **Fail gracefully** — Planner falls back to a default plan; Critic fails open; errors surface as `phase = "error"` rather than crashing.

| Agent | Color | Responsibility |
|---|---|---|
| **Planner** | 🟦 Cyan | Orchestrator — decomposes the request into a TaskPlan |
| **Researcher** | 🟨 Yellow | Fetches connections, proximity signals, and **midpoint-grounded** venues |
| **Executor** | 🟩 Green | Generates suggestions grounded strictly in ResearchData (Azure/Llama) |
| **Critic** | 🟥 Red | Adversarial validator + Content Safety — rejects weak/unsafe output, loops back up to 3× |

---

## AI Tools Disclosed

Every Microsoft / external AI service used:

| Service | Where it's used |
|---|---|
| **Azure AI Foundry** — Llama-3.3-70B-Instruct (serverless, OpenAI-compatible) | The reasoning engine for **all four swarm agents** and the conversational assistant (`lib/azureClient.ts`, `lib/aiClient.ts`). |
| Managed Redis (Upstash, `rediss://`) | The swarm "blackboard" — shared `SwarmState` persistence (`lib/redis.ts`). Any managed Redis works. |
| **Azure AI Content Safety** | Integrated into the Critic agent as a configurable safety gate. |
| Foursquare Places API | Real venue data for the Researcher (`lib/foursquareClient.ts`). |
| Uber H3 | Privacy-preserving spatial indexing (coarse hex cells, never raw GPS). |
| n8n (automation layer) | Orchestrates the events-scraper and meetup workflows (`n8n-workflows/`). |

> **Orchestration note:** the swarm is a **custom TypeScript agent loop** (`lib/agentSwarm.ts`) inspired by Semantic Kernel handoff patterns — not a third-party framework dependency.

---

## Swarm API

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/swarm/meetup` | Run the full 4-agent meetup planning swarm |
| `POST` | `/swarm/connections` | Run the 4-agent connection suggestion swarm |
| `GET` | `/swarm/trace/:runId` | Inspect the full agent thought process (reads from Redis) |
| `POST` | `/swarm/:runId/approve` | Human-in-the-loop: approve or reject with feedback |
| `GET` | `/swarm/status` | LLM provider health check |

All swarm endpoints require `Authorization: Bearer <JWT>`.

**Validated response** (live run, Azure AI Foundry / Llama-3.3-70B):
```json
{
  "success": true,
  "runId": "53f68714-6961-428d-8cc6-dda876fc81bd",
  "phase": "complete",
  "llmProvider": "azure",
  "supervisor": { "approved": true, "attempts": 1, "lastFeedback": "All suggestions meet the required criteria" },
  "result": {
    "taskType": "meetup",
    "meetupSuggestions": [
      { "type": "detailed", "connectionId": "uuid", "connectionName": "Pooja", "title": "Coffee & catch-up", "place": "100 Feet Road, Chattarpur", "time": "This Saturday, 3pm", "text": "..." }
    ]
  },
  "trace": [
    { "agent": "planner",    "status": "completed", "durationMs": 6071, "outputSummary": "intent=\"plan meetup\", tasks=4" },
    { "agent": "researcher", "status": "completed", "durationMs": 2081, "outputSummary": "5 connections, 4 venues (midpoint-grounded)" },
    { "agent": "executor",   "status": "completed", "durationMs": 11108, "outputSummary": "3 suggestions", "attempt": 1 },
    { "agent": "critic",     "status": "approved",  "durationMs": 3995, "outputSummary": "APPROVED", "attempt": 1 }
  ]
}
```

---

## Setup

### Prerequisites
- **Docker** + Docker Compose (recommended path — runs the whole stack)
- Or: **Node.js 20+** for local dev
- A **PostgreSQL** database and a **Redis** instance (managed `rediss://` works)
- An **Azure AI Foundry** deployment (Llama-3.3-70B-Instruct or compatible)
- API keys: Foursquare (venues); optional APNs (push), n8n (automation)

### Installation
```bash
git clone <repo-url>
cd main-logic
npm install

# Configure environment — copy the template and fill in real values
cp .env.example .env
#   (edit .env — never commit it)
```

### Running the Swarm

**Option A — Full stack with Docker (recommended):**
```bash
# Builds the API image and starts api + workers + rabbitmq + n8n + nginx
docker compose -f docker-compose.prod.yml up -d --build

# Verify the swarm is live on Azure
curl -s http://localhost/swarm/status
# → {"success":true,"llmProvider":"azure","azureConfigured":true,"deployment":"Llama-3.3-70B-Instruct"}
```

**Option B — Local dev:**
```bash
docker compose up -d            # RabbitMQ only
npm run dev                     # API with hot reload on :3000
```

**Run a swarm and watch the agents collaborate:**
```bash
# Mint a short-lived test token (inside the running api container)
TOK=$(docker exec mainlogic-api node -e "const jwt=require('jsonwebtoken');process.stdout.write(jwt.sign({sub:'<USER_UUID>',phone:'+0000000000',type:'access'},process.env.JWT_SECRET,{expiresIn:'2h'}))")

# Trigger the meetup swarm (via the nginx gateway on :80)
curl -s -X POST http://localhost/swarm/meetup -H "Authorization: Bearer $TOK" | jq '{phase, llmProvider, supervisor}'

# Watch the colour-coded agent conversation in real time
docker compose -f docker-compose.prod.yml logs -f --tail=0 api | grep --line-buffered -E "PLANNER|RESEARCHER|EXECUTOR|CRITIC|SWARM"
```

---

## Project Structure

```
├── agents.md              ← Swarm Constitution (Rules of Engagement)
├── .env.example           ← Environment template (no secrets)
├── lib/
│   ├── agentSwarm.ts      ← 4-agent swarm (Planner, Researcher, Executor, Critic)
│   ├── azureClient.ts     ← Azure AI Foundry client
│   ├── aiClient.ts        ← Assistant + connection/interest AI (Azure)
│   ├── connectionContext.ts ← Accepted-connection resolution + midpoint() helper
│   └── ...
├── routes/
│   ├── swarm.ts           ← /swarm/* endpoints
│   ├── assistant.ts       ← /assistant/chat (connection-aware, tool-calling)
│   └── ...
├── shared/                ← E2EE (PQXDH + ML-KEM-768), H3, auth
├── workers/               ← RabbitMQ consumers
├── n8n-workflows/         ← Automation layer
└── supabase/migrations/   ← Database schema
```

---

## Tech Stack

| Layer | Technology |
|---|---|
| API | Fastify 5 + TypeScript (ES2022, strict) |
| AI Orchestration | Custom agent swarm — `lib/agentSwarm.ts` |
| LLM | **Azure AI Foundry — Llama-3.3-70B-Instruct** (Azure-only) |
| State / Blackboard | Managed Redis (Upstash `rediss://`) |
| Safety | Azure AI Content Safety (Critic gate) |
| Database | PostgreSQL |
| Cryptography | Noble.js — X25519, Ed25519, ML-KEM-768, AES-256-GCM |
| Messaging | RabbitMQ topic exchange · Server-Sent Events |
| Location / Venues | Uber H3 spatial indexing · Foursquare Places API |
| Deploy | Docker Compose (api + 3 workers + rabbitmq + n8n + scraper + nginx) |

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
<https://dev.api.zuddle.click/grafana/> (serving Grafana's built-in login UI).
Nginx injects `X-App-Env` (`dev` on `dev.api.zuddle.click`, `prod` on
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

---

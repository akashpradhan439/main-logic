# Deployment (Ubuntu/Debian VM)

## Local development (RabbitMQ)

To run RabbitMQ locally for testing:

```bash
docker compose up -d
```

- **AMQP**: `localhost:5672` — your app’s default `RABBITMQ_URL` (`amqp://localhost`) works; RabbitMQ allows `guest`/`guest` from localhost.
- **Management UI**: http://localhost:15672 (login: `guest` / `guest`)

Then start the API and workers as usual (`npm run dev`, `npm run worker:location`, `npm run worker:notifications`). Stop with `docker compose down`.

---

## RabbitMQ (production VM)

1. **Install and configure** (on the VM):
   ```bash
   export RABBITMQ_PASSWORD='your-strong-password'
   sudo ./deploy/rabbitmq-setup.sh
   ```
   Optional env: `RABBITMQ_VHOST=/mainlogic`, `RABBITMQ_USER=mainlogic`.

2. **Config**: `deploy/rabbitmq.conf` is copied to `/etc/rabbitmq/rabbitmq.conf` (localhost-only AMQP). Management UI is enabled; bind to localhost and use an SSH tunnel to access it.

3. **App env**: Set `RABBITMQ_URL=amqp://mainlogic:<password>@127.0.0.1:5672/mainlogic` (and other required envs) for the API and workers.

## Systemd services

**Initial setup (run once on the VM):**

1. Install and start RabbitMQ first (see above).
2. Create env file `/etc/mainlogic/env` (root-readable only) with at least:
   `PORT`, `JWT_SECRET`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `RABBITMQ_URL`, and optionally `APNS_*`, `LOG_LEVEL`.
   ```bash
   sudo touch /etc/mainlogic/env && sudo chmod 600 /etc/mainlogic/env
   ```
3. Run the setup script (creates user, `/opt/mainlogic`, installs units, enables and starts services):
   ```bash
   sudo ./deploy/setup-services.sh
   ```
4. Deploy your built app to `/opt/mainlogic` (e.g. `dist/`, `package.json`, `node_modules`), then:
   ```bash
   sudo chown -R mainlogic:mainlogic /opt/mainlogic
   sudo systemctl start mainlogic-api mainlogic-worker-location mainlogic-worker-notifications
   ```
   If you already deployed before running the script, the script will have started the services for you.

**Manual steps (if you prefer not to use the script):** create user and dir, copy `deploy/systemd/*.service` to `/etc/systemd/system/`, then `daemon-reload`, `enable`, and `start` the three units as above.

The API handles `SIGTERM`/`SIGINT` for graceful shutdown; systemd units use `TimeoutStopSec=30` and `KillSignal=SIGTERM`.

## Metrics (independent Prometheus stack)

The application deployment and observability stack have separate lifecycles.
The deployment hook only starts `docker-compose.prod.yml`; it does not upgrade,
restart, or otherwise manage Prometheus. API and worker `/metrics` endpoints are
available only over the shared Docker network and are not host-published.
Nginx explicitly returns 404 for public `/metrics` paths.

Create the shared network once before starting either Compose project:

```bash
docker network create mainlogic-observability
```

Start or update the app as usual, then start the independent monitoring stack:

```bash
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f observability/docker-compose.yml up -d
```

Stop or update monitoring without touching the application:

```bash
docker compose -f observability/docker-compose.yml down
docker compose -f observability/docker-compose.yml pull
docker compose -f observability/docker-compose.yml up -d
```

Prometheus scrapes these Docker DNS targets every 15 seconds:

| Target | Endpoint | Metrics |
|---|---|---|
| `api:3000` | `/metrics` | HTTP request count, non-2xx errors, duration plus existing business counters |
| `worker-location:9091` | `/metrics` | Queue count/failures/duration and proximity matches |
| `worker-notifications:9092` | `/metrics` | Queue count/failures/duration and notification outcomes |
| `worker-messaging:9093` | `/metrics` | Queue count/failures/duration and notification outcomes |
| `node-exporter:9100` | `/metrics` | Host OS metrics (CPU, memory, filesystem, network) |

Prometheus retains 15 days of samples in the persistent `prometheus_data`
volume. Node Exporter reports host-level OS metrics; it does not provide
per-container resource metrics. No Prometheus or exporter port is published on
the host. Access Prometheus from a container on `mainlogic-observability` or
through a separately configured private access method; do not expose it
publicly. The Node Exporter container mounts host `/proc`, `/sys`, and `/` read
only to collect host metrics.

Counters are in-memory and reset when an API or worker process restarts. Use
Prometheus counter functions such as `rate()` or `increase()` to account for
resets rather than interpreting a raw decrease as negative work. HTTP request
labels use method, Fastify route template, and exact status code; unmatched
routes use a fixed `unmatched` label. Raw paths, query strings, and user data
are never labels. API error responses are defined as statuses outside the 2xx
range and exported as `http_errors_total`. `/metrics` requests are excluded
from API HTTP request metrics.

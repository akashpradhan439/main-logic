# Deployment (Ubuntu/Debian VM)

## GitHub Actions CI/CD (Oracle VM)

Pushes and pull requests to `main` run [`.github/workflows/ci-cd.yml`](../.github/workflows/ci-cd.yml):

1. **CI (`ci` job):** runs `npm ci`, `npx tsc --noEmit`, unit tests (`SKIP_REDIS=true SKIP_RABBITMQ=true`), and `npm run build` on GitHub's runner — keeping test/install load off the Oracle VM.
2. **CD (`deploy` job):** on `push` to `main` (or manual `workflow_dispatch`) after CI passes, ships a `git bundle` over SSH to the Oracle VM, updates `/opt/mainlogic.git` (`refs/heads/main`) via `git fetch` (so it does **not** trigger the legacy `post-receive` hook), checks out the commit into `/opt/mainlogic` (preserving untracked `.env`, `observability/.env`, and `certbot/`), and runs `docker compose -f docker-compose.prod.yml up -d --build` with 3 retries and rollback on failure. The observability stack remains independent and untouched.

### Required GitHub Secrets

Add these in **GitHub repo → Settings → Secrets and variables → Actions**:

| Secret | Required | Description |
|---|---|---|
| `ORACLE_HOST` | Yes | Public IP or hostname of the Oracle VM |
| `ORACLE_USER` | Yes | SSH user on the VM (e.g., `ubuntu` or `opc`) |
| `ORACLE_SSH_KEY` | Yes | Full contents of the Oracle VM SSH private key file |
| `ORACLE_SSH_PORT` | No | SSH port (defaults to `22`) |
| `ORACLE_SSH_KNOWN_HOSTS` | No | Output of `ssh-keyscan -p 22 -H <ORACLE_HOST>` to pin strict host key checking |
| `ORACLE_GIT_DIR` | No | Bare git repo path on the VM (defaults to `/opt/mainlogic.git`) |
| `ORACLE_TARGET_DIR` | No | App checkout / Compose directory (defaults to `/opt/mainlogic`) |

### Notes on the legacy `post-receive` hook

- Ensure `ORACLE_USER` has read/write access to `/opt/mainlogic` and `/opt/mainlogic.git`, and permission to run `docker compose`.
- Because Actions uses `git fetch` from an uploaded bundle, it works for both public and private GitHub repos without adding a GitHub deploy key to the VM, and it will not double-trigger `/opt/mainlogic.git/hooks/post-receive`.
- Once you confirm GitHub Actions deploys cleanly, you can optionally disable the legacy hook on the VM so accidental manual `git push` commands don't run a competing deploy:
  ```bash
  chmod -x /opt/mainlogic.git/hooks/post-receive
  ```

---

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

## Metrics, logs & dashboards (independent observability stack)

The application deployment and observability stack have separate lifecycles.
The deployment hook only starts `docker-compose.prod.yml`; it does not upgrade,
restart, or otherwise manage Prometheus, Loki, Alloy, or Grafana. API and
worker `/metrics` endpoints are available only over the shared Docker network
and are not host-published. Nginx explicitly returns 404 for public `/metrics`
paths and is the only public entry point to Grafana.

Create the shared network once before starting either Compose project:

```bash
docker network create mainlogic-observability
```

### Grafana credentials

Grafana uses its built-in login form; sign-up and anonymous access are disabled.
Create the observability env file once on the VM and replace the placeholder
password with a strong secret:

```bash
cp observability/.env.example observability/.env
chmod 600 observability/.env
# edit observability/.env: GF_SECURITY_ADMIN_PASSWORD is required;
# GF_SECURITY_ADMIN_USER and GF_SERVER_ROOT_URL are optional.
```

`GF_SECURITY_ADMIN_PASSWORD` is mandatory: Compose interpolation fails before
Grafana can start, so the service can never boot with a default admin password.
Compose loads `observability/.env` because the observability Compose file is the
project file for that stack.

Start or update the app as usual, then start the independent monitoring stack:

```bash
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f observability/docker-compose.yml up -d
```

Open <https://dev.api.zuddle.click/grafana/> and sign in with the credentials from
`observability/.env`. Prometheus is provisioned as the default datasource and
Loki is provisioned for container logs, with the Git-tracked `MainLogic Overview`
and `MainLogic Logs` dashboards loaded read-only from
`observability/grafana/provisioning/dashboards/`. None of Prometheus (9090),
Loki (3100), Alloy (12345), or Grafana (3000) publishes a host port.

Stop or update monitoring without touching the application:

```bash
docker compose -f observability/docker-compose.yml down
docker compose -f observability/docker-compose.yml pull
docker compose -f observability/docker-compose.yml up -d
```

Prometheus retains 15 days of samples in `prometheus_data`, Loki retains 15 days
of logs in `loki_data`, Alloy persists container read positions in `alloy_data`,
and Grafana keeps its database in `grafana_data`. Node Exporter reports
host-level OS metrics; it does not provide per-container resource metrics. No
Prometheus, Loki, Alloy, Grafana, or exporter port is published on the host.

### Container logs & `request_id` correlation (dev only, Loki + Alloy)

Grafana Alloy mounts `/var/run/docker.sock` read-only (`user: "0"`) and reads
stdout/stderr logs from `mainlogic-*` containers (excluding `mainlogic-loki`
and `mainlogic-alloy` to prevent feedback loops). Only logs tagged `env="dev"`
(originating from `dev.api.zuddle.click`) are forwarded to Loki; all `prod` and
untagged logs are dropped in Alloy before storage. Stream labels are kept
low-cardinality (`container`, `service`, `project`, `stream`, `env`), while Nginx
`request_id` / `host`, HTTP `status_code`, Fastify `reqId`, and worker
`requestId` values are attached as Loki structured metadata.

Nginx maps `Host` (`dev.api.zuddle.click` → `dev`, everything else → `prod`),
logs `host=$host app_env=$app_env`, and overwrites `X-App-Env` before proxying
to `api:3000`. Fastify and RabbitMQ workers attach `env` (`dev` | `prod`) to
request-scoped logs so Alloy keeps only `dev` logs and prevents spoofed headers
on `api.zuddle.click`.

To trace a dev request across Nginx, Fastify API, and RabbitMQ workers in Grafana:
1. Open **MainLogic Logs** (or click **Open Live Tail (Explore)** /
   **Open Non-200 Live Tail (Explore)**) at
   <https://dev.api.zuddle.click/grafana/>.
2. Use the **Status** filter (`All`, `Non-200`, `4xx/5xx`, `200 only`) to narrow
   to non-200 HTTP responses, and paste the `request_id` into the **Request ID**
   filter (or run `{container=~"mainlogic-.*", env="dev"} | request_id="<id>"`).

Validate Alloy's configuration on the VM with:

```bash
docker run --rm \
  -v "$PWD/observability/alloy/config.alloy:/etc/alloy/config.alloy:ro" \
  grafana/alloy:v1.7.5 validate /etc/alloy/config.alloy
```

### Nginx changes

Nginx joins both the application `default` network and
`mainlogic-observability`, so it can reach `api:3000` and `grafana:3000`.
Grafana is exposed **only** on `dev.api.zuddle.click` (removed from
`api.zuddle.click`). The `/grafana/` location uses Docker DNS at request time;
Nginx still starts cleanly when the observability stack is stopped, and requests
return 502 until Grafana is available. On `dev.api.zuddle.click`, port 80
redirects `/grafana*` to HTTPS (in addition to `/` redirect and ACME challenge
handling); requests to `/grafana` on HTTPS are redirected to `/grafana/`.

Before reloading Nginx on the VM, ensure DNS for `dev.api.zuddle.click` points
to the VM and issue its Let's Encrypt certificate under
`/opt/mainlogic/certbot/conf/live/dev.api.zuddle.click/`. Then validate `nginx.conf`
before reloading:

```bash
docker run --rm \
  -v "$PWD/nginx.conf:/etc/nginx/nginx.conf:ro" \
  -v /opt/mainlogic/certbot/conf:/etc/letsencrypt:ro \
  nginx:alpine nginx -t
docker compose -f docker-compose.prod.yml exec nginx nginx -s reload
```

Prometheus scrapes these Docker DNS targets every 15 seconds:

| Target | Endpoint | Metrics |
|---|---|---|
| `api:3000` | `/metrics` | HTTP request count, non-2xx errors, duration plus existing business counters |
| `worker-location:9091` | `/metrics` | Queue count/failures/duration and proximity matches |
| `worker-notifications:9092` | `/metrics` | Queue count/failures/duration and notification outcomes |
| `worker-messaging:9093` | `/metrics` | Queue count/failures/duration and notification outcomes |
| `node-exporter:9100` | `/metrics` | Host OS metrics (CPU, memory, filesystem, network) |

Access Prometheus only from a container on `mainlogic-observability` or through
a private access method; do not publish it publicly. The Node Exporter container
mounts host `/proc`, `/sys`, and `/` read only to collect host metrics.

Counters are in-memory and reset when an API or worker process restarts. Use
Prometheus counter functions such as `rate()` or `increase()` to account for
resets rather than interpreting a raw decrease as negative work. HTTP request
labels use method, Fastify route template, and exact status code; unmatched
routes use a fixed `unmatched` label. Raw paths, query strings, and user data
are never labels. API error responses are defined as statuses outside the 2xx
range and exported as `http_errors_total`. `/metrics` requests are excluded
from API HTTP request metrics.

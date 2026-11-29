# Local stack with Docker Compose

[Back to Deployment index](README.md) · Previous: [Frontend containers and nginx](frontend-containers-and-nginx.md) · Next: [Configuration and secrets](configuration-and-secrets.md)

> **Docker Compose** (technical term): a tool that reads one YAML file describing several containers (services), their networks, volumes, settings and start order, and runs them together.
> In plain words: the whole restaurant (kitchen, fridge, cashier, delivery van) set up on your desk with one command, `./stack.sh start`.

The compose stack is the **production images** running with **development settings**. That is deliberate: what you test locally is the same image that would ship, so "it worked locally" means something.

---

## 1. The service map

[docker-compose.yml](../../docker-compose.yml) defines 11 services:

| Service | Image | Host port → container | Profile | Healthcheck | Role |
|---|---|---|---|---|---|
| `postgres` | `postgres:16-alpine` | 5433 → 5432 | (always) | `pg_isready` | Database |
| `redis` | `redis:7-alpine` | 6379 → 6379 | (always) | `redis-cli ping` | Optional cache and shared rate-limit counters |
| `keycloak` | `quay.io/keycloak/keycloak:26.0` | 8080 → 8080 | (always) | none | Identity provider (staff and customer realms) |
| `redpanda` | Redpanda v24.2.7 | 19092 → 19092 | `kafka`, `app` | `rpk cluster health` | Kafka-compatible event bus |
| `objectstore` | SeaweedFS | 8333 → 8333 | `storage`, `app` | `wget` cluster status | S3-compatible storage |
| `clamav` | `clamav/clamav-debian:stable` | 3310 → 3310 | `storage`, `app` | `PING`/`PONG` | Malware scanner |
| `mail` | GreenMail 2.1.2 | 3025, 3143 | `mail`, `app` | none | SMTP + IMAP test server |
| `migrate` | built from `apps/api/Dockerfile` | — | `app` | — | Runs migrations once, then exits |
| `api` | built from `apps/api/Dockerfile` | 3000 → 3000 | `app` | none | The API |
| `web` | built from `apps/web/Dockerfile` | 5173 → 8080 | `app` | none | Staff console |
| `portal` | built from `apps/portal/Dockerfile` | 5174 → 8080 | `app` | none | Customer portal |

Why the odd host ports? **5433** avoids clashing with a Postgres you may already run on 5432. **19092** avoids the usual Kafka 9092 (which another project on this machine uses). **5173/5174** match the Vite dev-server ports, so the Keycloak redirect URIs (`http://localhost:5173/*`) work whether you run the console in a container or with `npm run dev`.

---

## 2. Profiles: which services start

> **Profile** (technical term): a label on a service that makes it start only when that profile is requested.
> In plain words: optional sections of the menu. A plain `docker compose up` serves only the always-on dishes.

Measured with `docker compose config --services`:

| Command | Services started |
|---|---|
| `docker compose up -d` | `postgres`, `redis`, `keycloak` |
| `docker compose --profile kafka up -d` | + `redpanda` |
| `docker compose --profile app up -d` | **all 11** (`app` is listed on every optional service) |

The plain command is for **running the API on your host** with `npm run start:dev` against containerised infrastructure. `--profile app` is the **full containerised application**. That's why [stack.sh](../../stack.sh#L20) wraps every command as `docker compose --profile app "$@"`. Forgetting the profile is the most common local mistake: you'd see the database running and wonder where the API is.

---

## 3. Start order: `depends_on` and healthchecks

```mermaid
flowchart LR
  PG["postgres<br/>healthy"] -->|service_healthy| MIG["migrate<br/>exits 0"]
  MIG -->|service_completed_successfully| API["api<br/>started"]
  RD["redis healthy"] -->|service_healthy| API
  RP["redpanda healthy"] -->|service_healthy| API
  S3["objectstore healthy"] -->|service_healthy| API
  AV["clamav started"] -->|service_started| API
  ML["mail started"] -->|service_started| API
  API -->|service_started| WEB["web"]
  API -->|service_started| POR["portal"]
```

| Condition | Plain meaning | Used for | Why that strength |
|---|---|---|---|
| `service_healthy` | Wait until the target's healthcheck passes. | Postgres before `migrate`; Redis, Redpanda, object store before `api`. | Connecting to Postgres before it accepts connections would fail the migration. |
| `service_completed_successfully` | Wait until the target **exited with code 0**. | `migrate` before `api`. | **Schema first, code second**: the same rule as the Helm pre-upgrade hook. If a migration fails, the API never starts on a half-migrated database. |
| `service_started` | Just wait until it was started. | ClamAV, mail; `web`/`portal` after `api`. | ClamAV takes minutes to load signatures and the API's scan worker simply retries, so waiting would only slow start-up. The web containers don't talk to the API server-side at all; the order is cosmetic. |

Keycloak isn't in the API's `depends_on`: the API fetches signing keys (JWKS) lazily on the first authenticated request, so it starts fine without Keycloak. That's also why `stack.sh` waits for Keycloak separately before declaring "ready".

### Healthcheck fields

```yaml
healthcheck:
  test: ["CMD-SHELL", "pg_isready -U case_user -d case_platform"]
  interval: 5s
  timeout: 5s
  retries: 12
```

| Field | Plain meaning | What to choose | What goes wrong if wrong |
|---|---|---|---|
| `test` | Command run **inside** the container; exit 0 = healthy. `CMD-SHELL` runs it through `/bin/sh`; `CMD` runs it directly. | A cheap check of real readiness (`pg_isready`, not just "port open"). | A check that passes too early lets dependants start against a not-ready service. |
| `interval` | How often to run it. | Seconds for local stacks. | Too long = slow start-up. |
| `timeout` | How long one check may take. | Shorter than `interval`. | A hanging check counts as a failure only after the timeout. |
| `retries` | Consecutive failures before `unhealthy`. | 12 × 5 s = one minute of grace for Postgres. | Too few = flapping on a slow laptop. |
| `start_period` | Grace time during which failures don't count (ClamAV: 60 s). | Long for slow starters. | ClamAV would be marked unhealthy while still downloading signatures. |

---

## 4. The application services, line by line

### 4.1 `migrate`: a one-shot container

[docker-compose.yml#L89-L95](../../docker-compose.yml#L89-L95):

```yaml
migrate:
  profiles: ["app"]
  build: { context: ., dockerfile: apps/api/Dockerfile }
  command: ["node", "scripts/migrate.mjs"]
  environment: { DATABASE_URL: "postgresql://case_user:case_password@postgres:5432/case_platform" }
  depends_on: { postgres: { condition: service_healthy } }
  restart: "no"
```

| Key | Plain meaning |
|---|---|
| `build` | Build the image from this Dockerfile with the repo root as context (the same image as `api`). |
| `command` | Override the image's `CMD`: run the migration script instead of the server. |
| `DATABASE_URL` | Host `postgres` = the compose service name, port 5432 = the **container** port (5433 is only the laptop's mapping). |
| `restart: "no"` | Never restart: it's meant to finish. |

Locally the migration runs as `case_user`, the database superuser created by the Postgres image. Production splits this into an **owner** account for migrations and a **restricted** account for the API ([database in deployment](database-in-deployment.md)).

### 4.2 `api`: production mode with development settings

[docker-compose.yml#L97-L155](../../docker-compose.yml#L97-L155). The security-relevant lines:

```yaml
read_only: true
tmpfs: ["/tmp"]
cap_drop: ["ALL"]
environment:
  ALLOW_DEV_SETTINGS: "true"
  ...
```

| Key | Plain meaning | Why |
|---|---|---|
| `read_only: true` | Container root filesystem is read-only. | Same as `readOnlyRootFilesystem` in Helm: local proves the image works that way. |
| `tmpfs: ["/tmp"]` | An in-memory writable `/tmp`. | Libraries write temp files. |
| `cap_drop: ["ALL"]` | No Linux capabilities. | Matches Helm. |
| `ALLOW_DEV_SETTINGS: "true"` | Tells the safety guard "I know these are development values". | The image sets `NODE_ENV=production`, and the local stack uses the dev Keycloak realm and public demo secrets, which the guard would otherwise reject ([configuration and secrets](configuration-and-secrets.md#2-the-production-safety-guard)). **Never set this in a real deployment.** |
| `RATE_LIMIT_PER_MINUTE: "${RATE_LIMIT_PER_MINUTE:-600}"` | Use your shell's value if set, else 600. | **Variable interpolation** by compose itself, so a load test can run `RATE_LIMIT_PER_MINUTE=1000000 docker compose up -d api` without editing the file. |
| `OUTBOX_PUBLISHER: "kafka"`, `KAFKA_BROKERS: "redpanda:29092"` | Publish events to the local Redpanda on its **internal** listener. | Redpanda advertises `redpanda:29092` to containers and `localhost:19092` to your laptop ([L43-L46](../../docker-compose.yml#L43-L46)): a broker must hand each client an address *that client* can reach. |
| `WORKFLOW_TICK_MS: "30000"` | Scheduler every 30 s (default 60 s). | Faster feedback while testing SLA timers. |

There is **no `restart:` policy** on `api`. Combined with the [pool error finding](topology.md#finding-a-database-restart-crashes-the-api), restarting the Postgres container leaves the API stopped until `./stack.sh start`.

### 4.3 `web` and `portal`

[docker-compose.yml#L157-L189](../../docker-compose.yml#L157-L189): read-only, no capabilities, three tmpfs folders owned by uid 101 ([why each](frontend-containers-and-nginx.md#5-read-only-root-filesystem-the-three-writable-folders)), and the runtime config as environment variables. `API_URL` is the **browser's** view (`http://localhost:3000/v1`), because `config.js` runs in the browser, not in the container.

---

## 5. Data: what survives what

| Data | Where it lives | `./stack.sh stop` | `./stack.sh down` | `./stack.sh reset` (`down -v`) |
|---|---|---|---|---|
| Tickets, audit trail, everything in Postgres | named volume `postgres_data` | kept | kept | **deleted** |
| Uploaded files | named volume `objectstore_data` | kept | kept | **deleted** |
| Keycloak users, sessions, **OTP/MFA you set up** | inside the Keycloak container (dev mode, embedded database) | kept | **lost**: users are re-imported with **new IDs** | lost |
| Redis cache and rate-limit counters | container memory | kept (paused) | lost (harmless; cache repopulates and counters reset) | lost |
| Redpanda topics | inside the container | kept | lost | lost |

The Keycloak row is the subtle one. `start-dev` keeps its data in the container's own filesystem, and `--import-realm` re-creates users from [infra/keycloak](../../infra/keycloak/) on a fresh container. New user IDs (the token `sub` claim) mean tickets assigned to the old IDs no longer match the "same" user. That's why [stack.sh#L79-L83](../../stack.sh#L79-L83) warns you to prefer `stop`.

---

## 6. `stack.sh`, command by command

[stack.sh](../../stack.sh) is a thin wrapper so you don't need to remember flags.

| Command | Runs | Use it when | ✅ How you know it worked |
|---|---|---|---|
| `./stack.sh start` | `compose up -d`, then waits for Keycloak, API readiness and the console | Every morning. Builds images only if they don't exist yet. | It prints `Waiting for API ... ready` and the URL table |
| `./stack.sh stop` | `compose stop` | End of day. Nothing is deleted. | `./stack.sh status` shows `Exited` |
| `./stack.sh rebuild [svc]` | `compose up -d --build [svc]`, then waits | **After any code change**. Code is copied into images at build time, so a running container never sees your edits. | New container IDs; `migrate` re-runs first, so new migrations are applied |
| `./stack.sh restart [svc]` | `compose restart` | A container is stuck; no code change. | |
| `./stack.sh status` | `compose ps` | Is everything up? | All `Up`, infra `(healthy)` |
| `./stack.sh logs [svc]` | `compose logs -f --tail=100` | Debugging. Ctrl+C stops following. | |
| `./stack.sh down` | `compose down` | Rarely; resets Keycloak (see §5). | |
| `./stack.sh reset` | asks for `yes`, then `compose down -v` | Start from an empty database. | Next `start` re-runs every migration |

How `wait_for` works ([stack.sh#L23-L31](../../stack.sh#L23-L31)): up to 90 attempts, 2 s apart, of `curl -fsS` (`-f` = treat HTTP errors as failures, `-s` silent, `-S` still show errors). For the API it polls `/v1/health/ready`, so "ready" means the database is reachable, not just that the process started.

`set -euo pipefail` at the top makes the script stop at the first failing command, treat unset variables as errors, and fail a pipeline if any part fails, not just the last.

---

## 7. Everyday recipes

```bash
./stack.sh start                                      # everything; open http://localhost:5173
./stack.sh rebuild api                                # after changing API code
./stack.sh rebuild web                                # after changing console code
docker compose up -d postgres redis keycloak          # infra only, then: npm run start:dev --workspace=@bank-case/api
docker compose exec postgres psql -U case_user -d case_platform   # a SQL prompt
docker compose --profile app logs -f api | grep -i error           # follow API errors
npm run intake:simulate --workspace=@bank-case/api    # pretend an email arrived
docker compose up -d --force-recreate keycloak        # re-import realms after editing infra/keycloak/*.json
```

Demo sign-ins (development realm only): staff `local-supervisor`, `local-case-agent`, `local-auditor`, `local-admin`, `local-branch-agent`; customers `local-customer`, `local-customer-2`; password `local-dev-only-change-me`. Keycloak admin: `local-admin` / `local-admin-change-me`.

### Local service map

| Service | URL | Profile |
|---|---|---|
| Staff console | http://localhost:5173 | `app` |
| Customer portal | http://localhost:5174 | `app` |
| API | http://localhost:3000/v1 | `app` |
| Keycloak | http://localhost:8080 (admin at `/admin`) | default |
| PostgreSQL | `localhost:5433`, user `case_user` | default |
| Kafka-compatible broker | `localhost:19092` | `kafka` |
| Object storage (S3 API) | http://localhost:8333 | `storage` |
| ClamAV | `localhost:3310` | `storage` |
| Mail (SMTP 3025, IMAP 3143) | mailbox `cases` / `cases-secret` | `mail` |

---

## 8. Compose vs Kubernetes: the same idea, different words

| Concern | Compose | Helm / Kubernetes |
|---|---|---|
| Run migrations first | `migrate` + `service_completed_successfully` | `pre-install,pre-upgrade` hook Job |
| Read-only root | `read_only: true` | `readOnlyRootFilesystem: true` |
| Scratch folders | `tmpfs` | `emptyDir` with `sizeLimit` |
| No capabilities | `cap_drop: ["ALL"]` | `capabilities: { drop: ["ALL"] }` |
| Health | `healthcheck` (infra only) | startup / readiness / liveness probes |
| Restart on crash | none set on app services | always (pod restart policy) |
| Settings | `environment:` literals | values → env, credentials from a Secret |
| Service discovery | service name on the compose network | Service DNS name |
| Scaling | one of each | HPA 2-6 API pods |
| Routing | separate published ports, CORS | one host, path routing, no CORS for the console |

Next: [Configuration and secrets](configuration-and-secrets.md)

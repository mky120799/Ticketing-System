# Topology: what runs where

[Back to Deployment index](README.md) · Previous: [Concepts](concepts.md) · Next: [Container images](container-images.md)

Before any command, you need the map. This page answers four questions: **what pieces exist**, **how traffic moves between them**, **which pieces are required and what happens when each one fails** (measured), and **why the API can run as many copies as you like**.

---

## 1. The pieces

The platform ships **three images** and depends on **up to seven** outside services. Only two of those are mandatory.

| Piece | What it is | Ships from this repo? | Required? | Holds state? |
|---|---|---|---|---|
| **API** (`bank-case-api`) | NestJS on Fastify, Node 22. All business logic, the REST API under `/v1`, the SSE live stream, and background workers (outbox dispatcher, scheduler, email, scanner). | Yes: [apps/api/Dockerfile](../../apps/api/Dockerfile) | Yes | No |
| **Staff console** (`bank-case-web`) | React single-page app served as static files by nginx. | Yes: [apps/web/Dockerfile](../../apps/web/Dockerfile) | Yes | No |
| **Customer portal** (`bank-case-portal`) | Second React SPA for customers, also nginx. | Yes: [apps/portal/Dockerfile](../../apps/portal/Dockerfile) | Optional (`portal.enabled`) | No |
| **PostgreSQL 16** | The source of truth: tickets, audit chain, outbox, notifications, configuration, locks and leases. | No (the bank's managed Postgres) | **Yes** | **Yes** |
| **Identity provider (OIDC)** | Issues staff and customer tokens. Keycloak locally; the bank's IdP in production. | No | **Yes** (for anyone to sign in) | Yes (its own) |
| **Redis** | Optional configuration/compliance/authentication external-check cache plus shared global and portal rate-limit counters; reads fall back to PostgreSQL or the external authority, and rate limiting falls back or fails open if Redis is down. | No | No (the API remains available, with PostgreSQL/external-service fallback) | No (cache/counters only) |
| **Object storage (S3 API)** | Attachments and audit anchors. | No | No (uploads disabled without it) | **Yes** |
| **ClamAV** | Malware scanner for uploaded files. | No | No (files stay "pending scan") | No |
| **Kafka (or compatible)** | The bank's event bus; the outbox publishes to it. | No | No (`OUTBOX_PUBLISHER=log` just logs) | Yes (its own) |
| **SMTP / IMAP** | Outbound customer email, inbound email-to-ticket. | No | No | — |

> **Stateless app tier** (technical term): none of the three images keeps anything that matters on disk. In plain words: you can delete any API, web or portal container at any moment and start a new one; nothing is lost. That is what makes rolling updates, autoscaling and crash restarts safe.

---

## 2. Local topology (Docker Compose)

On a laptop, every piece runs as a container on one compose network. The browser reaches each one through a **published port** on `localhost`.

```mermaid
flowchart LR
  subgraph Laptop["Your laptop, browser"]
    B1["Staff console<br/>localhost:5173"]
    B2["Customer portal<br/>localhost:5174"]
  end
  subgraph Compose["Compose network: service names are DNS names"]
    WEB["web<br/>nginx :8080"]
    POR["portal<br/>nginx :8080"]
    API["api<br/>node :3000"]
    MIG["migrate<br/>runs once"]
    PG[("postgres :5432<br/>host 5433")]
    RD[("redis :6379")]
    KC["keycloak :8080"]
    RP[("redpanda :29092<br/>host 19092")]
    S3[("objectstore :8333")]
    AV["clamav :3310"]
    ML["mail SMTP 3025<br/>IMAP 3143"]
  end
  B1 -->|static files| WEB
  B2 -->|static files| POR
  B1 & B2 -->|"REST + SSE localhost:3000/v1"| API
  B1 & B2 -->|"OIDC login localhost:8080"| KC
  B2 -->|"presigned PUT localhost:8333"| S3
  MIG --> PG
  API --> PG & RD & RP & S3 & AV & ML
  API -->|"JWKS keys keycloak:8080"| KC
```

Things worth noticing, because each one is a classic deployment trap:

1. **The browser and the API reach Keycloak by different names.** The browser uses `localhost:8080`; the API, inside the network, uses `keycloak:8080`. A token's `iss` (issuer) claim must match exactly what the API expects, so compose sets a fixed `KC_HOSTNAME: http://localhost:8080` ([docker-compose.yml#L31-L33](../../docker-compose.yml#L31-L33)) and gives the API **two** settings: `OIDC_ISSUER` = the browser's URL, `OIDC_JWKS_URI` = the in-network URL ([L115-L118](../../docker-compose.yml#L115-L118)).
2. **Object storage also has two addresses**, for the same reason: `OBJECT_STORAGE_ENDPOINT=http://objectstore:8333` for the API, and `OBJECT_STORAGE_PUBLIC_ENDPOINT=http://localhost:8333` for the presigned URLs a browser will use ([L121-L122](../../docker-compose.yml#L121-L122)).
3. **Locally the console calls the API cross-origin** (`5173` → `3000`), so the API needs `CORS_ORIGIN` ([L111](../../docker-compose.yml#L111)), and the console's CSP must allow `http://localhost:3000` ([L171](../../docker-compose.yml#L171)). In production the ingress removes that need for the console (next section) but **not for the portal**.

---

## 3. Production topology (Kubernetes with the Helm chart)

```mermaid
flowchart TB
  U1["Staff browser"] -->|"https://cases.bank.example"| ING
  U2["Customer browser"] -->|"https://portal.bank.example"| ING
  subgraph K8s["Kubernetes namespace: cases"]
    ING["Ingress controller<br/>TLS, host and path routing"]
    ING -->|"/v1"| SAPI["Service api :80"]
    ING -->|"/ on cases host"| SWEB["Service web :80"]
    ING -->|"/ on portal host"| SPOR["Service portal :80"]
    SAPI --> A1["api pod"] & A2["api pod"]
    SWEB --> W1["web pod"] & W2["web pod"]
    SPOR --> P1["portal pod"] & P2["portal pod"]
    JOB["migrate Job<br/>Helm pre-install and pre-upgrade hook"]
    HPA["HPA 2 to 6 pods at 70 percent CPU"] -.-> A1
  end
  A1 & A2 --> PG[("Managed PostgreSQL<br/>with PITR")]
  JOB --> PG
  A1 & A2 --> EXT["Bank services:<br/>IdP 443, Kafka 9092, S3 443,<br/>Redis 6379, ClamAV, SMTP, IMAP"]
  U1 & U2 -->|OIDC| IDP["Bank IdP"]
```

The important design choice is **one host for staff**: `https://cases.bank.example/v1/...` goes to the API and every other path goes to the console ([ingress.yaml#L26-L27](../../deploy/helm/bank-case/templates/ingress.yaml#L26-L27)).

> **Same-origin routing** (technical term): the browser considers two URLs the "same origin" only if scheme, host and port all match. In plain words: because the console page and the API share `https://cases.bank.example`, the browser treats API calls as coming from the same site, so no **CORS** permission is needed and the console's CSP can say `connect-src 'self'`.

The **portal is on its own host** (`portal.bank.example`) and calls the API at `https://cases.bank.example/v1` ([portal.yaml#L31](../../deploy/helm/bank-case/templates/portal.yaml#L31)). That is **cross-origin**, so the API must list the portal's origin in `CORS_ORIGIN`. The chart's default leaves it empty. That's a real gap, covered in [network and edge → CORS](network-and-edge.md#5-cors-and-csp-the-portal-gap).

### Port map

| Hop | Port | Why that number |
|---|---|---|
| Browser → ingress | 443 | HTTPS |
| Ingress → Service | 80 (`http` port name) | Services expose a conventional port; the name `http` lets templates refer to it without numbers |
| Service → API container | 3000 | `PORT=3000`; above 1024, so a non-root process may bind it |
| Service → nginx container | 8080 | `nginx-unprivileged` listens on 8080 because uid 101 can't bind port 80 |
| API → Postgres | 5432 | |
| API → Redis / Kafka / ClamAV | 6379 / 9092 / 3310 | |

---

## 4. Dependencies: required vs optional, and what failure looks like (measured)

These behaviours were measured by running the real API image against a throwaway Postgres on a private Docker network (see [hands-on labs](hands-on-labs.md#lab-5-break-the-dependencies)).

| Situation | What the API did | Readiness (`/v1/health/ready`) | Liveness (`/v1/health/live`) | Verdict |
|---|---|---|---|---|
| Database **unreachable at start-up** (bad host name) | Started and listened anyway (the pool connects lazily). Still running after 10 s, no crash. | fails | 200 | Good: Kubernetes keeps it out of rotation until the database appears |
| Database **frozen** (`docker pause`) | Requests hang | hung until the client gave up (curl's 20 s limit); a Kubernetes probe would time out after 1 s and mark it **not ready** | 200 in 13 ms | Good |
| Database **restarted / failed over** (`docker stop` on Postgres) | **The whole process crashed** (exit 1): `Unhandled 'error' event` from `pg-pool` after Postgres sent `terminating connection due to administrator command` to idle connections | — | — | **Finding**: see below |
| **Redis stopped** while running | Kept serving; still ready (200) | 200 | 200 | Good: Redis is fail-open by design |
| Kafka, S3, ClamAV, SMTP down | Not part of readiness by design; their workers retry and metrics show the backlog ([observability](../observability/health-and-logs.md#1-probes)) | — | — | Good |

### Finding: a database restart crashes the API

The pool in [pg.service.ts#L8-L14](../../apps/api/src/database/pg.service.ts#L8-L14) has **no `error` listener**. In node-postgres, when the server closes an *idle* pooled connection (restart, failover, `pg_terminate_backend`, a network blip), the pool emits an `error` event; with no listener, Node turns it into an uncaught exception and the process exits.

What this means in each environment:

- **Kubernetes**: the container restarts (pods use `restartPolicy: Always`), so it self-heals in seconds. But a managed-database failover would crash **every API pod at once**, dropping every in-flight request and every SSE stream at the same moment.
- **Docker Compose**: the `api` service has **no `restart:` policy**, so it stays dead until you run `./stack.sh start` again.

The fix is one line plus a log:

```ts
// pg.service.ts: an idle client dying is expected during failover; the pool replaces it on next use.
this.pool.on('error', (error) => this.logger.warn(`Idle database connection lost: ${error.message}`));
```

The live-events `LISTEN` client already does the equivalent and reconnects with backoff ([live-events.service.ts#L84-L85](../../apps/api/src/live/live-events.service.ts#L84-L85)), so only the shared pool needs it. For compose, add `restart: unless-stopped` to `api`.

---

## 5. Why any number of API replicas is safe

> **Horizontal scaling** (technical term): running more identical copies instead of a bigger machine. In plain words: two cooks with the same recipe instead of one faster cook. It only works if the copies never step on each other.

Every piece of work that must happen **once** is coordinated through PostgreSQL, not through memory:

| Work | Coordination | Effect with 6 replicas |
|---|---|---|
| Outbox publishing | `FOR UPDATE SKIP LOCKED` claim + lease ([outbox](../outbox/how-it-works.md)) | Each event claimed by one replica |
| Scheduler (SLA timers, clocks, escalation, retention, audit verification) | `pg_try_advisory_lock(804232)` per tick ([workflow scheduler](../workflow/scheduler.md)) | One replica runs the tick; others skip |
| Audit chain appends | `pg_advisory_xact_lock(804231)` ([audit](../audit/event-model.md)) | One chain, correctly ordered |
| Auto-assignment | per-queue advisory lock | No double-assignment |
| Idempotency keys, intake ledger | unique constraints | One ticket per key |
| Live updates | `pg_notify` → every replica's own `LISTEN` → its own browsers ([live updates](../live-updates/README.md)) | Every browser hears every relevant event |
| Rate limiting | Redis-backed shared counters when `REDIS_URL` is configured; local per-pod counters otherwise | The API counter is shared only when Redis is configured and fails open if Redis is unavailable; keep a gateway limit as the authoritative outer control ([configuration](configuration-and-secrets.md#4-settings-that-change-with-replica-count)) |

Without Redis, global rate-limit counters are per-process and portal counters use PostgreSQL. With Redis, global and portal counters are shared and authentication external-check results are reused, while cached values remain non-authoritative and PostgreSQL/identity providers remain the source of truth.

Two more consequences of the stateless design:

- **No sticky sessions are needed.** Authentication is a bearer token checked on every request, and an SSE stream is bound to the pod it connected to; if that pod dies the browser reconnects (`retry: 5000`) to any pod and refetches ([live-events.controller.ts#L28](../../apps/api/src/live/live-events.controller.ts#L28)).
- **The database is the scaling ceiling.** Six API pods × a pool of 20 = up to 120 connections; PostgreSQL's default `max_connections` is 100. See [database in deployment → connection budget](database-in-deployment.md#6-the-connection-budget).

Next: [Container images](container-images.md)

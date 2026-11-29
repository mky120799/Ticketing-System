# Bank Case Platform

Security-first case-management and ticketing platform for banks: a modular monolith (NestJS API, React console, PostgreSQL) deployed single-tenant per bank, with jurisdiction rules, workflows and routing held as configuration. It uses PostgreSQL for authoritative ticket and append-only audit data, and Keycloak only as a **development OIDC provider**. The application does not create, store, or verify local passwords.

The design baseline, permission matrix, architecture boundaries, API strategy, phased plan, risks, and pilot acceptance boundary are documented in [`docs/architecture/architecture.md`](docs/architecture/architecture.md). The implemented slice and its deliberate production boundaries are in [`docs/project/first-increment.md`](docs/project/first-increment.md).

## Run locally

**Everything in containers (needs Docker):**

```bash
docker compose --profile app up -d --build     # database, Keycloak (staff + customer realms), Kafka-compatible broker, object store,
                                               # ClamAV, mail server, migrations, API, staff console, customer portal
open http://localhost:5173                     # staff console: sign in as local-supervisor (password below)
open http://localhost:5174                     # customer portal: sign in as local-customer
npm install && npm run intake:simulate --workspace=@bank-case/api   # or send a real email to cases@bank.test (SMTP localhost:3025)
```

Shortcut: `./stack.sh start | stop | rebuild | status | logs` wraps these commands (run `./stack.sh` for the full list).

**For development (hot reload):**

1. Copy `apps/api/.env.example` to `apps/api/.env` and `apps/web/.env.example` to `apps/web/.env`.
2. `docker compose up -d` starts PostgreSQL (published on `5433`), Redis and Keycloak.
3. `npm install`, then run migrations: `set -a; . apps/api/.env; set +a; npm run migration:run --workspace=@bank-case/api`.
4. `npm run dev:api` and `npm run dev:web`.

If you ran an earlier version, recreate Keycloak to import the current realm: `docker compose up -d --force-recreate keycloak`.

**Tests.** `npm test` (33 unit tests); `npm run test:e2e` (API boundary); `npm run test:integration --workspace=@bank-case/api` (database integration; needs a migrated, otherwise empty database). Suites that need live services are switched on with environment variables: `STORAGE_TEST=1` (object store + ClamAV), `EMAIL_TEST=1` (mail server), `ROLES_TEST=1` (a superuser connection, to prove the restricted database account), `KAFKA_TEST_BROKERS=localhost:19092`; start the services with `docker compose --profile app up -d`. Browser tests with accessibility checks: `cd e2e && npm install && npx playwright install chromium && npx playwright test` (see `e2e/README.md`). Load test: `loadtest/` (see `docs/operations/capacity.md`).

**Documentation.** Start at [`docs/README.md`](docs/README.md). Docs are organised by topic: one folder per subject (`auth/`, `audit/`, `tickets/`, `outbox/`, `notifications/`, ...), each with an index, code-linked walkthroughs and interview Q&A. It also links to [`docs/project/project-status.md`](docs/project/project-status.md), [`docs/operations/production-readiness.md`](docs/operations/production-readiness.md), [`docs/project/implementation-log.md`](docs/project/implementation-log.md), [`docs/deployment/`](docs/deployment/README.md) (deployment course: images, compose, Helm, runbook), [`docs/security/security-pack.md`](docs/security/security-pack.md), [`docs/product/bank-onboarding.md`](docs/product/bank-onboarding.md), [`docs/operations/runbooks.md`](docs/operations/runbooks.md), [`docs/operations/disaster-recovery.md`](docs/operations/disaster-recovery.md), [`docs/operations/capacity.md`](docs/operations/capacity.md), [`docs/outbox/event-catalogue.md`](docs/outbox/event-catalogue.md) (event catalogue), [`docs/product/user-guide.md`](docs/product/user-guide.md), [`docs/auth/roles-and-access.md`](docs/auth/roles-and-access.md) (who can do what), and [`docs/learn-nestjs/`](docs/learn-nestjs/README.md) (a NestJS course built on this code).

Keycloak runs at `http://localhost:8080`. The development realm has `local-branch-agent`, `local-case-agent`, `local-case-agent-2`, `local-supervisor`, `local-auditor` and `local-admin`, all with password `local-dev-only-change-me`, plus an `intake-gateway` service client (secret `local-dev-only-intake-secret`). These credentials exist only in the disposable development realm and are never handled by the application; remove them before sharing an environment. Health checks: `GET /v1/health/live` and `GET /v1/health/ready`.

## Security properties delivered

- OIDC JWT verification against issuer, audience, expiry, signature and JWKS.
- Server-side default-deny permissions plus branch, queue, and sensitivity checks.
- Masked customer references by default; a separate controlled reveal action is audited.
- Idempotent ticket creation with request fingerprint conflict detection.
- Transactional, hash-chained audit events (timestamps included in the hash) with PostgreSQL-enforced append-only protection, scheduled integrity verification, daily externally published anchors, auditor search, and audited list views.
- An approver cannot approve their own controlled action.
- Notes and allow-listed lifecycle transitions are stored with actor, reason, and audit history.
- New tickets receive persisted priority-based first-response and resolution deadlines from `sla_policies`.
- Attachments use an S3-compatible presigned upload/download seam when configured; PostgreSQL stores metadata only, upload completion preserves checksum, and content remains pending malware scan until approved scanning completes. Without storage configuration, the API stays metadata-only and never uses local disk.
- Only the distinct attachment-scanner service role can transition uploaded attachments from pending scan to clean, malicious, or scan error; the download route rejects unscanned/non-clean content and only issues a bounded signed URL after a clean scan.
- Related, duplicate, and parent/child ticket links are stored with foreign-key integrity and audit events.
- Supervisor/auditor dashboard summaries expose scoped queue workload, aging, and overdue-SLA aggregates only.
- Supervisor-scoped retention and legal-hold controls require a reason, are audited, and exclude hold reasons from outbox events.
- Ticket mutations enqueue minimized transactional outbox events with row-locked claiming, bounded retries, and dead-letter state for the future bank event-bus publisher.
- A background dispatcher delivers outbox events at-least-once through a pluggable log or Kafka publisher, with crash recovery.
- A distinct integration-reconciler service can record idempotent external receipts for published outbox events without submitting customer payloads.
- A distinct notification-provider service can record idempotent, monotonic communication delivery receipts (`sent`, `delivered`, `failed`) without exposing recipients or provider payloads.
- Governed customer-communication requests accept only active templates, mask recipient references, support approval-gated status, and enqueue minimized delivery events without recipient content.
- Administrator-only queue/category configuration writes are legal-entity/country scoped, audited, and emitted through the transactional outbox without granting ticket-content access.
- Administrator-only SLA policy writes validate bounded response/resolution windows and emit audited configuration events for the future workflow worker.
- Communication templates are configuration-backed; active templates can be listed safely and only administrators can change channel or approval requirements.
- Supervisor/administrator SLA reconciliation is idempotent, scope-limited, and emits minimized overdue-state events for future workflow escalation.
- Auditors can retrieve scoped ticket audit reports with event hashes and no customer-content payloads.
- Audited report exports are available to auditors and preserve the same masked/minimized event payload.
- Redis is an optional, fail-open cache for short-lived configuration, compliance and authentication external-check results, plus shared rate-limit counters when configured; PostgreSQL and the identity providers remain authoritative and successful writes invalidate the affected keys.
- Queue and category choices are configuration-backed and filtered by the caller's authorization claims.
- The React staff console (Mantine design system, TanStack Query and Table, React Router) has a URL for every screen: a sortable, filterable ticket queue, a full case screen with tabs (activity, communications, attachments, related, compliance, retention, audit trail), a charted dashboard, the auditor console, and administration split by area. Buttons follow the user's role, but the API is the only authority. See `docs/project/implementation-log.md` entry 29.
- Authorized users see ticket changes live over an SSE stream fed by transactional `pg_notify`; events are policy-filtered per subscriber and carry no customer data (see `docs/project/implementation-log.md`).
- Configurable auto-assignment (least-loaded/round-robin) and an SLA timer with idempotent, audited multi-level escalation run as system actors, safe across multiple API instances.
- Channel adapters (email, portal, mobile, phone, internal) create tickets through one idempotent intake endpoint under a least-privilege `intake-gateway` service identity, with admin-managed per-channel routing.
- Regulatory complaint handling is configuration: profiles define acknowledgement and final-response clocks (Australian ASIC RG 271 defaults seeded), with business-day maths, IDR outcomes, external-scheme tracking, vulnerability flags, a communication block for tipping-off control, and an audited complaints register export.
- SLA status uses measured first-response and resolution timestamps; resolving requires a root cause.
- The API sets strict security headers, rate limits clients, caps request bodies and redacts credentials from logs.
- Opt-in retention enforcement de-identifies expired closed tickets (respecting legal holds) while keeping the immutable audit trail; ticket lifecycles are per-category data; Prometheus metrics are token-protected.
- Customers can add documents to their own requests in the portal: signed one-time upload straight to object storage, checksum, malware scan before anyone can open the file, type/size/count limits and per-hour rate limits.
- Callers with no portal account receive a secure, expiring upload link (signed, not stored, one request, file-limited) through the governed message path; their files are scanned like any other.
- Resolving a ticket automatically queues the customer's resolution notice in the same transaction (approval-gated, skipped under a communication block, switchable per category); auditors can read restricted cases but never change anything.
- Scoped ticket search returns minimized metadata only; descriptions, references, notes, and communication recipients are excluded from search results.

## What is and isn't done

See [`docs/project/project-status.md`](docs/project/project-status.md) for the plain-language list and [`docs/operations/production-readiness.md`](docs/operations/production-readiness.md) for the prioritised go-live checklist (41 of 82 required/recommended items done; the remaining required items depend on the bank's environment, people or an external assessor).

**In short.** Built and verified end to end against real services: case handling, configurable workflows and routing, SLA and regulatory clocks (complaints and privacy-correction requests), email and customer-portal intake, notifications and delivery, attachments with malware scanning, a tamper-evident and externally anchored audit trail with a restricted database account, hardened authentication, reporting feeds, runbooks, containers and a Helm chart. **Not in this repository** because it needs the bank: its identity provider, core-banking and CRM adapters, production bus/storage/KMS/SIEM, real SMS provider, a live-cluster install, and the assessments and sign-offs listed in the readiness document.

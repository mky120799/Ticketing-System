# Deployment interview Q&A

[Back to Deployment index](README.md) · Previous: [Hands-on labs](hands-on-labs.md)

Each answer is written the way you'd say it: what we did, why, and the honest limitation. Practise the bold ones aloud first; they come up in almost every DevOps-flavoured interview.

---

## 1. The big picture

**1. How is this platform deployed?**
> "Three container images (a NestJS API on Node 22, and two React apps served by unprivileged nginx) plus PostgreSQL as the only stateful dependency. Locally it's one Docker Compose file with profiles; in production it's a Helm chart: Deployments with autoscaling and a disruption budget for the API, an Ingress that routes `/v1` to the API and everything else to the console on one host, default-deny network policies, and migrations as a Helm pre-install/pre-upgrade hook. Everything bank-specific is values and one Secret; the same image digests run for every bank."

**2. What does "build once, deploy many" mean here, concretely?**
> "No bank-specific value is baked into an image. The API reads env vars. The React apps would normally bake `VITE_*` values at build time, so instead nginx generates `/config.js` from env vars at container start and the app reads `window.__APP_CONFIG__`; the CSP is templated the same way with envsubst. So one digest moves from test to production and to the next bank unchanged."

**3. Why is the API safe to run with any number of replicas?**
> "Everything that must happen once is coordinated in PostgreSQL: outbox claims use `FOR UPDATE SKIP LOCKED` with a lease, the scheduler takes a try-advisory-lock per tick, audit appends take a transaction advisory lock, idempotency is a unique constraint, and live events go through `pg_notify` so every replica's own `LISTEN` reaches its own browsers. The API also uses Redis for shared rate-limit counters when configured, with a separate namespace and fail-open behavior if Redis is unavailable; a gateway limit remains a useful outer boundary."

**4. What's stateful and what isn't?**
> "PostgreSQL holds the truth; object storage holds files. The API, web and portal pods are stateless: no sticky sessions (bearer tokens on every request), and an SSE stream that loses its pod just reconnects to another and refetches."

## 2. Images

**5. Walk me through the API Dockerfile.**
> "Three stages. `build` runs `npm ci` for the API workspace with dev dependencies and compiles TypeScript. `deps` runs `npm ci --omit=dev` and cleans the npm cache in the same layer. The runtime stage starts again from the same digest-pinned `node:22-alpine`, sets `NODE_ENV=production`, copies the root and workspace `node_modules` from `deps`, `dist` from `build`, plus the migrations and the migrate script, then switches to `USER node` and runs `node dist/main.js` in exec form. The result is 73 MB compressed, of which our code is 1.4 MB."

**6. Why copy `package.json` before the source?**
> "Layer caching. Docker reuses a layer only if the instruction and its inputs are unchanged, and the first miss invalidates everything after it. Copying only the manifests, then `npm ci`, then the source means a code change rebuilds from the source copy onwards and reuses the 121 MB dependency layer."

**7. Why pin base images by digest? Doesn't that leave you unpatched?**
> "A tag like `node:22-alpine` is moved to new content every few weeks, so two builds of one commit could differ. The digest makes builds reproducible. To stay patched, Dependabot proposes new digests weekly, and each PR runs the full CI plus a Trivy image scan before merge. Reproducible and fresh."

**8. Why is the migration code inside the API image?**
> "So the schema version and the code version can't drift. The Helm hook Job runs the same image with a different command, `node scripts/migrate.mjs`, so the migrations that run are exactly the ones that code was tested with."

**9. Why `nginx-unprivileged`?**
> "It runs as uid 101 and listens on 8080, so it never needs root or the capability to bind port 80. That's required for `runAsNonRoot`, for dropping all capabilities, and for OpenShift."

## 3. Runtime behaviour

**10. Explain your three probes and why liveness doesn't check the database.**
> "Startup polls `/health/live` every 3 s, up to 90 s, so a slow boot isn't killed. Readiness runs `SELECT 1` every 10 s; if the database is unreachable the pod leaves the Service endpoints but isn't restarted. Liveness hits `/health/live`, which checks nothing but the process. If liveness checked the database, a 40-second failover would make Kubernetes restart every pod at once, which can't fix the database and adds a reconnect storm. I measured it: with the database frozen, readiness hung (a 1-second probe timeout fails it) while liveness answered in 13 ms."

**11. How does a rolling update work with `maxSurge: 1, maxUnavailable: 0`?**
> "Kubernetes adds one new pod; only when its readiness passes is it added to the Service and one old pod removed. Capacity never drops. If the new version never becomes ready, the rollout stalls with the old pods still serving, so a bad image can't take the service down."

**12. What happens to old pods during a rolling update while the schema is already migrated?**
> "They run against the new schema, because the pre-upgrade hook migrates first. So every migration must be backward compatible with the previous release: expand and contract. Add nullable columns, rename in three releases, drop only after nothing reads the column, and build indexes `CONCURRENTLY`, which needs a non-transactional migration."

**13. ★ Tell me about a deployment problem you found.**
> "Graceful shutdown. Node is PID 1 in the container, and the kernel ignores default-action signals sent to PID 1. Node's only built-in SIGTERM handler restores the terminal and re-raises the signal with the default action, which PID 1 then ignores. And the app never calls Nest's `enableShutdownHooks()`. I measured it: after SIGTERM the container was still running 16 seconds later. On Kubernetes that means every pod replaced in a rollout waits the full 30-second grace period and is then SIGKILLed: in-flight requests are cut, none of the `onModuleDestroy` cleanups run, and an outbox event the pod had claimed waits five minutes for the stale-lease release. Nothing is lost, because the design is database-centred, but it isn't graceful. The fix is `enableShutdownHooks()`, ending SSE streams on shutdown, and a 5-second `preStop` sleep so ingress controllers drop the endpoint before the server stops accepting."

**14. ★ And another?**
> "The pg pool has no `error` listener. When PostgreSQL restarts or fails over, it closes idle connections, the pool emits `error`, and with no listener Node crashes the process. I reproduced it with `docker stop` on the database: exit 1, `Unhandled 'error' event`. Kubernetes restarts the pod, but a managed-database failover would restart every API pod at once, and in Compose the API has no restart policy, so it stays down. The fix is one `pool.on('error', ...)` log line; the LISTEN client already does the equivalent."

**15. How does the HPA decide, and why is CPU a questionable signal here?**
> "Desired = ceil(current × observed CPU ÷ target), with CPU as a percentage of the request. With 250m requested and a 70 % target, a 2-pod deployment averaging 210m scales to 3. But this API is mostly waiting on PostgreSQL, and its real bottleneck is the audit advisory lock and the connection pool. More pods can't speed up a database-bound workload and can exhaust connections: six pods times a pool of 20 is 120, above the default `max_connections` of 100. That's why `maxReplicas` is 6 and why I'd size the pool from the connection budget."

**16. What's the difference between a PDB and having two replicas?**
> "Two replicas spread across zones protect against involuntary failures, like a node dying. A PDB only affects voluntary evictions such as `kubectl drain` during cluster upgrades: with `minAvailable: 1`, a drain can't evict the last API pod. And a PDB with `minAvailable` equal to the replica count would block drains forever."

## 4. Configuration and secrets

**17. How do settings and secrets reach the pods?**
> "Non-secret settings are Helm values rendered into env vars by a helper. Credentials are never in values: the chart references one existing Secret with `secretKeyRef`, which the bank fills from its vault through External Secrets or similar. `DATABASE_URL` isn't optional, so a missing key stops the pod with `CreateContainerConfigError` instead of starting half-configured. Env vars are read once, so rotating a secret means a rollout restart."

**18. ★ What stops someone deploying with insecure settings?**
> "Two fail-closed guards. Before Nest starts, `assertProductionSafety` refuses to run in production if the issuer looks like the dev realm, if any demo secret is in use, if `AUTH_ALLOWED_CLIENTS` is empty or if the restricted-database-role check is off. After connecting, `DatabaseGuardService` asks PostgreSQL what the runtime account can do on the audit tables and refuses to start if it could update, delete or truncate them. The image sets `NODE_ENV=production`, so the guard is on unless someone explicitly sets `ALLOW_DEV_SETTINGS=true`, which only the local compose file does."

**19. Did those guards catch anything real?**
> "Yes, two configuration traps. The chart defaults `allowedClients` to empty, so a minimum install crash-loops with 'AUTH_ALLOWED_CLIENTS is not set'. And `roles.sql` says it can run before the first migration, but if it does, the audit tables don't exist yet, so their revoke is skipped and the default privileges later give the app account UPDATE and DELETE on them. The guard refused to start; re-running `roles.sql` after migrating fixed it: the grants went from four privileges to `INSERT,SELECT`."

**20. Why two database accounts?**
> "Least privilege. The owner account, used only by the migration Job, can alter tables and disable triggers. The API runs as `case_app`, which can read and write case data but only insert and read audit events. So an SQL injection or a stolen API credential can't rewrite the audit trail."

## 5. Network and security

**21. Why one host for the console and the API?**
> "Same origin: no CORS preflights, nothing to misconfigure, a CSP of `connect-src 'self'` for the API, one certificate. The Ingress routes `/v1` to the API and `/` to the console; the longest prefix wins."

**22. ★ Then what about the portal?**
> "The portal is on its own host and calls `https://<staff host>/v1`, which is cross-origin. The API's CORS is off unless `CORS_ORIGIN` is set, and the chart defaults it to empty. I measured the preflight: 404 without the variable, 204 with the right `Access-Control-Allow-Origin` once it's set. So the overlay must set `config.corsOrigin`, or better, the portal's Ingress could route `/v1` too and make it same-origin."

**23. How do you keep SSE working through proxies?**
> "Proxies buffer responses and time out idle connections, and SSE is an endless, mostly idle response. The Ingress turns buffering off and raises the read timeout to an hour; the app also sends `X-Accel-Buffering: no` and a comment line every 25 seconds, so even a 60-second idle timeout never fires. The browser reconnects after 5 seconds if the stream drops, and refetches."

**24. What do your NetworkPolicies do, and where are they weak?**
> "Default deny for every pod in the release, then: the ingress namespace may reach the API on 3000 and nginx on 8080; the API may make DNS calls and connect out on 443, 5432, 6379 and 9092; the migration Job only on 5432. Weaknesses: the egress rules have no destination, so it's any host on those ports, which the bank must tighten to CIDRs. ClamAV on 3310 and SMTP/IMAP on 587/993 aren't allowed, so those integrations would silently fail under the policy. And Prometheus isn't admitted to scrape."

**25. How are the containers hardened?**
> "Non-root with fixed uids, `runAsNonRoot`, a read-only root filesystem with small `emptyDir` scratch folders, all capabilities dropped, no privilege escalation, the RuntimeDefault seccomp profile and no service-account token mounted. That meets the restricted Pod Security Standard. On OpenShift the fixed uids need the `nonroot-v2` SCC, or must be removed."

**26. Why does nginx need three writable folders?**
> "The entrypoint renders templates into `/etc/nginx/conf.d`, the runtime-config script and the PID file use `/tmp`, and nginx keeps temp files in `/var/cache/nginx`. Without `conf.d` writable, the container exits 1 at start, which I reproduced."

## 6. Database and releases

**27. How do migrations run in production?**
> "As a Helm `pre-install,pre-upgrade` hook Job using the API image and the owner account. node-pg-migrate records applied migrations, takes an advisory lock and by default runs all pending migrations in one transaction, so a failure rolls everything back and the hook fails. Helm then doesn't touch the Deployments, and the old pods keep serving. At head it prints 'No migrations to run!' and exits 0, so it's safe on every deploy."

**28. How do you roll back?**
> "`helm rollback` re-applies the previous manifests. It doesn't undo migrations, and we don't run `down` migrations in production because they can drop data written since. That's safe because every migration is backward compatible; the policy is roll forward. For data damage, there's PITR and the documented disaster-recovery procedure, followed by a full audit-chain verification against the external anchor."

**29. What does your CI do, and what's missing for CD?**
> "On every push: build, lint, unit and HTTP tests, migrations from zero on a real PostgreSQL 16 service container, integration tests, Helm lint and render, and image builds. Weekly and on PRs: `npm audit` for production dependencies, CodeQL, Trivy with an SBOM, and gitleaks over the full history. Missing: pushing images with SHA tags, multi-arch builds, cosign signing, schema validation of rendered manifests, an install test on kind, and the portal image isn't built or scanned. The principle I'd keep is to build once and promote the same digest."

**30. How many database connections does this need?**
> "Replicas × pool size + one LISTEN per pod + the migration Job + admin. Defaults at HPA max: 6 × 20 + 6 = 126, above PostgreSQL's default 100. So either cap the pool at about 14, raise `max_connections`, or add PgBouncer. Transaction-mode PgBouncer would break `LISTEN` and the scheduler's session-level advisory lock, so those would need a direct connection."

---

## Traps interviewers use

| Trap question | Weak answer | Strong answer |
|---|---|---|
| "Should liveness check the database?" | "Yes, to be thorough." | "No. Readiness does; liveness restarting pods can't fix a database." |
| "Why not `latest`?" | "Best practice." | "Mutable: you can't tell what's running, nodes may differ, rollback is impossible. Use a version or SHA tag and deploy by digest." |
| "Is a Kubernetes Secret encrypted?" | "Yes." | "Only base64 unless the cluster enables encryption at rest; access is limited by RBAC. That's why we source them from a vault." |
| "Does `EXPOSE` publish a port?" | "Yes." | "No, it's documentation. `-p` or a Service publishes." |
| "Does `helm rollback` undo migrations?" | "Yes." | "No, which is why migrations must be backward compatible." |
| "Does a NetworkPolicy always work?" | "Yes." | "Only if the CNI enforces it; otherwise it's silently ignored." |
| "What does exit code 137 mean?" | "Error." | "128 + 9: SIGKILL, often OOMKilled or the end of a grace period. 143 is SIGTERM." |
| "Why does `docker stop` take 10 seconds?" | "Docker is slow." | "The process ignores SIGTERM (often PID 1 without a handler), so Docker waits its timeout and sends SIGKILL." |

## 30-second summary to memorise

> "Three hardened images and PostgreSQL. Compose with profiles locally; a Helm chart in production with a migration hook, a one-host Ingress, autoscaling, a PDB, default-deny networking and a non-root, read-only runtime. All bank-specific settings are values plus one externally managed Secret, and the frontends get theirs from a generated `config.js`, so one digest runs everywhere. The app fails closed on unsafe settings and on an over-privileged database account. Replicas are safe because coordination lives in PostgreSQL. And I can name what I'd fix next: graceful shutdown, the pool error handler, the portal's CORS default, the blocked integration ports, and a release pipeline that signs and promotes one digest."

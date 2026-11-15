# The database in deployment: migrations, accounts, rollouts

[Back to Deployment index](README.md) · Previous: [Configuration and secrets](configuration-and-secrets.md) · Next: [Helm chart](helm-chart.md)

The application tier is disposable; the database is not. Deploying this platform safely is mostly about **three database questions**:

1. How does the schema get to the version the new code expects, **before** the new code runs?
2. Which database account does each process use, and why two?
3. How do you change the schema while old pods are still serving traffic?

How migrations and SQL work in general is covered in the [Database course](../database/migrations-and-roles.md). This page is about **running them in a deployment**. Every output below was measured against a throwaway PostgreSQL 16 container.

---

## 1. What production needs from PostgreSQL

| Requirement | Plain meaning | Why here |
|---|---|---|
| PostgreSQL **16** | Same major version as local and CI. | Tested on 16; features used (e.g. `gen_random_uuid`, `ON CONFLICT`, `SKIP LOCKED`) exist in older versions, but don't test on one and run on another. |
| **High availability** (a standby that takes over) | If the primary dies, a replica becomes primary in seconds. | Every request needs the database ([topology](topology.md#4-dependencies-required-vs-optional-and-what-failure-looks-like-measured)). |
| **Point-in-time recovery** (PITR) | Restore to any second in the retention window, from base backups + the write-ahead log. | Undo a bad migration or an operator mistake ([production operations](../database/production-operations.md#5-backups-and-point-in-time-recovery)). |
| **TLS** (`sslmode=require` or `verify-full`) | Encrypt the connection; `verify-full` also checks the server's certificate. | Case data crosses the network. |
| `max_connections` sized for the app | See §6. | Pods × pool size adds up quickly. |
| Two application accounts | `case_owner` and `case_app`. | §3. |

Typical choices: Amazon RDS/Aurora PostgreSQL, Azure Database for PostgreSQL, or on OpenShift an operator such as CloudNativePG or Crunchy PGO.

---

## 2. The migration runner

[apps/api/scripts/migrate.mjs](../../apps/api/scripts/migrate.mjs):

```js
const require = createRequire(import.meta.url);
const entry = require.resolve('node-pg-migrate');
let directory = dirname(entry);
while (!directory.endsWith('node-pg-migrate') && dirname(directory) !== directory) directory = dirname(directory);
const result = spawnSync(process.execPath, [join(directory, 'bin', 'node-pg-migrate.js'), 'up', '-m', 'migrations', '-d', 'DATABASE_URL', ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(result.status ?? 1);
```

| Line | Plain meaning | Why |
|---|---|---|
| `require.resolve('node-pg-migrate')` | Ask Node where the package is installed. | In the image it might be under `/repo/node_modules` or `apps/api/node_modules` (hoisting, see [container images](container-images.md#24-stage-3-the-runtime-image)). Don't hard-code. |
| `while (...)` loop | Walk up from the entry file to the package folder. | To find its `bin/` script. |
| `spawnSync(process.execPath, [...'up', '-m', 'migrations', '-d', 'DATABASE_URL'])` | Run the CLI with the same Node binary: apply all pending migrations from `./migrations`, reading the connection string from the env var **named** `DATABASE_URL`. | No `npx` (needs a writable cache and network); no shell. |
| `process.exit(result.status ?? 1)` | Pass the CLI's exit code through; if it died from a signal, report failure. | The orchestrator decides "migrations OK?" purely from this code. |

node-pg-migrate 9 behaviour that matters for deployment (verified in the [database course](../database/migrations-and-roles.md#1-why-migrations-exist)):

- It records applied migrations in the `pgmigrations` table and runs only missing ones.
- It takes an **advisory lock**, so two runners at once (two Helm upgrades, a retried Job) can't apply the same migration twice.
- By default **all pending migrations run in one transaction**: if migration 5 of 7 fails, 1-4 roll back too and the exit code is non-zero.

Measured:

```text
--- migrate run 1 (empty database)
INSERT INTO "public"."pgmigrations" (name, run_on) VALUES ('1710000030000_staff_directory', NOW());
Migrations complete!
took 1s                                   # all 31 migrations
--- migrate run 2 (already at head)
No migrations to run!
Migrations complete!
exit=0
```

The second run is the normal case on every upgrade without schema changes: a fast no-op that exits 0, so it's safe to run the migration step on **every** deploy.

---

## 3. Two accounts: owner and app

> **Least privilege** (technical term): each account gets only the rights its job needs.
> In plain words: the builder who renovates the bank has keys to the walls; the cashier who works there every day doesn't.

| Account | Used by | Connection string key | Can |
|---|---|---|---|
| `case_owner` | the migration Job only | `MIGRATION_DATABASE_URL` | own tables; create, alter, drop; disable triggers |
| `case_app` | every API pod | `DATABASE_URL` | read and write case data; on the audit tables **only `INSERT` and `SELECT`** |
| `case_reporting` | BI tools (optional) | — | read the `reporting` views only |

Created by [infra/postgres/roles.sql](../../infra/postgres/roles.sql), run by a DBA with an admin account:

```bash
OWNER_PASSWORD=... APP_PASSWORD=... REPORTING_PASSWORD=... \
  envsubst < infra/postgres/roles.sql | psql "$ADMIN_URL" -v ON_ERROR_STOP=1
```

| Part | Plain meaning |
|---|---|
| `VAR=... envsubst < roles.sql` | Replace `${OWNER_PASSWORD}` etc. in the file with the values (the passwords never get written into the file). |
| `psql "$ADMIN_URL"` | Run it as an account allowed to create roles. |
| `-v ON_ERROR_STOP=1` | Stop at the first error instead of carrying on with half the script. |

### Finding: run `roles.sql` **after** the migrations (or again after them)

The file's header says it can be run *"after the schema exists or before the first migration"*. Measured, the "before" path leaves the audit trail **unprotected**:

1. Before any migration, `audit_events` doesn't exist, so the `REVOKE UPDATE, DELETE, TRUNCATE ON audit_events` block is skipped (it's guarded by `to_regclass(...) IS NOT NULL`).
2. The migration Job (as `case_owner`) then creates `audit_events`.
3. The **default privileges** set up by `roles.sql` fire for the new table and grant `case_app` `SELECT, INSERT, UPDATE, DELETE`, including on the audit tables.

```text
$ psql -c "select privilege_type from information_schema.role_table_grants
           where grantee='case_app' and table_name='audit_events'"
DELETE  INSERT  SELECT  UPDATE
```

With `AUDIT_REQUIRE_RESTRICTED_DB_ROLE=true` (the chart default) the API then refuses to start, which is the guard doing its job:

```text
Error: Runtime database role "case_app" could tamper with the audit trail (can UPDATE audit events, can DELETE audit events).
Use the restricted account from infra/postgres/roles.sql.
```

**Re-running `roles.sql` after the migrations fixes it** (the script is idempotent):

```text
INSERT,SELECT                                       ← case_app's rights on audit_events now
{"status":"ok","database":"reachable"}              ← API ready, as case_app, NODE_ENV=production, no dev bypass
[DatabaseGuardService] Runtime database role "case_app" cannot alter the audit trail
```

The correct order on a **new** database is therefore:

```mermaid
flowchart LR
  A["1. DBA runs roles.sql<br/>creates the accounts"] --> B["2. Migration Job as case_owner<br/>creates tables"]
  B --> C["3. DBA runs roles.sql again<br/>revokes audit UPDATE, DELETE, TRUNCATE"]
  C --> D["4. API pods start as case_app<br/>guard passes"]
```

On a Helm install, steps 2 and 4 happen in one `helm install`, so the API pods will **crash-loop until step 3 runs**; then they recover by themselves on the next restart. Two clean ways to avoid that:

- Run the migrations once by hand (or `helm install` with `api.replicas`/HPA at zero) before the real install, then run `roles.sql`, then install.
- Better, make the protection part of the schema itself: a migration that runs `REVOKE UPDATE, DELETE, TRUNCATE ON audit_events, audit_verifications, audit_anchors FROM case_app` if the role exists, so ordering can't matter. *(Recommendation; not implemented.)*

Proof that the restricted account can still migrate-check without harm: running the migrate script as `case_app` at head printed `No migrations to run!`, because no DDL was needed. A real pending migration would fail with `must be owner of table`, which is why the Job uses `MIGRATION_DATABASE_URL`.

---

## 4. Where the migration step runs

| Environment | Mechanism | Ordering guarantee | On failure |
|---|---|---|---|
| Local compose | `migrate` service, `restart: "no"` | `api` waits for `service_completed_successfully` | `api` doesn't start; `docker compose logs migrate` shows the SQL error |
| Kubernetes | Helm **hook** Job, `pre-install,pre-upgrade` | Helm creates/updates the Deployments only after the Job succeeds | `helm upgrade` fails; the **old pods keep running** on the old (still compatible) schema |
| CI | `npm run migration:run` against the service container | before integration tests | job fails |

### The hook Job, line by line

[migrate-job.yaml](../../deploy/helm/bank-case/templates/migrate-job.yaml):

```yaml
metadata:
  name: {{ fullname }}-migrate-{{ .Release.Revision }}
  annotations:
    "helm.sh/hook": pre-install,pre-upgrade
    "helm.sh/hook-weight": "0"
    "helm.sh/hook-delete-policy": before-hook-creation,hook-succeeded
spec:
  backoffLimit: 2
  ttlSecondsAfterFinished: 3600
  template:
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      containers:
        - name: migrate
          image: <the API image>
          command: ["node", "scripts/migrate.mjs"]
          env:
            - name: DATABASE_URL
              valueFrom: { secretKeyRef: { name: bank-case-secrets, key: MIGRATION_DATABASE_URL } }
```

| Field | Plain meaning | Why this value | What goes wrong if wrong |
|---|---|---|---|
| name ends `-{{ .Release.Revision }}` | A new Job name per upgrade (`...-migrate-7`). | A Job's pod template is immutable; reusing a name would clash with a leftover Job. | `field is immutable` errors on upgrade. |
| `helm.sh/hook: pre-install,pre-upgrade` | Run before Helm applies the rest of the chart, on both install and upgrade. | Schema before code. | As a normal resource it would run **at the same time** as the new pods. |
| `hook-weight: "0"` | Order among hooks (lower first). | Only one hook today. | — |
| `hook-delete-policy: before-hook-creation,hook-succeeded` | Delete the previous hook Job before creating a new one, and delete this one when it succeeds. | No pile-up of finished Jobs. A **failed** Job is kept so you can read its logs. | — |
| `backoffLimit: 2` | Retry the pod up to 2 more times. | Rides out a transient connection error. Safe because migrations are transactional and locked. | Large values hide a real error behind minutes of retries. |
| `ttlSecondsAfterFinished: 3600` | Garbage-collect the Job an hour after it finishes. | Backstop for cleanup. | — |
| `restartPolicy: Never` | A failed container makes a **new pod** (counted by `backoffLimit`). | Each attempt has its own logs. | — |
| `image` = the API image | Same image, different command. | The migrations inside the image are exactly the ones the code expects. | — |
| `DATABASE_URL` from `MIGRATION_DATABASE_URL` | The script reads `DATABASE_URL`; the chart points it at the **owner** account. | Only the Job holds DDL rights. | Running as `case_app`: `must be owner of table`. |

Three subtleties worth knowing:

1. **Hooks run before any chart resource exists.** On first install the ServiceAccount, NetworkPolicies and so on haven't been created yet. That's why the Job doesn't set `serviceAccountName` (it would point at a ServiceAccount that doesn't exist yet) and uses the namespace's `default` ServiceAccount, with its token not mounted. It's also why the Secret must be created **before** `helm install`.
2. **Network policy on first install vs upgrades.** The `-migrate` NetworkPolicy (egress to DNS and 5432 only) is a normal resource, so on the very first install the Job runs **before** it exists; on upgrades it applies. Its selector also lacks the `instance` label, so with two releases in one namespace each policy would match both releases' migrate pods ([network and edge](network-and-edge.md#4-networkpolicy-the-pod-firewall)).
3. **Helm waits for the hook**, up to `--timeout` (default 5 minutes). A long data migration needs `helm upgrade --timeout 20m`, or it should be a separate, deliberate step.

---

## 5. Zero-downtime schema changes: expand and contract

During a rolling update, **old and new pods run at the same time** against the **already-migrated** schema:

```mermaid
sequenceDiagram
  participant H as helm upgrade
  participant J as migrate Job
  participant DB as PostgreSQL
  participant O as old pods v1
  participant N as new pods v2
  O->>DB: serving traffic on schema v1
  H->>J: pre-upgrade hook
  J->>DB: apply migration to schema v2
  Note over O,DB: old code now runs against schema v2
  H->>N: roll out, one extra pod at a time
  N->>DB: serving on schema v2
  H->>O: terminate old pods once new ones are ready
```

So every migration must be **backward compatible with the previous release's code**. That's the **expand-and-contract** pattern (also called parallel change):

| Change you want | Wrong (breaks old pods) | Right: expand now, contract in a later release |
|---|---|---|
| Add a column | `ADD COLUMN x NOT NULL` with no default | `ADD COLUMN x` nullable or with a default; old code ignores it |
| Rename a column | `RENAME COLUMN a TO b` | Release 1: add `b`, write both, backfill. Release 2: read `b`. Release 3: drop `a`. |
| Drop a column | drop it in the same release that stops using it | Stop using it in release N; drop it in N+1 |
| Add a `NOT NULL` | `SET NOT NULL` on a big table (long lock and full scan) | Add `CHECK (x IS NOT NULL) NOT VALID`, then `VALIDATE CONSTRAINT` (no long exclusive lock) |
| Add an index on a busy table | `CREATE INDEX` (blocks writes for the whole build) | `CREATE INDEX CONCURRENTLY`, which **can't run inside a transaction**: the migration must call `pgm.noTransaction()` |
| Change an enum/CHECK list | remove a value still in use | add values first; remove after no code writes them |

Two more production habits:

- **Set a lock timeout in risky migrations** (`SET lock_timeout = '5s'`). `ALTER TABLE` needs an exclusive lock; if a long query holds a conflicting lock, the `ALTER` waits, and **every other query queues behind the waiting `ALTER`**. A lock timeout turns a site-wide stall into a failed, retryable migration.
- **This repository's migrations are additive** (31 files, none uses `CONCURRENTLY` today). At bank scale, the index recommendations from the database course should use `CONCURRENTLY` with `noTransaction()`.

---

## 6. The connection budget

Every connection is a PostgreSQL backend process with its own memory. Add up everyone who connects:

| Consumer | Connections |
|---|---|
| API pods: `replicas × DATABASE_POOL_MAX` | 2 × 20 = 40 normally, **6 × 20 = 120 at HPA max** |
| One `LISTEN` connection per API pod | up to 6 |
| Migration Job | 1 (brief) |
| DBA sessions, monitoring, BI (`case_reporting`) | a few |
| PostgreSQL's reserved superuser slots | 3 by default |

PostgreSQL's default `max_connections` is **100**. At full scale-out the defaults ask for more than that, and new connections fail with `FATAL: sorry, too many clients already` (SQLSTATE `53300`). Your options:

1. **Lower the pool size** to `floor((max_connections − reserve) / max_replicas)`, e.g. `(100 − 15) / 6 ≈ 14`. (The chart can't set `DATABASE_POOL_MAX` today, see [configuration → 25 settings](configuration-and-secrets.md#6-finding-25-settings-the-chart-cant-set).)
2. **Raise `max_connections`** on the managed database (costs memory per connection).
3. **PgBouncer in transaction mode**, with care: it breaks session features this app relies on, such as `LISTEN` and session-level advisory locks ([database course → PgBouncer](../database/production-operations.md#3-pgbouncer-and-what-it-would-break)).

The pool's own timeouts ([connection pool](../database/connection-pool.md#3-the-three-timeouts-and-the-failures-they-prevent)) make saturation visible as errors after 10 s instead of hanging forever.

---

## 7. Rollback: code is easy, schema is not

| What you roll back | How | Safe? |
|---|---|---|
| Code only (no migration in the release) | `helm rollback cases <revision>` or redeploy the previous tag | ✅ |
| Code, when the release **added** columns/tables (expand) | Roll back the code; leave the schema | ✅ The old code ignores the new columns: that's what expand-and-contract buys you |
| Schema (`down` migrations) | `node-pg-migrate down` | ⚠️ **Not in production.** `down` may drop data written since the upgrade. The `down` functions exist for development. |
| Data damage | PITR restore to just before the bad change | Last resort; follow [disaster recovery](../operations/disaster-recovery.md) |

Note that **`helm rollback` doesn't undo migrations**: the pre-upgrade hook only runs forwards, and a rollback re-applies the old manifests. That's fine *because* every migration is backward compatible. The policy is **roll forward**: fix with a new release.

---

## 8. Backups and the audit chain after a restore

- Everything authoritative is in PostgreSQL plus attachment objects. Use the managed service's PITR; agree **RPO** (how much data you may lose) and **RTO** (how long you may be down) with the business ([disaster recovery](../operations/disaster-recovery.md#targets-to-agree-with-the-business)).
- Attachments: enable object versioning and replication on the bucket. Retention de-identification deletes objects **on purpose**.
- Backups hold pre-redaction data until they expire, so align backup retention with the retention policy.
- **After any restore:** run the migration Job (a no-op at head), start the API, check `/v1/health/ready`, then `POST /v1/audit/verify?full=true` and compare with the latest anchor held **outside** the database ([audit anchors](../audit/integrity-and-anchors.md#3-why-anchors-are-necessary)). That proves the restore didn't silently lose recent audit events.

Next: [Helm chart](helm-chart.md)

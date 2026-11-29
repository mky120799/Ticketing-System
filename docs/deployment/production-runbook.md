# Production install runbook: from empty cluster to signed-in user

[Back to Deployment index](README.md) · Previous: [CI/CD](ci-cd.md) · Next: [Troubleshooting](troubleshooting.md)

This is the end-to-end procedure for installing the platform for a bank, then upgrading, rolling back and operating it. Every step follows the same shape: **what you're doing → why (and why at this point) → the exact command → what each part means → ✅ how you know it worked → ❌ what usually goes wrong**.

> **Analogy for the whole procedure:** opening a new branch of the restaurant. You check the building is ready (prerequisites), stock the warehouse (registry), install the safe and give out keys (database accounts, secrets), connect to the city's ID-checking office (identity provider), fill in the franchise manual (overlay), open the doors (install), lock the safe properly (restrict the database account), then do a test service (verification).

> **Honesty note:** the images, migrations, database accounts and production safety checks in this runbook were exercised for real in Docker. The Helm chart has been linted and rendered in CI but **never installed on a live cluster**, and Kafka, a real S3 bucket and an enterprise IdP haven't been exercised. Treat the first install in the bank's test environment as the real validation, and expect to find the [chart gaps](helm-chart.md#8-gaps-in-the-chart-summary) there if they haven't been fixed.

```mermaid
flowchart TB
  P0["0. Prerequisites"] --> P1["1. Images into the bank registry"]
  P1 --> P2["2. Database accounts - roles.sql"]
  P2 --> P3["3. Identity provider clients and claims"]
  P3 --> P4["4. Kubernetes Secret"]
  P4 --> P5["5. Overlay values file"]
  P5 --> P6["6. Render and review"]
  P6 --> P7["7. helm upgrade --install"]
  P7 --> P8["8. roles.sql again - lock audit tables"]
  P8 --> P9["9. Verify end to end"]
```

---

## Step 0. Prerequisites

| Item | Why it's needed | How to check | ✅ Expect |
|---|---|---|---|
| Kubernetes ≥ 1.25 or OpenShift 4.12+ | `policy/v1` PDB, `autoscaling/v2` HPA | `kubectl version` | Server version 1.25+ |
| An ingress controller | Routes HTTPS to the Services | `kubectl get ingressclass` | e.g. `nginx` |
| A certificate source | TLS for both hosts | `kubectl get clusterissuer` (cert-manager) | `Ready True` |
| metrics-server | The HPA needs CPU metrics | `kubectl top nodes` | CPU/memory numbers, not an error |
| A CNI that enforces NetworkPolicy | Otherwise the policies are ignored | Ask the platform team (Calico, Cilium, OVN-Kubernetes) | — |
| PostgreSQL 16 with HA, PITR, TLS | The source of truth | `psql "$ADMIN_URL" -c 'select version()'` | `PostgreSQL 16.x` |
| OIDC IdP with a staff realm (and a customer realm for the portal) | Sign-in | Open `<issuer>/.well-known/openid-configuration` | JSON with `issuer`, `jwks_uri` |
| S3-compatible bucket with versioning (+ Object Lock for anchors) | Attachments, audit anchors | Bank storage team | — |
| DNS for `cases.<domain>` and `portal.<domain>` | Browsers find the ingress | `dig cases.bank.example` | The load balancer's address |
| Optional: Kafka, ClamAV, SMTP/IMAP, Redis, Prometheus Operator | Integrations; Redis also provides shared rate-limit counters when configured | — | — |

---

## Step 1. Put the images in the bank's registry

**What:** build (or take from your release pipeline) the three images and push them to a registry the cluster can pull from.
**Why first:** every later step references the images; banks rarely let clusters pull from the internet.

```bash
VERSION=0.1.0
REG=registry.bank.example/case-platform
for app in api web portal; do
  docker build -f apps/$app/Dockerfile -t $REG/bank-case-$app:$VERSION .
  docker push $REG/bank-case-$app:$VERSION
done
```

| Part | Meaning |
|---|---|
| `for app in api web portal` | Same commands for the three images. |
| `-t $REG/bank-case-$app:$VERSION` | Name = registry path + repository + **version tag**. Never `latest`. |
| `docker push` | Upload the layers; the registry stores them by digest. |

✅ `docker push` ends with `0.1.0: digest: sha256:... size: ...`. **Record the three digests**; production should deploy by digest.
❌ `denied: requested access to the resource is denied` → `docker login registry.bank.example` first, or the project doesn't exist. ❌ On an Apple-silicon laptop the image is `arm64`, and x86 nodes then fail with `exec format error`. Build with `docker buildx build --platform linux/amd64 ... --push`, or (better) let CI build it ([CI/CD](ci-cd.md#6-a-release-pipeline-for-this-project)).

If the registry needs credentials, create a pull Secret and list it in `image.pullSecrets`:

```bash
kubectl -n cases create secret docker-registry bank-registry --docker-server=registry.bank.example --docker-username=... --docker-password=...
```

---

## Step 2. Create the database accounts

**What:** create `case_owner` (runs migrations), `case_app` (runs the API) and optionally `case_reporting`.
**Why now:** the Secret in step 4 needs their passwords, and the migration Job in step 7 connects as the owner.

```bash
export OWNER_PASSWORD="$(openssl rand -base64 32)" APP_PASSWORD="$(openssl rand -base64 32)" REPORTING_PASSWORD="$(openssl rand -base64 32)"
envsubst < infra/postgres/roles.sql | psql "$ADMIN_URL" -v ON_ERROR_STOP=1
```

| Part | Meaning |
|---|---|
| `openssl rand -base64 32` | A strong random password. Store all three in the bank's vault now. |
| `envsubst < roles.sql` | Fill `${OWNER_PASSWORD}` etc. into the SQL. |
| `$ADMIN_URL` | A connection as an account allowed to create roles (the managed DB's admin user). |
| `-v ON_ERROR_STOP=1` | Abort on the first error. |

✅ `psql "$ADMIN_URL" -c "\du case_*"` lists `case_app`, `case_owner`, `case_reporting`.
❌ `permission denied to create role` → the admin account lacks `CREATEROLE`. ❌ On a **brand-new, empty** database the audit tables don't exist yet, so their protection is skipped. That's why **step 8 runs this script again** ([the finding](database-in-deployment.md#finding-run-rolessql-after-the-migrations-or-again-after-them)).

---

## Step 3. Configure the identity provider

**What:** register the browser clients and make sure tokens carry the claims the API needs.
**Why now:** the overlay needs the issuer URL and client IDs; the API's guard needs the client allow-list.

### Clients to register

| Client | Type | Settings | Used by |
|---|---|---|---|
| `bank-case-web` | public, **authorization code + PKCE (S256)** | redirect URI `https://cases.bank.example/*`, web origin `https://cases.bank.example` | staff console |
| `bank-case-portal` | public, code + PKCE | redirect URI `https://portal.bank.example/*`, in the **customer** realm | customer portal |
| `bank-case-api` | audience | tokens for the API must have `aud: bank-case-api` (portal: `bank-case-portal-api`) | API token check |
| `intake-gateway`, `attachment-scanner`, `integration-reconciler`, `notification-provider` | confidential, client credentials | service accounts with their single role | machine callers |
| introspection client (optional) | confidential | allowed to call the introspection endpoint | `AUTH_INTROSPECTION_*` |

### The claims contract (staff tokens)

| Claim | Type | Meaning | If missing |
|---|---|---|---|
| `roles` or `realm_access.roles` | string[] | platform roles (`case_agent`, `supervisor`, `auditor`, `admin`, ...) | access denied |
| `queues` | string[] | queues the user may work | access denied |
| `branch`, `department` | string | organisational scope | access denied |
| `legal_entity`, `country` | string | the bank entity and jurisdiction | access denied |
| `azp` | string | the client the token was issued to; must be in `AUTH_ALLOWED_CLIENTS` | 401 |

Service identities need only their role. A complete working example is [infra/keycloak/bank-case-dev-realm.json](../../infra/keycloak/bank-case-dev-realm.json): its `bank-case-web` client is public with `pkce.code.challenge.method: S256` and redirect `http://localhost:5173/*`. The production values differ only in host names. Detailed token checks: [auth → backend guard](../auth/backend-guard.md).

✅ Sign in to the IdP's account page as a test user, decode the access token (e.g. at a local JWT decoder) and see every claim above, the right `iss`, and `aud` containing `bank-case-api`.
❌ Groups exist in the IdP but no `queues` claim appears → a protocol mapper is missing on the client.

---

## Step 4. Create the Kubernetes Secret

**What:** one Secret holding every credential, named as in `existingSecret`.
**Why before install:** the migration hook runs **before** any chart resource and reads `MIGRATION_DATABASE_URL` from it.

Production: an `ExternalSecret` from the bank's vault. The equivalent by hand (lab only):

```bash
kubectl create namespace cases
kubectl -n cases create secret generic bank-case-secrets \
  --from-literal=DATABASE_URL="postgresql://case_app:${APP_PASSWORD}@db.internal:5432/case_platform?sslmode=require" \
  --from-literal=MIGRATION_DATABASE_URL="postgresql://case_owner:${OWNER_PASSWORD}@db.internal:5432/case_platform?sslmode=require" \
  --from-literal=METRICS_TOKEN="$(openssl rand -hex 32)" \
  --from-literal=UPLOAD_LINK_SECRET="$(openssl rand -base64 48)" \
  --from-literal=EMAIL_REFERENCE_SECRET="$(openssl rand -base64 48)"
```

Every key and its meaning: [configuration and secrets → secrets](configuration-and-secrets.md#5-secrets). Passwords with `@`, `:` or `/` must be URL-encoded inside a connection string.

✅ `kubectl -n cases get secret bank-case-secrets -o jsonpath='{.data}' | jq 'keys'` lists the keys (values stay base64; don't print them).
❌ Forgetting `MIGRATION_DATABASE_URL` → the hook Job's pod sits in `CreateContainerConfigError` and `helm install` waits until it times out.

---

## Step 5. Write the bank overlay

**What:** a values file with only what differs from the defaults. Keep it in Git (it contains no secrets).
**Why:** the defaults are deliberately unusable for production (empty issuer, example hosts).

```yaml
# bank-values.yaml
image:
  registry: registry.bank.example/case-platform
  pullSecrets: [{ name: bank-registry }]
  api:    { tag: "0.1.0" }
  web:    { tag: "0.1.0" }
  portal: { tag: "0.1.0" }

ingress:
  className: nginx
  host: cases.bank.example
  tls: { enabled: true, secretName: bank-case-tls }
  annotations:
    cert-manager.io/cluster-issuer: bank-issuer      # cert-manager creates bank-case-tls

oidc:
  issuer: https://idp.bank.example/realms/staff
  jwksUri: https://idp.bank.example/realms/staff/protocol/openid-connect/certs

oidcPortal:
  issuer: https://idp.bank.example/realms/customers
  jwksUri: https://idp.bank.example/realms/customers/protocol/openid-connect/certs

config:
  corsOrigin: https://portal.bank.example             # the portal calls the API cross-origin
  outbox: { publisher: kafka, kafkaBrokers: "kafka-1.bank.internal:9092,kafka-2.bank.internal:9092" }
  objectStorage:
    endpoint: https://s3.ap-southeast-2.amazonaws.com
    publicEndpoint: https://s3.ap-southeast-2.amazonaws.com
    bucket: bank-case-attachments-prod
  portal: { publicUrl: https://portal.bank.example }
  auth:
    allowedClients: bank-case-web,bank-case-portal,intake-gateway   # REQUIRED or the API refuses to start
    introspectionUrl: https://idp.bank.example/realms/staff/protocol/openid-connect/token/introspect

web:
  cspConnectSrc: "'self' https://idp.bank.example https://s3.ap-southeast-2.amazonaws.com"

portal:
  host: portal.bank.example
  tls: { enabled: true, secretName: bank-case-portal-tls }
  cspConnectSrc: "'self' https://idp.bank.example https://s3.ap-southeast-2.amazonaws.com"

networkPolicy:
  ingressNamespaceLabels: { kubernetes.io/metadata.name: ingress-nginx }

metrics:
  serviceMonitor: { enabled: true }
  prometheusRule: { enabled: true }
```

The fields a bank most often gets wrong:

| Field | What goes wrong if wrong | Detail |
|---|---|---|
| `config.auth.allowedClients` | API crash-loops: `AUTH_ALLOWED_CLIENTS is not set` | [guard](configuration-and-secrets.md#2-the-production-safety-guard) |
| `oidc.issuer` | Every API call 401; must equal the token's `iss` character for character | |
| `config.corsOrigin` | Portal loads but can't call the API | [CORS gap](network-and-edge.md#5-cors-and-csp-the-portal-gap) |
| `web.cspConnectSrc` | Sign-in fails: CSP blocks the IdP | [CSP](frontend-containers-and-nginx.md#choosing-csp_connect_src-per-environment) |
| `networkPolicy.ingressNamespaceLabels` | Every request 502/503/504 from the ingress | [NetworkPolicy](network-and-edge.md#other-policy-notes) |
| `config.clamav.host`, `config.email.*` | Workers can't connect under the shipped NetworkPolicy | [blocked ports](network-and-edge.md#finding-three-optional-integrations-are-blocked) |

---

## Step 6. Render and review before touching the cluster

**What:** generate the exact YAML and read it.
**Why:** catching a typo here costs seconds; catching it in a half-applied upgrade costs an incident.

```bash
helm lint deploy/helm/bank-case -f bank-values.yaml
helm template cases deploy/helm/bank-case -n cases -f bank-values.yaml > rendered.yaml
grep -n "image:" rendered.yaml
grep -n -A1 "AUTH_ALLOWED_CLIENTS\|CORS_ORIGIN\|OIDC_ISSUER" rendered.yaml
kubectl apply --dry-run=server -f rendered.yaml      # the API server validates without saving
```

| Command | Meaning |
|---|---|
| `helm lint` | Chart + values sanity check. |
| `helm template ... > rendered.yaml` | Everything that will be applied, as plain YAML. |
| `grep` lines | Spot-check the values that matter most. |
| `kubectl apply --dry-run=server` | Send to the API server for **full validation** (schemas, admission policies) without creating anything. The hook Job is included in the rendered file too. |

✅ `1 chart(s) linted, 0 chart(s) failed`; image lines show your registry and tag; `AUTH_ALLOWED_CLIENTS` has a value; the dry run prints `... created (server dry run)` for each object.
❌ `Error: execution error at (bank-case/templates/...): oidc.issuer is required` → a `required` value is missing from the overlay. ❌ The dry run is rejected by an admission policy (for example OpenShift's SCC refusing `runAsUser: 1000`) → see the [OpenShift note](helm-chart.md#43-security-contexts-l19-l32).

---

## Step 7. Install

```bash
helm upgrade --install cases deploy/helm/bank-case -n cases -f bank-values.yaml --wait --timeout 10m
```

What happens, in order:

1. Helm renders the templates and stores the release as revision 1.
2. **Pre-install hook:** creates `cases-bank-case-migrate-1`; the Job runs `node scripts/migrate.mjs` as `case_owner`; Helm waits for it.
3. On success the Job is deleted (`hook-succeeded`), and Helm applies the ServiceAccount, Services, Deployments, HPA, PDB, Ingresses and NetworkPolicies.
4. `--wait`: Helm waits until the Deployments have their pods ready.

✅ Output ends with `STATUS: deployed` and `REVISION: 1`.
❌ On a brand-new database `--wait` **times out**: the API pods crash-loop with *"could tamper with the audit trail"* because the audit tables were created after step 2. That's expected the first time; do step 8 and they recover. To avoid the noise, run the migration once before the install (`helm install ... --set api.autoscaling.enabled=false --set api.replicas=0`, then step 8, then the real install).

Watch it live in a second terminal:

```bash
kubectl -n cases get pods -w
kubectl -n cases logs job/cases-bank-case-migrate-1 -f        # while the hook runs
```

---

## Step 8. Lock the audit tables (first install only)

```bash
envsubst < infra/postgres/roles.sql | psql "$ADMIN_URL" -v ON_ERROR_STOP=1
psql "$ADMIN_URL" -c "select string_agg(privilege_type, ',') from information_schema.role_table_grants
                      where grantee='case_app' and table_name='audit_events'"
kubectl -n cases rollout restart deployment/cases-bank-case-api
```

✅ The query prints `INSERT,SELECT` (measured: before this step it printed `DELETE,INSERT,SELECT,UPDATE`). The API logs `[DatabaseGuardService] Runtime database role "case_app" cannot alter the audit trail` and the pods become ready.

---

## Step 9. Verify end to end

| # | Check | Command / action | ✅ Expect |
|---|---|---|---|
| 1 | All pods ready | `kubectl -n cases get pods` | `api` ×2, `web` ×2, `portal` ×2 all `1/1 Running`; no restarts climbing |
| 2 | Safety guards passed | `kubectl -n cases logs deploy/cases-bank-case-api \| grep -E "DatabaseGuard\|Refusing"` | the "cannot alter the audit trail" line, no "Refusing" |
| 3 | Readiness through the ingress | `curl -s https://cases.bank.example/v1/health/ready` | `{"status":"ok","database":"reachable"}` |
| 4 | Console and runtime config | `curl -s https://cases.bank.example/config.js` | your issuer and client ID |
| 5 | Security headers | `curl -sI https://cases.bank.example/` | CSP with the IdP in `connect-src`, `X-Frame-Options: DENY` |
| 6 | Staff sign-in | browser: open the console, sign in | dashboard loads; no CSP errors in the browser console |
| 7 | Live updates | open a ticket in two browsers, change it in one | the other updates within a second (SSE through the ingress) |
| 8 | Portal | sign in as a test customer, create a request | no CORS errors; request visible to staff |
| 9 | Uploads | attach a file | upload succeeds; status leaves "pending scan" if ClamAV is configured |
| 10 | Metrics | `curl -s -H "Authorization: Bearer $METRICS_TOKEN" https://cases.bank.example/v1/metrics \| head` | Prometheus text; `audit_runtime_role_safe 1` |
| 11 | Autoscaler | `kubectl -n cases get hpa` | a real CPU %, not `<unknown>` |
| 12 | Audit chain | as an auditor: `POST /v1/audit/verify?full=true` | valid |

Record the outcome; it's the evidence for the bank's change record.

---

## Day 2: upgrade, rollback, rotate, scale, uninstall

### Upgrade

```bash
# change image tags (and chart version) in bank-values.yaml, commit, then:
helm upgrade --install cases deploy/helm/bank-case -n cases -f bank-values.yaml --wait --timeout 10m
```

The pre-upgrade hook migrates first; if it fails, nothing else changes and the old pods keep serving. Then a rolling update, one extra pod at a time ([runtime](kubernetes-runtime.md#2-a-rolling-update-step-by-step)). Before upgrading, read the release's migrations for anything that isn't [expand-only](database-in-deployment.md#5-zero-downtime-schema-changes-expand-and-contract).

### Rollback

```bash
helm history cases -n cases
helm rollback cases <previous-revision> -n cases --wait
```

Rolls back **manifests only**; the schema stays migrated, which is safe because migrations are backward compatible ([why](database-in-deployment.md#7-rollback-code-is-easy-schema-is-not)).

### Rotate a credential

Update it in the vault (the ExternalSecret syncs it), then `kubectl -n cases rollout restart deployment/cases-bank-case-api`. Env vars are read once at start.

### Scale

Change `api.autoscaling.maxReplicas` only after checking the [connection budget](database-in-deployment.md#6-the-connection-budget).

### Uninstall

`helm uninstall cases -n cases` removes the release's objects. The database, the bucket, the Secret and the TLS certificates aren't created by the chart and remain.

---

## Audit operations after go-live

- **Verification** runs hourly (incremental) and daily (full). Alert on `audit_chain_valid == 0`, a stale `audit_chain_last_verified_timestamp_seconds`, and `audit_runtime_role_safe == 0` (shipped in [alert-rules.yaml](../../deploy/monitoring/alert-rules.yaml)).
- **Anchors** are published daily to the event bus and, with object storage, as signed objects under `audit-anchors/`. Use a bucket with Object Lock, or a SIEM the database administrators can't alter. Generate keys with `node scripts/generate-anchor-keys.mjs`; the private key goes in the Secret (`AUDIT_ANCHOR_SIGNING_PRIVATE_KEY`), the public key in `config.audit.anchorPublicKey`.
- **SIEM streaming:** `config.audit.streamEnabled: true` publishes each audit event to `<prefix>.audit`.
- **Archiving old events:** `scripts/archive-audit.mjs --through <sequence> --out <dir>` as the **owner** account; keep the `.jsonl` and `.manifest.json` in write-once storage. Never delete audit rows by hand; that's indistinguishable from tampering ([audit archiving](../audit/integrity-and-anchors.md#6-archiving-old-events)).
- **After a restore:** `POST /v1/audit/verify?full=true`, then compare with the latest anchor held outside the database.

## Customer document uploads (portal)

Browsers upload straight to object storage with short-lived presigned URLs, so two things outside the API must allow it:

1. The portal's CSP (`portal.cspConnectSrc`) must include the object store's **public** origin.
2. The bucket's **CORS rules** must allow `PUT` from `https://portal.bank.example` (and from the console's origin for staff uploads).

Limits: `PORTAL_MAX_ATTACHMENT_BYTES` (10 MB), `PORTAL_MAX_ATTACHMENTS_PER_REQUEST` (10), `PORTAL_MAX_UPLOADS_PER_HOUR` (20); these can't currently be changed through Helm ([gap](configuration-and-secrets.md#6-finding-25-settings-the-chart-cant-set)). Secure upload links for callers without a portal account need `UPLOAD_LINK_SECRET` (in the Secret; the guard rejects the dev value) and `config.portal.publicUrl`; the portal's `/upload` path is served by the same SPA. Without object storage the portal reports that sending documents is unavailable.

## Disaster-recovery exercise

Restore a backup into an empty environment, run the install (the migration Job is a no-op at head), check readiness, run a full audit verification and compare with the external anchor. Record the measured RTO and RPO as evidence. Full procedure: [disaster recovery](../operations/disaster-recovery.md).

Next: [Troubleshooting](troubleshooting.md)

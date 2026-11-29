# Configuration and secrets

[Back to Deployment index](README.md) · Previous: [Local stack](local-stack-compose.md) · Next: [Database in deployment](database-in-deployment.md)

> **Externalised configuration** (technical term, the "config" rule of the twelve-factor app): everything that differs between deployments is supplied from outside the image, as environment variables, and the code reads it at start-up.
> In plain words: the meal kit is identical for every city; each restaurant only fills in a card with its own address and suppliers.

There are two kinds of configuration in this platform. Don't mix them up in an interview:

| Kind | Examples | Where it lives | Who changes it | Topic |
|---|---|---|---|---|
| **Deployment configuration** | database URL, IdP issuer, feature switches, limits | environment variables | the platform team, via a deployment | **this page** |
| **Business configuration** | queues, SLA policies, templates, routing rules | database tables | bank administrators, in the console, audited | [Configuration](../configuration/README.md) |

---

## 1. How a setting reaches the process

```mermaid
flowchart LR
  subgraph Image["Image defaults"]
    I1["ENV NODE_ENV=production<br/>ENV CSP_CONNECT_SRC='self'"]
  end
  subgraph Local["Local"]
    C1["docker-compose.yml environment"]
    C2[".env file for npm run start:dev"]
  end
  subgraph Prod["Kubernetes"]
    V1["values.yaml defaults"] --> V3["merged values"]
    V2["bank-values.yaml overlay"] --> V3
    V3 -->|"apiEnv helper"| E1["Deployment env: name/value"]
    S1["Secret bank-case-secrets<br/>from Vault or External Secrets"] -->|secretKeyRef| E1
  end
  I1 & C1 & C2 & E1 --> P["process.env in the API"]
```

| Layer | Wins over | Notes |
|---|---|---|
| Image `ENV` | nothing | `NODE_ENV=production` is baked into the API image, which **turns on the safety guard by default**. |
| Compose `environment:` / Kubernetes `env:` | image `ENV` | The normal way to configure. |
| `.env` file | nothing already set | Read by `dotenv` ([main.ts#L2](../../apps/api/src/main.ts#L2)) for host development only. `.dockerignore` keeps `.env` out of images. dotenv never overrides a variable that is already set. |
| Helm overlay (`-f bank-values.yaml`) | `values.yaml` | Later `-f` files and `--set` win. |

---

## 2. The production safety guard

[production-safety.ts#L6-L20](../../apps/api/src/production-safety.ts#L6-L20) runs **before Nest starts** ([main.ts#L14](../../apps/api/src/main.ts#L14)). If `NODE_ENV=production` and `ALLOW_DEV_SETTINGS` isn't `true`, it collects every problem and refuses to start:

| Check | Rejects | Why it's dangerous |
|---|---|---|
| `OIDC_ISSUER`, `PORTAL_OIDC_ISSUER` look local | `localhost`, `127.0.0.1`, `host.docker.internal`, or a `dev` path/host segment | The dev realm's passwords are public: pointing at it is effectively no authentication. |
| `DATABASE_URL` contains `case_password` | the compose password | Public in the repo. |
| `OBJECT_STORAGE_SECRET_ACCESS_KEY` starts `local-` | the compose key | Public. |
| `EMAIL_REFERENCE_SECRET`, `UPLOAD_LINK_SECRET`, introspection secret start `local-dev` | dev signing keys | Anyone could forge upload links or sender pseudonyms. |
| `AUTH_ALLOWED_CLIENTS` empty | missing allow-list | A token from **any** application in the bank's IdP would be accepted. |
| `AUDIT_REQUIRE_RESTRICTED_DB_ROLE` not `true` | missing audit protection | The API might run as an account that can rewrite the audit trail. |

Measured, running the image with no settings at all:

```text
Error: Refusing to start in production:
 - AUTH_ALLOWED_CLIENTS is not set (tokens issued to any application would be accepted)
 - AUDIT_REQUIRE_RESTRICTED_DB_ROLE is not true (the application could be running as an account that can alter the audit trail)
Fix these, or set ALLOW_DEV_SETTINGS=true on a development machine.
```

The process exits with code 1. On Kubernetes that becomes **CrashLoopBackOff**, and `kubectl logs` shows exactly this message.

> **Fail-closed configuration** (technical term): when settings are unsafe, the system refuses to run instead of running insecurely.
> In plain words: the restaurant won't open if the fire alarm isn't connected, even if the food is ready.

A second guard runs **after** the database connects: `DatabaseGuardService` inspects the runtime account's privileges on the audit tables and, with `AUDIT_REQUIRE_RESTRICTED_DB_ROLE=true`, throws ([database-guard.service.ts#L29-L33](../../apps/api/src/database/database-guard.service.ts#L29-L33)). That one is covered in [database in deployment](database-in-deployment.md#3-two-accounts-owner-and-app).

### Finding: the chart's defaults crash-loop

[values.yaml#L56](../../deploy/helm/bank-case/values.yaml#L56) sets `config.auth.allowedClients: ""`. The chart sets `NODE_ENV=production` and never sets `ALLOW_DEV_SETTINGS`. So **an install with only the "minimum" overlay crash-loops** with the first message above. Measured with Helm-equivalent settings:

```text
docker run -e OIDC_ISSUER=https://idp.bank.example/realms/staff -e AUTH_ALLOWED_CLIENTS= \
           -e AUDIT_REQUIRE_RESTRICTED_DB_ROLE=true ... bank-case-api
Error: Refusing to start in production:
 - AUTH_ALLOWED_CLIENTS is not set (tokens issued to any application would be accepted)
```

This is correct behaviour (the guard did its job), but the minimum overlay in the old deployment guide didn't mention it. **Always set `config.auth.allowedClients`** (for example `bank-case-web,intake-gateway`). A stronger chart would use `required` for it, as it already does for `oidc.issuer`.

---

## 3. The minimum production values

What every bank's overlay must contain. Each row is something the chart can't guess.

| Value | Plain meaning | What to choose | What goes wrong if wrong |
|---|---|---|---|
| `image.registry` | Where the cluster pulls images from. | The bank's internal registry path, e.g. `registry.bank.example/case-platform`. | `ImagePullBackOff`: the pod can't download the image. |
| `image.api.tag` (and web, portal) | Which build to run. | An immutable version or, better, a digest. Never `latest`. | Different nodes may run different code; you can't tell what's deployed. |
| `ingress.host` | The staff URL. | `cases.<bank domain>`. | Browsers get the wrong certificate or a 404 from the ingress. |
| `ingress.className` | Which ingress controller handles it. | `nginx` for ingress-nginx; OpenShift uses its router class. | No controller picks the Ingress up: nothing answers. |
| `ingress.tls.secretName` | The certificate Secret. | Created by cert-manager or the bank's PKI. | Browser certificate error. |
| `oidc.issuer` | The staff IdP's issuer URL, **exactly** as it appears in the tokens' `iss`. | e.g. `https://idp.bank.example/realms/staff`. `required`: rendering fails without it. | Every request 401: issuer mismatch. Even a trailing slash matters. |
| `oidc.jwksUri` | Where the API fetches the IdP's public signing keys. | The IdP's JWKS endpoint. `required`. | 401 on every request; the API can't verify signatures. |
| `config.auth.allowedClients` | Which applications' tokens are accepted (the `azp` claim). | `bank-case-web,intake-gateway` plus any service clients. | **API crash-loops** (guard). |
| `existingSecret` | Name of the Secret holding credentials (§5). | e.g. `bank-case-secrets`. | `CreateContainerConfigError`: Kubernetes can't find the Secret or the required `DATABASE_URL` key. |
| `web.cspConnectSrc` | Extra origins the console may call. | `'self' https://idp.bank.example` (+ object store if staff upload). | Sign-in blocked by CSP. |
| `config.corsOrigin` | Origins allowed to call the API cross-origin. | `https://portal.bank.example` **if the portal is enabled**. | The portal can't call the API ([network and edge](network-and-edge.md#5-cors-and-csp-the-portal-gap)). |
| `portal.host`, `oidcPortal.*`, `portal.cspConnectSrc` | The customer portal's host, IdP and CSP. | Or `portal.enabled: false`. | Portal broken or disabled. |
| `config.objectStorage.*` | Bucket, endpoint, public endpoint, region, encryption. | The bank's S3-compatible store. | Uploads report "unavailable". |

A complete example overlay is in [production install runbook → step 5](production-runbook.md#step-5-write-the-bank-overlay).

---

## 4. Settings that change with replica count

Some numbers are **per pod**. When the HPA runs six pods, they multiply:

| Setting | Per pod | With 6 pods | What to do |
|---|---|---|---|
| `DATABASE_POOL_MAX` (default 20) | up to 20 connections | up to **120**: above PostgreSQL's default `max_connections` of 100 | Size the pool so `pods × pool + migrations + admin < max_connections`, or add PgBouncer ([database in deployment](database-in-deployment.md#6-the-connection-budget)). |
| `RATE_LIMIT_PER_MINUTE` (600) | 600/min per client IP, shared through Redis when `REDIS_URL` is configured; otherwise per pod | 600/min cluster-wide with shared Redis, or up to 3,600/min without it | Use unique Redis prefixes per environment and keep a gateway limit as an outer control. |
| SSE connections | each pod holds its own streams and one `LISTEN` connection | 6 `LISTEN` connections | Fine; counts toward the connection budget. |
| Background workers | every pod runs the outbox dispatcher, scanner and email workers | 6 dispatchers | Safe by design (skip-locked claims), but each polls the database every `OUTBOX_POLL_MS` (2 s): 6 pods = 3 polls per second. |

---

## 5. Secrets

> **Secret** (technical term): configuration whose disclosure would let someone impersonate the system or read data: passwords, signing keys, API tokens.
> In plain words: the keys to the building. They don't go in the recipe book, they don't go in the meal kit, and they don't go in the franchise manual.

The chart **never creates Secrets from values** ([values.yaml#L33-L39](../../deploy/helm/bank-case/values.yaml#L33-L39)). Values files end up in Git, in Helm's release history (stored in the cluster) and in CI logs. Instead the bank creates **one** Secret by its own process, and the chart references it by name.

| Key | Required? | Used by | Plain meaning |
|---|---|---|---|
| `DATABASE_URL` | **yes** (not `optional`) | API | Connection string for the **restricted** `case_app` account. |
| `MIGRATION_DATABASE_URL` | yes if migrations enabled | migrate Job only | Connection string for the **owner** `case_owner` account. |
| `REDIS_URL` | no | API | Configuration/compliance and authentication external-check cache, plus shared global/portal rate-limit stores when configured. Use TLS/ACLs in production. |
| `METRICS_TOKEN` | no (metrics endpoint off without it) | API, ServiceMonitor | Bearer token Prometheus must send. |
| `OBJECT_STORAGE_ACCESS_KEY_ID`, `OBJECT_STORAGE_SECRET_ACCESS_KEY` | no | API | Bucket credentials (omit if the platform uses workload identity). |
| `SMTP_USER`, `SMTP_PASSWORD`, `IMAP_USER`, `IMAP_PASSWORD` | no | email workers | Mail accounts. |
| `EMAIL_REFERENCE_SECRET` | if email intake used | API | HMAC key for sender pseudonyms. |
| `UPLOAD_LINK_SECRET` | if upload links used | API | HMAC key signing secure upload links. |
| `AUTH_INTROSPECTION_CLIENT_ID`, `AUTH_INTROSPECTION_CLIENT_SECRET` | if introspection used | API | Confidential client that may ask the IdP "is this token still active?". |
| `ENTITLEMENT_TOKEN`, `CRM_CONTACT_TOKEN`, `SMS_GATEWAY_TOKEN` | if those integrations are used | API | Bearer tokens for bank services. |
| `AUDIT_ANCHOR_SIGNING_PRIVATE_KEY` | if signed anchors used | API | Ed25519 private key (`node scripts/generate-anchor-keys.mjs`). The **public** key goes in values. |

How the template wires them ([_helpers.tpl#L86-L99](../../deploy/helm/bank-case/templates/_helpers.tpl#L86-L99)):

```yaml
- name: DATABASE_URL
  valueFrom: { secretKeyRef: { name: bank-case-secrets, key: DATABASE_URL } }
- name: REDIS_URL
  valueFrom: { secretKeyRef: { name: bank-case-secrets, key: REDIS_URL, optional: true } }
```

`REDIS_KEY_PREFIX` and `REDIS_RATE_LIMIT_KEY_PREFIX` are non-secret deployment settings. Set distinct values per environment; the chart defaults them to `bank-case:production` and `bank-case:production:rate-limit`.

| Field | Plain meaning |
|---|---|
| `valueFrom.secretKeyRef` | "Take this variable's value from key X of Secret Y" instead of writing the value here. |
| `optional: true` | If the key is missing, leave the variable unset instead of refusing to start the pod. |
| no `optional` (on `DATABASE_URL`) | Missing key = the pod stays in `CreateContainerConfigError` with an event naming the key. |

### Getting the Secret into the cluster

| Option | How it works | When to choose |
|---|---|---|
| **External Secrets Operator** | A `ExternalSecret` object says "copy keys from Vault/AWS Secrets Manager into a Kubernetes Secret named X", and keeps it in sync. | Most banks: one source of truth, rotation without redeploying manifests. |
| **Vault Agent / CSI driver** | Secrets mounted as files or synced from Vault. | Vault-centric shops. |
| **Sealed Secrets** | Encrypt the Secret with the cluster's public key; the encrypted file can live in Git. | GitOps without an external vault. |
| `kubectl create secret` by hand | Fine for a lab. | Never for production: no audit trail, no rotation. |

For a lab:

```bash
kubectl -n cases create secret generic bank-case-secrets \
  --from-literal=DATABASE_URL='postgresql://case_app:APP_PW@db.internal:5432/case_platform?sslmode=require' \
  --from-literal=MIGRATION_DATABASE_URL='postgresql://case_owner:OWNER_PW@db.internal:5432/case_platform?sslmode=require' \
  --from-literal=UPLOAD_LINK_SECRET="$(openssl rand -base64 48)"
```

| Part | Plain meaning |
|---|---|
| `generic` | A plain key/value Secret (as opposed to `tls` or `docker-registry`). |
| `--from-literal=KEY=value` | One key. Quote the value so the shell doesn't interpret `?` or `&`. |
| `sslmode=require` | Encrypt the database connection. Managed databases usually demand it. |
| `openssl rand -base64 48` | 48 random bytes, base64-encoded: a strong signing key. |

**Rotation caveat:** environment variables are read **once at process start**. After rotating a Secret, run `kubectl rollout restart deployment/<release>-bank-case-api` so pods pick up the new value (or use a tool such as Reloader that does it automatically).

---

## 6. Finding: 25 settings the chart can't set

The API reads **94** environment variables; the chart's `apiEnv` helper sets **69** of them and has no `extraEnv` hook, so the other 25 always use their code defaults on Kubernetes. Found by comparing every `process.env.X` in `apps/api/src` with the helper's names. Those that matter most:

| Not settable via Helm | Default | Why a bank might need it |
|---|---|---|
| `DATABASE_POOL_MAX`, `DATABASE_CONNECT_TIMEOUT_MS`, `DATABASE_STATEMENT_TIMEOUT_MS`, `DATABASE_IDLE_IN_TRANSACTION_MS` | 20, 10 s, 60 s, 60 s | Fit the [connection budget](database-in-deployment.md#6-the-connection-budget) when scaling. |
| `REPORT_EXPORT_ENABLED` | false | Scheduled regulator reports can't be switched on. |
| `PORTAL_MAX_ATTACHMENT_BYTES`, `PORTAL_MAX_ATTACHMENTS_PER_REQUEST`, `PORTAL_MAX_UPLOADS_PER_HOUR` | 10 MB, 10, 20 | Customer upload limits. |
| `MAX_BODY_BYTES` | 1 MiB | Request size cap. |
| `AUDIT_LIST_VIEWS`, `AUDIT_INTEGRITY_ENABLED` | true, true | Audit volume tuning. |
| `OUTBOX_POLL_MS`, `WORKFLOW_TICK_MS`, `DELIVERY_POLL_MS`, `IMAP_POLL_MS` | 2 s, 60 s, ... | Worker cadence. |
| `AUTH_INTROSPECTION_FAIL_OPEN`, `ENTITLEMENT_FAIL_OPEN` | false | Correct defaults (fail closed); worth being able to see them set explicitly. |

The usual fix is a generic escape hatch:

```yaml
# values.yaml
api:
  extraEnv: []        # e.g. [{ name: DATABASE_POOL_MAX, value: "10" }]
```

```yaml
# templates/api.yaml, under env:
env:
  {{- include "bank-case.apiEnv" . | nindent 12 }}
  {{- with .Values.api.extraEnv }}{{ toYaml . | nindent 12 }}{{- end }}
```

---

## 7. Full reference

The complete list with comments is [apps/api/.env.example](../../apps/api/.env.example); the Helm-to-env mapping is [_helpers.tpl#L33-L100](../../deploy/helm/bank-case/templates/_helpers.tpl#L33-L100). The switches people ask about most:

| Setting | Default | Meaning |
|---|---|---|
| `OUTBOX_DISPATCHER_ENABLED` / `OUTBOX_PUBLISHER` | true / `log` | Drain the outbox; `kafka` publishes to `KAFKA_BROKERS`. `log` only logs: useful before the bank's bus is connected. |
| `WORKFLOW_SCHEDULER_ENABLED` | true | SLA timers, regulatory clocks, escalation, verification. |
| `RETENTION_ENFORCEMENT_ENABLED` | **false** | De-identifies expired closed tickets. **Destructive**; enable only after the bank approves retention schedules. |
| `BUSINESS_TIMEZONE` | `Australia/Sydney` | Business-day maths for regulatory clocks. |
| `METRICS_TOKEN` | unset = endpoint off | Enables `/v1/metrics` behind a bearer token. |
| `REDIS_KEY_PREFIX` | environment-specific default | Prefixes configuration, compliance, authentication-check and portal-counter keys; use a distinct value per deployment. |
| `REDIS_RATE_LIMIT_KEY_PREFIX` | environment-specific default | Prefixes shared rate-limit counters separately from cache keys. |
| `REDIS_CONNECT_TIMEOUT_MS` / `REDIS_RETRY_DELAY_MS` | 1000 / 5000 | Cache connection timeout and retry cooldown; Redis remains optional. |
| `TRUST_PROXY` | false (chart: true) | Trust `X-Forwarded-For` so rate limiting sees the real client IP behind the ingress. Only true behind a trusted proxy; otherwise clients could spoof their IP. |
| `STEP_UP_MAX_AGE_SECONDS` | 0 (chart: 900) | Sensitive actions need a login within the last 15 minutes. |
| `AUDIT_REQUIRE_RESTRICTED_DB_ROLE` | false (chart: true) | Refuse to start as an account that could alter the audit trail. |

Next: [Database in deployment](database-in-deployment.md)

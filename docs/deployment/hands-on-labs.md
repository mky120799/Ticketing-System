# Hands-on labs

[Back to Deployment index](README.md) · Previous: [Troubleshooting](troubleshooting.md) · Next: [Interview Q&A](interview-qa.md)

Ten labs that let you **see** every claim in this folder on your own laptop. Labs 1-8 need only Docker and were run exactly as written; the outputs shown are real (timings and IDs will differ on your machine). Labs 9-10 need `helm` and `kind` (not installed on the machine these docs were written on), so their expected output is described rather than captured.

None of the labs touches your real local stack: they use their own containers (`lab-*`), their own network (`deploylab`) and their own ports (3900, 3901), so `./stack.sh` data is safe. Each lab ends with a cleanup line, and there's a full cleanup at the end.

| Lab | You'll see | Concept |
|---|---|---|
| 1 | Build the three images; measure sizes and layers | [Container images](container-images.md) |
| 2 | nginx running read-only: headers, caching, SPA fallback | [Frontend containers](frontend-containers-and-nginx.md) |
| 3 | `/config.js` generated from env; escaping; what breaks without a writable folder | [Runtime config](frontend-containers-and-nginx.md#3-runtime-configuration-configjs) |
| 4 | The production safety guard refusing to start | [Configuration](configuration-and-secrets.md#2-the-production-safety-guard) |
| 5 | Dependencies failing: DB frozen, Redis gone, DB restarted | [Topology](topology.md#4-dependencies-required-vs-optional-and-what-failure-looks-like-measured) |
| 6 | Production-style database accounts, and the ordering trap | [Database in deployment](database-in-deployment.md#3-two-accounts-owner-and-app) |
| 7 | SIGTERM ignored by PID 1 | [Graceful shutdown](kubernetes-runtime.md#5-graceful-shutdown-the-finding) |
| 8 | CORS preflight for the portal; compose profiles | [Network](network-and-edge.md#5-cors-and-csp-the-portal-gap), [Compose](local-stack-compose.md#2-profiles-which-services-start) |
| 9 | Render and read the Helm chart (needs helm) | [Helm chart](helm-chart.md) |
| 10 | Install on a local kind cluster (needs kind + helm) | [Runbook](production-runbook.md) |

---

## Setup

Run everything **in bash, from the repository root**:

```bash
cd "/path/to/Ticketing System "      # note: this repo's folder name ends with a space, so keep the quotes
bash                                 # if your shell is zsh
docker version --format '{{.Server.Version}}'
```

✅ A version number (these labs used 29.5.2).

> **Why bash?** zsh treats `$name:l` as "lower-case modifier", so `-t bank-case-$app:lab` silently becomes `bank-case-apiab`, and it doesn't split `$VAR` into words. Both bit the author while writing these labs.

---

## Lab 1. Build the images and look inside

```bash
for app in api web portal; do
  docker build -q -f apps/$app/Dockerfile -t bank-case-$app:lab .
done
docker images --format '{{.Repository}}:{{.Tag}}  {{.Size}}' | grep 'bank-case-.*:lab'
docker image inspect bank-case-api:lab --format 'user={{.Config.User}} cmd={{.Config.Cmd}} layers={{len .RootFS.Layers}}'
docker image inspect bank-case-web:lab --format 'user={{.Config.User}} cmd={{.Config.Cmd}} layers={{len .RootFS.Layers}}'
docker history --format '{{.Size}}\t{{.CreatedBy}}' bank-case-api:lab | head -9 | cut -c1-70
docker save bank-case-api:lab | gzip -1 | wc -c | awk '{printf "api compressed: %.1f MB\n", $1/1048576}'
```

| Part | Meaning |
|---|---|
| `-q` | Quiet: print only the image ID. Drop it to watch each stage. |
| `-f apps/$app/Dockerfile ... .` | Which Dockerfile; the context is the repo root ([why](container-images.md#1-the-build-context-and-dockerignore)). |
| `docker image inspect --format` | Read fields from the image's config with a Go template. |
| `docker history` | One line per layer, newest first, with its size. |
| `docker save \| gzip \| wc -c` | Roughly what a registry stores and a node downloads. |

Measured output:

```text
bank-case-web:lab  77.9MB
bank-case-api:lab  389MB
bank-case-portal:lab  76.7MB
user=node cmd=[node dist/main.js] layers=11
user=101 cmd=[nginx -g daemon off;] layers=12
0B      CMD ["node" "dist/main.js"]
0B      EXPOSE [3000/tcp]
0B      USER node
24.6kB  COPY apps/api/scripts/migrate.mjs ./scripts/…
152kB   COPY apps/api/migrations ./migrations # buil…
20.5kB  COPY apps/api/package.json ./ # buildkit
1.43MB  COPY /repo/apps/api/dist ./dist # buildkit
16.4MB  COPY /repo/apps/api/node_modules ./node_modu…
121MB   COPY /repo/node_modules /repo/node_modules #…
api compressed: 73.1 MB
```

✅ Three images; the API runs as `node`, nginx as `101`; your code (`dist`) is ~1.4 MB of a 73 MB image.
**Try:** change one line in `apps/api/src/health.controller.ts`, rebuild without `-q`, and watch `CACHED` on the `npm ci` steps: only the build and later steps rerun.

---

## Lab 2. nginx read-only: headers, caching, fallback

```bash
docker run -d --name lab-web --read-only --cap-drop ALL \
  --tmpfs /tmp:uid=101,gid=101 --tmpfs /var/cache/nginx:uid=101,gid=101 --tmpfs /etc/nginx/conf.d:uid=101,gid=101 \
  -p 3901:8080 -e API_URL=/v1 -e OIDC_AUTHORITY=https://idp.bank.example/realms/staff -e OIDC_CLIENT_ID=bank-case-web \
  -e CSP_CONNECT_SRC="'self' https://idp.bank.example" bank-case-web:lab
sleep 2
curl -s localhost:3901/config.js; echo
curl -sI localhost:3901/ | grep -iE '^HTTP|cache-control|content-security|x-frame'
curl -s -o /dev/null -w 'deep link /tickets/abc: %{http_code} %{content_type}\n' localhost:3901/tickets/abc
ASSET=$(curl -s localhost:3901/ | grep -oE '/assets/[^"]+\.js' | head -1)
curl -sI localhost:3901$ASSET | grep -i cache-control
curl -s -o /dev/null -w 'missing asset: %{http_code}\n' localhost:3901/assets/nope.js
curl -s localhost:3901/healthz
```

| Flag | Meaning |
|---|---|
| `--read-only` | Root filesystem read-only, like `readOnlyRootFilesystem: true`. |
| `--cap-drop ALL` | No Linux capabilities. |
| `--tmpfs /path:uid=101,gid=101` | An in-memory writable folder owned by nginx's user. |
| `-e NAME=value` | The runtime settings the entrypoint scripts read. |

Measured output:

```text
window.__APP_CONFIG__ = { apiUrl: "/v1", oidcAuthority: "https://idp.bank.example/realms/staff", oidcClientId: "bank-case-web" };
HTTP/1.1 200 OK
X-Frame-Options: DENY
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://idp.bank.example; frame-ancestors 'none'; base-uri 'self'; form-action 'self'
Cache-Control: no-cache
deep link /tickets/abc: 200 text/html
Cache-Control: public, max-age=31536000, immutable
missing asset: 404
ok
```

✅ Your `CSP_CONNECT_SRC` appears inside the CSP; deep links return the SPA; hashed assets are cached for a year; missing assets are real 404s.
**Try:** `docker logs lab-web | head -12` to see the entrypoint run `20-envsubst-on-templates.sh` and `40-runtime-config.sh`.

Cleanup: `docker rm -f lab-web`

---

## Lab 3. What breaks without a writable folder, and escaping

```bash
docker run -d --name lab-web-broken --read-only --tmpfs /tmp:uid=101,gid=101 --tmpfs /var/cache/nginx:uid=101,gid=101 bank-case-web:lab
sleep 3
docker inspect lab-web-broken --format 'running={{.State.Running}} exit={{.State.ExitCode}}'
docker logs lab-web-broken 2>&1 | grep -i 'read-only'
docker rm -f lab-web-broken
docker run --rm -e 'OIDC_CLIENT_ID=x"};alert(1);//' --entrypoint sh bank-case-web:lab \
  -c '/docker-entrypoint.d/40-runtime-config.sh && cat /tmp/app-config/config.js'
```

Measured output:

```text
running=false exit=1
10-listen-on-ipv6-by-default.sh: info: can not modify /etc/nginx/conf.d/default.conf (read-only file system?)
/docker-entrypoint.d/20-envsubst-on-templates.sh: line 53: can't create /etc/nginx/conf.d/security-headers.inc: Read-only file system
lab-web-broken
window.__APP_CONFIG__ = { apiUrl: "/v1", oidcAuthority: "", oidcClientId: "x\"};alert(1);//" };
```

✅ Without the `conf.d` folder the container exits 1 with a clear message; the injected quote is escaped (`\"`), so the value stays a string.

---

## Lab 4. The production safety guard

```bash
docker run --rm bank-case-api:lab 2>&1 | grep -A3 '^Error'
docker run --rm -e OIDC_ISSUER=http://localhost:8080/realms/bank-case-dev -e AUTH_ALLOWED_CLIENTS=bank-case-web \
  -e AUDIT_REQUIRE_RESTRICTED_DB_ROLE=true bank-case-api:lab 2>&1 | grep -A2 '^Error'
```

Measured output:

```text
Error: Refusing to start in production:
 - AUTH_ALLOWED_CLIENTS is not set (tokens issued to any application would be accepted)
 - AUDIT_REQUIRE_RESTRICTED_DB_ROLE is not true (the application could be running as an account that can alter the audit trail)
Fix these, or set ALLOW_DEV_SETTINGS=true on a development machine.
Error: Refusing to start in production:
 - OIDC_ISSUER points at a local or development identity provider
Fix these, or set ALLOW_DEV_SETTINGS=true on a development machine.
```

✅ The image is "production" by default (`NODE_ENV=production`) and refuses unsafe settings before Nest even starts. On Kubernetes this is the `CrashLoopBackOff` you'd see if `config.auth.allowedClients` were left empty.

---

## Lab 5. Break the dependencies

Start a private network, a throwaway Postgres and Redis, migrate, and start the API with development settings:

```bash
docker network create deploylab
docker run -d --name lab-pg --network deploylab -e POSTGRES_DB=case_platform -e POSTGRES_USER=case_user -e POSTGRES_PASSWORD=lab_pw postgres:16-alpine
docker run -d --name lab-redis --network deploylab redis:7-alpine
until docker exec lab-pg pg_isready -U case_user -d case_platform >/dev/null 2>&1; do sleep 1; done; sleep 2
docker run --rm --network deploylab -e DATABASE_URL=postgresql://case_user:lab_pw@lab-pg:5432/case_platform bank-case-api:lab node scripts/migrate.mjs 2>&1 | tail -1
docker run --rm --network deploylab -e DATABASE_URL=postgresql://case_user:lab_pw@lab-pg:5432/case_platform bank-case-api:lab node scripts/migrate.mjs 2>&1 | tail -2
docker run -d --name lab-api --network deploylab -p 3900:3000 -e ALLOW_DEV_SETTINGS=true \
  -e DATABASE_URL=postgresql://case_user:lab_pw@lab-pg:5432/case_platform -e REDIS_URL=redis://lab-redis:6379 \
  -e OIDC_ISSUER=https://idp.example/realms/x -e OIDC_JWKS_URI=https://idp.example/certs -e OUTBOX_PUBLISHER=log bank-case-api:lab
until curl -fsS localhost:3900/v1/health/ready 2>/dev/null; do sleep 1; done; echo
```

| Part | Meaning |
|---|---|
| `docker network create deploylab` | A private network; containers find each other by name (`lab-pg`). |
| `until ... pg_isready ...; do sleep 1; done` | Wait for Postgres, like compose's `service_healthy`. |
| `node scripts/migrate.mjs` (twice) | First run applies all migrations, second is a no-op: what every deploy does. |
| `ALLOW_DEV_SETTINGS=true` | Skip the safety guard for this lab (dummy issuer, superuser account). |

Measured output:

```text
Migrations complete!
No migrations to run!
Migrations complete!
{"status":"ok","database":"reachable"}
```

Now break things one at a time:

```bash
docker stop lab-redis >/dev/null; sleep 3
curl -s -w '  (Redis stopped)\n' localhost:3900/v1/health/ready
docker pause lab-pg >/dev/null
curl -s -m 5 -o /dev/null -w 'ready with DB frozen: %{http_code} after %{time_total}s\n' localhost:3900/v1/health/ready
curl -s -m 5 -o /dev/null -w 'live  with DB frozen: %{http_code} after %{time_total}s\n' localhost:3900/v1/health/live
docker unpause lab-pg >/dev/null
docker restart lab-pg >/dev/null; sleep 3
docker inspect lab-api --format 'API after a database restart: running={{.State.Running}} exit={{.State.ExitCode}}'
docker logs lab-api 2>&1 | grep -E "Unhandled 'error'|terminating connection" | head -2
```

Measured output:

```text
{"status":"ok","database":"reachable"}  (Redis stopped)
ready with DB frozen: 000 after 5.004587s
live  with DB frozen: 200 after 0.014007s
API after a database restart: running=false exit=1
      throw er; // Unhandled 'error' event
error: terminating connection due to administrator command
```

✅ What you just proved:
- Redis is optional: the API stays ready without it.
- A frozen database makes **readiness** fail (here curl gave up after 5 s; a probe gives up after 1 s) while **liveness** stays green, so Kubernetes stops routing to the pod instead of restarting it.
- A database **restart** crashes the process: the [pool error finding](topology.md#finding-a-database-restart-crashes-the-api).

Cleanup: `docker rm -f lab-api lab-redis`

---

## Lab 6. Production-style database accounts and the ordering trap

Uses `lab-pg` from lab 5 (it's running again after the restart).

```bash
docker exec lab-pg psql -U case_user -d postgres -qc "create database case_prod"
OWNER_PASSWORD=owner_pw APP_PASSWORD=app_pw REPORTING_PASSWORD=rep_pw envsubst < infra/postgres/roles.sql \
  | docker exec -i lab-pg psql -U case_user -d case_prod -v ON_ERROR_STOP=1 -q
docker run --rm --network deploylab -e DATABASE_URL=postgresql://case_owner:owner_pw@lab-pg:5432/case_prod bank-case-api:lab node scripts/migrate.mjs 2>&1 | tail -1
docker exec lab-pg psql -U case_user -d case_prod -tAc "select string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants where grantee='case_app' and table_name='audit_events'"
```

You ran `roles.sql` **before** the first migration, then migrated as the owner. Measured:

```text
Migrations complete!
DELETE,INSERT,SELECT,UPDATE
```

The application account can **update and delete audit events**. Start the API the production way: no dev bypass, restricted account required.

```bash
docker run --rm --network deploylab -e DATABASE_URL=postgresql://case_app:app_pw@lab-pg:5432/case_prod \
  -e OIDC_ISSUER=https://idp.bank.example/realms/staff -e OIDC_JWKS_URI=https://idp.bank.example/certs \
  -e AUTH_ALLOWED_CLIENTS=bank-case-web -e AUDIT_REQUIRE_RESTRICTED_DB_ROLE=true -e OUTBOX_PUBLISHER=log \
  bank-case-api:lab 2>&1 | grep '^Error'
```

```text
Error: Runtime database role "case_app" could tamper with the audit trail (can UPDATE audit events, can DELETE audit events). Use the restricted account from infra/postgres/roles.sql.
```

Fix it by running `roles.sql` again, now that the tables exist:

```bash
OWNER_PASSWORD=owner_pw APP_PASSWORD=app_pw REPORTING_PASSWORD=rep_pw envsubst < infra/postgres/roles.sql \
  | docker exec -i lab-pg psql -U case_user -d case_prod -v ON_ERROR_STOP=1 -q 2>/dev/null
docker exec lab-pg psql -U case_user -d case_prod -tAc "select string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants where grantee='case_app' and table_name='audit_events'"
docker run -d --name lab-api --network deploylab -p 3900:3000 -e DATABASE_URL=postgresql://case_app:app_pw@lab-pg:5432/case_prod \
  -e OIDC_ISSUER=https://idp.bank.example/realms/staff -e OIDC_JWKS_URI=https://idp.bank.example/certs \
  -e AUTH_ALLOWED_CLIENTS=bank-case-web -e AUDIT_REQUIRE_RESTRICTED_DB_ROLE=true -e OUTBOX_PUBLISHER=log bank-case-api:lab
until curl -fsS localhost:3900/v1/health/ready 2>/dev/null; do sleep 1; done; echo
docker logs lab-api 2>&1 | grep -o 'Runtime database role "case_app" cannot alter the audit trail'
```

```text
INSERT,SELECT
{"status":"ok","database":"reachable"}
Runtime database role "case_app" cannot alter the audit trail
```

✅ A fully production-mode API (no `ALLOW_DEV_SETTINGS`), running as the restricted account, with the audit trail append-only. This is the order [the runbook](production-runbook.md#step-8-lock-the-audit-tables-first-install-only) uses.

Leave `lab-api` running for lab 7.

---

## Lab 7. SIGTERM and PID 1

```bash
docker exec lab-api sh -c 'echo "PID 1 is: $(cat /proc/1/cmdline | tr "\0" " ")"; grep SigCgt /proc/1/status'
docker kill -s TERM lab-api >/dev/null; sleep 10
docker inspect lab-api --format '10 s after SIGTERM: running={{.State.Running}}'
docker exec lab-api grep SigCgt /proc/1/status
docker rm -f lab-api >/dev/null
docker run -d --init --name lab-api --network deploylab -p 3900:3000 -e DATABASE_URL=postgresql://case_app:app_pw@lab-pg:5432/case_prod \
  -e OIDC_ISSUER=https://idp.bank.example/realms/staff -e OIDC_JWKS_URI=https://idp.bank.example/certs \
  -e AUTH_ALLOWED_CLIENTS=bank-case-web -e AUDIT_REQUIRE_RESTRICTED_DB_ROLE=true -e OUTBOX_PUBLISHER=log bank-case-api:lab >/dev/null
until curl -fsS localhost:3900/v1/health/ready >/dev/null 2>&1; do sleep 1; done
docker kill -s TERM lab-api >/dev/null; sleep 2
docker inspect lab-api --format 'with --init, 2 s after SIGTERM: running={{.State.Running}} exit={{.State.ExitCode}}'
```

| Part | Meaning |
|---|---|
| `/proc/1/cmdline` | The command of process 1 inside the container. |
| `SigCgt` | A bit mask (hex) of signals the process **catches**. SIGTERM is signal 15 = bit 14 = `0x4000`. |
| `docker kill -s TERM` | Send only SIGTERM (unlike `docker stop`, no SIGKILL follows). |
| `--init` | Docker runs `tini` as PID 1; it forwards signals to `node`, whose default SIGTERM action is to exit. |

Measured output:

```text
PID 1 is: node dist/main.js
SigCgt:	0000000000004602
10 s after SIGTERM: running=true
SigCgt:	0000000000000602
with --init, 2 s after SIGTERM: running=false exit=143
```

✅ How to read it. Before the signal, bit `0x4000` is set: SIGTERM *is* caught, but only by **Node's own internal handler**, which restores terminal settings and then re-raises the signal with its default action ("terminate"). For PID 1 the kernel ignores a default-action signal, so nothing happens. The handler is then gone (`0x602`) and the process keeps running. (A plain `node -e "setInterval(()=>{},1000)"` as PID 1 shows exactly the same masks.) On Kubernetes the pod therefore waits the full 30 s grace period and is SIGKILLed. With `--init`, `node` isn't PID 1, so the re-raised SIGTERM terminates it: exit 143 = 128 + 15. Fast, but no application cleanup ran. The real fix is `app.enableShutdownHooks()` ([why](kubernetes-runtime.md#the-fix-recommendation-not-implemented)).

Cleanup: `docker rm -f lab-api`

---

## Lab 8. CORS for the portal, and compose profiles

```bash
docker run -d --name lab-api --network deploylab -p 3900:3000 -e ALLOW_DEV_SETTINGS=true \
  -e DATABASE_URL=postgresql://case_user:lab_pw@lab-pg:5432/case_platform \
  -e OIDC_ISSUER=https://idp.example/realms/x -e OIDC_JWKS_URI=https://idp.example/certs -e OUTBOX_PUBLISHER=log bank-case-api:lab >/dev/null
until curl -fsS localhost:3900/v1/health/ready >/dev/null 2>&1; do sleep 1; done
preflight() { curl -s -i -X OPTIONS localhost:3900/v1/portal/requests -H 'Origin: https://portal.bank.example' \
  -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: authorization,content-type' | grep -iE '^HTTP|^access-control-allow-origin'; }
echo "--- CORS_ORIGIN unset (the Helm default)"; preflight
docker rm -f lab-api >/dev/null
docker run -d --name lab-api --network deploylab -p 3900:3000 -e ALLOW_DEV_SETTINGS=true -e CORS_ORIGIN=https://portal.bank.example \
  -e DATABASE_URL=postgresql://case_user:lab_pw@lab-pg:5432/case_platform \
  -e OIDC_ISSUER=https://idp.example/realms/x -e OIDC_JWKS_URI=https://idp.example/certs -e OUTBOX_PUBLISHER=log bank-case-api:lab >/dev/null
until curl -fsS localhost:3900/v1/health/ready >/dev/null 2>&1; do sleep 1; done
echo "--- CORS_ORIGIN=https://portal.bank.example"; preflight
docker rm -f lab-api >/dev/null
echo "--- compose profiles"
echo "default: $(docker compose config --services | sort | tr '\n' ' ')"
echo "app:     $(docker compose --profile app config --services | sort | tr '\n' ' ')"
```

Measured output:

```text
--- CORS_ORIGIN unset (the Helm default)
HTTP/1.1 404 Not Found
--- CORS_ORIGIN=https://portal.bank.example
HTTP/1.1 204 No Content
access-control-allow-origin: https://portal.bank.example
--- compose profiles
default: keycloak postgres redis 
app:     api clamav keycloak migrate objectstore portal postgres mail redis redpanda web 
```

✅ Without `CORS_ORIGIN` the browser's preflight gets a 404 and the portal's API calls would be blocked; with it, a 204 that names the portal's origin. And a plain `docker compose up` starts only three services.

---

## Lab 9. Render the chart (needs helm)

*Not run while writing these docs (helm wasn't installed). Install it with `brew install helm`, or see helm.sh.*

```bash
helm lint deploy/helm/bank-case --set oidc.issuer=https://idp.example/realms/x --set oidc.jwksUri=https://idp.example/certs
helm template cases deploy/helm/bank-case --set oidc.issuer=https://idp.example/realms/x --set oidc.jwksUri=https://idp.example/certs > /tmp/rendered.yaml
grep '^kind:' /tmp/rendered.yaml | sort | uniq -c
grep -n -A1 'AUTH_ALLOWED_CLIENTS\|CORS_ORIGIN' /tmp/rendered.yaml
helm template cases deploy/helm/bank-case 2>&1 | head -2
```

What you should see, from reading the templates:

- `kind` counts: Deployment 3, Service 3, Ingress 2, NetworkPolicy 5, HorizontalPodAutoscaler 1, PodDisruptionBudget 1, ServiceAccount 1, Job 1 (the hook).
- `AUTH_ALLOWED_CLIENTS` and `CORS_ORIGIN` with `value: ""`: the two gaps from this folder, visible in plain YAML.
- The last command fails with `oidc.issuer is required`: the `required` guard.

**Try:** add `--set api.autoscaling.enabled=false` and check that `replicas: 2` appears in the API Deployment and the HPA disappears.

---

## Lab 10. Install on a local kind cluster (needs kind + helm)

*Not run while writing these docs. It needs about 3 GB of free memory for Docker. Stop the compose stack first (`./stack.sh stop`).*

```bash
kind create cluster --name cases
for app in api web portal; do kind load docker-image bank-case-$app:lab --name cases; done
kubectl create namespace cases
kubectl -n cases run db --image=postgres:16-alpine --env=POSTGRES_PASSWORD=lab_pw --env=POSTGRES_DB=case_platform --port=5432
kubectl -n cases expose pod db --port=5432
kubectl -n cases wait --for=condition=Ready pod/db --timeout=120s
kubectl -n cases create secret generic bank-case-secrets \
  --from-literal=DATABASE_URL=postgresql://case_app:app_pw@db:5432/case_platform \
  --from-literal=MIGRATION_DATABASE_URL=postgresql://case_owner:owner_pw@db:5432/case_platform
OWNER_PASSWORD=owner_pw APP_PASSWORD=app_pw REPORTING_PASSWORD=rep_pw envsubst < infra/postgres/roles.sql | kubectl -n cases exec -i db -- psql -U postgres -d case_platform -q
helm upgrade --install cases deploy/helm/bank-case -n cases \
  --set image.api.tag=lab --set image.web.tag=lab --set image.portal.tag=lab \
  --set oidc.issuer=https://idp.example/realms/x --set oidc.jwksUri=https://idp.example/certs \
  --set config.auth.allowedClients=bank-case-web --set ingress.enabled=false --set networkPolicy.enabled=false \
  --set api.autoscaling.enabled=false
kubectl -n cases get pods -w
```

| Part | Meaning |
|---|---|
| `kind create cluster` | A whole Kubernetes cluster inside one Docker container. |
| `kind load docker-image` | Copy your local images into the cluster's node (no registry needed). The `:lab` tag isn't `latest`, so `IfNotPresent` uses the loaded copy. |
| `kubectl run db ...` / `expose` | A throwaway Postgres pod and a Service named `db` (not for production!). |
| `--set ingress.enabled=false` | kind has no ingress controller by default; use port-forward instead. |
| `--set networkPolicy.enabled=false` | kind's default network plugin doesn't enforce policies anyway. |
| `--set api.autoscaling.enabled=false` | No metrics-server in kind; use fixed replicas. |

What should happen, and what it teaches:

1. The migrate hook Job runs and completes.
2. API pods **crash-loop** with `could tamper with the audit trail`: lab 6's ordering trap, now in Kubernetes. Run the `roles.sql` line again, then `kubectl -n cases rollout restart deployment/cases-bank-case-api`.
3. Pods become `1/1 Running`. Then `kubectl -n cases port-forward svc/cases-bank-case-api 3900:80` and `curl localhost:3900/v1/health/ready`.
4. Experiments: `kubectl -n cases delete pod -l app.kubernetes.io/component=api` (replacement pods appear; note how long deletion takes, the 30 s grace period from lab 7); `kubectl -n cases delete pod db` and watch the API pods restart (lab 5's crash).

Cleanup: `kind delete cluster --name cases`

---

## Full cleanup

```bash
docker rm -f lab-web lab-web-broken lab-api lab-redis lab-pg 2>/dev/null
docker network rm deploylab 2>/dev/null
docker rmi bank-case-api:lab bank-case-web:lab bank-case-portal:lab 2>/dev/null
docker builder prune -f      # optional: free the build cache (a few GB)
```

✅ `docker ps -a | grep lab-` prints nothing. Your `./stack.sh` containers and volumes were never touched.

Next: [Interview Q&A](interview-qa.md)

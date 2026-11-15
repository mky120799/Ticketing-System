# Troubleshooting playbook

[Back to Deployment index](README.md) · Previous: [Production install runbook](production-runbook.md) · Next: [Hands-on labs](hands-on-labs.md)

When something is broken, don't guess. Ask the same four questions in the same order, then look up the symptom below.

```mermaid
flowchart TB
  Q1{"1. Is the pod or container running?"} -->|no| A1["describe / events:<br/>image, secret, scheduling, crash"]
  Q1 -->|yes| Q2{"2. Is it ready?"}
  Q2 -->|no| A2["readiness: database reachable?<br/>logs"]
  Q2 -->|yes| Q3{"3. Does traffic reach it?"}
  Q3 -->|no| A3["Service endpoints, Ingress,<br/>NetworkPolicy, DNS, TLS"]
  Q3 -->|yes| Q4{"4. Does the browser accept the answer?"}
  Q4 -->|no| A4["CORS, CSP, OIDC issuer, token claims"]
```

## The commands, in the order you use them

| # | Kubernetes | Docker Compose | Tells you |
|---|---|---|---|
| 1 | `kubectl -n cases get pods -o wide` | `./stack.sh status` | Running? Ready? Restarts? On which node? |
| 2 | `kubectl -n cases describe pod <pod>` | `docker inspect <container>` | **Events** at the bottom: pull errors, probe failures, OOMKilled, missing Secret keys |
| 3 | `kubectl -n cases logs <pod>` and `--previous` | `./stack.sh logs api` | What the process said; `--previous` = the container that crashed |
| 4 | `kubectl -n cases get events --sort-by=.lastTimestamp` | — | Everything that happened in the namespace, newest last |
| 5 | `kubectl -n cases get endpoints cases-bank-case-api` | — | Which pod IPs the Service sends to (only **ready** pods) |
| 6 | `kubectl -n cases port-forward deploy/cases-bank-case-api 3000:3000` then `curl localhost:3000/v1/health/ready` | `curl localhost:3000/v1/health/ready` | Bypass ingress and network policy: is the app itself OK? |
| 7 | `kubectl -n cases exec -it deploy/cases-bank-case-api -- sh` | `docker compose exec api sh` | A shell inside (BusyBox `sh`, `wget`, `nc`) to test DNS and ports from the pod's point of view |
| 8 | `kubectl -n cases get hpa,pdb,ingress,networkpolicy` | — | The surrounding objects |

---

## Pod won't start

| Symptom (status) | Meaning | Usual cause here | Fix |
|---|---|---|---|
| `ImagePullBackOff` / `ErrImagePull` | The node can't download the image. | Wrong `image.registry` or tag; no pull secret; registry unreachable. | `describe pod` shows the exact image name and error. Fix values or `image.pullSecrets`. |
| `exec format error` in logs, instant crash | Image built for another CPU type. | Built on an ARM laptop, running on x86 nodes. | `docker buildx build --platform linux/amd64`. |
| `CreateContainerConfigError` | A referenced Secret or key doesn't exist. | `existingSecret` not created, or no `DATABASE_URL` key (it's not optional). | `kubectl -n cases get secret bank-case-secrets`; create the key. |
| `Pending` | No node can take the pod. | Not enough CPU/memory for the requests; `nodeSelector`/taints; during a rollout, no room for the surge pod. | `describe pod` → `0/3 nodes are available: insufficient memory`. Add capacity or lower requests. |
| `CrashLoopBackOff` + `Refusing to start in production` | The production safety guard. | Most often `AUTH_ALLOWED_CLIENTS is not set`. | Set `config.auth.allowedClients` ([guard](configuration-and-secrets.md#2-the-production-safety-guard)). |
| `CrashLoopBackOff` + `could tamper with the audit trail` | The database-role guard. | Running as `case_owner`/superuser, or `roles.sql` ran before the first migration. | Use `case_app`; re-run `roles.sql` ([details](database-in-deployment.md#finding-run-rolessql-after-the-migrations-or-again-after-them)). |
| `CrashLoopBackOff` + `Unhandled 'error' event` from `pg-pool` | The database closed idle connections. | Database restart, failover, or `pg_terminate_backend`. | Self-heals on restart; permanent fix is a pool `error` listener ([finding](topology.md#finding-a-database-restart-crashes-the-api)). |
| `OOMKilled`, exit code 137 | Memory above the limit (768 Mi). | A leak, or a huge export/report in memory. | `describe pod` shows `Reason: OOMKilled`. Raise the limit after finding the cause. |
| nginx container exits 1: `can't create /etc/nginx/conf.d/...: Read-only file system` | A writable folder is missing. | Custom manifests/compose without the `conf.d` emptyDir/tmpfs. | Mount all three folders ([why](frontend-containers-and-nginx.md#5-read-only-root-filesystem-the-three-writable-folders)). |
| Pod runs but `Error: container has runAsNonRoot and image will run as root` | Image lost its `USER`. | A modified Dockerfile. | Restore `USER node` / use nginx-unprivileged. |
| OpenShift: `unable to validate against any security context constraint` | The SCC rejects the fixed uid. | `runAsUser: 1000` under `restricted-v2`. | Use the `nonroot-v2` SCC or drop the fixed IDs ([note](helm-chart.md#43-security-contexts-l19-l32)). |

## Install or upgrade hangs or fails

| Symptom | Cause | Fix |
|---|---|---|
| `helm upgrade` waits, then `Error: ... timed out waiting for the condition` on the migrate hook | The Job can't connect, or a migration is slow. | `kubectl -n cases logs job/cases-bank-case-migrate-<rev>`. Check `MIGRATION_DATABASE_URL`, the egress policy, and use a longer `--timeout` for big data migrations. |
| Migrate Job logs `must be owner of table ...` | The Job runs as `case_app`. | Point `MIGRATION_DATABASE_URL` at `case_owner`. |
| Migrate Job logs `password authentication failed` | Wrong password or user in the URL (or special characters not URL-encoded). | Fix the Secret; encode `@` as `%40` etc. |
| `--wait` times out after the hook succeeded | Pods never ready: see the tables above. | `kubectl get pods`, `describe`, `logs`. |
| `UPGRADE FAILED: another operation (install/upgrade/rollback) is in progress` | A previous Helm run was interrupted. | `helm history`; `helm rollback` to the last `deployed` revision. |
| `no matches for kind "ServiceMonitor"` | Prometheus Operator CRDs not installed. | Install the Operator or set `metrics.serviceMonitor.enabled: false`. |
| Rollout stuck at `1 out of 2 new replicas have been updated` | The new pod isn't becoming ready; `maxUnavailable: 0` keeps the old ones. | Debug the new pod; or `helm rollback`. Nothing is down meanwhile. |

## Pod is running but not ready

| Check | How | Typical finding |
|---|---|---|
| Readiness from inside | `kubectl exec ... -- wget -qO- localhost:3000/v1/health/ready` | Hangs or errors → database unreachable |
| DNS | `kubectl exec ... -- nslookup db.internal` | `can't resolve` → wrong host, or DNS egress blocked |
| TCP to the database | `kubectl exec ... -- nc -zv db.internal 5432` | `timed out` → NetworkPolicy, firewall or security group |
| TLS to the database | logs: `self signed certificate` / `no pg_hba.conf entry ... no encryption` | add or adjust `sslmode` |
| Connection limit | logs: `sorry, too many clients already` (`53300`) | [connection budget](database-in-deployment.md#6-the-connection-budget) |

## Traffic doesn't arrive

| Symptom | Cause | Fix |
|---|---|---|
| 404 from the ingress for everything | Host name mismatch, or the Ingress has no class / wrong class. | `kubectl get ingress -n cases`; check `ingress.host`, `ingress.className`. |
| 503 from the ingress | No ready endpoints. | `kubectl get endpoints`; fix readiness. |
| 502/504 from the ingress, pods healthy | The NetworkPolicy doesn't admit the ingress namespace. | Set `networkPolicy.ingressNamespaceLabels` to your controller's namespace (OpenShift: `openshift-ingress`). Test: port-forward works but the ingress doesn't. |
| Browser certificate warning | TLS Secret missing or for another host. | `kubectl describe certificate` (cert-manager); check `tls.secretName`. |
| Live updates arrive late or in bursts | Proxy buffering. | Ingress annotations or the controller's equivalent ([SSE](network-and-edge.md#the-annotations-ingressyamll7-l11)). |
| Live stream drops every 60 s | Idle timeout on some proxy in the path. | Raise it; the app sends a heartbeat every 25 s, so a timeout below 25 s is the culprit. |
| `413 Request Entity Too Large` | Body above `proxy-body-size` (2m) or the API's 1 MiB. | Large files go to object storage directly; don't raise limits for them. |

## The browser refuses

| Browser console message | Cause | Fix |
|---|---|---|
| `Refused to connect to 'https://idp...' because it violates ... connect-src` | CSP lacks the IdP origin. | Add it to `web.cspConnectSrc` / `portal.cspConnectSrc`. |
| `blocked by CORS policy: Response to preflight request doesn't pass access control check` (portal) | `CORS_ORIGIN` lacks the portal origin; the preflight gets a 404 (measured). | `config.corsOrigin: https://portal.bank.example`. |
| Every API call 401 right after a successful sign-in | Issuer mismatch (`iss` ≠ `OIDC_ISSUER`), wrong audience, or `azp` not in the allow-list. | Decode the token; compare `iss`, `aud`, `azp` with the values. Locally: the browser and the API must agree on `http://localhost:8080` (`KC_HOSTNAME`). |
| Sign-in loops back to the IdP | Redirect URI not registered for this host. | Add `https://cases.bank.example/*` to the client. |
| Upload fails with a CORS error on the **storage** host | The bucket's CORS rules don't allow `PUT` from the page's origin. | Bucket CORS ([uploads](production-runbook.md#customer-document-uploads-portal)). |
| Console shows old code after a deploy | `index.html` cached somewhere it shouldn't be. | nginx sends `no-cache`; check a CDN or proxy in front isn't overriding it. |

## Local stack specifics

| Symptom | Cause | Fix |
|---|---|---|
| `./stack.sh start` but no API at :3000 | Started without `--profile app` by hand. | Use `./stack.sh`, or add `--profile app`. |
| My code change isn't visible | Images contain code copied at build time. | `./stack.sh rebuild api` (or `web`, `portal`). |
| API container stopped after restarting Postgres | Pool crash + no restart policy. | `./stack.sh start`. |
| Users have new IDs, OTP gone | `./stack.sh down` recreated Keycloak. | Prefer `stop`; re-assign test data. |
| Port already in use | Another project on 5433/6379/8080/9092. | Stop it, or change the left side of the port mapping. |
| Docker hangs or builds fail with `no space left on device` | The disk or Docker's VM disk is full. | `docker system df`; `docker builder prune`; `docker image prune`. |
| ClamAV unhealthy for minutes | It's downloading signatures (first start). | Wait; `start_period` is 60 s and retries run for ~10 minutes. |

Next: [Hands-on labs](hands-on-labs.md)

# Deployment: from source code to a running bank platform

> **Deployment** (technical term): packaging the application into immutable container images, describing how they run (configuration, scaling, networking, security, schema migrations), and rolling them out to an environment without downtime.
> In plain words: turning the recipe book (source code) into sealed meal kits (images), and giving every new restaurant (bank) the same kits plus a short card with its own address and suppliers (values and secrets).

This folder is a complete course on how this project is built, run and shipped: on your laptop with Docker Compose, and in a bank's Kubernetes or OpenShift cluster with the Helm chart. Every claim was checked against the source files, and the behaviour claims were **measured** by running the real images in Docker (outputs are on the pages). The Helm chart couldn't be rendered or installed on the machine these docs were written on, so chart output is explained from the templates and marked as such.

---

## The big picture

```mermaid
flowchart LR
  subgraph Source["Source code"]
    A1["apps/api"] & A2["apps/web"] & A3["apps/portal"]
  end
  subgraph Build["Build: Dockerfiles"]
    I1["bank-case-api<br/>73 MB"] & I2["bank-case-web<br/>21 MB"] & I3["bank-case-portal<br/>21 MB"]
  end
  subgraph Local["Laptop: Docker Compose"]
    C["11 services<br/>./stack.sh start"]
  end
  subgraph Prod["Bank cluster: Helm"]
    H["values + Secret<br/>migrate hook, Deployments,<br/>Ingress, HPA, NetworkPolicy"]
  end
  A1 --> I1
  A2 --> I2
  A3 --> I3
  I1 & I2 & I3 --> C
  I1 & I2 & I3 -->|"same digests"| H
  H --> PG[("PostgreSQL<br/>the only state")]
  C --> PG2[("postgres container")]
```

## Mind map

```mermaid
mindmap
  root((Deployment))
    Images
      Multi stage builds
      Digest pinned bases
      Non root users
      Runtime config.js
    Local
      Compose profiles
      depends_on conditions
      stack.sh
    Configuration
      Env vars
      One external Secret
      Production safety guard
    Database
      Migration hook Job
      Owner and app accounts
      Expand and contract
      Connection budget
    Kubernetes
      Probes
      Rolling updates
      HPA and PDB
      Graceful shutdown
    Edge
      One host ingress
      SSE through proxies
      NetworkPolicy
      CORS and CSP
    Pipeline
      CI tests and scans
      Dependabot
      Build once promote digest
```

## Code map

| Concern | Files |
|---|---|
| Images | [apps/api/Dockerfile](../../apps/api/Dockerfile), [apps/web/Dockerfile](../../apps/web/Dockerfile), [apps/portal/Dockerfile](../../apps/portal/Dockerfile), [.dockerignore](../../.dockerignore) |
| nginx runtime | [default.conf.template](../../apps/web/nginx/default.conf.template), [security-headers.inc.template](../../apps/web/nginx/security-headers.inc.template), [40-runtime-config.sh](../../apps/web/nginx/40-runtime-config.sh), [apps/web/src/config.ts](../../apps/web/src/config.ts) |
| Local stack | [docker-compose.yml](../../docker-compose.yml), [stack.sh](../../stack.sh), [infra/keycloak/](../../infra/keycloak/), [infra/seaweedfs/s3.json](../../infra/seaweedfs/s3.json) |
| Settings | [apps/api/.env.example](../../apps/api/.env.example), [production-safety.ts](../../apps/api/src/production-safety.ts), [main.ts](../../apps/api/src/main.ts) |
| Database | [scripts/migrate.mjs](../../apps/api/scripts/migrate.mjs), [infra/postgres/roles.sql](../../infra/postgres/roles.sql), [database-guard.service.ts](../../apps/api/src/database/database-guard.service.ts), [pg.service.ts](../../apps/api/src/database/pg.service.ts) |
| Health | [health.controller.ts](../../apps/api/src/health.controller.ts) |
| Helm chart | [deploy/helm/bank-case/](../../deploy/helm/bank-case/): [values.yaml](../../deploy/helm/bank-case/values.yaml), [_helpers.tpl](../../deploy/helm/bank-case/templates/_helpers.tpl), [api.yaml](../../deploy/helm/bank-case/templates/api.yaml), [web.yaml](../../deploy/helm/bank-case/templates/web.yaml), [portal.yaml](../../deploy/helm/bank-case/templates/portal.yaml), [ingress.yaml](../../deploy/helm/bank-case/templates/ingress.yaml), [migrate-job.yaml](../../deploy/helm/bank-case/templates/migrate-job.yaml), [networkpolicy.yaml](../../deploy/helm/bank-case/templates/networkpolicy.yaml) |
| Monitoring | [deploy/monitoring/alert-rules.yaml](../../deploy/monitoring/alert-rules.yaml), [servicemonitor.yaml](../../deploy/helm/bank-case/templates/servicemonitor.yaml), [prometheusrule.yaml](../../deploy/helm/bank-case/templates/prometheusrule.yaml) |
| Pipeline | [.github/workflows/ci.yml](../../.github/workflows/ci.yml), [.github/workflows/security.yml](../../.github/workflows/security.yml), [.github/dependabot.yml](../../.github/dependabot.yml) |

## Read in this order

| # | Page | You'll learn |
|---|---|---|
| 1 | [Concepts](concepts.md) | Every term (image, layer, PID 1, profile, probe, HPA, PDB, hook, ...) with plain meaning and analogy |
| 2 | [Topology](topology.md) | What runs where, locally and in production; which dependencies are required; **measured failure behaviour**; why N replicas are safe |
| 3 | [Container images](container-images.md) | The three Dockerfiles line by line; caching, pinning, sizes; the PID 1 caveat |
| 4 | [Frontend containers and nginx](frontend-containers-and-nginx.md) | `config.js` at runtime, security headers and CSP, caching rules, read-only nginx |
| 5 | [Local stack with Docker Compose](local-stack-compose.md) | 11 services, profiles, start order, what data survives what, `stack.sh` |
| 6 | [Configuration and secrets](configuration-and-secrets.md) | How settings flow, the safety guard, minimum production values, Secret keys, 25 settings Helm can't set |
| 7 | [Database in deployment](database-in-deployment.md) | The migration hook, owner vs app accounts, **the `roles.sql` ordering trap**, expand and contract, connection budget, rollback |
| 8 | [Helm chart](helm-chart.md) | The chart file by file, template syntax, values, commands, a list of gaps |
| 9 | [Kubernetes runtime behaviour](kubernetes-runtime.md) | Probes, rolling updates, HPA maths, PDB, **graceful shutdown finding**, crashes |
| 10 | [Network and edge](network-and-edge.md) | Ingress and SSE, TLS, NetworkPolicy (and what it blocks), **the portal CORS gap** |
| 11 | [CI/CD](ci-cd.md) | What runs on every push, the security workflow, Dependabot, a release pipeline |
| 12 | [Production install runbook](production-runbook.md) | Step-by-step install for a bank, verification, upgrade, rollback, day-2 operations |
| 13 | [Troubleshooting](troubleshooting.md) | Symptom → cause → fix tables for pods, installs, traffic, browsers and the local stack |
| 14 | [Hands-on labs](hands-on-labs.md) | 10 labs; 1-8 verified on Docker |
| 15 | [Interview Q&A](interview-qa.md) | 30 answers, traps, a 30-second summary |

## Findings from measuring the real images

None of these is fixed in code; each page gives the fix.

| # | Finding | Effect | Page |
|---|---|---|---|
| 1 | The API ignores SIGTERM (Node is PID 1, no `enableShutdownHooks()`) | Every pod replacement waits 30 s, then SIGKILL; requests cut; no cleanup | [runtime](kubernetes-runtime.md#5-graceful-shutdown-the-finding) |
| 2 | The pg pool has no `error` listener | A database restart or failover crashes every API process | [topology](topology.md#finding-a-database-restart-crashes-the-api) |
| 3 | Running `roles.sql` before the first migration leaves the audit tables writable by `case_app` | The guard refuses to start; on Helm, a first install crash-loops until `roles.sql` is re-run | [database](database-in-deployment.md#finding-run-rolessql-after-the-migrations-or-again-after-them) |
| 4 | `config.auth.allowedClients` defaults to empty | A minimum Helm install crash-loops (the guard working as intended) | [configuration](configuration-and-secrets.md#finding-the-charts-defaults-crash-loop) |
| 5 | `config.corsOrigin` defaults to empty while the portal is on another host | Portal preflights get 404; every portal API call blocked | [network](network-and-edge.md#5-cors-and-csp-the-portal-gap) |
| 6 | API egress policy lacks ports 3310, 587, 993 | ClamAV and email silently fail on Kubernetes | [network](network-and-edge.md#finding-three-optional-integrations-are-blocked) |
| 7 | 25 of the 94 API settings can't be set through Helm (no `extraEnv`) | Pool size, report export, portal upload limits stuck at defaults | [configuration](configuration-and-secrets.md#6-finding-25-settings-the-chart-cant-set) |
| 8 | Default pool 20 × HPA max 6 = 120 connections | Exceeds PostgreSQL's default `max_connections` of 100 | [database](database-in-deployment.md#6-the-connection-budget) |
| 9 | The portal image isn't built or scanned in CI; no images are published or signed | An unscanned public-facing image; no release artifact | [CI/CD](ci-cd.md#5-what-is-missing-and-how-to-add-it) |

## 30-second answer

> "The platform is three hardened images (a NestJS API and two nginx-served React apps) and PostgreSQL. Locally, Docker Compose runs the production images with development settings: profiles select the optional services, and a migrate container must exit 0 before the API starts. In production, a Helm chart runs migrations as a pre-upgrade hook with a schema-owner account, then rolls out the API with zero unavailability, autoscaling 2-6 pods, a disruption budget, probes that separate 'alive' from 'ready', a one-host ingress so the console needs no CORS, and default-deny network policies. Everything bank-specific is values plus one externally managed Secret, and the API refuses to start with unsafe settings or an account that could alter the audit trail."

## 2-minute answer

Add to the 30 seconds:

1. **Images:** multi-stage builds pinned by digest and refreshed by Dependabot; the API image carries its own migrations; nginx generates `config.js` at start so one frontend image serves every bank.
2. **Why replicas are safe:** every "exactly once" job is coordinated in PostgreSQL (skip-locked claims, advisory locks, unique constraints, LISTEN/NOTIFY).
3. **Database:** owner vs app accounts; migrations are expand-only so old pods survive the rollout and `helm rollback` stays safe; the connection budget caps scale-out.
4. **What I measured and would fix:** SIGTERM is ignored (graceful shutdown), a database restart crashes the pool, the `roles.sql` ordering trap, the portal CORS default and the blocked integration ports.
5. **Pipeline:** CI runs migrations from zero on real PostgreSQL plus scans; the missing piece is publishing signed, SHA-tagged images and promoting one digest.

## Related topics

[Database](../database/README.md) · [Observability](../observability/README.md) · [Operations: runbooks, DR, capacity, readiness](../operations/README.md) · [Security pack](../security/security-pack.md) · [Auth → production safety gate](../auth/token-hardening.md#5-production-safety-gate) · [Live updates (SSE)](../live-updates/README.md) · [Bank onboarding](../product/bank-onboarding.md)

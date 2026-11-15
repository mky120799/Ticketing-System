# Kubernetes runtime behaviour: probes, rollouts, scaling, shutdown

[Back to Deployment index](README.md) · Previous: [Helm chart](helm-chart.md) · Next: [Network and edge](network-and-edge.md)

The [Helm chart page](helm-chart.md) shows *what* the manifests say. This page explains *what Kubernetes then does* with them, minute by minute: how a pod is judged healthy, how an upgrade replaces pods without dropping traffic, how the autoscaler decides, what protects pods during node maintenance, and what happens when a pod is told to stop. The last part contains the most important finding in this folder.

---

## 1. Probes: three questions

> **Probe** (technical term): a periodic check the **kubelet** (the agent on each node) runs against a container, here an HTTP `GET`; status 200-399 = success.
> In plain words: three different doctors asking three different questions. Confusing them is the classic Kubernetes mistake.

| Probe | Question | API endpoint | On failure | Settings (API) | Time to act |
|---|---|---|---|---|---|
| **startup** | "Has it finished booting?" | `/v1/health/live` | Keep waiting; after the threshold, restart | every 3 s, 30 failures | up to **90 s** to boot |
| **readiness** | "Should it receive traffic **now**?" | `/v1/health/ready` (runs `SELECT 1`) | Remove from the Service's endpoints; **no restart** | every 10 s, 3 failures | ~30 s to drop out |
| **liveness** | "Is it stuck beyond repair?" | `/v1/health/live` (no dependencies) | **Restart** the container | every 20 s, 3 failures | ~60 s to restart |

The endpoints ([health.controller.ts#L9-L16](../../apps/api/src/health.controller.ts#L9-L16)):

```ts
@Get('live')  live() { return { status: 'ok' }; }
@Get('ready') async ready() { await this.db.query('SELECT 1'); return { status: 'ok', database: 'reachable' }; }
```

### Why liveness must not check the database

Imagine liveness ran `SELECT 1`. The database fails over for 40 seconds. Every API pod fails liveness, and Kubernetes **restarts all of them**, at the same moment, while the database is also recovering. Restarting doesn't fix a database outage; it only adds a thundering herd of reconnecting pods. So:

- **Liveness** checks only "can this process answer HTTP?". Only a restart can fix a failure here (deadlock, wedged event loop).
- **Readiness** checks the database. A failure here means "not useful right now", and the right response is to stop sending traffic and wait.

Measured with the database frozen (`docker pause`): readiness hung and liveness answered in 13 ms. Kubernetes' default probe `timeoutSeconds` is **1 s**, so the hanging readiness check counts as a failure, which is exactly the desired outcome.

### Why a startup probe exists

Without it, liveness would start probing immediately; a slow boot (cold node, image just pulled) could be killed before it ever finished. The startup probe holds liveness and readiness back until it succeeds once. Measured: the API answers `/v1/health/ready` about **3 s** after start, well inside the 90 s budget.

### The nginx pods

`/healthz` returns a constant `ok` for both readiness and liveness: if nginx answers at all, it can serve static files. No startup probe is needed because nginx starts in milliseconds.

---

## 2. A rolling update, step by step

`helm upgrade` with a new image tag changes the pod template, so the Deployment creates a new ReplicaSet and swaps pods. With 2 API pods, `maxSurge: 1` and `maxUnavailable: 0`:

```mermaid
sequenceDiagram
  participant D as Deployment controller
  participant Old as Old ReplicaSet v1
  participant New as New ReplicaSet v2
  participant S as Service endpoints
  Note over Old,S: start: 2 old pods ready, serving
  D->>New: scale to 1 - total 3 pods, surge of 1
  New->>New: startup probe, then readiness passes
  New->>S: v2 pod added to endpoints
  D->>Old: scale to 1
  Old->>S: one v1 pod removed from endpoints, then SIGTERM
  D->>New: scale to 2
  New->>S: second v2 pod ready
  D->>Old: scale to 0
  Note over Old,S: end: 2 new pods, never fewer than 2 ready
```

| Setting | Meaning | Effect here |
|---|---|---|
| `maxSurge: 1` | At most 1 pod above the desired count during the update. | Needs room on the cluster for one extra pod (250m CPU, 384 Mi). |
| `maxUnavailable: 0` | Never fewer ready pods than desired. | Capacity never dips. If a new pod **never becomes ready**, the rollout **stalls** with the old pods still serving: a bad release can't take the service down. |

What stops a rollout and how you see it:

```bash
kubectl -n cases rollout status deployment/cases-bank-case-api --timeout=5m
# Waiting for deployment "cases-bank-case-api" rollout to finish: 1 out of 2 new replicas have been updated...
kubectl -n cases get pods -l app.kubernetes.io/component=api
kubectl -n cases describe pod <new-pod>        # Events: probe failures, image pull errors
kubectl -n cases rollout undo deployment/cases-bank-case-api   # or: helm rollback
```

Because old and new pods overlap, **every migration must be compatible with the previous code** ([expand and contract](database-in-deployment.md#5-zero-downtime-schema-changes-expand-and-contract)).

---

## 3. Autoscaling (HPA)

> **HorizontalPodAutoscaler** (technical term): a controller that periodically compares a metric with a target and changes a Deployment's replica count.
> In plain words: when the kitchen is busy, call in more cooks; when it's quiet, send some home.

The rule Kubernetes applies (roughly every 15 s):

```text
desired = ceil( current_replicas × current_average_cpu / target_cpu )
```

CPU is measured **as a percentage of the request** (250m). Example: 2 pods averaging 175m = 70 % → stay at 2. A traffic spike pushes the average to 210m = 84 % → `ceil(2 × 84 / 70) = ceil(2.4) = 3` pods.

| Setting | Value | Why |
|---|---|---|
| `minReplicas: 2` | Never below 2 | One pod could be restarting or being replaced; two keep the service up. |
| `maxReplicas: 6` | Never above 6 | The **database** is the ceiling: 6 × pool 20 = 120 connections ([connection budget](database-in-deployment.md#6-the-connection-budget)). |
| target 70 % | Headroom | Scaling takes ~1 minute (new pod + boot + readiness); 30 % spare absorbs the rush meanwhile. |

Things to know:

- **Needs metrics-server** (or another resource-metrics API). Without it `kubectl get hpa` shows `<unknown>/70%` and nothing scales.
- **Scale-down is slow on purpose**: a 5-minute stabilisation window by default, so the count doesn't flap.
- **CPU is a proxy.** This API is mostly waiting on PostgreSQL, so CPU may stay low while the real bottleneck (the audit lock, the connection pool) saturates. Adding pods can't help a database-bound workload and may hurt it. Watch the pool and lock metrics too ([capacity](../operations/capacity.md#the-one-deliberate-bottleneck)).

---

## 4. Disruptions: PDB and topology spread

> **Voluntary disruption** (technical term): a pod removal someone *chose*: draining a node for patching, a cluster upgrade, the autoscaler removing a node. **Involuntary**: hardware failure, kernel panic, a node running out of memory.

The **PodDisruptionBudget** `minAvailable: 1` makes `kubectl drain` (which uses the eviction API) refuse to evict an API pod if fewer than 1 would remain. It **can't** protect against involuntary failures; that's what having ≥ 2 replicas spread across zones is for:

```yaml
topologySpreadConstraints:
  - maxSkew: 1                                  # pod counts per zone may differ by at most 1
    topologyKey: topology.kubernetes.io/zone    # spread across availability zones
    whenUnsatisfiable: ScheduleAnyway           # prefer, don't block, if impossible
```

One gotcha: `minAvailable: 1` with `minReplicas: 2` lets a drain evict one pod at a time, which is fine. If someone set `minAvailable: 2` with only 2 replicas, **drains would block forever**, and the platform team would be stuck mid-upgrade.

The web and portal Deployments have no PDB or spread constraint. They're cheap and stateless, but a drain could take both web pods at once; add a PDB if the bank wants the console to stay up through node maintenance.

---

## 5. Graceful shutdown: the finding

> **Graceful shutdown** (technical term): when asked to stop, a server stops accepting new work, finishes (or hands back) work in progress, releases resources, then exits.
> In plain words: at closing time you lock the door, serve the customers already seated, then turn off the lights. You don't just cut the power.

### What Kubernetes does when a pod is deleted

During a rollout, scale-down or drain, **two things start at the same time**:

```mermaid
sequenceDiagram
  participant K as Kubernetes
  participant E as Endpoints / ingress
  participant P as API pod
  K->>P: mark Terminating
  par in parallel
    K->>E: remove pod from Service endpoints
    E->>E: ingress controllers update - takes a moment
  and
    K->>P: run preStop hook if any, then SIGTERM
  end
  Note over P: grace period terminationGracePeriodSeconds 30
  K->>P: SIGKILL if still running after 30 s
```

A well-behaved server: on SIGTERM, keeps serving for a few seconds (because the ingress may still send requests until it notices the endpoint change), then stops accepting, drains in-flight requests, closes database pools and exits 0, all well within 30 s.

### What this API does (measured)

[main.ts](../../apps/api/src/main.ts#L13-L25) never calls `app.enableShutdownHooks()`, and Node is PID 1 in the container ([why that matters](container-images.md#5-the-pid-1-caveat-a-finding)). Result:

```text
$ docker kill -s TERM deploylab-api
after SIGTERM, still running for 16.6s       ← SIGTERM is ignored entirely
```

On Kubernetes that means, **for every pod replaced in every rollout and every scale-down**:

1. SIGTERM is ignored. The pod keeps serving requests for the full **30 s grace period**, which accidentally papers over the endpoint-removal race.
2. At 30 s it gets **SIGKILL**: requests in flight at that instant are cut mid-way, SSE streams drop without a goodbye, transactions are aborted by PostgreSQL when the socket closes (no data corruption, because uncommitted work rolls back, but the client gets a connection error).
3. **None of the `onModuleDestroy` cleanups run**: not `pool.end()` ([pg.service.ts#L22](../../apps/api/src/database/pg.service.ts#L22)), not the outbox dispatcher stop, not the `LISTEN` client's `end()`, not the email/scan worker stops. An outbox event this pod had claimed stays "in flight" until `releaseStale` frees it after `OUTBOX_STALE_SECONDS` (300 s), so that event is delayed by up to five minutes.
4. A rollout of 2 pods takes at least ~60 s longer than it needs to.

Nothing is **lost**: the outbox re-releases, the browser reconnects (`retry: 5000`) and refetches, and the database rolls back partial transactions. That's the payoff of the database-centred design. But it isn't *graceful*, and a bank's change board will ask about it.

### The fix (recommendation, not implemented)

```ts
// main.ts, before app.listen:
app.enableShutdownHooks();      // Nest now handles SIGTERM: closes the HTTP server, then runs onModuleDestroy hooks
```

```yaml
# api.yaml, container spec: keep serving briefly while ingress controllers drop this pod's endpoint
lifecycle:
  preStop:
    exec: { command: ["sleep", "5"] }    # BusyBox sleep exists in the Alpine image; K8s 1.30+ also has lifecycle.preStop.sleep
```

Two details the fix must handle:

- **SSE streams are hijacked raw responses** ([live-events.controller.ts#L26-L34](../../apps/api/src/live/live-events.controller.ts#L26-L34)). An HTTP server's close waits for open connections, and an SSE connection never finishes on its own, so shutdown should end every stream (the `onModuleDestroy` in `LiveEventsService` clears subscribers but doesn't end their responses). Ending them makes browsers reconnect at once to a healthy pod.
- **Total time must fit the grace period:** 5 s `preStop` + draining + cleanup < 30 s.

Proof that signal delivery is the issue, not the app: with `docker run --init` (tini as PID 1 forwards SIGTERM, and Node's default action exits) the container stopped in 0.3 s with code 143. Fast, but still not graceful, because no handler ran.

---

## 6. When a pod crashes

| Cause | What you see | What Kubernetes does |
|---|---|---|
| Unsafe settings ([guard](configuration-and-secrets.md#2-the-production-safety-guard)) | `Error: Refusing to start in production` in logs, exit 1 | Restart with back-off: **CrashLoopBackOff** (10 s, 20 s, 40 s ... capped at 5 min) |
| Wrong database account ([guard](database-in-deployment.md#3-two-accounts-owner-and-app)) | `could tamper with the audit trail` | Same |
| Database restart / failover ([finding](topology.md#finding-a-database-restart-crashes-the-api)) | `Unhandled 'error' event` from `pg-pool` | Restarts the container, so it self-heals, but all pods restart together |
| Memory above 768 Mi | `kubectl describe pod` → `Last State: Terminated, Reason: OOMKilled, Exit Code: 137` | Restart |
| CPU above 1 core | No crash: **throttled** (slower) | Nothing; latency rises |

Read the **previous** container's logs after a restart: `kubectl logs <pod> --previous`. The current container's log starts fresh.

---

## 7. Background workers and replicas

Every API pod also runs the background workers (outbox dispatcher, scheduler, attachment scanner, email delivery and inbound). Scaling the API to 6 pods therefore also means 6 of each worker. That's **safe** (database claims, leases and the scheduler's try-lock, see [topology](topology.md#5-why-any-number-of-api-replicas-is-safe)) but not free (6× the polling).

A common refinement at scale is to **split roles** with the same image: one Deployment for HTTP with workers disabled (`OUTBOX_DISPATCHER_ENABLED=false`, `WORKFLOW_SCHEDULER_ENABLED=false`) and a small Deployment of workers with no Ingress. HTTP pods can then autoscale on traffic without multiplying workers. The switches exist today; the chart would need a second Deployment.

Next: [Network and edge](network-and-edge.md)

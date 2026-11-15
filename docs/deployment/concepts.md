# Deployment concepts: the glossary

[Back to Deployment index](README.md) · Next: [Topology](topology.md)

Every word used in this folder, in the same shape: **the technical term**, then what it means in plain words, then an analogy, then **where it lives in this project**. Read it once from top to bottom; afterwards use it as a lookup table.

The running analogy for the whole folder is a **restaurant chain** that opens the same restaurant in many cities (banks):

- The **recipe book** is the source code.
- A **sealed meal kit** made from the recipe is a container **image**.
- A **cooked meal on a plate** is a running **container**.
- The **warehouse** that stores meal kits is the **registry**.
- The **head chef who decides how many plates of each dish to keep on the pass, and replaces a dropped plate** is **Kubernetes**.
- The **franchise manual with blanks for the city name and supplier phone numbers** is the **Helm chart** and its **values**.

---

## 1. Containers

| Term | Plain meaning | Analogy | In this project |
|---|---|---|---|
| **Container image** | A read-only bundle of everything a program needs to run: the operating-system files, the runtime (Node or nginx), the libraries and the built code. Identified by a name and tag (`bank-case-api:0.1.0`) and, precisely, by a **digest** (`sha256:...`). | A sealed meal kit: open it anywhere and you get the same meal. | Three images: [api](../../apps/api/Dockerfile), [web](../../apps/web/Dockerfile), [portal](../../apps/portal/Dockerfile). |
| **Container** | A running instance of an image: a normal Linux process that the kernel isolates (its own file view, network, process list, resource limits). | A plate cooked from the kit. You can cook ten plates from one kit. | `docker compose` starts one container per service; Kubernetes starts them inside pods. |
| **Layer** | Each instruction in a Dockerfile that changes files (`COPY`, `RUN`) produces one layer, a compressed "diff" of the file system. An image is a stack of layers. Unchanged layers are reused from cache. | Pages in the meal-kit instructions; if page 3 did not change, you do not reprint it. | The API image has 11 layers; its biggest is the 121 MB root `node_modules` ([container images](container-images.md#4-what-the-layers-cost-measured)). |
| **Build cache** | Docker remembers the result of each instruction. If an instruction and its inputs are unchanged, the cached layer is reused and the step is skipped. Order matters: once one step misses the cache, every later step rebuilds. | You don't re-chop onions if the onion step and the onions are unchanged. | The Dockerfiles copy `package.json` and `package-lock.json` *before* the source, so editing code doesn't reinstall packages ([why](container-images.md#22-stage-1-build)). |
| **Multi-stage build** | One Dockerfile with several `FROM` lines. Early stages compile; the final stage copies only the results. Compilers, dev dependencies and source code never reach the shipped image. | Cook in the big kitchen, then plate only the dish; the pots stay behind. | API: `build` → `deps` → runtime. Web/portal: Node `build` → nginx runtime. |
| **Base image** | The image your `FROM` line starts from. | The plate and cutlery that come with every kit. | `node:22-alpine` and `nginxinc/nginx-unprivileged:1.27-alpine`, both **pinned by digest**. |
| **Digest pinning** | Writing `image@sha256:...` instead of only `image:tag`. A tag can be moved to different content later; a digest cannot. | Ordering "batch #8812 of flour" instead of "flour". | Every `FROM` in the three Dockerfiles; Dependabot proposes digest bumps weekly ([CI/CD](ci-cd.md#4-dependabot-keeping-pins-fresh)). |
| **Alpine** | A very small Linux distribution (musl libc, BusyBox shell). Small images download faster and contain fewer packages that could have vulnerabilities. | A minimalist kitchen with only the tools you need. | All base images. |
| **`.dockerignore`** | The list of files Docker must not send to the builder (the **build context**). Keeps images small, builds fast and secrets out. | The "do not pack" list. | [.dockerignore](../../.dockerignore) excludes `node_modules`, `.env`, `.git`, `docs`, `deploy`, tests. |
| **Registry** | A server that stores images and serves them by name, tag and digest. | The warehouse. | Not in this repo: the bank's registry goes in `image.registry` in Helm values. |
| **Non-root user** | The process inside the container runs as an ordinary user, not as `root` (uid 0). A break-in therefore gets few privileges. | The waiter can't open the safe. | API runs as `node` (uid 1000), nginx as uid 101. |
| **Read-only root filesystem** | The container cannot write to its own files; only explicitly mounted scratch folders are writable. Malware can't drop files and the image can't drift. | The meal is laminated: nobody can add ingredients after it leaves the kitchen. | `read_only: true` in compose, `readOnlyRootFilesystem: true` in Helm, with writable `/tmp` mounts. |
| **Capabilities** | Linux splits root's power into ~40 pieces (bind low ports, change file owners, ...). `cap_drop: ALL` removes every one. | Removing every key from the waiter's keyring. | `cap_drop: ["ALL"]` (compose) and `capabilities: { drop: ["ALL"] }` (Helm). |
| **tmpfs** | A folder that lives in memory, empty at start, gone at stop. Used to give a read-only container somewhere to write. | A whiteboard wiped every night. | `tmpfs: ["/tmp"]` for the API; three tmpfs folders for nginx. |
| **PID 1** | The first process in a container. Linux treats PID 1 specially: **a signal left at its default action is ignored**, including `SIGTERM`; only a real application handler has any effect. | The restaurant manager who ignores the "closing time" bell unless they were told to listen for it. | The API's `node` is PID 1 and ignores `SIGTERM` ([measured](kubernetes-runtime.md#5-graceful-shutdown-the-finding)). |
| **SIGTERM / SIGKILL** | `SIGTERM` = "please stop" (a program can catch it and clean up). `SIGKILL` = immediate death, cannot be caught. Docker and Kubernetes send `SIGTERM`, wait a grace period, then `SIGKILL`. | A polite "we're closing" then the lights going off. | Exit code `143` = died from SIGTERM, `137` = SIGKILL. |
| **Exit code** | The number a process returns when it ends. `0` = success. `1` = generic error. `128 + n` = killed by signal `n`. | The note the chef leaves when leaving. | The migrate job must exit `0` for the API to start in compose. |

## 2. Docker Compose

| Term | Plain meaning | In this project |
|---|---|---|
| **Compose file** | One YAML file describing several containers, their settings, networks and volumes, started together with `docker compose up`. | [docker-compose.yml](../../docker-compose.yml): 11 services. |
| **Service** | One named container definition in the compose file. | `postgres`, `redis`, `keycloak`, `redpanda`, `objectstore`, `clamav`, `mail`, `migrate`, `api`, `web`, `portal`. |
| **Profile** | A label that makes a service optional: it starts only if you pass `--profile <name>`. Services without a profile always start. | `app`, `kafka`, `storage`, `mail` ([local stack](local-stack-compose.md#2-profiles-which-services-start)). |
| **Healthcheck** | A command Docker runs inside a container every few seconds to decide whether it is `healthy`. | `pg_isready` for Postgres, `redis-cli ping`, `rpk cluster health`, a ClamAV `PING`. |
| **`depends_on` condition** | Start order rules: `service_started` (just started), `service_healthy` (passed its healthcheck), `service_completed_successfully` (ran and exited 0). | `api` waits for `migrate` to **complete successfully**; `migrate` waits for Postgres to be **healthy**. |
| **Named volume** | Storage managed by Docker that survives container removal. | `postgres_data`, `objectstore_data`. |
| **Bind mount** | A folder from your laptop mounted into a container. | `./infra/keycloak` mounted read-only so Keycloak imports the realms. |
| **Port mapping** | `"HOST:CONTAINER"`: traffic to your laptop's port goes to the container's port. | `5433:5432` (Postgres), `5173:8080` (console). |
| **Compose network** | Compose puts all services on one private network where each service name is a DNS name. | The API reaches the database at `postgres:5432`, not `localhost`. |

## 3. Kubernetes

| Term | Plain meaning | Analogy | In this project |
|---|---|---|---|
| **Cluster / node** | A cluster is a set of machines (**nodes**) managed together. You describe what you want; the **control plane** makes it so and keeps it so. | The head chef and the kitchen stations. | The bank's cluster (OpenShift or Kubernetes). |
| **Manifest** | A YAML document describing one object (`kind: Deployment`, `kind: Service`, ...). | One order ticket. | Rendered by Helm from [templates/](../../deploy/helm/bank-case/templates/). |
| **Pod** | The smallest unit Kubernetes runs: one or more containers sharing a network address and volumes. Pods are disposable. | One plate. | Each API pod has one container, `api`. |
| **Deployment** | "Keep N identical pods running from this template; when the template changes, replace them gradually." | "Always keep two plates of the soup on the pass." | `-api`, `-web`, `-portal` Deployments. |
| **ReplicaSet** | The object a Deployment creates for each version of the pod template; it keeps the pod count. You rarely touch it. | The batch of plates cooked from one version of the recipe. | Created automatically. |
| **Rolling update** | Replace old pods with new ones a few at a time, so the service never stops. `maxSurge` = how many extra pods may exist during the swap; `maxUnavailable` = how many may be missing. | Swap plates one at a time; never leave the pass empty. | `maxUnavailable: 0, maxSurge: 1` everywhere. |
| **Service** | A stable virtual address and DNS name in front of a changing set of pods, chosen by **labels**. | The pass window: customers don't care which plate. | `<release>-bank-case-api` on port 80 → pods' port 3000. |
| **Labels / selectors** | Key-value tags on objects; selectors pick objects by tags. | Coloured stickers. | `app.kubernetes.io/name`, `instance`, `component` ([_helpers.tpl#L10-L14](../../deploy/helm/bank-case/templates/_helpers.tpl#L10-L14)). |
| **Ingress / ingress controller** | Ingress = rules for routing outside HTTP(S) traffic by host and path to Services. The controller (for example ingress-nginx) is the actual proxy that obeys them. | The front door host who reads your booking and walks you to a table. | `/v1` → API, `/` → web, on one host ([network and edge](network-and-edge.md)). |
| **TLS secret** | A Secret holding a certificate and key for HTTPS. | The restaurant's licence on the wall. | `bank-case-tls`, `bank-case-portal-tls` (created by the bank, for example by cert-manager). |
| **ConfigMap / Secret** | Objects holding configuration. Secrets hold sensitive values and are handled more carefully (still only base64 unless the cluster encrypts them at rest). | Recipe card vs the safe's combination. | The chart uses plain env values for config and **one existing Secret** for credentials. |
| **Probe** | A check the kubelet runs on a container. **Startup**: "has it finished booting?". **Readiness**: "may it receive traffic?". **Liveness**: "is it stuck; should I restart it?". | Startup: is the oven hot yet? Readiness: is this chef taking orders? Liveness: has the chef fainted? | `/v1/health/live` and `/v1/health/ready` ([runtime](kubernetes-runtime.md#1-probes-three-questions)). |
| **Requests / limits** | Request = what the scheduler reserves for the container. Limit = the ceiling. Above the memory limit the container is **OOMKilled**; above the CPU limit it is slowed (throttled). | Reserve a table for 4; the fire code caps it at 8. | API: request 250m CPU / 384 Mi, limit 1 CPU / 768 Mi. |
| **HPA** | HorizontalPodAutoscaler: adds or removes pods based on a metric (here average CPU). Needs **metrics-server** in the cluster. | Call in more chefs when the rush starts. | API: 2-6 pods at 70 % CPU. |
| **PDB** | PodDisruptionBudget: during *voluntary* disruptions (node drain, upgrade) never go below N pods. | Never send all chefs on break at once. | API: `minAvailable: 1`. |
| **Topology spread** | Ask the scheduler to spread pods across zones or nodes. | Don't put all chefs in one kitchen that might flood. | API pods spread across `topology.kubernetes.io/zone`. |
| **Job** | Runs a pod to completion once (with retries) instead of keeping it running. | A one-off catering order. | The migration job. |
| **NetworkPolicy** | A firewall for pods: which pods/namespaces may talk to them (**ingress**) and where they may connect (**egress**). Enforced only if the cluster's network plugin supports it. | Staff-only doors. | Default deny + allow rules ([network and edge](network-and-edge.md#4-networkpolicy-the-pod-firewall)). |
| **ServiceAccount** | The identity a pod uses to call the Kubernetes API. | A staff badge. | The chart creates one and **does not mount its token** (the app never talks to Kubernetes). |
| **securityContext** | Per-pod/container security settings: user ID, read-only root, dropped capabilities, seccomp. | The kitchen safety rules. | [_helpers.tpl#L19-L32](../../deploy/helm/bank-case/templates/_helpers.tpl#L19-L32). |
| **seccomp RuntimeDefault** | A kernel filter that blocks rarely-needed, dangerous system calls. | Locking the gas main behind a panel. | `seccompProfile: { type: RuntimeDefault }`. |
| **emptyDir** | A pod-scoped scratch volume, deleted with the pod. `sizeLimit` evicts the pod if exceeded. | The pod's whiteboard. | `/tmp` and nginx folders. |
| **CrashLoopBackOff** | The container keeps exiting; Kubernetes restarts it with growing delays (10 s, 20 s, 40 s ... up to 5 min). | A chef who faints every time they enter the kitchen. | What the API does if the [production safety guard](configuration-and-secrets.md#2-the-production-safety-guard) rejects the settings. |

## 4. Helm

| Term | Plain meaning | Analogy | In this project |
|---|---|---|---|
| **Chart** | A package of Kubernetes manifest **templates** plus default **values**. | The franchise manual. | [deploy/helm/bank-case](../../deploy/helm/bank-case/). |
| **Values** | The inputs to the templates. Defaults live in `values.yaml`; each bank supplies an **overlay** file (`-f bank-values.yaml`) or `--set` flags that override them. | The blanks in the manual: city, suppliers. | [values.yaml](../../deploy/helm/bank-case/values.yaml). |
| **Template** | A manifest with Go template code (`{{ .Values.x }}`, `{{ include ... }}`, `{{- if }}`) that Helm renders into plain YAML. | The manual's page with blanks. | [templates/](../../deploy/helm/bank-case/templates/). |
| **Release** | One installed copy of a chart in a namespace, with a name (`cases`) and a **revision** number that increases on each upgrade. | The Sydney branch, version 7 of its fit-out. | `helm upgrade --install cases ...`. |
| **Hook** | A template annotated to run at a lifecycle point (`pre-install`, `pre-upgrade`, ...), outside the normal resource set. | "Before opening day, deep-clean the kitchen." | The migration job: `pre-install,pre-upgrade`. |
| **`helm template` / `helm lint`** | Render the templates locally without a cluster / check the chart for errors. | Proof-read the manual. | CI runs both ([CI/CD](ci-cd.md#2-the-packaging-job)). |
| **`required`** | A template function that stops rendering with an error if a value is empty. | "This blank must be filled in." | `oidc.issuer`, `oidc.jwksUri` ([_helpers.tpl#L36-L38](../../deploy/helm/bank-case/templates/_helpers.tpl#L36-L38)). |

## 5. Principles behind the design

| Principle | Plain meaning | How this project applies it |
|---|---|---|
| **Build once, deploy many** | The same image (same digest) runs in test, staging, production and for every bank. Only configuration differs. | Nothing bank-specific is baked into an image. Even the browser apps read their settings from `/config.js` generated at start ([frontend containers](frontend-containers-and-nginx.md#3-runtime-configuration-configjs)). |
| **Twelve-factor config** | Settings come from environment variables, not from files edited per environment. | Every API setting is an env var ([apps/api/.env.example](../../apps/api/.env.example)). |
| **Immutable infrastructure** | You never patch a running container; you build a new image and replace it. | Read-only root filesystem enforces this. |
| **Stateless app tier** | Pods keep no data that matters. Any pod can die and be replaced. | All state is in PostgreSQL and object storage; locks and leases are in the database, so N replicas are safe ([topology](topology.md#5-why-any-number-of-api-replicas-is-safe)). |
| **Fail fast on unsafe config** | Refuse to start rather than run insecurely. | [`assertProductionSafety`](../../apps/api/src/production-safety.ts#L6-L20) and the database-role guard. |
| **Least privilege** | Every component gets only the access it needs. | Non-root, no capabilities, no service-account token, default-deny network, a database account that can't edit the audit trail. |
| **Roll forward** | Fix a bad release with a new release; don't try to "undo" database changes in production. | Migrations are additive and run before new pods ([database in deployment](database-in-deployment.md#5-zero-downtime-schema-changes-expand-and-contract)). |

Next: [Topology: what runs where](topology.md)

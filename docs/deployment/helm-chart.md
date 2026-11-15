# The Helm chart, file by file

[Back to Deployment index](README.md) · Previous: [Database in deployment](database-in-deployment.md) · Next: [Kubernetes runtime behaviour](kubernetes-runtime.md)

> **Helm chart** (technical term): a versioned package of Kubernetes manifest templates plus default values; `helm install` renders the templates with your values and applies the result to a cluster as one **release**.
> In plain words: a franchise manual with blanks. Every bank gets the same manual; each fills in its own blanks (host name, identity provider, registry) in a short overlay file.

> **Verification note:** `helm` isn't installed on the machine these docs were written on, so the rendered output on this page was produced **by hand** from the templates. CI renders and lints the chart on every push ([CI/CD](ci-cd.md#2-the-packaging-job)). Run [lab 9](hands-on-labs.md#lab-9-render-the-chart-needs-helm) to see the real rendering.

---

## 1. The chart's shape

```text
deploy/helm/bank-case/
├── Chart.yaml                 # name and version of the package
├── values.yaml                # every default; the bank overrides some in an overlay
├── files/
│   └── alert-rules.yaml       # Prometheus rules (same content as deploy/monitoring/alert-rules.yaml)
└── templates/
    ├── _helpers.tpl           # reusable snippets: names, labels, security, the API's env list
    ├── api.yaml               # Deployment + Service + HPA + PodDisruptionBudget
    ├── web.yaml               # Deployment + Service (staff console)
    ├── portal.yaml            # Deployment + Service + Ingress + NetworkPolicy (customer portal)
    ├── ingress.yaml           # staff host: /v1 → API, / → console
    ├── migrate-job.yaml       # pre-install/pre-upgrade hook Job
    ├── networkpolicy.yaml     # default deny + allow rules
    ├── serviceaccount.yaml    # identity with no API token
    ├── servicemonitor.yaml    # optional: Prometheus Operator scrape config
    └── prometheusrule.yaml    # optional: ships files/alert-rules.yaml
```

What it creates for a release named `cases` with defaults (portal, ingress, network policy and autoscaling on; monitoring off):

| Kind | Name | Count |
|---|---|---|
| Deployment | `cases-bank-case-api`, `-web`, `-portal` | 3 |
| Service | same three names | 3 |
| HorizontalPodAutoscaler | `cases-bank-case-api` | 1 |
| PodDisruptionBudget | `cases-bank-case-api` | 1 |
| Ingress | `cases-bank-case` (staff), `cases-bank-case-portal` | 2 |
| NetworkPolicy | `-default-deny`, `-api`, `-web`, `-migrate`, `-portal` | 5 |
| ServiceAccount | `cases-bank-case` | 1 |
| Job (hook) | `cases-bank-case-migrate-<revision>` | 1 per install/upgrade |

---

## 2. `Chart.yaml`

[Chart.yaml](../../deploy/helm/bank-case/Chart.yaml):

```yaml
apiVersion: v2
name: bank-case
description: Secure case-management and ticketing platform (API + web console)
type: application
version: 0.1.0
appVersion: "0.1.0"
```

| Field | Plain meaning | What to do with it |
|---|---|---|
| `apiVersion: v2` | Helm 3 chart format. | Leave. |
| `name` | The chart's name; used in resource names and labels. | Leave. |
| `type: application` | Installs things (as opposed to a `library` of helpers). | Leave. |
| `version` | The version of the **chart** (the packaging). | Bump when templates or values change (SemVer). |
| `appVersion` | The version of the **application** inside. Shown in `helm list` and the `app.kubernetes.io/version` label. | Bump with each app release. It does **not** choose the image; `image.*.tag` does. |

---

## 3. Go template syntax in five minutes

Helm templates are YAML with Go template actions inside `{{ }}`. Everything in [_helpers.tpl](../../deploy/helm/bank-case/templates/_helpers.tpl) uses only these:

| Syntax | Plain meaning | Example from the chart |
|---|---|---|
| `{{ .Values.x.y }}` | Insert a value. `.` is the current context; at top level it holds `.Values`, `.Release`, `.Chart`, `.Files`. | `{{ .Values.api.replicas }}` |
| `{{- ... -}}` | The dashes **trim whitespace** (including newlines) before/after the action. | Keeps rendered YAML free of blank lines. |
| `define "name"` / `include "name" ctx` | Declare / call a named snippet with a context. `include` returns a string you can pipe. | `include "bank-case.labels" .` |
| `\| nindent 4` | Newline, then indent every line by 4 spaces. | YAML is whitespace-sensitive; snippets must land at the right depth. |
| `\| quote` | Wrap in double quotes. | `"true"` instead of `true`: env values **must be strings**. |
| `required "msg" .Values.x` | Fail rendering with `msg` if empty. | `oidc.issuer`, `oidc.jwksUri`. |
| `dict "k" v ...` | Build a small map to pass several things to a snippet. | `dict "root" . "component" "api"` |
| `{{- if }}` / `{{- with x }}` / `{{- range }}` | Conditionals; `with` also changes `.` to `x` and skips if empty; loops. | `{{- with .Values.image.pullSecrets }}` |
| `toYaml` | Turn a values sub-tree into YAML text. | `resources: {{- toYaml .Values.api.resources \| nindent 12 }}` |
| `.Files.Get "path"` | Read a non-template file from the chart. | The alert rules. |

The two most common rendering bugs are **wrong indentation** (`nindent` with the wrong number) and **unquoted booleans or numbers** in env values (`value: true` is a YAML boolean, and Kubernetes rejects it, because env values must be strings). The chart quotes every env value for that reason.

---

## 4. `_helpers.tpl`: the shared snippets

### 4.1 Names and labels ([L1-L14](../../deploy/helm/bank-case/templates/_helpers.tpl#L1-L14))

```gotemplate
{{- define "bank-case.fullname" -}}{{ printf "%s-%s" .Release.Name .Chart.Name | trunc 50 | trimSuffix "-" }}{{- end -}}
{{- define "bank-case.selector" -}}
app.kubernetes.io/name: {{ include "bank-case.name" .root }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}
```

| Snippet | Renders to (release `cases`) | Why |
|---|---|---|
| `fullname` | `cases-bank-case` | Release name in every object name, so two releases in one namespace don't collide. `trunc 50` leaves room for suffixes like `-portal` under Kubernetes' 63-character name limit. |
| `labels` | name, instance, version, `managed-by: Helm`, `helm.sh/chart: bank-case-0.1.0` | The **recommended labels**: tools and dashboards group by them. |
| `selector` | name + instance + **component** | What Deployments and Services match pods by. |

> **Why the selector excludes `version`:** a Deployment's `selector` is **immutable**. If it contained the app version, every upgrade would fail with `field is immutable`. Selectors hold only labels that never change for the life of the release: name, instance, component.

### 4.2 Image reference ([L15-L18](../../deploy/helm/bank-case/templates/_helpers.tpl#L15-L18))

`registry/repository:tag` if `image.registry` is set, else `repository:tag`. With `registry: registry.bank.example/case-platform` you get `registry.bank.example/case-platform/bank-case-api:0.1.0`.

### 4.3 Security contexts ([L19-L32](../../deploy/helm/bank-case/templates/_helpers.tpl#L19-L32))

```yaml
# pod level
securityContext:
  runAsNonRoot: true
  runAsUser: 1000          # 101 for web and portal
  runAsGroup: 1000
  fsGroup: 1000
  seccompProfile: { type: RuntimeDefault }
# container level
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities: { drop: ["ALL"] }
```

| Field | Plain meaning | What goes wrong if removed |
|---|---|---|
| `runAsNonRoot: true` | The kubelet refuses to start the container if it would run as uid 0. | An image change that drops `USER` would silently run as root. |
| `runAsUser` / `runAsGroup` | Force these IDs. | Must match what the image expects: 1000 for `node`, 101 for nginx. |
| `fsGroup` | Volumes are made group-owned by this group, so the user can write to `emptyDir` mounts. | nginx can't write to its `emptyDir` folders. |
| `seccompProfile: RuntimeDefault` | The container runtime's default syscall filter. | Required by the "restricted" Pod Security Standard. |
| `allowPrivilegeEscalation: false` | A process can't gain more privileges than its parent (blocks setuid binaries). | — |
| `readOnlyRootFilesystem: true` | The image's files can't be modified. | Attacker can drop tools on disk. |
| `capabilities.drop: [ALL]` | No root-like powers at all. | — |

Together these satisfy Kubernetes' **restricted** Pod Security Standard and OpenShift's `restricted-v2` SCC. **OpenShift note:** OpenShift normally assigns each namespace a random high uid range and rejects pods that ask for a specific `runAsUser` outside it. Either run the namespace with an SCC that allows uids 1000/101 (`nonroot-v2`), or remove `runAsUser`/`runAsGroup`/`fsGroup` for OpenShift. The images work under any uid as long as the writable folders are mounted, because nothing writes to the image filesystem.

### 4.4 The API environment ([L33-L100](../../deploy/helm/bank-case/templates/_helpers.tpl#L33-L100))

A 69-entry list: plain values from `.Values.config.*`, `.Values.oidc*`, and credentials through `secretKeyRef` (explained in [configuration and secrets](configuration-and-secrets.md#5-secrets)). The `range` loop at [L92-L95](../../deploy/helm/bank-case/templates/_helpers.tpl#L92-L95) generates 12 optional secret references in four lines; note `$.Values` inside `range`, because `range` rebinds `.` to the loop item and `$` always means the top-level context.

---

## 5. The templates

### 5.1 `api.yaml`

[api.yaml](../../deploy/helm/bank-case/templates/api.yaml) creates four objects. The Deployment, rendered by hand for release `cases` with defaults (abridged):

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: cases-bank-case-api
spec:
  # no "replicas:" because autoscaling is enabled: the HPA owns the count
  strategy: { type: RollingUpdate, rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } }
  selector:
    matchLabels: { app.kubernetes.io/name: bank-case, app.kubernetes.io/instance: cases, app.kubernetes.io/component: api }
  template:
    spec:
      serviceAccountName: cases-bank-case
      automountServiceAccountToken: false
      securityContext: { runAsNonRoot: true, runAsUser: 1000, ... }
      terminationGracePeriodSeconds: 30
      topologySpreadConstraints:
        - { maxSkew: 1, topologyKey: topology.kubernetes.io/zone, whenUnsatisfiable: ScheduleAnyway, labelSelector: ... }
      containers:
        - name: api
          image: bank-case-api:0.1.0
          ports: [{ name: http, containerPort: 3000 }]
          env: [ ...69 entries... ]
          readinessProbe: { httpGet: { path: /v1/health/ready, port: http }, periodSeconds: 10, failureThreshold: 3 }
          livenessProbe:  { httpGet: { path: /v1/health/live,  port: http }, periodSeconds: 20, failureThreshold: 3 }
          startupProbe:   { httpGet: { path: /v1/health/live,  port: http }, periodSeconds: 3,  failureThreshold: 30 }
          resources: { requests: { cpu: 250m, memory: 384Mi }, limits: { cpu: "1", memory: 768Mi } }
          securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: [ALL] } }
          volumeMounts: [{ name: tmp, mountPath: /tmp }]
      volumes: [{ name: tmp, emptyDir: { sizeLimit: 64Mi } }]
```

| Field | Plain meaning | Chosen value and why |
|---|---|---|
| `replicas` omitted when autoscaling | Who decides the count. | If both the Deployment and the HPA set it, every `helm upgrade` would reset the count to `replicas`, fighting the HPA. ([L9-L11](../../deploy/helm/bank-case/templates/api.yaml#L9-L11)) |
| `strategy` | How to replace pods. | `maxUnavailable: 0` never drops below current capacity; `maxSurge: 1` adds one new pod at a time. Slow but safe. |
| `serviceAccountName` + `automountServiceAccountToken: false` | Pod identity without a Kubernetes API token in the filesystem. | The app never calls the Kubernetes API, so a stolen token would be pure risk. |
| `terminationGracePeriodSeconds: 30` | Time between SIGTERM and SIGKILL. | See [graceful shutdown](kubernetes-runtime.md#5-graceful-shutdown-the-finding): the API currently uses all 30 s. |
| `topologySpreadConstraints` | Spread pods across availability zones; `ScheduleAnyway` = a preference, not a rule. | Survive a zone outage; still schedulable in a single-zone cluster. |
| `ports: name: http` | A **named** port. | Probes, the Service and the ServiceMonitor refer to `http`, not `3000`. |
| probes | [Kubernetes runtime → probes](kubernetes-runtime.md#1-probes-three-questions). | |
| `resources` | Reserve 0.25 CPU / 384 Mi; cap at 1 CPU / 768 Mi. | Node 22's heap grows to fit; above 768 Mi the container is **OOMKilled**. Requests drive both scheduling and the HPA's percentage. |
| `/tmp` `emptyDir` with `sizeLimit: 64Mi` | Writable scratch; the pod is **evicted** if it grows beyond 64 Mi. | Read-only root needs somewhere to write; the limit stops a runaway temp file filling the node. |

The other three objects in `api.yaml`:

| Object | Key fields | Plain meaning |
|---|---|---|
| **Service** ([L52-L59](../../deploy/helm/bank-case/templates/api.yaml#L52-L59)) | `port: 80`, `targetPort: http` | A stable in-cluster address; traffic to port 80 goes to the pods' `http` port. Type defaults to `ClusterIP` (internal only; the Ingress is the way in). |
| **HPA** ([L60-L72](../../deploy/helm/bank-case/templates/api.yaml#L60-L72)) | `autoscaling/v2`, min 2, max 6, CPU 70 % | Keep average CPU (as a % of the **request**, 250m) near 70 % by adding/removing pods. |
| **PDB** ([L73-L84](../../deploy/helm/bank-case/templates/api.yaml#L73-L84)) | `policy/v1`, `minAvailable: 1` | Node drains may not evict an API pod if that would leave fewer than 1 running. |

### 5.2 `web.yaml` and `portal.yaml`

Same pattern as the API with three differences ([web.yaml](../../deploy/helm/bank-case/templates/web.yaml), [portal.yaml](../../deploy/helm/bank-case/templates/portal.yaml)):

1. **Fixed `replicas`** (2), no HPA: serving static files needs very little CPU.
2. **Probes on `/healthz`**, a constant nginx response. No startup probe: nginx starts in well under a second.
3. **Runtime config through env** ([web.yaml#L28-L32](../../deploy/helm/bank-case/templates/web.yaml#L28-L32)): `API_URL: /v1` (same-origin), `OIDC_AUTHORITY` = `oidc.issuer`, the client ID, and the CSP. The portal's `API_URL` is built as `https://<ingress.host>/v1` ([portal.yaml#L31](../../deploy/helm/bank-case/templates/portal.yaml#L31)): note the hard-coded `https://`.

`portal.yaml` also carries the portal's **own Ingress** (its own host and TLS secret) and **NetworkPolicy**, all inside `{{- if .Values.portal.enabled }}`, so `portal.enabled: false` removes every portal object.

### 5.3 `ingress.yaml`

Covered in depth in [network and edge](network-and-edge.md#2-the-ingress-one-host-two-backends). In short: one host, `/v1` (Prefix) → API Service, `/` (Prefix) → web Service, TLS from `ingress.tls.secretName`, and three ingress-nginx annotations for SSE and body size. Kubernetes picks the **longest matching prefix**, so `/v1/tickets` goes to the API even though `/` also matches.

### 5.4 `migrate-job.yaml`

Covered field by field in [database in deployment → the hook Job](database-in-deployment.md#the-hook-job-line-by-line).

### 5.5 `networkpolicy.yaml`

Covered in [network and edge → NetworkPolicy](network-and-edge.md#4-networkpolicy-the-pod-firewall), including two gaps.

### 5.6 `serviceaccount.yaml`, `servicemonitor.yaml`, `prometheusrule.yaml`

| Template | Created when | What it does |
|---|---|---|
| `serviceaccount.yaml` | `serviceAccount.create` (default true) | An identity for the pods with `automountServiceAccountToken: false`. `serviceAccount.annotations` is where cloud workload identity goes (e.g. `eks.amazonaws.com/role-arn` so the API reaches S3 without static keys). |
| `servicemonitor.yaml` | `metrics.serviceMonitor.enabled` | Tells the **Prometheus Operator** to scrape `GET /v1/metrics` on the API Service's `http` port every 30 s, sending the bearer token from the Secret's `METRICS_TOKEN` key. Needs the Operator's CRDs installed, or the install fails with `no matches for kind "ServiceMonitor"`. |
| `prometheusrule.yaml` | `metrics.prometheusRule.enabled` | Embeds [files/alert-rules.yaml](../../deploy/helm/bank-case/files/alert-rules.yaml) as the rule spec (`.Files.Get ... \| indent 2`). Byte-identical to [deploy/monitoring/alert-rules.yaml](../../deploy/monitoring/alert-rules.yaml) (checked with `diff`) for teams without the Operator. |

When you enable the ServiceMonitor, remember the API's NetworkPolicy only admits the ingress namespace: **also allow the Prometheus namespace on port 3000**, or scrapes time out.

---

## 6. `values.yaml`: every block

[values.yaml](../../deploy/helm/bank-case/values.yaml):

| Block | Lines | What it controls | Must a bank change it? |
|---|---|---|---|
| `image` | [L3-L8](../../deploy/helm/bank-case/values.yaml#L3-L8) | registry, repositories, tags, pull policy, pull secrets | **Yes**: registry and tags |
| `ingress` | [L12-L17](../../deploy/helm/bank-case/values.yaml#L12-L17) | staff host, class, TLS, extra annotations | **Yes**: host, class, TLS secret |
| `oidc` | [L20-L24](../../deploy/helm/bank-case/values.yaml#L20-L24) | staff issuer, audience, JWKS, console client ID | **Yes**: issuer and JWKS (`required`) |
| `oidcPortal` | [L27-L31](../../deploy/helm/bank-case/values.yaml#L27-L31) | customer issuer, audience, JWKS, portal client ID | Yes if portal enabled |
| `existingSecret` | [L33-L39](../../deploy/helm/bank-case/values.yaml#L33-L39) | name of the credentials Secret, with the list of keys | Usually keep the name; create the Secret |
| `config` | [L42-L66](../../deploy/helm/bank-case/values.yaml#L42-L66) | every non-secret API setting | **Yes**: `auth.allowedClients`, object storage, CORS if portal |
| `api` | [L68-L74](../../deploy/helm/bank-case/values.yaml#L68-L74) | replicas, resources, HPA, PDB, node placement | Size after a load test |
| `web` | [L76-L80](../../deploy/helm/bank-case/values.yaml#L76-L80) | replicas, CSP connect-src, resources | **Yes**: add the IdP to `cspConnectSrc` |
| `portal` | [L82-L88](../../deploy/helm/bank-case/values.yaml#L82-L88) | enabled, host, TLS, CSP, resources | Yes if enabled |
| `migrations` | [L91-L94](../../deploy/helm/bank-case/values.yaml#L91-L94) | run the hook Job; which Secret key holds the owner URL | Rarely |
| `networkPolicy` | [L96-L99](../../deploy/helm/bank-case/values.yaml#L96-L99) | on/off; which namespace's labels identify the ingress controller | **Yes on OpenShift** (the router isn't in `ingress-nginx`) |
| `metrics` | [L101-L103](../../deploy/helm/bank-case/values.yaml#L101-L103) | ServiceMonitor, PrometheusRule | If the bank runs the Prometheus Operator |
| `serviceAccount` | [L105](../../deploy/helm/bank-case/values.yaml#L105) | create, annotations | For workload identity |

---

## 7. The commands you'll actually use

| Command | Plain meaning | ✅ What you see when it worked |
|---|---|---|
| `helm lint deploy/helm/bank-case -f bank-values.yaml` | Check the chart and your values for errors. | `1 chart(s) linted, 0 chart(s) failed` |
| `helm template cases deploy/helm/bank-case -f bank-values.yaml > out.yaml` | Render locally, apply nothing. Read the YAML before installing. | A long multi-document YAML file |
| `helm upgrade --install cases deploy/helm/bank-case -n cases --create-namespace -f bank-values.yaml --wait --timeout 10m` | Install if missing, else upgrade; wait until pods are ready. | `STATUS: deployed`, `REVISION: n` |
| `helm list -n cases` | Releases and revisions. | `cases  ...  deployed  bank-case-0.1.0  0.1.0` |
| `helm history cases -n cases` | Every revision with status. | One row per upgrade |
| `helm get values cases -n cases` | The values you supplied for the current revision. | Your overlay |
| `helm get manifest cases -n cases` | Exactly what was applied. | Rendered YAML |
| `helm rollback cases 6 -n cases` | Re-apply revision 6's manifests (schema untouched, see [rollback](database-in-deployment.md#7-rollback-code-is-easy-schema-is-not)). | `Rollback was a success!` |
| `helm uninstall cases -n cases` | Delete the release's resources. The database and the Secret are untouched (not created by the chart). | `release "cases" uninstalled` |

Flags explained:

| Flag | Meaning |
|---|---|
| `upgrade --install` | One idempotent command for both first install and every later upgrade: ideal for pipelines. |
| `-n cases --create-namespace` | Target namespace; create it if missing. |
| `-f bank-values.yaml` | Overlay file; repeat `-f` to layer (later wins). |
| `--set key=value` | One-off override; avoid in production because it isn't recorded in Git. |
| `--wait` | Wait for Deployments to be ready before reporting success. Without it, `deployed` only means "accepted by the API server". |
| `--timeout 10m` | How long hooks and `--wait` may take (default 5m). |
| `--atomic` | If the upgrade fails, roll back automatically. Useful in CI; hides the failed state you might want to inspect. |

---

## 8. Gaps in the chart (summary)

| Gap | Effect | Fix | Details |
|---|---|---|---|
| `config.auth.allowedClients` defaults to empty and isn't `required` | API crash-loops on a "minimum" install | Make it `required` | [configuration](configuration-and-secrets.md#finding-the-charts-defaults-crash-loop) |
| `config.corsOrigin` empty while the portal is on another host | Portal's API calls blocked by the browser | Default it to `https://<portal.host>` when the portal is enabled | [network and edge](network-and-edge.md#5-cors-and-csp-the-portal-gap) |
| API egress allows 443/5432/6379/9092 only | ClamAV (3310), SMTP (587), IMAP (993) blocked when configured | Template the ports from `config.*` | [network and edge](network-and-edge.md#4-networkpolicy-the-pod-firewall) |
| No `extraEnv` | 25 settings unreachable, including pool size | Add `api.extraEnv` | [configuration](configuration-and-secrets.md#6-finding-25-settings-the-chart-cant-set) |
| No `preStop` hook, app ignores SIGTERM | 30 s pod termination, requests cut | `enableShutdownHooks()` + `preStop` sleep | [runtime](kubernetes-runtime.md#5-graceful-shutdown-the-finding) |
| Secret changes don't roll pods | Rotated credentials not picked up | `kubectl rollout restart`, or a checksum annotation / Reloader | [configuration](configuration-and-secrets.md#5-secrets) |
| `runAsUser` fixed | Rejected under OpenShift's default `restricted-v2` | Make the IDs optional in values | §4.3 |
| Migrate NetworkPolicy selector lacks `instance` | Cross-matches between two releases in one namespace | Add the instance label to the Job's pod and the policy | [database in deployment](database-in-deployment.md#the-hook-job-line-by-line) |

Next: [Kubernetes runtime behaviour](kubernetes-runtime.md)

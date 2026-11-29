# Network and edge: ingress, TLS, SSE, NetworkPolicy, CORS

[Back to Deployment index](README.md) · Previous: [Kubernetes runtime](kubernetes-runtime.md) · Next: [CI/CD](ci-cd.md)

This page follows a request from the browser to a pod and back, and explains every control on the way: the ingress that routes it, the certificate that encrypts it, the proxy settings that keep live updates flowing, the firewall rules between pods, and the browser rules (CORS and CSP) that decide whether the browser is even allowed to send it.

---

## 1. The path of one request

```mermaid
flowchart LR
  B["Browser"] -->|"1. DNS cases.bank.example"| LB["Cloud load balancer"]
  LB -->|"2. TCP 443"| IC["Ingress controller pod<br/>TLS terminates here"]
  IC -->|"3. Host + path rule<br/>/v1 prefix"| SVC["Service api :80"]
  SVC -->|"4. kube-proxy picks a ready pod"| POD["API pod :3000"]
  POD -->|"5. NetworkPolicy egress"| DB[("PostgreSQL :5432")]
```

| Hop | What decides it | Configured in |
|---|---|---|
| 1 | DNS record for the host → the load balancer | the bank's DNS |
| 2 | TLS certificate for the host | `ingress.tls.secretName` |
| 3 | Host and longest-prefix path match | [ingress.yaml#L22-L27](../../deploy/helm/bank-case/templates/ingress.yaml#L22-L27) |
| 4 | Only **ready** pods are in the Service's endpoints | readiness probe |
| 3-5 | Pod firewall rules | [networkpolicy.yaml](../../deploy/helm/bank-case/templates/networkpolicy.yaml) |

---

## 2. The ingress: one host, two backends

```yaml
rules:
  - host: "cases.bank.example"
    http:
      paths:
        - { path: /v1, pathType: Prefix, backend: { service: { name: cases-bank-case-api, port: { name: http } } } }
        - { path: /,   pathType: Prefix, backend: { service: { name: cases-bank-case-web, port: { name: http } } } }
```

| Field | Plain meaning | Why |
|---|---|---|
| `host` | Only requests for this host name match. | The portal has its own host and Ingress. |
| `pathType: Prefix` | Match by path segments: `/v1` matches `/v1` and `/v1/tickets`, but **not** `/v1abc`. | Segment matching avoids accidental matches. |
| two rules | `/v1/...` → API; everything else → console. | Kubernetes uses the **longest** matching prefix, so the order in the file doesn't matter. |
| `port: { name: http }` | Target the Service port by name. | No hard-coded numbers. |
| `ingressClassName` | Which controller owns this Ingress (only if `ingress.className` is set). | Empty = the cluster's default class. |

### Why one host matters

Because the console page and the API share an origin, the browser makes **same-origin** API calls: no CORS preflight requests (one fewer round trip per call), no CORS configuration to get wrong, and a CSP that can say `connect-src 'self'`. It also means one certificate and one DNS name for staff.

### The annotations ([ingress.yaml#L7-L11](../../deploy/helm/bank-case/templates/ingress.yaml#L7-L11))

```yaml
nginx.ingress.kubernetes.io/proxy-buffering: "off"
nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
nginx.ingress.kubernetes.io/proxy-body-size: "2m"
```

| Annotation | Plain meaning | Why here | What goes wrong without it |
|---|---|---|---|
| `proxy-buffering: "off"` | Pass response bytes to the browser as they arrive instead of collecting them first. | **Server-Sent Events** are a response that never ends; a buffering proxy would hold the events back until its buffer fills. | Live updates arrive late, in bursts, or never. |
| `proxy-read-timeout: "3600"` | Wait up to an hour between bytes from the backend before closing. | An SSE stream is idle between events. | Default 60 s. |
| `proxy-body-size: "2m"` | Maximum request body. | The API itself caps bodies at 1 MiB (`MAX_BODY_BYTES`). File uploads don't pass through here; browsers upload straight to object storage with presigned URLs. | Default 1m; a slightly larger JSON body would be rejected by nginx with a confusing `413` page. |

**Belt and braces in the app:** the SSE endpoint also sends `X-Accel-Buffering: no` (which tells nginx-family proxies not to buffer this one response) and a `: ping` comment **every 25 s** ([live-events.controller.ts#L8](../../apps/api/src/live/live-events.controller.ts#L8), [L27-L30](../../apps/api/src/live/live-events.controller.ts#L27-L30)). The heartbeat keeps the connection active, so even a default 60 s idle timeout wouldn't cut it. Corporate proxies and load balancers with 30-60 s idle timeouts are why heartbeats exist.

These annotations are **ingress-nginx specific**. On other controllers you set the equivalent yourself:

| Controller | Equivalent |
|---|---|
| OpenShift Router (HAProxy) | Route annotation `haproxy.router.openshift.io/timeout: 1h` |
| AWS ALB | `alb.ingress.kubernetes.io/load-balancer-attributes: idle_timeout.timeout_seconds=3600` |
| Traefik / Istio | their own timeout and buffering settings |

---

## 3. TLS

> **TLS termination** (technical term): the point where the encrypted HTTPS connection is decrypted.
> In plain words: the armoured van stops at the bank's front door; inside the building, the money moves on a trolley.

- The Ingress terminates TLS with the certificate in `ingress.tls.secretName` (staff) and `portal.tls.secretName` (customers). Usually **cert-manager** creates and renews them, or the bank's PKI provides them.
- From the ingress controller to the pods, traffic is plain HTTP **inside the cluster network**. Banks that require encryption in transit everywhere add a **service mesh** with mutual TLS (Istio, Linkerd, OpenShift Service Mesh) without changing the app.
- The API adds **HSTS** to every response (measured): `Strict-Transport-Security: max-age=31536000; includeSubDomains`. Browsers then refuse plain HTTP to that host for a year.
- The database connection is TLS too: put `sslmode=require` (or `verify-full` with the CA) in `DATABASE_URL`.

---

## 4. NetworkPolicy: the pod firewall

> **NetworkPolicy** (technical term): rules selecting pods by label and listing which traffic they may receive (ingress) and send (egress). Once any policy selects a pod for a direction, everything not explicitly allowed in that direction is denied.
> In plain words: staff-only doors. A pod with no matching rule gets no visitors and can't leave the building.

**Enforcement depends on the cluster's network plugin** (Calico, Cilium, OVN-Kubernetes on OpenShift). On a plugin without NetworkPolicy support the objects are accepted and silently ignored.

The chart's policies ([networkpolicy.yaml](../../deploy/helm/bank-case/templates/networkpolicy.yaml), plus the portal's in [portal.yaml#L79-L95](../../deploy/helm/bank-case/templates/portal.yaml#L79-L95)):

| Policy | Selects | Ingress allowed | Egress allowed |
|---|---|---|---|
| `-default-deny` | every pod with this release's `name` + `instance` labels | nothing | nothing |
| `-api` | API pods | from the ingress controller's namespace, TCP 3000 | DNS (53 UDP/TCP); TCP **443, 5432, 6379, 9092** to **any** destination |
| `-web`, `-portal` | console / portal pods | from the ingress namespace, TCP 8080 | none (covered by default deny: nginx serves files, needs no egress) |
| `-migrate` | pods with `name` + `component: migrate` | (not restricted) | DNS and TCP 5432 |

Policies are **additive**: a pod's allowed traffic is the union of all policies selecting it. The default deny contributes nothing; the per-component policies open the holes.

### Reading one rule

```yaml
egress:
  - ports: [{ port: 53, protocol: UDP }, { port: 53, protocol: TCP }]
  - ports: [{ port: 443, protocol: TCP }, { port: 5432, protocol: TCP }, { port: 6379, protocol: TCP }, { port: 9092, protocol: TCP }]
```

Each list item is one rule. A rule with `ports` but **no `to:`** means "to any destination on these ports". So the API may reach *any* host on 5432, not just the bank's database. That's why the [values comment](../../deploy/helm/bank-case/values.yaml#L98) says to tighten it:

```yaml
egress:
  - to: [{ ipBlock: { cidr: 10.20.30.0/24 } }]     # the database subnet
    ports: [{ port: 5432, protocol: TCP }]
```

### Finding: three optional integrations are blocked

The API egress list has no rule for:

| Integration | Port | Configured by | Effect with the policy enabled |
|---|---|---|---|
| ClamAV | **3310** | `config.clamav.host` | Scan worker can't connect; attachments stay "pending scan" forever |
| SMTP (submission) | **587** (or 25/465) | `config.email.smtpHost` | Customer emails never send; they retry, then fail |
| IMAP over TLS | **993** | `config.email.imapHost` | Email-to-ticket intake silently stops |

Everything is fine locally (compose has no network policies), so this would first appear in the bank's test environment as "scanning/email doesn't work on Kubernetes". The fix is to add those ports, ideally generated from the configured values and restricted with `to:` blocks.

### Other policy notes

- **Prometheus scraping:** the API only admits the ingress namespace. If you enable the ServiceMonitor, add an ingress rule from the monitoring namespace on 3000.
- **OpenShift:** the router runs in `openshift-ingress`, not `ingress-nginx`. Set `networkPolicy.ingressNamespaceLabels` to `{ network.openshift.io/policy-group: ingress }` (or the namespace name label), or the routers can't reach the pods and every request returns 503.
- **The migrate policy's selector lacks `instance`.** The Job's pod labels are only `name` and `component: migrate`, so with two releases in one namespace each `-migrate` policy matches both releases' Jobs. It's harmless today because the policies are identical, but it's sloppy. Also, as a pre-install hook, the Job's first run happens before any policy exists.

---

## 5. CORS and CSP: the portal gap

> **CORS** (Cross-Origin Resource Sharing, technical term): a browser rule. A page from origin A may call an API on origin B only if B's response says, in `Access-Control-Allow-Origin`, that A is allowed. For non-simple requests (with an `Authorization` header, for example), the browser first sends an `OPTIONS` **preflight** and only proceeds if B approves.
> In plain words: the browser asks the bank's front desk "may this visitor from another building come in?" before letting them through.

The API's CORS setup ([main.ts#L22](../../apps/api/src/main.ts#L22)):

```ts
app.enableCors({ origin: process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',') : false, credentials: true, ... });
```

`CORS_ORIGIN` unset → `origin: false` → **no cross-origin access at all**. Measured, a preflight from the portal's origin with `CORS_ORIGIN` unset:

```text
OPTIONS /v1/portal/requests
Origin: https://portal.bank.example
Access-Control-Request-Method: POST
→ HTTP/1.1 404 Not Found            (no Access-Control-Allow-Origin header)
```

The browser then blocks the real request and the console shows *"blocked by CORS policy: Response to preflight request doesn't pass access control check"*.

| Caller | Origin | API origin (Helm) | Same origin? | Needs `CORS_ORIGIN`? |
|---|---|---|---|---|
| Staff console | `https://cases.bank.example` | `https://cases.bank.example/v1` | yes | no |
| Customer portal | `https://portal.bank.example` | `https://cases.bank.example/v1` ([portal.yaml#L31](../../deploy/helm/bank-case/templates/portal.yaml#L31)) | **no** | **yes** |

**The gap:** `config.corsOrigin` defaults to `""` with the comment *"leave empty when using the single-host ingress"*, but the chart enables the portal on a separate host by default. So a default install has a portal that can sign in (that's the IdP's origin, allowed by CSP if configured) and then can't load anything from the API.

**Fix in the overlay:**

```yaml
config:
  corsOrigin: "https://portal.bank.example"
```

Better in the chart: default `CORS_ORIGIN` to `https://<portal.host>` whenever `portal.enabled`. An alternative design is to route `portal.bank.example/v1` to the API in the portal's Ingress, which makes the portal same-origin too and removes CORS entirely.

CORS and CSP are two sides of the same call:

| Rule | Enforced by | Set where | Question it answers |
|---|---|---|---|
| **CSP `connect-src`** | the browser, using the **page's** header (nginx) | `cspConnectSrc` values | "May this page call that origin?" |
| **CORS** | the browser, using the **API's** response headers | `config.corsOrigin` | "Does that origin accept calls from this page?" |

Both must say yes. A missing IdP origin in CSP breaks sign-in; a missing portal origin in CORS breaks every portal API call.

---

## 6. Client IPs, rate limits and body size

| Setting | Meaning | Why it matters behind an ingress |
|---|---|---|
| `TRUST_PROXY=true` (chart default) | Fastify reads the client IP from `X-Forwarded-For`. | Without it, every request appears to come from the ingress pod's IP, so the per-IP rate limit would throttle **everyone together**. Only enable behind a trusted proxy that sets the header; otherwise clients could spoof it. |
| `RATE_LIMIT_PER_MINUTE` (600) | Per client IP, shared through the Redis-backed store when `REDIS_URL` is set; otherwise per pod. | `/v1/health`, `/v1/metrics` and `/v1/events/stream` are exempt ([main.ts](../../apps/api/src/main.ts)). Use unique rate-limit key prefixes per environment, and keep a gateway limit as an outer control. |
| `MAX_BODY_BYTES` (1 MiB) vs `proxy-body-size` (2m) | The app's cap is the stricter one. | The proxy cap stops abuse earlier and cheaply; the app cap is the authoritative one. |

---

## 7. Security layers at a glance

| Layer | Control | Where |
|---|---|---|
| Edge | TLS, HSTS, host routing, body-size cap | Ingress, helmet |
| Browser | CSP, `X-Frame-Options`, `nosniff`, `Referrer-Policy`, CORS | nginx headers, API helmet + CORS |
| Pod network | default deny + allow rules | NetworkPolicy |
| Pod runtime | non-root, read-only root, no capabilities, seccomp, no service-account token | securityContext |
| Application | token verification, client allow-list, rate limit, body limit, validation | [API bootstrap](../api-bootstrap/README.md), [auth](../auth/README.md) |
| Data | restricted DB account, audit triggers, TLS to the database | [database in deployment](database-in-deployment.md#3-two-accounts-owner-and-app) |

The API's own response headers (measured from `/v1/health/live`): `Content-Security-Policy: default-src 'none'; ...frame-ancestors 'none'...`, `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy: same-origin`. A JSON API needs no scripts or styles, so its CSP denies everything.

Next: [CI/CD](ci-cd.md)

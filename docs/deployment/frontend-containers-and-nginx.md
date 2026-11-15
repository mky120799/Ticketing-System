# Frontend containers and nginx

[Back to Deployment index](README.md) · Previous: [Container images](container-images.md) · Next: [Local stack with Docker Compose](local-stack-compose.md)

The staff console and the customer portal are React single-page apps. After `vite build` they are just files: one `index.html`, hashed JS and CSS under `/assets/`, and nothing else. This page explains how one nginx image serves them for **any** bank: how settings are injected at start-up, which security headers are sent, how caching is chosen, and why the container needs three writable folders while everything else is read-only.

Everything on this page was verified by running the built `bank-case-web` image read-only with all capabilities dropped (outputs below are real).

---

## 1. What happens when the container starts

```mermaid
sequenceDiagram
  autonumber
  participant D as Docker or kubelet
  participant E as /docker-entrypoint.sh
  participant N as nginx
  D->>E: start container with env API_URL, OIDC_AUTHORITY, OIDC_CLIENT_ID, CSP_CONNECT_SRC
  E->>E: 10-listen-on-ipv6 - skipped, default.conf not present yet
  E->>E: 20-envsubst-on-templates - render templates into /etc/nginx/conf.d
  E->>E: 30-tune-worker-processes
  E->>E: 40-runtime-config.sh - write /tmp/app-config/config.js
  E->>N: exec nginx -g daemon off
  N-->>D: listening on 8080
```

The real start-up log:

```text
/docker-entrypoint.sh: Launching /docker-entrypoint.d/20-envsubst-on-templates.sh
20-envsubst-on-templates.sh: Running envsubst on /etc/nginx/templates/security-headers.inc.template to /etc/nginx/conf.d/security-headers.inc
20-envsubst-on-templates.sh: Running envsubst on /etc/nginx/templates/default.conf.template to /etc/nginx/conf.d/default.conf
/docker-entrypoint.sh: Launching /docker-entrypoint.d/30-tune-worker-processes.sh
/docker-entrypoint.sh: Launching /docker-entrypoint.d/40-runtime-config.sh
/docker-entrypoint.sh: Configuration complete; ready for start up
```

> **envsubst** (technical term): a small tool that replaces `${NAME}` in a text file with the value of environment variable `NAME`.
> In plain words: mail-merge for config files. The base image runs it on every file in `/etc/nginx/templates/` and writes the result to `/etc/nginx/conf.d/`, dropping the `.template` suffix.

Note the **ordering trick**: scripts in `/docker-entrypoint.d/` run in name order, so `40-runtime-config.sh` runs after the base image's own `10-`, `20-`, `30-` scripts.

---

## 2. The server block, line by line

[default.conf.template](../../apps/web/nginx/default.conf.template) (portal identical):

```nginx
server {
  listen 8080;
  server_name _;
  root /usr/share/nginx/html;
  index index.html;
  server_tokens off;

  include /etc/nginx/conf.d/security-headers.inc;

  location = /config.js { alias /tmp/app-config/config.js; include /etc/nginx/conf.d/security-headers.inc; add_header Cache-Control "no-store" always; }
  location = /healthz { access_log off; default_type text/plain; return 200 "ok\n"; }
  location /assets/ { include /etc/nginx/conf.d/security-headers.inc; add_header Cache-Control "public, max-age=31536000, immutable" always; try_files $uri =404; }
  location / { include /etc/nginx/conf.d/security-headers.inc; add_header Cache-Control "no-cache" always; try_files $uri /index.html; }
}
```

| Directive | Plain meaning | Why |
|---|---|---|
| `listen 8080` | Accept connections on 8080. | uid 101 can't bind ports below 1024. |
| `server_name _` | Catch-all; answer for any `Host` header. | The ingress decides which host reaches this pod. |
| `root /usr/share/nginx/html` | Where files are read from. | The Vite `dist` output was copied there. |
| `server_tokens off` | Send `Server: nginx` without the version number. | Don't advertise which version to attack. Verified: the header is just `Server: nginx`. |
| `include .../security-headers.inc` | Insert the generated header lines. | See §4. |
| `location = /config.js` | Exact match for the runtime config file. `alias` serves it from `/tmp/app-config/`. | It's generated at start into a writable folder; the image's html folder is read-only. |
| `Cache-Control "no-store"` on `/config.js` | Never cache it. | If a bank changes its IdP, browsers must pick up the new value on the next load. |
| `location = /healthz` | Returns `ok` without touching disk; no access log. | Kubernetes probes hit it every 10-20 s; logging each would drown real traffic. |
| `location /assets/` + `max-age=31536000, immutable` | Cache for one year; the browser shouldn't even revalidate. | Vite puts a **content hash** in each file name (`index-DRXkfuCk.js`). New code means a new name, so an old name can be cached forever safely. |
| `try_files $uri =404` under `/assets/` | Missing asset = real 404. | A missing JS file must fail loudly, not return `index.html` with a 200 (which the browser would try to run as JavaScript). |
| `location /` + `try_files $uri /index.html` | Serve the file if it exists, otherwise `index.html`. | **SPA fallback**: `/tickets/abc` isn't a file; React Router handles it in the browser. |
| `Cache-Control "no-cache"` on `/` | The browser may cache but must revalidate every time. | `index.html` names the current hashed assets; it must always be fresh after a deployment. |

Measured responses:

```text
GET /config.js         → Cache-Control: no-store; Content-Type: application/javascript
GET /                  → 200, Cache-Control: no-cache, CSP + X-Frame-Options: DENY
GET /tickets/abc       → 200 text/html          (SPA fallback works)
GET /assets/index-DRXkfuCk.js → 200, Cache-Control: public, max-age=31536000, immutable
GET /assets/nope.js    → 404                    (no fallback for assets)
GET /healthz           → ok
```

### The `add_header` inheritance trap

The comment in the template says: *"add_header in a location discards inherited ones, so every location includes the same generated header set."* This is a well-known nginx surprise:

> **add_header inheritance** (technical term): nginx inherits `add_header` directives from the outer block **only if the inner block defines none of its own**.
> In plain words: the moment a `location` adds even one header (here `Cache-Control`), it silently loses every security header from the `server` block. That's why each location `include`s the header file again.

If you add a new `location` and forget the `include`, that path will be served **without** CSP or `X-Frame-Options`. Check with `curl -I` after any change.

---

## 3. Runtime configuration: `/config.js`

**The problem:** Vite inlines `import.meta.env.VITE_*` values into the JavaScript **at build time**. If the API URL and IdP address were baked in, you would need one image per bank and per environment, which breaks *build once, deploy many*.

**The solution:** a tiny script generated at container start, loaded by `index.html` *before* the app:

```html
<script src="/config.js"></script><script type="module" src="/src/main.tsx"></script>
```

[40-runtime-config.sh](../../apps/web/nginx/40-runtime-config.sh):

```sh
#!/bin/sh
set -eu
mkdir -p /tmp/app-config
esc() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }
cat > /tmp/app-config/config.js <<CONFIG
window.__APP_CONFIG__ = { apiUrl: "$(esc "${API_URL:-/v1}")", oidcAuthority: "$(esc "${OIDC_AUTHORITY:-}")", oidcClientId: "$(esc "${OIDC_CLIENT_ID:-}")" };
CONFIG
```

| Part | Plain meaning |
|---|---|
| `set -eu` | Stop on any error (`-e`) or on using an unset variable (`-u`). |
| `mkdir -p /tmp/app-config` | Create the folder in the writable `/tmp`. |
| `esc()` | Escape backslashes and double quotes so a value can't break out of its JavaScript string. |
| `${API_URL:-/v1}` | Use `API_URL`, or `/v1` if it's unset or empty. |
| `cat > ... <<CONFIG` | A **heredoc**: write the lines up to `CONFIG` into the file, with `$(...)` expanded. |

The app reads it with build-time values as a fallback for `npm run dev` ([apps/web/src/config.ts#L8-L13](../../apps/web/src/config.ts#L8-L13)):

```ts
const runtime = window.__APP_CONFIG__ ?? {};
export const config = {
  apiUrl: runtime.apiUrl || import.meta.env.VITE_API_URL || '/v1',
  ...
};
```

Measured output with the Helm-style settings:

```text
window.__APP_CONFIG__ = { apiUrl: "/v1", oidcAuthority: "https://idp.bank.example/realms/staff", oidcClientId: "bank-case-web" };
```

And the escaping holds against an attempted injection (`OIDC_CLIENT_ID='x"};alert(1);//'`):

```text
window.__APP_CONFIG__ = { ..., oidcClientId: "x\"};alert(1);//" };
```

The quote is escaped, so the value stays a string. (Environment variables come from the deployment, which is already trusted; this is defence in depth against a bad copy-paste.)

> **Why `/config.js` is allowed by the CSP:** `script-src 'self'` permits scripts from the same origin, and `/config.js` is same-origin. An inline `<script>window.__APP_CONFIG__=...</script>` would have needed `'unsafe-inline'`, which would weaken XSS protection. Serving it as a file keeps the CSP strict.

---

## 4. Security headers

[security-headers.inc.template](../../apps/web/nginx/security-headers.inc.template):

| Header | Value | Plain meaning | Attack it blocks |
|---|---|---|---|
| `X-Content-Type-Options` | `nosniff` | Trust the declared content type; don't guess. | A file uploaded as text being run as script. |
| `X-Frame-Options` | `DENY` | This page may not be shown inside a frame. | **Clickjacking**: a malicious site overlays invisible buttons on top of your console. |
| `Referrer-Policy` | `no-referrer` | Don't tell other sites which URL the user came from. | Ticket IDs in URLs leaking to third parties. |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=()` | The page may never use these devices. | A script injection turning on the camera. |
| `Content-Security-Policy` | see below | An allow-list of where scripts, styles, images and connections may come from. | **XSS**: injected scripts can't load or send data to an attacker's server. |

The CSP, directive by directive:

| Directive | Value | Meaning |
|---|---|---|
| `default-src` | `'self'` | Anything not listed below: same origin only. |
| `script-src` | `'self'` | Only our own script files. No inline scripts, no `eval`. |
| `style-src` | `'self' 'unsafe-inline'` | Our CSS plus inline styles (Mantine sets inline `style` attributes; a known, low-risk trade-off). |
| `img-src` | `'self' data:` | Our images plus inline `data:` icons. |
| `connect-src` | `${CSP_CONNECT_SRC}` | **Per deployment**: where `fetch`, XHR and SSE may connect. |
| `frame-ancestors` | `'none'` | The modern equivalent of `X-Frame-Options: DENY`. |
| `base-uri`, `form-action` | `'self'` | Block `<base>` hijacking and forms posting elsewhere. |

### Choosing `CSP_CONNECT_SRC` per environment

| Environment | Value | Why each origin |
|---|---|---|
| Local compose | `'self' http://localhost:3000 http://localhost:8080 http://localhost:8333` | API (cross-origin locally), Keycloak (OIDC discovery and token calls), object storage (presigned uploads). [docker-compose.yml#L171](../../docker-compose.yml#L171) |
| Helm, console | `web.cspConnectSrc`, default `'self'` | API is same-origin through the ingress. **You must add the IdP origin**, because the OIDC library fetches the discovery document and exchanges the code at the token endpoint with `fetch`. Add the object-store origin too if staff upload attachments directly to it. |
| Helm, portal | `portal.cspConnectSrc` + `https://<ingress.host>` (added by the template) | The portal calls the API on the staff host ([portal.yaml#L34](../../deploy/helm/bank-case/templates/portal.yaml#L34)). Add the customer IdP origin and the object-store origin (customers upload documents with presigned URLs). |

**Symptom of a missing origin:** sign-in fails or uploads fail, and the browser console shows `Refused to connect to 'https://idp...' because it violates the following Content Security Policy directive: "connect-src 'self'"`. The fix is configuration, not code.

---

## 5. Read-only root filesystem: the three writable folders

Both compose ([docker-compose.yml#L161-L166](../../docker-compose.yml#L161-L166)) and Helm ([web.yaml#L37-L44](../../deploy/helm/bank-case/templates/web.yaml#L37-L44)) run nginx with a read-only root and give it exactly three writable scratch folders:

| Folder | Who writes there | What breaks without it |
|---|---|---|
| `/etc/nginx/conf.d` | `20-envsubst-on-templates.sh` (rendered config) | **Container exits at start** (measured, below) |
| `/tmp` | `40-runtime-config.sh` (`config.js`) and nginx's PID file (the unprivileged image keeps it in `/tmp`) | Start-up fails |
| `/var/cache/nginx` | nginx temp files for request bodies and proxying | nginx fails to start or to serve larger requests |

Measured, running read-only **without** the `conf.d` folder:

```text
10-listen-on-ipv6-by-default.sh: info: can not modify /etc/nginx/conf.d/default.conf (read-only file system?)
/docker-entrypoint.d/20-envsubst-on-templates.sh: line 53: can't create /etc/nginx/conf.d/security-headers.inc: Read-only file system
→ running=false exit=1
```

In compose the tmpfs mounts say `uid=101,gid=101` so the nginx user owns them. In Kubernetes the same is achieved by `fsGroup: 101` in the pod security context, which makes `emptyDir` volumes group-writable for that group.

---

## 6. Interview angle

**"How do you deploy one frontend image to many environments?"**

> "Vite bakes `VITE_*` variables in at build time, which would force one image per environment. Instead the nginx image generates `/config.js` at container start from environment variables, with the values escaped, and `index.html` loads it before the app; the app falls back to the build-time values only in development. The CSP's `connect-src` is templated the same way with nginx's envsubst. The container runs read-only as uid 101; only `conf.d`, `/tmp` and the nginx cache are writable scratch volumes. Hashed assets are cached for a year as immutable, `index.html` is `no-cache` and `config.js` is `no-store`, so a deployment is visible on the next page load."

Next: [Local stack with Docker Compose](local-stack-compose.md)

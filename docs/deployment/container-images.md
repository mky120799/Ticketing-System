# Container images: the three Dockerfiles, line by line

[Back to Deployment index](README.md) · Previous: [Topology](topology.md) · Next: [Frontend containers and nginx](frontend-containers-and-nginx.md)

> **Container image** (technical term): a read-only, layered bundle of an operating-system userland, a runtime and your built program, addressed by a content hash (digest).
> In plain words: a sealed meal kit. Whoever opens it, on whatever machine, gets exactly the same meal.

This page explains every line of the three Dockerfiles, why each choice was made, and what each costs. The numbers were measured by building the images on this machine (Docker 29.5, Apple silicon).

---

## 1. The build context and `.dockerignore`

All three Dockerfiles are built **from the repository root**, not from their app folder:

```bash
docker build -f apps/api/Dockerfile -t bank-case-api .
#            ^^^^^^^^^^^^^^^^^^^^^^                 ^ build context = repo root
```

| Part | Plain meaning |
|---|---|
| `docker build` | Read a Dockerfile and produce an image. |
| `-f apps/api/Dockerfile` | Which Dockerfile to use (it isn't at the root, so you must say). |
| `-t bank-case-api` | The **tag**: the name you'll refer to the image by. Without `:something` Docker adds `:latest`. |
| `.` | The **build context**: the folder whose files are sent to the builder. `COPY` can only see files inside it. |

**Why the root?** This is an **npm workspaces** monorepo: there is one `package-lock.json` at the root that pins every package for all three apps. The Dockerfile needs that root lock file, so the context must include the root.

The cost: the root contains `node_modules`, `.git`, docs and more. [.dockerignore](../../.dockerignore) keeps them out:

```text
**/node_modules     # never ship your laptop's (macOS-built) packages into a Linux image; install fresh inside
**/dist             # build output is rebuilt inside the image
**/coverage
**/.env             # secrets must never enter an image layer (layers are permanent and easy to extract)
**/*.log
.git                # large, and may contain secrets from history
docs
infra
deploy
.github
**/test             # tests don't run in the image
```

> **Why `.env` matters most:** anything copied into a layer stays in the image forever, even if a later step deletes it. Anyone who can pull the image can run `docker save` and read every layer. Excluding `.env` at the context level means it can never be copied by accident.

---

## 2. The API image: three stages

[apps/api/Dockerfile](../../apps/api/Dockerfile):

```mermaid
flowchart LR
  subgraph S1["Stage 1: build"]
    A1["npm ci with dev dependencies"] --> A2["tsc compile to dist"]
  end
  subgraph S2["Stage 2: deps"]
    B1["npm ci --omit=dev<br/>production packages only"]
  end
  subgraph S3["Stage 3: runtime, the shipped image"]
    C1["node_modules from deps"]
    C2["dist from build"]
    C3["migrations and migrate.mjs"]
  end
  A2 -->|COPY --from=build| C2
  B1 -->|COPY --from=deps| C1
```

> **Multi-stage build** (technical term): several `FROM` instructions in one file; only the last stage becomes the image.
> In plain words: you cook in a big messy kitchen, then carry only the finished dish to the table. TypeScript, the compiler, ESLint and Jest stay in the kitchen.

### 2.1 Pinned base image

```dockerfile
FROM node:22-alpine@sha256:0a7108bf6c7b...e402 AS build
```

| Part | Plain meaning | Why this choice | What goes wrong otherwise |
|---|---|---|---|
| `node:22` | Node.js major version 22 (an LTS line). | Matches CI (`node-version: 22`). | A different major version in CI and production = "works on my machine". |
| `-alpine` | Built on Alpine Linux (tiny, musl libc). | Smaller download and fewer OS packages to patch. | Native modules compiled for glibc won't load on musl; this project has none. |
| `@sha256:...` | The **digest**: the exact bytes. | Tags are mutable: `node:22-alpine` points at a new build every few weeks. The digest makes builds **reproducible** and stops a compromised or broken upstream tag reaching you silently. | Two builds a week apart produce different images from the same commit. |
| `AS build` | Names the stage so later stages can `COPY --from=build`. | | |

Dependabot opens a pull request when a newer digest exists, and CI rebuilds and scans it ([CI/CD](ci-cd.md#4-dependabot-keeping-pins-fresh)). You get both reproducibility **and** freshness.

### 2.2 Stage 1: build

[Dockerfile#L2-L8](../../apps/api/Dockerfile#L2-L8):

```dockerfile
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
RUN npm ci --workspace=@bank-case/api --include-workspace-root
COPY apps/api apps/api
RUN npm run build --workspace=@bank-case/api
```

| Line | What it does | Why it's in this position |
|---|---|---|
| `WORKDIR /repo` | Creates `/repo` and makes it the current folder for following lines. | Mirrors the monorepo layout so workspace paths resolve. |
| `COPY package.json package-lock.json ./` | Only the dependency manifests. | **Layer caching**: the next `RUN npm ci` is cached as long as these files don't change. |
| `COPY apps/api/package.json apps/api/` | The API's own manifest. | npm needs it to know which workspace to install. |
| `RUN npm ci --workspace=@bank-case/api --include-workspace-root` | Clean install of **exactly** the versions in the lock file, only for the API workspace plus root. | `npm ci` (not `npm install`) never modifies the lock file and fails if it's out of sync: reproducible. The workspace flag skips React, Vite and friends. |
| `COPY apps/api apps/api` | Now the source code. | After the install, so editing a `.ts` file invalidates only this and later layers. |
| `RUN npm run build ...` | `tsc -p tsconfig.build.json` → `apps/api/dist`. | |

> **Cache ordering** (technical term): Docker reuses a layer only if the instruction and all its inputs are unchanged, and the first miss invalidates everything after it.
> In plain words: put things that change rarely (dependencies) first and things that change often (your code) last. Measured: with a warm cache, rebuilding all three images after no change took 12 s, 21 s and 1 s.

### 2.3 Stage 2: production dependencies

[Dockerfile#L10-L14](../../apps/api/Dockerfile#L10-L14):

```dockerfile
FROM node:22-alpine@sha256:... AS deps
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
RUN npm ci --omit=dev --workspace=@bank-case/api --include-workspace-root && npm cache clean --force
```

A **separate stage** installs only `dependencies` (not `devDependencies`): no TypeScript, Jest, ESLint or Nest CLI. `npm cache clean --force` in the **same `RUN`** removes npm's download cache before the layer is saved; in a separate `RUN` it would be too late, because the earlier layer would still contain the cache.

Why not just prune stage 1's `node_modules`? Because a fresh `--omit=dev` install is simpler to reason about and runs in parallel with stage 1 (BuildKit builds independent stages concurrently).

### 2.4 Stage 3: the runtime image

[Dockerfile#L16-L29](../../apps/api/Dockerfile#L16-L29):

```dockerfile
FROM node:22-alpine@sha256:...
ENV NODE_ENV=production
WORKDIR /repo/apps/api
COPY --from=deps /repo/node_modules /repo/node_modules
COPY --from=deps /repo/apps/api/node_modules ./node_modules
COPY --from=build /repo/apps/api/dist ./dist
COPY apps/api/package.json ./
COPY apps/api/migrations ./migrations
COPY apps/api/scripts/migrate.mjs ./scripts/migrate.mjs
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
```

| Line | Plain meaning | Why |
|---|---|---|
| `ENV NODE_ENV=production` | Sets an environment variable baked into the image. | Libraries switch to production behaviour, and the API's [production safety guard](configuration-and-secrets.md#2-the-production-safety-guard) **activates**. A container from this image is "production" unless someone sets `ALLOW_DEV_SETTINGS=true`. |
| `WORKDIR /repo/apps/api` | Run from the API folder. | Node resolves `require('x')` by walking up folders: `apps/api/node_modules` first, then `/repo/node_modules`. Keeping the monorepo shape keeps that working. |
| two `COPY --from=deps` | Root packages, plus the workspace's own `node_modules`. | npm **hoists** most packages to the root, but when two versions of one package are needed (the comment names the AWS SDK), it keeps the extra one in the workspace folder. Missing the second line = `Cannot find module` at runtime. |
| `COPY --from=build .../dist` | Only compiled JavaScript. | No TypeScript source in production. |
| `COPY apps/api/migrations` + `migrate.mjs` | The SQL migrations and the runner. | **One image, two jobs**: the same image runs the API and the migration job. The schema version and the code version therefore can't drift apart ([database in deployment](database-in-deployment.md#2-the-migration-runner)). |
| `USER node` | Every later process runs as user `node` (uid 1000), which the base image already contains. | A compromise of the process isn't root inside the container. The Helm chart sets `runAsUser: 1000` to match. |
| `EXPOSE 3000` | Documentation: "this listens on 3000". It does **not** publish the port. | Tools read it; you still need `-p` or a Service. |
| `CMD ["node", "dist/main.js"]` | The command the container runs. **Exec form** (JSON array). | Exec form runs `node` directly, not via `/bin/sh -c`, so signals go to `node`. Even so, see the PID 1 caveat in §5. |

What's **not** in the image: no `.env`, no source, no dev tools, no `git`, no secrets. The comment *"no shell needed at runtime"* means the app never shells out; the Alpine base does still include BusyBox `sh`, which is useful for `kubectl exec` debugging.

---

## 3. The web and portal images: Node builds, nginx serves

[apps/web/Dockerfile](../../apps/web/Dockerfile) (the portal's is identical with `portal` in the paths):

```dockerfile
FROM node:22-alpine@sha256:... AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
RUN npm ci --workspace=@bank-case/web --include-workspace-root
COPY apps/web apps/web
RUN npm run build --workspace=@bank-case/web

FROM nginxinc/nginx-unprivileged:1.27-alpine@sha256:...
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
COPY apps/web/nginx/default.conf.template apps/web/nginx/security-headers.inc.template /etc/nginx/templates/
COPY apps/web/nginx/40-runtime-config.sh /docker-entrypoint.d/40-runtime-config.sh
ENV CSP_CONNECT_SRC="'self'"
EXPOSE 8080
```

| Choice | Plain meaning | Why |
|---|---|---|
| Two stages, different bases | Build with Node, serve with nginx. | A React app compiles to plain HTML, JS and CSS. Serving static files needs no Node at runtime: smaller image, fewer vulnerabilities. Measured: **21 MB** compressed vs the API's 73 MB. |
| `nginx-unprivileged` | The official nginx image variant that runs as uid 101 and listens on **8080**. | The normal nginx image starts as root to bind port 80. This one never needs root, which is required by OpenShift and by `runAsNonRoot`. |
| Files into `/etc/nginx/templates/` | The base image's entrypoint runs `envsubst` on every `*.template` there at start-up and writes the result to `/etc/nginx/conf.d/`. | This is how one image gets a different CSP per bank. |
| Script into `/docker-entrypoint.d/` | The entrypoint runs scripts in that folder, in name order, before starting nginx. | `40-runtime-config.sh` writes `/config.js`. The file is committed with mode `100755` (executable); without that the entrypoint would skip it. |
| `ENV CSP_CONNECT_SRC="'self'"` | A safe default for the template variable. | If a deployment forgets to set it, the CSP falls back to the strictest useful value (same origin only) instead of the template having nothing to substitute. |

There is no `CMD`: the base image's `nginx -g 'daemon off;'` is inherited (verified with `docker image inspect`). How the nginx side works at runtime is the whole of the [next page](frontend-containers-and-nginx.md).

---

## 4. What the layers cost (measured)

```text
$ docker history --format '{{.Size}}\t{{.CreatedBy}}' bank-case-api:lab
0B      CMD ["node" "dist/main.js"]
0B      EXPOSE [3000/tcp]
0B      USER node
24.6kB  COPY apps/api/scripts/migrate.mjs ./scripts/…
152kB   COPY apps/api/migrations ./migrations
20.5kB  COPY apps/api/package.json ./
1.43MB  COPY /repo/apps/api/dist ./dist
16.4MB  COPY /repo/apps/api/node_modules ./node_modules
121MB   COPY /repo/node_modules /repo/node_modules
...     (node:22-alpine base layers)
```

| Image | Layers | Compressed (`docker save \| gzip`) | Unpacked on disk | Runs as | Entrypoint / command |
|---|---|---|---|---|---|
| `bank-case-api` | 11 | **73.1 MB** | 389 MB | `node` (1000) | `docker-entrypoint.sh` → `node dist/main.js` |
| `bank-case-web` | 12 | **21.1 MB** | 77.9 MB | 101 | `/docker-entrypoint.sh` → `nginx -g daemon off;` |
| `bank-case-portal` | 12 | **20.9 MB** | 76.7 MB | 101 | same |

How to read this:

- **Your code is tiny**: the compiled API is 1.43 MB, the console 1.47 MB. Everything else is the runtime and packages. To make the API image smaller you'd trim **dependencies** (for example the full AWS SDK), not code.
- **Compressed size** is what a registry stores and a node downloads on first pull. **Unpacked size** is what sits on the node's disk.
- **Layer reuse:** on a node that already has the previous version, only changed layers download. A code-only change ships roughly the 1.4 MB `dist` layer plus small metadata, because the 121 MB `node_modules` layer is unchanged.

---

## 5. The PID 1 caveat (a finding)

The Node base image's entrypoint `docker-entrypoint.sh` ends with `exec "$@"`, so `node` **replaces** the shell and becomes **PID 1**. Linux gives PID 1 special treatment: a signal whose action is the default ("terminate") is **ignored**; only a signal the program actually handles has any effect. The API never installs its own `SIGTERM` handler (Nest's `app.enableShutdownHooks()` isn't called in [main.ts](../../apps/api/src/main.ts#L13-L25)).

Measured:

```text
$ docker exec lab-api grep SigCgt /proc/1/status
SigCgt: 0000000000004602                  # bit 0x4000 = SIGTERM is caught... by Node itself
$ docker kill -s TERM lab-api             # what Kubernetes does first on pod deletion
...10 s after SIGTERM: running=true       # (an earlier run: still running after 16.6 s)
$ docker exec lab-api grep SigCgt /proc/1/status
SigCgt: 0000000000000602                  # the handler is gone, the process is still alive
```

The subtle part: Node registers an **internal** SIGTERM handler at start-up whose only job is to restore terminal settings and then re-raise the signal with the default action. In a normal process that re-raise terminates it; as PID 1 the kernel ignores it. A bare `node -e "setInterval(()=>{},1000)"` as PID 1 behaves identically, so this is about Node as PID 1, not about this app's code.

With `docker run --init` (a tiny init process, `tini`, becomes PID 1 and forwards signals) the same container exited in **0.3 s** with code **143** (128 + 15 = killed by SIGTERM). Faster, but still not *graceful*: in-flight requests are cut.

The consequences on Kubernetes and the proper fix are in [Kubernetes runtime → graceful shutdown](kubernetes-runtime.md#5-graceful-shutdown-the-finding).

---

## 6. Image hardening checklist (and where each is done)

| Practice | Status here | Where |
|---|---|---|
| Multi-stage, no build tools in runtime | ✅ | all three Dockerfiles |
| Base images pinned by digest | ✅ | `FROM ...@sha256:` |
| Automated base-image updates | ✅ | [dependabot.yml#L9-L17](../../.github/dependabot.yml#L9-L17) |
| Non-root user | ✅ | `USER node`; nginx-unprivileged |
| No secrets in layers | ✅ | `.dockerignore`, all secrets via env at runtime |
| Vulnerability scan in CI (HIGH/CRITICAL fail the build) | ✅ for api and web, **❌ portal not scanned** | [security.yml#L25-L35](../../.github/workflows/security.yml#L25-L35) |
| SBOM (software bill of materials) | ✅ for api and web | same job |
| Read-only root filesystem compatible | ✅ | verified in [labs](hands-on-labs.md) |
| Image signing (cosign) and provenance | ❌ not done | [CI/CD → gaps](ci-cd.md#5-what-is-missing-and-how-to-add-it) |
| Tags tied to the commit | ❌ images aren't pushed by CI at all | [CI/CD](ci-cd.md#6-a-release-pipeline-for-this-project) |
| `HEALTHCHECK` instruction | Not used, deliberately: Kubernetes ignores it and uses probes; compose doesn't need it for these services | — |

Next: [Frontend containers and nginx](frontend-containers-and-nginx.md)

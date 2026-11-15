# CI/CD: what runs on every push, and what a release pipeline adds

[Back to Deployment index](README.md) · Previous: [Network and edge](network-and-edge.md) · Next: [Production install runbook](production-runbook.md)

> **CI** (continuous integration, technical term): every push is automatically built and tested, so a broken change is caught within minutes.
> **CD** (continuous delivery/deployment): a passing build is automatically packaged into a releasable artifact (delivery) and possibly rolled out (deployment).
> In plain words: CI is the quality inspector at the end of the production line; CD is the truck that takes approved boxes to the shops.

This repository has **CI and security scanning**, and it builds images to prove they build. It **doesn't publish images or deploy**: that's the bank's pipeline. This page explains what exists line by line, then sketches the missing release pipeline.

---

## 1. The `verify` job: build, lint, test, migrate

[.github/workflows/ci.yml#L5-L40](../../.github/workflows/ci.yml#L5-L40), triggered on every pull request and push:

```yaml
verify:
  runs-on: ubuntu-latest
  services:
    postgres: { image: postgres:16-alpine, env: {...}, ports: ["5433:5432"], options: --health-cmd "pg_isready ..." }
    redis:    { image: redis:7-alpine, ports: ["6379:6379"], options: --health-cmd "redis-cli ping" }
  steps:
    - uses: actions/checkout@v4
    - uses: actions/setup-node@v4
      with: { node-version: 22, cache: npm }
    - run: npm ci
    - run: npm run build --workspace=@bank-case/api
    - run: npm run build --workspace=@bank-case/web
    - run: npm run lint
    - run: npm test
    - run: npm run test:e2e --workspace=@bank-case/api
    - run: npm run migration:run --workspace=@bank-case/api
    - run: npm run test:integration --workspace=@bank-case/api
```

| Piece | Plain meaning | Why |
|---|---|---|
| `on: [pull_request, push]` | Run for every PR and every push to any branch. | Feedback before merge. |
| `permissions: { contents: read }` | The workflow's token can only read the repo. | **Least privilege** for CI: a compromised step can't push code or create releases. |
| `services:` | Containers GitHub starts next to the job, here Postgres 16 and Redis 7, with health checks. | Integration tests hit a **real** database: the same image as compose and production. |
| `ports: ["5433:5432"]` | Same host port as compose. | The tests' default `DATABASE_URL` works unchanged. |
| `setup-node` with `cache: npm` | Node 22 plus a cached npm download folder keyed on `package-lock.json`. | Faster `npm ci`. |
| `npm ci` | Exact, clean install from the lock file. | Reproducible. |
| build api + web | Compile both. | Type errors fail the build. (**The portal isn't built here.**) |
| `lint`, `test`, `test:e2e` | ESLint, unit tests, HTTP-level tests. | |
| `migration:run` | Apply all migrations to the empty CI database. | Proves migrations run **from zero**, in order, on PostgreSQL 16, on every change. |
| `test:integration` | Tests against the migrated database. | Locks, constraints and transactions can only be tested on the real thing. |

## 2. The `packaging` job

[ci.yml#L42-L54](../../.github/workflows/ci.yml#L42-L54):

```yaml
packaging:
  steps:
    - uses: actions/checkout@v4
    - uses: azure/setup-helm@v4
    - name: Lint and render the Helm chart
      run: |
        helm lint deploy/helm/bank-case --set oidc.issuer=https://idp.example/realms/x --set oidc.jwksUri=https://idp.example/certs
        helm template ci deploy/helm/bank-case --set oidc.issuer=... --set oidc.jwksUri=... > /dev/null
    - name: Build container images
      run: |
        docker build -f apps/api/Dockerfile -t bank-case-api:ci .
        docker build -f apps/web/Dockerfile -t bank-case-web:ci .
```

| Step | What it proves | What it doesn't |
|---|---|---|
| `helm lint` | Chart structure and templates are valid. | That the manifests are accepted by a real API server, or that they work. |
| `helm template ... > /dev/null` | The templates **render** with the two `required` values set; a template error fails the job. | The output isn't validated against Kubernetes schemas (a tool like `kubeconform` would). |
| `docker build` api, web | The Dockerfiles build. | Nothing is pushed; the **portal** isn't built. |

The `--set` values are the minimum to get past `required`. Notice they don't include `config.auth.allowedClients`, so these rendered manifests would [crash-loop](configuration-and-secrets.md#finding-the-charts-defaults-crash-loop) if applied. Rendering can't catch runtime guards.

## 3. The `Security` workflow

[.github/workflows/security.yml](../../.github/workflows/security.yml) runs on PRs, pushes to `main`, and **weekly** (`cron: "0 3 * * 1"`, Monday 03:00 UTC), so a vulnerability disclosed today fails the build next Monday even if nobody touched the code.

| Job | Tool | Fails on | Plain meaning |
|---|---|---|---|
| `dependencies` | `npm audit --omit=dev --audit-level=high` | high/critical advisories in **production** dependencies | Known-vulnerable packages that would ship. Dev-only tools are excluded to cut noise. |
| `sast` | **CodeQL** (`security-extended` queries) | findings uploaded to GitHub code scanning | **Static analysis**: reads the source for injection, path traversal, unsafe regex and similar. |
| `images` | **Trivy** + **SBOM** (Anchore/Syft) | HIGH/CRITICAL OS or package CVEs with a fix available (`ignore-unfixed: true`) | Scans the built image, including Alpine packages, not just npm. The SBOM is a parts list of everything in the image (SPDX JSON), kept as a build artifact. |
| `secrets` | **gitleaks** over full history (`fetch-depth: 0`) | anything that looks like a credential | Stops a key committed three months ago from going unnoticed. |

`ignore-unfixed: true` is a deliberate trade-off: a CVE with no released fix can't be acted on by bumping a version, so failing the build would only block everyone. It's still visible in the report.

**Gap:** the image matrix is `[api, web]`, so **the portal image is never scanned**, though it's a public-facing image. Add `portal` to the matrix (and to the `packaging` build).

## 4. Dependabot: keeping pins fresh

[.github/dependabot.yml](../../.github/dependabot.yml) opens weekly pull requests for:

| Ecosystem | Directory | Updates |
|---|---|---|
| `npm` | `/` | packages in the root lock file (all workspaces), up to 10 open PRs |
| `docker` | `/apps/api`, `/apps/web`, `/apps/portal` | the **digest-pinned** `FROM` lines |
| `github-actions` | `/` | `actions/checkout@v4` and friends |

This is what makes **digest pinning** practical: you get reproducible builds (the digest never changes under you) *and* timely patches (a bot proposes the new digest, and CI plus the security scans run on that PR before anyone merges).

---

## 5. What is missing, and how to add it

| Missing | Why it matters | Typical tool |
|---|---|---|
| **Publish images** to a registry | Nothing deployable comes out of CI today. | `docker/build-push-action` to GHCR/ECR/the bank's registry |
| **Immutable, traceable tags** | Know exactly which commit runs in production. | Tag with the git SHA and the release version; deploy by digest |
| **Multi-architecture images** | Laptops are often ARM (Apple silicon); many clusters are x86-64. | `docker buildx` with `--platform linux/amd64,linux/arm64` |
| **Image signing + provenance** | The cluster can verify an image came from *this* pipeline. | Sigstore `cosign`, SLSA provenance, admission policy (Kyverno / Gatekeeper / OpenShift image policies) |
| **Manifest schema validation** | Catch an invalid field before the cluster does. | `kubeconform` on `helm template` output |
| **Install test on a throwaway cluster** | Nobody has installed the chart on a live cluster yet. | `kind` + `helm install --wait` in CI |
| **Portal build and scan** | Untested, unscanned image. | Add to both matrices |
| **Deployment automation** | Repeatable, audited releases per environment. | GitOps (Argo CD / Flux) or a gated pipeline |

## 6. A release pipeline for this project

```mermaid
flowchart LR
  A["Merge to main"] --> B["CI: build, lint, test,<br/>migrate, integration"]
  B --> C["Build images once<br/>tag = git SHA"]
  C --> D["Scan: Trivy, SBOM"]
  D --> E["Sign with cosign<br/>push to registry"]
  E --> F["kind cluster:<br/>helm install --wait, smoke test"]
  F --> G["Deploy to test env<br/>by digest"]
  G --> H{"Change approval"}
  H --> I["Promote same digest<br/>to production"]
```

The rule that matters most: **build once, promote the same digest**. The image tested in the test environment must be byte-for-byte the image that reaches production. Rebuilding for production would make every test result meaningless.

A sketch of the publish step (GitHub Actions):

```yaml
publish:
  needs: [verify, packaging]
  if: github.ref == 'refs/heads/main'
  permissions: { contents: read, packages: write, id-token: write }   # id-token: keyless cosign signing
  strategy: { matrix: { app: [api, web, portal] } }
  steps:
    - uses: actions/checkout@v4
    - uses: docker/setup-buildx-action@v3
    - uses: docker/login-action@v3
      with: { registry: ghcr.io, username: "${{ github.actor }}", password: "${{ secrets.GITHUB_TOKEN }}" }
    - id: build
      uses: docker/build-push-action@v6
      with:
        context: .
        file: apps/${{ matrix.app }}/Dockerfile
        platforms: linux/amd64,linux/arm64
        push: true
        tags: ghcr.io/${{ github.repository_owner }}/bank-case-${{ matrix.app }}:${{ github.sha }}
    - uses: sigstore/cosign-installer@v3
    - run: cosign sign --yes ghcr.io/${{ github.repository_owner }}/bank-case-${{ matrix.app }}@${{ steps.build.outputs.digest }}
```

| Line | Plain meaning |
|---|---|
| `needs: [verify, packaging]` | Only publish if tests and packaging passed. |
| `if: github.ref == 'refs/heads/main'` | Only from `main`, never from PR branches. |
| `packages: write` | Permission to push to GitHub's registry; granted only to this job. |
| `id-token: write` | Lets cosign get a short-lived identity from GitHub (keyless signing, no stored private key). |
| `setup-buildx-action` | Enables BuildKit features such as multi-platform builds. |
| `platforms: linux/amd64,linux/arm64` | One tag that works on both CPU types. |
| `tags: ...:${{ github.sha }}` | Immutable, traceable tag. |
| `cosign sign ...@digest` | Sign the **digest**, not the tag (tags can move). |

This workflow is a **proposal** and isn't in the repository. Adapting it to the bank's registry, approval gates and change process is part of onboarding ([production readiness](../operations/production-readiness.md)).

Next: [Production install runbook](production-runbook.md)

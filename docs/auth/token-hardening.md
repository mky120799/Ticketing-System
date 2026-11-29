# Token hardening

A verified JWT proves "the IdP issued this to someone, for this API, and it has not expired". Banks need more:

- Was it issued to **our** app?
- Has it been **revoked** since?
- Have the person's **roles changed** since they logged in?
- Did they log in **recently or strongly enough** for this sensitive action?
- Is the server even **configured safely**?

All of this lives in [apps/api/src/auth/token-checks.ts](../../apps/api/src/auth/token-checks.ts) and [apps/api/src/production-safety.ts](../../apps/api/src/production-safety.ts).

[Back to Auth index](README.md) · Terms used here: [concepts](concepts.md)

---

## Summary table

| Control | Env var(s) | Default | Fails | Code |
|---|---|---|---|---|
| Allowed clients | `AUTH_ALLOWED_CLIENTS` | off (required in production) | 401 | [L9-L14](../../apps/api/src/auth/token-checks.ts#L9-L14) |
| Revocation (introspection) | `AUTH_INTROSPECTION_URL`, `_CLIENT_ID`, `_CLIENT_SECRET`, `_CACHE_SECONDS` (30), `_FAIL_OPEN` | off | closed (401) | [token-checks.ts](../../apps/api/src/auth/token-checks.ts) |
| Central entitlements | `ENTITLEMENT_URL`, `ENTITLEMENT_TOKEN`, `ENTITLEMENT_CACHE_SECONDS` (60), `ENTITLEMENT_FAIL_OPEN` | off | closed (401) | [token-checks.ts](../../apps/api/src/auth/token-checks.ts) |
| Step-up | `STEP_UP_MAX_AGE_SECONDS`, `STEP_UP_ACR_VALUES` | off (local stack: 3600 s) | 403 `step_up_required` | [L81-L88](../../apps/api/src/auth/token-checks.ts#L81-L88) |
| Production safety | `NODE_ENV=production`, `ALLOW_DEV_SETTINGS` | on in production | process refuses to start | [production-safety.ts#L6-L20](../../apps/api/src/production-safety.ts#L6-L20) |

---

## 1. Allowed clients (`azp` / `client_id`)

```ts
export function assertAllowedClient(payload: JWTPayload): void {
  const allowed = list(process.env.AUTH_ALLOWED_CLIENTS);
  if (!allowed.length) return;
  const client = typeof payload.azp === 'string' ? payload.azp : typeof payload.client_id === 'string' ? payload.client_id : '';
  if (!allowed.includes(client)) throw new UnauthorizedException('Token was issued to an unrecognised application');
}
```

- **Technical:** `azp` (authorized party) names the OAuth client that requested the token. Some IdPs use `client_id` instead.
- **Plain:** One bank IdP serves many apps. Without this check, a token that a *different* internal app obtained, which might even have the same audience, could be replayed against us. This is called a **confused-deputy** or **token substitution** risk.
- **Production:** `assertProductionSafety` refuses to start if this list is empty ([production-safety.ts#L17](../../apps/api/src/production-safety.ts#L17)).
- **Test:** [auth-hardening.spec.ts#L34](../../apps/api/test/auth-hardening.spec.ts#L34).

---

## 2. Revocation through introspection

**Problem:** a JWT is self-contained. If the user is disabled at 10:00 and their token expires at 10:15, the API would accept it for 15 more minutes.

**Solution:** ask the IdP ([token-checks.ts](../../apps/api/src/auth/token-checks.ts)) and cache the result locally plus in Redis when `REDIS_URL` is configured. The local cache keeps development and Redis outages cheap; Redis makes the result shared across API replicas.

```ts
const key = createHash('sha256').update(token).digest('hex');      // never cache the raw token
const cacheSeconds = Number(process.env.AUTH_INTROSPECTION_CACHE_SECONDS ?? 30);
const cached = introspectionCache.get<boolean>(key);
if (cached !== undefined) { if (!cached) throw new UnauthorizedException('Token has been revoked'); return; }
const response = await fetch(url, { method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${credentials}` },
  body: new URLSearchParams({ token }), signal: AbortSignal.timeout(3000) });
const active = ((await response.json()) as { active?: boolean }).active === true;
introspectionCache.set(key, active, cacheSeconds);                  // TtlCache rejects malformed TTLs
```

| Design choice | Plain reason |
|---|---|
| Cache key = **SHA-256 of the token** | The raw token is a bearer credential. Keeping it as a map key would turn a heap dump into stolen sessions. |
| Cache for **30 s** | Calling the IdP on every request is slow and makes the IdP a single point of failure. 30 s is the maximum revocation delay. |
| Cache **inactive** results too | A revoked token hammering the API does not hammer the IdP. |
| **3-second timeout** | A slow IdP must not hang our request threads. |
| **Fail closed** unless `AUTH_INTROSPECTION_FAIL_OPEN=true` | If we cannot confirm the token is active, we assume it isn't. Turning fail-open on is an explicit availability-over-security decision. |

The tiny `TtlCache` ([token-checks.ts](../../apps/api/src/auth/token-checks.ts)) is bounded at 5,000 entries and evicts the oldest-inserted entry first, so memory cannot grow without limit. TTLs must be non-negative integers; malformed values fail closed instead of creating an entry that never expires.

**Trade-off to explain in an interview:** local JWT verification is fast and highly available but blind to early revocation. Introspection shortens the blind window to 30 s at the cost of an online dependency, softened by the cache and the timeout.

Test: [auth-hardening.spec.ts#L41](../../apps/api/test/auth-hardening.spec.ts#L41) ("refuses revoked tokens... and fails closed if the lookup breaks").

---

## 3. Central entitlements

**Problem:** roles and queues in the token were frozen at login. If HR moves someone out of the payments team at 11:00, their token still says `queues: [payments]` until it expires.

**Solution:** optionally ask the bank's entitlement service ([token-checks.ts](../../apps/api/src/auth/token-checks.ts)). Results are cached locally and, when `REDIS_URL` is configured, in the shared Redis namespace under `REDIS_KEY_PREFIX`:

```ts
const response = await fetch(`${url}?subject=${encodeURIComponent(subject)}`, { headers: ..., signal: AbortSignal.timeout(3000) });
if (response.status === 404) throw new UnauthorizedException('No entitlements are recorded for this user');
const value = (await response.json()) as EntitlementOverride;   // { roles?, queues?, branch?, department?, legal_entity?, country? }
const cacheSeconds = Number(process.env.ENTITLEMENT_CACHE_SECONDS ?? 60);
entitlementCache.set(subject, value, cacheSeconds);              // TtlCache rejects malformed TTLs
```

- Fields the service returns **override** the token, and omitted fields fall back to the token ([auth.guard.ts#L87-L107](../../apps/api/src/auth/auth.guard.ts#L87-L107) uses `override?.x ?? token.x`).
- **404 = no record = denied.** Someone removed from the entitlement system loses access within a minute.
- Cache key is the **subject**, not the token, because entitlements belong to the person. 2,000 entries max, 60 s TTL.
- Fail closed unless `ENTITLEMENT_FAIL_OPEN=true`, which falls back to the signed token claims.

Test: [auth-hardening.spec.ts#L49](../../apps/api/test/auth-hardening.spec.ts#L49).

---

## 4. Step-up authentication

[token-checks.ts#L81-L88](../../apps/api/src/auth/token-checks.ts#L81-L88):

```ts
export function assertStepUp(user: UserContext, action: string): void {
  if (user.serviceIdentity) return;
  const maxAge = Number(process.env.STEP_UP_MAX_AGE_SECONDS ?? 0); const acrValues = list(process.env.STEP_UP_ACR_VALUES);
  const validMaxAge = Number.isFinite(maxAge) && maxAge >= 0 ? maxAge : -1;
  if (!validMaxAge && !acrValues.length) return;
  const strongEnough = acrValues.length > 0 && user.acr !== undefined && acrValues.includes(user.acr);
  const age = user.authTime === undefined ? -1 : Date.now() / 1000 - user.authTime;
  const recentEnough = validMaxAge > 0 && age >= 0 && age <= validMaxAge;
  if (!strongEnough && !recentEnough) throw new ForbiddenException({ statusCode: 403, error: 'Forbidden', code: 'step_up_required', message: `Please sign in again to ${action}.` });
}
```

Read it as: **either a recent login OR a strong login is enough.**

| Configured | User's token | Result |
|---|---|---|
| nothing | anything | allowed (step-up off) |
| `MAX_AGE=3600` | logged in 10 min ago | allowed |
| `MAX_AGE=3600` | logged in 3 h ago | **403 step_up_required** |
| `ACR_VALUES=mfa` | `acr=mfa`, logged in 3 h ago | allowed (strong enough) |
| both | `acr=pwd`, 3 h ago | **403** |
| any | token whose accepted roles are all service roles | allowed (a robot can't answer a login prompt) |

### Where step-up is required

| Action | Call site |
|---|---|
| Reveal full customer references | [tickets.service.ts#L146](../../apps/api/src/tickets/tickets.service.ts#L146) |
| Approve / reject | [tickets.service.ts#L332](../../apps/api/src/tickets/tickets.service.ts#L332) |
| Legal hold / retention date | [tickets.service.ts#L105](../../apps/api/src/tickets/tickets.service.ts#L105) |
| Export audit report | [audit.controller.ts#L64](../../apps/api/src/audit/audit.controller.ts#L64) |
| Subject-access (privacy) export | [compliance.service.ts#L118](../../apps/api/src/compliance/compliance.service.ts#L118) |
| Complaints register CSV | [compliance.service.ts#L136](../../apps/api/src/compliance/compliance.service.ts#L136) |

### Why a structured error `code`
The browser must tell "you are not allowed" apart from "you are allowed, but sign in again". A machine-readable `code: 'step_up_required'` lets [api.ts#L74](../../apps/web/src/api.ts#L74) raise the banner without parsing English messages.

### Service identity boundary

`serviceIdentity` is true only when every accepted role is a service role. A token that mixes a human role such as `supervisor` with a service role such as `attachment-scanner` still needs human organizational claims and does not receive the service-identity step-up exemption.

### Where `auth_time` and `acr` come from
The guard copies them from the verified token into `UserContext` ([auth.guard.ts#L131-L133](../../apps/api/src/auth/auth.guard.ts#L131-L133)). The browser's re-login uses `max_age: 0` ([auth.ts#L39](../../apps/web/src/auth.ts#L39)), which forces the IdP to re-prompt and issue a new `auth_time`.

Tests: [auth-hardening.spec.ts#L56-L76](../../apps/api/test/auth-hardening.spec.ts#L56) (does nothing unless configured, requires a recent login, accepts a strong level, exempts service identities, uses the machine-readable code).

---

## 5. Production safety gate

[production-safety.ts#L6-L20](../../apps/api/src/production-safety.ts#L6-L20) runs in `main.ts` **before Nest is even created** ([main.ts#L14](../../apps/api/src/main.ts#L14)).

| Refused in production | Why |
|---|---|
| `OIDC_ISSUER` / `PORTAL_OIDC_ISSUER` looks like localhost or `dev` | The dev realm's demo passwords are public; pointing production at it is effectively "no login" |
| `DATABASE_URL` contains the dev password | Default credentials |
| Object storage secret, `EMAIL_REFERENCE_SECRET`, `UPLOAD_LINK_SECRET`, introspection secret start with `local-` | Development secrets are in the repository |
| `AUTH_ALLOWED_CLIENTS` empty | Tokens for any app would be accepted |
| Auth cache or step-up duration is malformed or above 86,400 seconds | The process refuses to start instead of silently using unsafe timing behavior |
| `AUDIT_REQUIRE_RESTRICTED_DB_ROLE` not `true` | The app might run as an account that can rewrite the audit trail |

It lists **every** problem at once, so an operator fixes them in one go, not one per restart. `ALLOW_DEV_SETTINGS=true` is the escape hatch for the local container stack only. Tests: [production-safety.spec.ts#L3-L19](../../apps/api/test/production-safety.spec.ts#L3).

**Plain:** a misconfiguration becomes a failed deployment, not a silent security hole.

---

## 6. Other hardening that touches auth

| Control | Where | Plain meaning |
|---|---|---|
| Logger redacts `authorization` and `cookie` headers | [main.ts#L15](../../apps/api/src/main.ts#L15) | Tokens never end up in logs |
| CORS allow-list, `authorization` header allowed only from listed origins | [main.ts#L22](../../apps/api/src/main.ts#L22) | Another website cannot call our API from a victim's browser |
| Rate limit 600/min per client | [main.ts](../../apps/api/src/main.ts) and [RedisRateLimitStore](../../apps/api/src/rate-limit/redis-rate-limit.store.ts) | Shared through Redis when configured; fails open if Redis is unavailable |
| SSE stream closes at token `exp` | [live-events.controller.ts#L31-L33](../../apps/api/src/live/live-events.controller.ts#L31-L33) | A long-lived connection cannot outlive its credential |
| Max 5 SSE streams per subject | [live-events.service.ts#L56-L58](../../apps/api/src/live/live-events.service.ts#L56-L58) | One stolen token cannot open hundreds of streams |

---

## 7. The complete decision sequence

The controls are deliberately layered. Each layer answers a different question; passing one layer does not replace the others.

```mermaid
sequenceDiagram
  participant C as Client
  participant A as API/AuthGuard
  participant K as IdP JWKS
  participant I as IdP introspection
  participant E as Entitlement service
  participant P as PolicyService
  participant S as Application service

  C->>A: Request + Authorization: Bearer token
  A->>A: Check Bearer header and OIDC configuration
  A->>K: Get public key selected by JWT kid
  K-->>A: Public signing key
  A->>A: Verify signature, issuer, audience, algorithm and time claims
  A->>A: Check azp/client_id allow-list
  opt AUTH_INTROSPECTION_URL configured
    A->>I: Ask whether the token is active
    I-->>A: active=true/false
  end
  opt ENTITLEMENT_URL configured
    A->>E: Look up subject's current entitlements
    E-->>A: Roles, queues and organisational scope
  end
  A->>A: Build request.user: UserContext
  A->>P: Authenticated user + requested operation
  P->>S: Permission and resource scope allowed
  S-->>C: Response
```

The request is rejected with **401 Unauthorized** if the caller cannot prove a valid identity. It can still be rejected with **403 Forbidden** after authentication if the identity lacks permission or needs step-up authentication. This distinction is important:

| Question | Component | Typical result |
|---|---|---|
| Was a valid token presented? | `AuthGuard` | 401 if no |
| Is the token for an expected application? | `assertAllowedClient` | 401 if no |
| Does the IdP still consider it active? | `assertTokenActive` | 401 if no |
| Does the bank know the user and their current scope? | `lookupEntitlements` + `toUserContext` | 401 if no |
| Can this role perform this operation? | `PolicyService` | 403 if no |
| Does this operation need a fresh or stronger login? | `assertStepUp` | 403 with `step_up_required` |
| Is the user allowed to access this particular ticket? | `assertTicketAccess` | 403 if no |

Authentication therefore happens before the controller, while authorisation remains in the service layer where the application can load the actual ticket and evaluate its queue, branch, entity, country, owner and sensitivity. See [authorization policy](authorization-policy.md) for that second boundary.

### The exact order inside `AuthGuard.canActivate`

The order in [auth.guard.ts#L45-L79](../../apps/api/src/auth/auth.guard.ts#L45-L79) is security-relevant:

1. The header is checked before any JWT processing.
2. `jwtVerify` proves the token was signed by the configured IdP and is intended for this API.
3. The client allow-list is checked against the verified payload.
4. Optional introspection checks revocation or account/session status.
5. Optional entitlements are loaded using the verified `sub`, never a user ID supplied separately by the caller.
6. `toUserContext` filters and validates claims before putting anything on `request.user`.
7. Audit metadata and correlation data are attached.
8. Only then does the controller run.

The raw bearer token is not passed to controllers or application services. It is used for verification and, when enabled, sent to the introspection endpoint. Services receive the normalised `UserContext` instead.

---

## 8. Configuration reference

The following is a safe production-oriented shape. Values in angle brackets must come from a secret manager or deployment configuration; they must not be committed to the repository.

```dotenv
NODE_ENV=production

OIDC_ISSUER=https://idp.bank.example/realms/staff
OIDC_AUDIENCE=bank-case-api
OIDC_JWKS_URI=https://idp.bank.example/realms/staff/protocol/openid-connect/certs

# Optional shared cache for introspection, entitlements and other short-lived read models.
REDIS_URL=rediss://redis.bank.example:6380
REDIS_KEY_PREFIX=bank-case:production

# Exact comma-separated OAuth client IDs accepted by this API.
AUTH_ALLOWED_CLIENTS=bank-case-web,intake-gateway

# Optional but recommended when early revocation is required.
AUTH_INTROSPECTION_URL=https://idp.bank.example/realms/staff/protocol/openid-connect/token/introspect
AUTH_INTROSPECTION_CLIENT_ID=<introspection-client-id>
AUTH_INTROSPECTION_CLIENT_SECRET=<secret-manager-value>
AUTH_INTROSPECTION_CACHE_SECONDS=30
AUTH_INTROSPECTION_FAIL_OPEN=false

# Optional current entitlement source.
ENTITLEMENT_URL=https://entitlements.bank.example/api/v1/subjects
ENTITLEMENT_TOKEN=<secret-manager-value>
ENTITLEMENT_CACHE_SECONDS=60
ENTITLEMENT_FAIL_OPEN=false

# Sensitive actions require a recent login or one of the accepted authentication levels.
STEP_UP_MAX_AGE_SECONDS=900
STEP_UP_ACR_VALUES=mfa
```

| Setting | How the code reads it | Secure deployment guidance |
|---|---|---|
| `AUTH_ALLOWED_CLIENTS` | Splits on commas, trims whitespace and compares exact strings | Set it explicitly. Include every real browser or machine client that should call this API, and no others. |
| `AUTH_INTROSPECTION_*` | Uses HTTP Basic authentication and posts the token as form data | Use a dedicated confidential client, rotate its secret, and keep the endpoint on a private or authenticated network path where possible. |
| `REDIS_URL` / `REDIS_KEY_PREFIX` | Shared second-level cache for external auth checks when configured | Use TLS/ACLs; keep a unique prefix per environment. Redis is optional and never replaces JWT verification or the IdP. |
| `AUTH_INTROSPECTION_CACHE_SECONDS` | Controls both positive and negative active results | Keep the value short enough for the bank's revocation requirement. A longer value improves availability but extends the revocation window. |
| `AUTH_INTROSPECTION_FAIL_OPEN` | Only the exact string `true` allows lookup failures to pass | Keep `false` or unset for production unless the bank has explicitly accepted the outage risk. |
| `ENTITLEMENT_TOKEN` | Sent as a Bearer token to the entitlement service | Treat it as a service credential; do not reuse an end-user access token. |
| `ENTITLEMENT_CACHE_SECONDS` | Caches entitlements by subject | Set it to match how quickly role and queue changes must take effect. |
| `ENTITLEMENT_FAIL_OPEN` | Only the exact string `true` falls back to JWT claims after a service error | Keep it disabled when the entitlement service is the source of truth for removals. |
| `STEP_UP_MAX_AGE_SECONDS` | Compares the current epoch time with the token's numeric `auth_time` | Choose a period appropriate to the risk of the action; shorter is safer but prompts more often. |
| `STEP_UP_ACR_VALUES` | Compares the token's `acr` string against a comma-separated list | Use values that the IdP actually issues for the required authentication strength, such as the bank's MFA level. |

### Important configuration behavior

- `AUTH_ALLOWED_CLIENTS` is an exact allow-list. `bank-case-web` and `bank-case-web-prod` are different values. The helper prefers `azp`; it uses `client_id` only when `azp` is not a string. If `azp` is present but wrong, a permitted `client_id` does not rescue the token.
- `AUTH_INTROSPECTION_URL` and `ENTITLEMENT_URL` are opt-in. Without them, the API relies on the signed JWT and its expiry for those two controls.
- A value of `AUTH_INTROSPECTION_CACHE_SECONDS=0` or `ENTITLEMENT_CACHE_SECONDS=0` effectively disables useful caching because entries expire immediately. This is useful in tests, but usually creates unnecessary dependency traffic in production.
- Authentication cache and step-up duration settings must be integer seconds from 0 through 86,400 in production. Invalid values are rejected at startup; both the local cache and Redis writes refuse malformed TTLs at runtime.
- `STEP_UP_MAX_AGE_SECONDS` and `STEP_UP_ACR_VALUES` are independent. Either one can satisfy step-up. If both are set, the user needs a recent login **or** an accepted `acr` value.
- Step-up is not enabled merely because a sensitive method calls `PolicyService.assertStepUp`. At least one `STEP_UP_*` setting must be configured. Production configuration should make this explicit.

---

## 9. Cache behavior and multi-instance deployments

The optional checks use a two-level cache. A bounded `TtlCache` ([token-checks.ts](../../apps/api/src/auth/token-checks.ts)) serves local hits. When `REDIS_URL` is configured, `RedisCacheService` is checked first so all API replicas share introspection and entitlement results. A Redis miss or outage falls through to the authoritative IdP/entitlement service; Redis never decides access by itself.

| Cache | Key | Default max entries | Default TTL | What is cached |
|---|---|---:|---:|---|
| Local introspection | SHA-256 digest of the raw token | 5,000 | 30 seconds | `active: true` or `active: false` |
| Shared introspection | Hashed issuer, audience and token | Redis | 30 seconds | `{ active }` |
| Local entitlements | Hashed issuer, audience and subject | 2,000 | 60 seconds | The entitlement override object or a negative result |
| Shared entitlements | Hashed issuer, audience and subject | Redis | 60 seconds | `{ found, value }` or `{ found: false }` |

### Why the introspection key is hashed

The token is a bearer credential. A raw token in a cache key could leak through a heap dump, diagnostic endpoint or accidental debug output. The SHA-256 digest is enough to distinguish tokens while not being usable as an access credential. The raw token is still sent to the IdP's introspection endpoint when a cache entry is absent, which is required by RFC 7662; transport security and endpoint access controls remain important.

### What happens on a cache hit

- An active introspection result returns immediately without contacting the IdP.
- An inactive introspection result immediately produces 401.
- A cached entitlement object returns immediately without contacting the entitlement service.
- Expired entries are removed when they are read. When the map reaches its maximum size, the oldest inserted entry is evicted before the new value is stored.

### What this means with multiple API replicas

With `REDIS_URL`, replicas reuse the same short-lived external-check result, so an IdP or entitlement service does not receive one cold-cache call per pod. A local cache may still answer before Redis is consulted when it was populated from a shared result, but its TTL is bounded by the same configured window. Redis loss falls through to the source service and does not grant access.

Without Redis, each Node.js process has its own bounded cache. A revocation or entitlement change can therefore remain cached independently on each replica until its local TTL expires. Neither mode provides mathematically instantaneous global revocation; use a shorter TTL or an explicit invalidation event when the bank requires that guarantee.

Restarts clear the local cache. Redis-backed entries survive a pod restart until their TTL, avoiding a synchronized cold start while remaining short-lived.

### Availability trade-off

The default is fail closed:

```text
IdP/entitlement lookup succeeds → use the result
Lookup says inactive/no record → reject
Lookup fails or times out → reject
```

Setting a `*_FAIL_OPEN` flag changes only the final case. It does not make a revoked result or a 404 entitlement record acceptable. A fail-open incident response should be time-limited, approved, monitored and reverted after the dependency recovers.

---

## 10. Failure behavior and troubleshooting

The public error is intentionally less detailed than the internal decision path. This prevents callers from learning whether they failed because of a bad signature, an unknown client, a revoked token or missing entitlements.

| Situation | HTTP result | Response behavior | First place to inspect |
|---|---:|---|---|
| Authorization header missing or not prefixed with `Bearer ` | 401 | `Missing bearer access token` | Client API wrapper and proxy header forwarding |
| `OIDC_ISSUER` or `OIDC_AUDIENCE` missing | 401 | `OIDC validation is not configured` | Deployment configuration |
| Malformed, expired, wrongly signed or wrongly targeted JWT | 401 | Generic `Invalid or expired access token` | IdP issuer, audience, clock, `kid`, JWKS reachability |
| `azp`/`client_id` not allowed | 401 | Generic error after the guard catches it | `AUTH_ALLOWED_CLIENTS` and the token's verified client claim |
| Introspection says inactive | 401 | Generic error | IdP session, user status, token revocation state |
| Introspection times out or returns an error | 401 by default | Generic error | IdP health, DNS, TLS, credentials, timeout |
| Entitlement service returns 404 | 401 | Generic error | Subject provisioning and entitlement record |
| Entitlement service is unavailable | 401 by default | Generic error | Service health, network, token and timeout |
| User has no recognised role or required human scope | 401 | Generic error | Role and organisational claims/entitlements |
| Authenticated user lacks a permission | 403 | `Permission denied` or policy-specific error | Role-to-permission map and service policy |
| Authenticated user needs step-up | 403 | `code: step_up_required` | `auth_time`, `acr` and `STEP_UP_*` configuration |

The `try/catch` in `canActivate()` intentionally normalises failures thrown by `jwtVerify`, `assertAllowedClient`, `assertTokenActive`, `lookupEntitlements` and `toUserContext`. The first two checks—missing bearer header and missing basic OIDC configuration—happen before that `try/catch` and retain their more specific messages.

### Troubleshooting without exposing credentials

Safe diagnostics include:

- issuer URL and audience, after confirming they are not secrets;
- whether `AUTH_ALLOWED_CLIENTS` is present, without printing unrelated environment values;
- the token's non-sensitive header `kid` and verified claim names, never the token itself;
- introspection and entitlement endpoint status/latency;
- cache TTL configuration;
- the resulting HTTP status and correlation ID.

Do not log the `Authorization` header, raw JWT, introspection client secret, entitlement token or refresh token. The API logger is configured to redact authorization and cookie headers, but application-level logs must follow the same rule.

---

## 11. Threat model and remaining limitations

Token hardening reduces several common risks, but it does not make a bearer-token system risk-free.

### A stolen access token is still a credential

Anyone holding a valid bearer token can present it until it expires or the IdP marks it inactive. The controls reduce the useful lifetime and scope of a stolen token, but they do not identify the physical person holding it. The remaining protections are:

- HTTPS and correct TLS termination;
- short access-token lifetimes and refresh-token rotation at the IdP;
- browser storage isolation and no token in URLs;
- redaction in logs and traces;
- revocation introspection for early termination;
- least-privilege roles and ticket-level policy.

### Revocation is bounded, not instantaneous

With the default 30-second introspection cache, a token that was active when cached can remain accepted until the shared Redis entry—or the local fallback entry when Redis is absent—expires. The bank must choose the TTL based on its incident and account-disablement requirements.

### Live entitlements do not replace resource authorisation

The entitlement service supplies identity scope such as role, queue, branch, legal entity and country. It does not know every ticket decision. `PolicyService` must still check the loaded resource, and services must not trust a role in the browser UI as proof of access.

### Fail-open flags weaken removal guarantees

`AUTH_INTROSPECTION_FAIL_OPEN=true` can keep the application available during an IdP outage, but it also means the API may accept a token whose current active status cannot be verified. `ENTITLEMENT_FAIL_OPEN=true` can preserve old signed-token roles after the central service is unavailable. These flags should be treated as emergency controls, not normal production defaults.

### Step-up depends on IdP claim quality

The application compares `auth_time` and `acr`; it does not independently perform MFA. The identity provider must issue trustworthy claims and configure its `acr` values consistently. A string such as `mfa` has meaning only if the bank's IdP contract defines it as the required authentication strength.

### Service identities are intentionally exempt from step-up

Automated callers cannot re-authenticate interactively. Their safety boundary must therefore be narrow: dedicated client credentials, a specific allowed client ID, one service role, restricted network access and no accidental human roles. Adding a service role to `SERVICE_ROLES` is a security-sensitive code change.

### CORS and UI checks are not authentication

CORS reduces browser-origin abuse and the frontend can hide unavailable buttons, but neither is a permission boundary. A caller can send HTTP requests without the UI. The API guard and service-layer policy must reject the request independently.

---

## 12. Deployment and review checklist

Before enabling a bank tenant or promoting a deployment, verify:

- [ ] `OIDC_ISSUER` points to the intended production issuer, not a local or development realm.
- [ ] `OIDC_AUDIENCE` exactly matches the API audience issued by the IdP.
- [ ] `OIDC_JWKS_URI` is reachable from the API and supports the IdP's key rotation process.
- [ ] `AUTH_ALLOWED_CLIENTS` contains only approved browser and machine client IDs.
- [ ] Introspection is enabled when the bank requires disablement or revocation before JWT expiry.
- [ ] Introspection credentials are dedicated, secret-managed and rotated.
- [ ] `AUTH_INTROSPECTION_FAIL_OPEN` is not enabled by default.
- [ ] Entitlement data contains a record for every human and service identity that should access the API.
- [ ] Entitlement roles are restricted to the application's known role vocabulary.
- [ ] `ENTITLEMENT_FAIL_OPEN` is not enabled when entitlement removal must take effect promptly.
- [ ] `STEP_UP_MAX_AGE_SECONDS` and/or `STEP_UP_ACR_VALUES` is configured for sensitive operations.
- [ ] The configured `acr` values have been tested with a real IdP-issued token.
- [ ] Token and secret values are absent from logs, traces, error reports and support tickets.
- [ ] Replica behavior and the maximum revocation/entitlement staleness window are documented.
- [ ] Production startup passes `assertProductionSafety` and the restricted audit database-role check.
- [ ] The authentication-hardening tests and production-safety tests pass in CI.

The tests in [auth-hardening.spec.ts](../../apps/api/test/auth-hardening.spec.ts) cover algorithm confusion, allowed clients, revocation, fail-open behavior, entitlement overrides, missing entitlement records and step-up. They are unit-level checks of the hardening decisions; a deployment should also test the real issuer, JWKS endpoint, introspection credentials and entitlement network path.

---

## 13. Interview framing

> I treat JWT verification as the baseline, not the finish line. On top of signature, issuer, audience and algorithm, I bind tokens to known clients, can check revocation through RFC 7662 introspection with a hashed, 30-second, fail-closed cache, and can pull live entitlements so role or queue removals apply within a minute. Sensitive actions require step-up (a recent or strong login), returned as a structured 403 the UI understands. And production refuses to boot with development identity settings or an audit-capable database account.

Next: [Authorization policy](authorization-policy.md)

# Cache (Redis, optional and fail-open)

> **Cache**: a fast copy of data that is expensive to fetch, kept for a short time.
> **Fail-open (for a cache)**: if the cache is down or broken, act as if it were empty and go to the real source, rather than failing the request.
> **Non-authoritative**: the cache is never the truth. PostgreSQL or the relevant external authority is.
> In plain words: a sticky note with today's menu on the fridge. If it falls off, you check the real menu; nobody goes hungry.

## Where it lives

| File | Role |
|---|---|
| [cache/redis-cache.service.ts](../../apps/api/src/cache/redis-cache.service.ts) | `getJson`, `setJson` (validated TTL), `delete`, namespaced keys, lazy connect, retry backoff, metrics |
| [rate-limit/redis-rate-limit.store.ts](../../apps/api/src/rate-limit/redis-rate-limit.store.ts) | Shared Redis-backed rate-limit counters for multi-replica deployments |
| [auth/token-checks.ts](../../apps/api/src/auth/token-checks.ts) | Shared short-lived introspection and entitlement results when `REDIS_URL` is configured; local cache fallback otherwise |
| [portal/portal.service.ts](../../apps/api/src/portal/portal.service.ts) | Atomic one-hour sliding-window request, message and upload counters with PostgreSQL fallback |
| [cache/cache.module.ts](../../apps/api/src/cache/cache.module.ts) | `@Global` |
| [configuration/configuration.service.ts](../../apps/api/src/configuration/configuration.service.ts) | Queues, categories, SLA policies and active communication-template metadata (30 s) |
| [compliance/compliance.service.ts](../../apps/api/src/compliance/compliance.service.ts) | Regulatory profiles and business holidays by country (30 s) |
| [test/redis-cache.service.spec.ts](../../apps/api/test/redis-cache.service.spec.ts) | Fails open when not configured |

## How it works

[redis-cache.service.ts](../../apps/api/src/cache/redis-cache.service.ts):

```ts
const prefix = process.env.REDIS_KEY_PREFIX ?? `bank-case:${process.env.NODE_ENV ?? 'development'}`;
const client = process.env.REDIS_URL ? createClient({ url: process.env.REDIS_URL }) : null;
async getJson<T>(key) { /* prefix key, read, parse; errors become misses */ }
async setJson(key, value, ttlSeconds) { /* require a non-negative integer TTL */ }
async ready() { /* lazy connection, short timeout, retry after a cooldown */ }
```

| Design choice | Plain reason |
|---|---|
| No `REDIS_URL` → `null` client | Redis is optional; dev and test need nothing |
| **Lazy connect**, shared promise | First use connects once; concurrent callers wait on the same promise |
| Connection errors trigger a short retry backoff | A broken Redis does not add latency to every request, but recovery is noticed without a process restart |
| Corrupt JSON deletes only the affected entry | One bad cache value does not disable unrelated cache keys |
| `REDIS_KEY_PREFIX` / environment default | Cache keys from different deployments cannot collide when a Redis instance is shared |
| Every read error → `null` (a miss) | Callers always have a fallback |
| TTL is a required argument | Nothing lives forever; staleness is bounded |
| Auth keys contain only hashes | Raw bearer tokens never enter Redis; entitlement keys are scoped by issuer, audience and subject |
| Portal counters use sorted sets and Lua | The one-hour window is atomic across replicas and does not require a database count on every request |
| `onModuleDestroy` → `quit()` | Clean shutdown |

### Current use: configuration and compliance read models

```ts
const templates = await this.cache.getOrSetJson(
  'configuration:communication-templates:v1', 30,
  () => loadActiveTemplatesFromPostgres(),
);
// on admin save (after commit): await this.cache.delete(KEY);
```

The cached configuration values are non-sensitive metadata. Scoped values include the legal entity/country in their application key, and the service filters queues and categories by the caller's queues after reading the cached broader list. Authentication uses separate logical `auth:*` keys: token digests and entitlement responses are short-lived, and Redis never replaces JWT verification or policy evaluation. Portal counters use hashed customer references and are abuse controls, not authoritative ticket state. Mutations still re-validate against PostgreSQL. Invalidations happen **after** commit; a short race can still reintroduce an old read, so the 30-second TTL is part of the freshness contract rather than a strict consistency guarantee.

## Rules for adding cache entries

1. Only cache what's safe to be stale for the TTL.
2. **If the result depends on who is asking, the key must include every dimension that affects it** (entity, country, queues, roles). Missing one leaks data between users.
3. Never cache raw tokens, step-up decisions or permissions. Authentication may cache only hashed external-check results with a short TTL.
4. Mutations must **re-validate** against PostgreSQL (e.g. `assertTicketSelection`), never trust cached lists.
5. Version the key (`:v1`) so a shape change can't read old data.

## Server cache vs browser cache

| | Redis (server) | TanStack Query (browser) |
|---|---|---|
| Shared by | all users, all instances | one tab, one user |
| Purpose | reduce repeated DB work | request lifecycle, deduping, refetch |
| Authority | never | never; refetch after changes and SSE hints |

## Interview answer

> Redis is optional and non-authoritative. The wrapper connects lazily, prefixes keys with the deployment namespace, requires a non-negative integer TTL on every write, and temporarily backs off after connection errors. Configuration/compliance reads and authentication external-check results fall through to PostgreSQL or the external authority; portal abuse counters fall through to the existing PostgreSQL counts. JWT verification, policy decisions, ticket state and audit remain outside Redis.

## Q&A

**Why fail-open?** A cache outage should cost performance, never correctness or availability. **Why not cache ticket lists?** They're per-user and scope-dependent, change often, and are already fast with the paging index. The risk of a wrong key outweighs the gain. **What happens after a Redis error?** The process backs off briefly, exposes cache state and operation counts through metrics, and retries later without making Redis a readiness dependency.

Related: [Configuration](../configuration/backend.md#5-caching-configuration-read-models) · [Frontend data fetching](../frontend-architecture/data-fetching.md) · [Deployment settings](../deployment/configuration-and-secrets.md#4-settings-that-change-with-replica-count)

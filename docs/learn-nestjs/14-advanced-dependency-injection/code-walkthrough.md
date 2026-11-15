# Lesson 14 code walkthrough: scopes, modules and configuration in this repository

Lesson navigation: [core chapter](README.md) · **repository code trace** · [practice and interview drill](practice-and-interview.md) · [course index](../README.md)

---

## 1. Every provider is a singleton, on purpose

```bash
grep -rn "Scope\.\|@Inject(REQUEST)" apps/api/src      # no results
```

No request-scoped or transient providers anywhere. That's not an accident: almost every service here is used by **both** HTTP handlers and background workers (the outbox dispatcher, scheduler, email workers, scanner). A request-scoped dependency would make those services impossible to use from a worker (there's no request) and would rebuild the service chain on every API call ([chapter §2.2](README.md#22-scope-bubbling-measured)).

The consequence is a rule every contributor must follow: **no per-request state in service fields.** Everything per-request travels as arguments (`user`, `correlationId`, a transaction `client`) or in `AsyncLocalStorage`.

---

## 2. Request context without request scope

The one piece of per-request data that's awkward to pass everywhere is the **audit context**: IP, user agent, token ID, authentication strength. It's needed deep inside `AuditService.write`, which is called from dozens of service methods.

Three files, one flow:

1. **Open** the context in a Fastify hook, [request-context.ts#L18-L23](../../../apps/api/src/audit/request-context.ts#L18-L23):

   ```ts
   export const requestContext = new AsyncLocalStorage<RequestAuditContext>();
   fastify.addHook('onRequest', (request, _reply, done) => {
     requestContext.run({ ip: request.ip, userAgent }, done);
   });
   ```

2. **Enrich** it once the token is verified, [auth.guard.ts#L66-L71](../../../apps/api/src/auth/auth.guard.ts#L66-L71):

   ```ts
   const context = requestContext.getStore();
   if (context) { context.tokenId = request.user.tokenId; context.acr = request.user.acr; context.authenticatedAt = request.user.authTime; }
   ```

3. **Read** it where the audit event is built, [audit.service.ts#L21](../../../apps/api/src/audit/audit.service.ts#L21): `const context = requestContext.getStore();`.

Why this is the right tool here:

| Alternative | Problem |
|---|---|
| `@Injectable({ scope: Scope.REQUEST })` `AuditContext` | `AuditService` would bubble to request scope, and so would every service that audits, including the ones workers use. |
| Pass `request` into every service method | The service layer would depend on HTTP; workers would have to fake requests. |
| A singleton field `this.currentIp = ...` | Concurrent requests overwrite each other: a data race and wrong audit evidence. |
| **`AsyncLocalStorage`** | Per-request isolation with singletons; workers simply have no store, and `AuditService` handles `undefined`. |

The demo confirmed the important constraint: `run()` must wrap the request's own async chain (a hook), not be called from outside.

---

## 3. Nine global modules

```bash
grep -rn "@Global" apps/api/src
# outbox, database, cache, compliance, storage, audit, workflow, live, notifications
```

[Lesson 8 §4](../08-custom-providers-and-configuration/README.md#4-global-modules-are-shared-infrastructure) explained the principle; here's the honest assessment of each:

| Module | Global because | Fair? |
|---|---|---|
| `DatabaseModule` (`PgService`) | nearly every service runs SQL | ✅ classic infrastructure |
| `AuditModule`, `OutboxModule` | every state change writes audit + outbox in the same transaction | ✅ cross-cutting by design |
| `CacheModule`, `StorageModule` | shared adapters | ✅ |
| `LiveModule`, `NotificationsModule` | many services push live events / create notifications | ⚠️ acceptable; these are domain-ish |
| `ComplianceModule`, `WorkflowModule` | used by tickets and intake | ⚠️ domain modules made global: it hides which features depend on compliance rules |

`AuthModule` is deliberately **not** global, so every module that enforces policy must `import` it, keeping that security dependency visible. Making a domain module global trades visibility for convenience; it's also what lets accidental cycles form without anyone noticing an `imports` line.

---

## 4. Factory providers as composition points

Two `useFactory` bindings ([Lesson 8 §3](../08-custom-providers-and-configuration/README.md#3-factory-providers-select-behavior-from-configuration)):

- [outbox.module.ts#L7](../../../apps/api/src/outbox/outbox.module.ts#L7): `{ provide: OUTBOX_PUBLISHER, useFactory: createOutboxPublisher }`: log or Kafka.
- [email.module.ts#L8](../../../apps/api/src/email/email.module.ts#L8): `{ provide: CONTACT_RESOLVER, useFactory: createContactResolver }`: CRM lookup or direct addresses.

Both factories are **synchronous** and read `process.env` themselves. Nothing in the app needs an async factory today: connections are lazy (the pg pool connects on first query, Kafka on first publish), which is why the API can start while the database is down and report "not ready" ([deployment → topology](../../deployment/topology.md#4-dependencies-required-vs-optional-and-what-failure-looks-like-measured)). An async factory that connected eagerly would instead fail start-up when the database is unreachable. Both designs are defensible; lazy connection plus a readiness probe is the Kubernetes-friendly one.

---

## 5. Configuration: 122 reads in 25 files

```bash
grep -rno 'process\.env\.[A-Z_]*' apps/api/src | wc -l     # 122
```

The heaviest readers: `email/delivery.worker.ts` (16), `email/inbound.worker.ts` (15), `auth/token-checks.ts` (13), `storage/attachment-storage.service.ts` (11).

Two styles coexist:

| Style | Example | Effect |
|---|---|---|
| Read once, at construction | `private readonly bucket = process.env.OBJECT_STORAGE_BUCKET ?? ''` ([attachment-storage.service.ts#L13-L18](../../../apps/api/src/storage/attachment-storage.service.ts#L13-L18)); `private readonly issuer = process.env.OIDC_ISSUER ?? ""` ([auth.guard.ts#L39-L42](../../../apps/api/src/auth/auth.guard.ts#L39-L42)) | fixed for the process lifetime |
| Read on every call | `list(process.env.AUTH_ALLOWED_CLIENTS)` inside `assertAllowedClient` ([token-checks.ts#L9-L10](../../../apps/api/src/auth/token-checks.ts#L9-L10)), the introspection settings ([L31-L46](../../../apps/api/src/auth/token-checks.ts#L31-L46)) | re-parsed per request; tests can flip settings between cases |

What's centralised: the **safety** of the settings ([production-safety.ts](../../../apps/api/src/production-safety.ts), [Lesson 8 / deployment](../../deployment/configuration-and-secrets.md#2-the-production-safety-guard)). What isn't: their **types and validity**. `DATABASE_POOL_MAX=abc` becomes `Number('abc')` = `NaN`, discovered when the pool misbehaves. `OUTBOX_PUBLISHER=kafak` falls through to a default.

The improvement from [chapter §8](README.md#8-configuration-read-once-validate-once), applied:

```ts
// config/app-config.ts
export class AppConfig {
  @IsUrl({ require_tld: false, require_protocol: true, protocols: ['postgres', 'postgresql'] }) DATABASE_URL!: string;
  @IsOptional() @IsInt() @Min(1) @Max(100) DATABASE_POOL_MAX = 20;
  @IsIn(['log', 'kafka']) OUTBOX_PUBLISHER = 'log';
  // ...one property per setting, with its default
}

// config/config.module.ts
@Global() @Module({ providers: [{ provide: AppConfig, useFactory: () => loadConfig(process.env) }], exports: [AppConfig] })
export class ConfigModule {}

// a consumer
constructor(private readonly config: AppConfig) {}      // typed, validated, testable with useValue
```

Migration can be incremental: introduce `AppConfig`, move the safety checks into its validation, then replace `process.env.X` reads module by module. Keep the per-call reads only where tests rely on flipping them, or better, give the tests a different `AppConfig`.

---

## 6. No cycles, no `forwardRef`, and why that holds

```bash
grep -rn "forwardRef" apps/api/src      # no results
```

The module graph avoids cycles by keeping shared behaviour in global infrastructure modules (audit, outbox, live, notifications) that **don't** import feature modules. Feature modules depend on infrastructure; infrastructure never depends on features. Events flow "upwards" through the outbox and `pg_notify` instead of direct calls. That one-way rule is the structural reason no `forwardRef` was ever needed, and the rule to protect when adding modules.

---

## 7. What would change if you adopted `@nestjs/config`

| Today | With `@nestjs/config` |
|---|---|
| `import 'dotenv/config'` in [main.ts#L2](../../../apps/api/src/main.ts#L2) | `ConfigModule.forRoot({ isGlobal: true, validate })` loads `.env` and validates |
| `process.env.X` in 25 files | `config.get<number>('DATABASE_POOL_MAX')`, or better a typed namespace with `registerAs` |
| Safety guard before Nest starts | the `validate` function (runs during module creation; the guard could stay first) |
| Tests set `process.env` | tests provide a config object |

The plain `AppConfig` provider in §5 gets most of the benefit with no new dependency, which suits a bank's preference for a small dependency surface.

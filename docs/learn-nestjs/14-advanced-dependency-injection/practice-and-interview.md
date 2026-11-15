# Lesson 14 practice and interview drill

Lesson navigation: [core chapter](README.md) · [repository code trace](code-walkthrough.md) · **practice and interview drill** · [course index](../README.md)

---

## 1. Predict the instance counts

```ts
@Injectable({ scope: Scope.REQUEST }) class Tenant {}
@Injectable() class PricingService { constructor(readonly tenant: Tenant) {} }
@Injectable() class InvoiceService { constructor(readonly pricing: PricingService) {} }
@Injectable() class Clock {}
@Controller() class InvoicesController { constructor(readonly invoices: InvoiceService, readonly clock: Clock) {} }
```

After start-up and then 10 requests to `InvoicesController`, how many of each?

<details><summary>Answer</summary>

`Clock`: 1 (created at start-up). `Tenant`, `PricingService`, `InvoiceService`, `InvoicesController`: 10 each, all created per request because of bubbling. None of the four exists after start-up alone.

</details>

## 2. Find the bug: the shared field

```ts
@Injectable()
export class AuditWriter {
  private actor = '';
  setActor(subject: string) { this.actor = subject; }
  async write(client: PoolClient, action: string) { await client.query('INSERT ... VALUES ($1, $2)', [this.actor, action]); }
}
// handler: this.writer.setActor(user.subject); ...await something...; await this.writer.write(client, 'ticket.updated');
```

<details><summary>Answer</summary>

`AuditWriter` is a singleton shared by all requests. Between `setActor` and `write`, an `await` lets another request call `setActor`, so audit events get the **wrong actor**: wrong evidence in a bank. Pass the actor as an argument, or read it from `AsyncLocalStorage`. Don't "fix" it with `Scope.REQUEST` (it bubbles, and breaks workers).

</details>

## 3. Find the bug: the context that isn't there

```ts
// main.ts
app.use((req, _res, next) => requestContext.run({ ip: req.socket.remoteAddress }, () => next()));
// later, in a worker started in onModuleInit:
const ip = requestContext.getStore()!.ip;
```

<details><summary>Answer</summary>

Two problems. Workers aren't inside any request's async chain, so `getStore()` is `undefined` and the `!` hides a crash. And under Fastify, Nest middleware gets the raw request, where `socket.remoteAddress` ignores `X-Forwarded-For`; the project's `onRequest` hook uses `request.ip`. Always handle "no store" in shared code.

</details>

## 4. Diagnose the start-up error

```text
Nest can't resolve dependencies of the EscalationService (?, PgService). Please make sure that the argument at index [0] is available in the WorkflowModule module.
- The dependency at index [0] appears to be undefined at runtime
```

`EscalationService`'s first constructor parameter is `AssignmentService`, and `assignment.service.ts` imports `escalation.service.ts` for a type.

<details><summary>Answer</summary>

An import cycle: when one file is half-loaded, the other's constructor type metadata is `undefined`, shown as `(?)`. If the import in `assignment.service.ts` is only for a type, change it to `import type` (no runtime import, so no cycle). If both truly call each other, extract the shared logic or use `forwardRef(() => ...)` on both sides.

</details>

## 5. Design: dynamic module API

You're packaging the audit hash chain for other teams. They need: an optional signing key, the anchor bucket (from their config service), and an option to disable streaming. Sketch the module's public API.

<details><summary>Answer</summary>

```ts
AuditChainModule.forRootAsync({
  imports: [ConfigModule],
  useFactory: (config: AppConfig) => ({ signingKey: config.AUDIT_ANCHOR_SIGNING_PRIVATE_KEY, anchorBucket: config.ANCHOR_BUCKET, stream: false }),
  inject: [AppConfig],
})
```

Built with `ConfigurableModuleBuilder<AuditChainOptions>().setClassMethodName('forRoot')`, global by default (`setExtras({ isGlobal: true }, ...)`), and exporting `AuditService` only, so the tables, verifier and signer stay internal.

</details>

## 6. Interview answer at three depths

### 30 seconds

> "Every provider in this API is a singleton, because the same services run in HTTP handlers and background workers. Per-request data travels as arguments, plus an `AsyncLocalStorage` context opened in a Fastify `onRequest` hook for audit details like IP and token ID. That avoids request scope, which bubbles: one request-scoped dependency makes every dependent, up to the controller, get rebuilt on every request."

### Two minutes

> "I measured the bubbling: a service declared as a singleton but depending on a request-scoped provider was constructed once per request, and so was its controller; even a plain `@Inject(REQUEST)` does it. `AsyncLocalStorage` gave the same per-request answers with one instance, as long as `run()` is opened inside the request's own async chain. For infrastructure that needs options I'd use a dynamic module built with `ConfigurableModuleBuilder`, `forRoot` or `forRootAsync` with a factory and `inject`. Async factories are awaited before `onModuleInit`, so they can guarantee readiness, but they also block start-up, which is why our connections are lazy and a readiness probe reports database health. Circular dependencies show up as `(?)` and 'undefined at index', never as 'circular'; we avoid them with a one-way rule: features depend on infrastructure modules, never the reverse, and events flow back through the outbox."

### Code-level follow-up

> "The gap I'd fix is configuration: 122 `process.env` reads across 25 files, some per request, with no type validation, so `DATABASE_POOL_MAX=abc` quietly becomes `NaN`. I'd add an `AppConfig` class validated with class-validator in a factory provider, list every problem at start-up, and inject the typed object; the production safety checks move into the same validation."

## 7. Common follow-ups

| Question | Answer |
|---|---|
| Are singletons thread-safe in Node? | There's one thread, but `await` points interleave requests. Mutable fields shared across awaits are just as unsafe as in threaded code. |
| What are durable providers? | Request-scoped providers keyed by a tenant (`ContextIdStrategy`) so one instance per tenant is reused across requests: multi-tenancy without a per-request rebuild. |
| `useExisting` vs `useClass` for an alias? | `useExisting` points a second token at the **same** instance; `useClass` creates a new one. |
| How do you test a dynamic module? | Import `X.forRoot({ test options })` in `Test.createTestingModule`, or override `MODULE_OPTIONS_TOKEN`. |
| `moduleRef.get` with `{ strict: false }`? | Searches the whole app, not just the current module. Convenient, and it hides dependencies. |
| When is `TRANSIENT` useful? | Per-consumer state such as a logger with the consumer's context name. |

## 8. Hands-on exercise

1. Run the demo; read the instance counts and explain each.
2. Add `@Inject(REQUEST)` to `Singleton` and predict which counts change; rerun.
3. Write `loadConfig` for five real settings from [apps/api/.env.example](../../../apps/api/.env.example) and feed it the values from `docker-compose.yml`.

## 9. Self-assessment

- [ ] I can explain the three scopes and measure bubbling.
- [ ] I can justify `AsyncLocalStorage` over request scope for this codebase, and name its pitfall.
- [ ] I can build `forRoot`/`forRootAsync` with `ConfigurableModuleBuilder`.
- [ ] I can recognise an import cycle from Nest's error and fix it properly.
- [ ] I can argue for validated, typed configuration using this repository's numbers.

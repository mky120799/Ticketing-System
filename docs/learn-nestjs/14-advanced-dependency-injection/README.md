# Lesson 14: Advanced dependency injection

Lesson navigation: **core chapter** · [repository code trace](code-walkthrough.md) · [practice and interview drill](practice-and-interview.md) · [course index](../README.md)

Goal: after this lesson you can explain injection scopes and the **scope bubbling** that makes them expensive, and why this project uses `AsyncLocalStorage` instead. You'll also be able to:
- build a configurable **dynamic module** (`forRoot` / `forRootAsync`);
- use async providers and explain the start-up order;
- diagnose and fix circular dependencies;
- resolve providers at runtime with `ModuleRef`;
- make dependencies optional;
- validate configuration once, at start-up.

Every output below comes from [examples/di-demo.ts](../examples/di-demo.ts) on NestJS 11.2.7.

Builds on [Lesson 1](../01-modules-and-di/README.md) (modules, providers, the injector) and [Lesson 8](../08-custom-providers-and-configuration/README.md) (`useClass`/`useValue`/`useFactory`/`useExisting`, symbol tokens, global modules).

---

## 1. The big picture (mind map)

```mermaid
mindmap
  root((Advanced DI))
    Scopes
      DEFAULT one instance for the app
      REQUEST one instance per request
      TRANSIENT one instance per consumer
      scope bubbles up to every dependent
      AsyncLocalStorage keeps singletons
    Dynamic modules
      forRoot register forFeature
      forRootAsync with useFactory and inject
      ConfigurableModuleBuilder
      MODULE_OPTIONS_TOKEN
    Async providers
      useFactory returning a Promise
      start up waits for it
      ready before onModuleInit
    Circular dependencies
      error says undefined at index
      forwardRef on both sides
      better to break the cycle
    Runtime resolution
      ModuleRef get resolve create
      strategy by name
    Optional
      Optional decorator gives undefined
    Configuration
      read once validate once
      fail at start not at first use
```

Plain-text version:

```
Advanced DI
├── Scopes: DEFAULT (singleton) | REQUEST (per request) | TRANSIENT (per consumer)
│   └── a REQUEST dependency makes every class that depends on it per-request too ("bubbling"),
│       which is why this project keeps singletons and carries request data in AsyncLocalStorage
├── Dynamic modules: StorageModule.forRoot({...}) / forRootAsync({ useFactory, inject }) via ConfigurableModuleBuilder
├── Async providers: a factory returning a Promise; Nest waits before onModuleInit
├── Circular dependencies: "undefined at index [0]"; forwardRef() on both sides, or better, break the cycle
├── ModuleRef: get (existing instance), resolve (scoped instance), create (new unmanaged instance)
├── @Optional(): missing provider → undefined instead of a start-up error
└── Configuration: validate the whole environment once at start-up; fail fast with every problem listed
```

---

## 2. Injection scopes

### 2.1 The three scopes

| Scope | Declared as | Instances | Plain meaning |
|---|---|---|---|
| `DEFAULT` | `@Injectable()` | **one** for the whole app, created at start-up | a shared kitchen appliance |
| `REQUEST` | `@Injectable({ scope: Scope.REQUEST })` | **one per incoming request**, garbage-collected after | a disposable cup per customer |
| `TRANSIENT` | `@Injectable({ scope: Scope.TRANSIENT })` | **one per consumer** that injects it | each chef gets their own knife |

A request-scoped provider can inject the request itself:

```ts
@Injectable({ scope: Scope.REQUEST })
class RequestInfo {
  readonly user: string;
  constructor(@Inject(REQUEST) request: { headers: Record<string, string> }) { this.user = request.headers['x-user'] ?? 'anonymous'; }
}
```

### 2.2 Scope bubbling (measured)

The demo declares `ReportService` as an ordinary `@Injectable()` singleton, but it depends on `RequestInfo` (REQUEST). `ScopesController` depends on `ReportService`. Instance counts:

```text
after start-up:  Singleton 1, Helper (TRANSIENT) 2, Exporter 1, Importer 1, AlsReportService 1, AlsController 1
                 (no RequestInfo, no ReportService, no ScopesController yet)

GET /scopes as arjun -> {"user":"arjun","sameHelper":false}
GET /scopes as priya -> {"user":"priya","sameHelper":false}
GET /scopes as ana   -> {"user":"ana","sameHelper":false}

after 3 requests: RequestInfo (REQUEST) 3, ReportService (declared DEFAULT) 3, ScopesController 3
```

> **Scope bubbling** (technical term): a provider's effective scope is the "narrowest" scope of anything it depends on, all the way up the chain.
> In plain words: one disposable cup in the recipe makes the whole meal disposable. `ReportService` was **declared** a singleton but was rebuilt on every request, and so was the **controller** that uses it.

Consequences you can now explain:

1. **Cost.** Each request constructs the whole dependent chain. In a real app that can be dozens of objects per request: more garbage-collection pressure and latency.
2. **Silent.** Nothing warns you. A single `Scope.REQUEST` deep in the graph changes the behaviour of everything above it, and so does a single `@Inject(REQUEST)`: injecting the request makes a provider request-scoped even when its decorator says nothing about scope (measured: removing `scope: Scope.REQUEST` from `RequestInfo` changed none of the counts).
3. **Lifecycle hooks.** Request-scoped providers don't get `onModuleInit` and the other start-up hooks (they don't exist at start-up). Workers and schedulers can't depend on them.
4. **Background code has no request.** A worker calling a service that needs `REQUEST` can't get one at all.

Transient is different: `Exporter` and `Importer` each got **their own** `Helper` (`sameHelper: false`), created once at start-up. Transient doesn't bubble to per-request; it means "not shared between consumers".

### 2.3 The alternative: `AsyncLocalStorage` (what this project does)

> **AsyncLocalStorage** (technical term): a Node.js API that stores a value for the duration of an asynchronous call chain. Anything started inside `storage.run(value, fn)` (including awaited promises, timers and callbacks) can call `storage.getStore()` and get that value.
> In plain words: a name badge the request wears through the whole building, readable by anyone it meets, without every function passing it along.

```ts
const context = new AsyncLocalStorage<{ user: string }>();

// once per request, in a Fastify onRequest hook (exactly like this project's registerRequestContext)
fastify.addHook('onRequest', (request, _reply, done) => context.run({ user: String(request.headers['x-user'] ?? 'anonymous') }, done));

@Injectable()                                         // an ordinary singleton
class AlsReportService { whoAmI() { return context.getStore()?.user ?? 'anonymous'; } }
```

Measured:

```text
GET /als as arjun -> {"user":"arjun"}
GET /als as priya -> {"user":"priya"}
GET /als as ana   -> {"user":"ana"}
AlsReportService created: 1    AlsController created: 1
```

Same per-request answers, **one** instance each, created at start-up.

| | `Scope.REQUEST` | `AsyncLocalStorage` |
|---|---|---|
| Instances per request | the provider **and every dependent** | none |
| Works in workers / schedulers | no request, no instance | yes, if the worker opens its own `run()` |
| Visible in constructor signatures | yes (`@Inject(REQUEST)`) | no: an implicit dependency, document it |
| Testing | build per-request contexts | wrap the call in `context.run(...)` |
| Pitfall | silent bubbling | context lost if code escapes the async chain (for example a callback-based library or a request handled by a different async root) |

One pitfall showed up while writing the demo: calling `context.run({ user }, () => app.inject(...))` from **outside** the request did **not** propagate the value into the handler (every answer was `anonymous`). The context must be opened **inside** the request's own async chain, in a hook, which is why the project does it in `onRequest`.

---

## 3. Dynamic modules

### 3.1 Why

A normal module is static: its providers are fixed. Infrastructure modules need **options** ("which bucket?", "which region?") supplied by the importing app, sometimes computed asynchronously from configuration. That's a **dynamic module**: a static method returning a module definition.

```ts
@Module({ imports: [StorageModule.forRoot({ bucket: 'cases-prod', region: 'ap-southeast-2' })] })
```

### 3.2 Naming conventions

| Method | Meaning | Example |
|---|---|---|
| `forRoot(options)` | configure once for the whole app (usually global) | `TypeOrmModule.forRoot`, `ConfigModule.forRoot` |
| `forRootAsync({ useFactory, inject, imports })` | same, options computed from other providers | read the bucket from `ConfigService` |
| `register(options)` | a separately configured instance per import | `HttpModule.register({ timeout })` |
| `forFeature(...)` | a feature-specific addition to a `forRoot` module | `TypeOrmModule.forFeature([Ticket])` |

### 3.3 Building one with `ConfigurableModuleBuilder`

```ts
interface StorageOptions { bucket: string; region: string }
const { ConfigurableModuleClass, MODULE_OPTIONS_TOKEN } =
  new ConfigurableModuleBuilder<StorageOptions>().setClassMethodName('forRoot').build();

@Injectable() class StorageService {
  constructor(@Inject(MODULE_OPTIONS_TOKEN) readonly options: StorageOptions) {}
}

@Module({ providers: [StorageService], exports: [StorageService] })
class StorageModule extends ConfigurableModuleClass {}       // gains forRoot() and forRootAsync()
```

Used asynchronously in the demo:

```ts
StorageModule.forRootAsync({ useFactory: async () => ({ bucket: 'cases-prod', region: 'ap-southeast-2' }) })
// in a real app: useFactory: (config: AppConfig) => ({ bucket: config.BUCKET, ... }), inject: [AppConfig]
```

What the builder generates for you: the `forRoot`/`forRootAsync` static methods, a `DynamicModule` object `{ module, providers: [{ provide: MODULE_OPTIONS_TOKEN, useValue | useFactory }] }`, and the typing. Before Nest 9 you wrote these by hand:

```ts
static forRoot(options: StorageOptions): DynamicModule {
  return { module: StorageModule, providers: [{ provide: STORAGE_OPTIONS, useValue: options }, StorageService], exports: [StorageService] };
}
```

---

## 4. Async providers and start-up order

```ts
{
  provide: SLOW_CLIENT,
  useFactory: async () => { /* connect, fetch keys, warm a cache */ await connect(); return client; },
}
```

Measured order:

```text
async factory started
async factory resolved
onModuleInit: client.ready=true, storage bucket=cases-prod region=ap-southeast-2
createApplicationContext returned
```

Nest **awaits** async factories while building the graph, so every consumer gets the resolved value, and `onModuleInit` only runs when all providers exist. Use this for "must be ready before anything runs" dependencies. The flip side: a factory that hangs (an unreachable server with no timeout) **hangs start-up**, and a factory that throws **fails** start-up. Both are usually what you want for required dependencies, but give them timeouts.

---

## 5. Circular dependencies

`CasesService` needs `SlaService`, and `SlaService` needs `CasesService`, in two files that import each other. Measured:

```text
Nest can't resolve dependencies of the SlaService (?). Please make sure that the argument at index [0] is available in the current module.
Potential solutions:
- The dependency at index [0] appears to be undefined at runtime
- This commonly occurs when using 'import type' instead of 'import' for injectable classes
...
```

How to read it:

- **`(?)` and "undefined at runtime".** When two files import each other, one of them is still half-loaded when the other's decorators run, so the constructor's type metadata is `undefined`. Nest sees "a dependency with no token". **The message never says "circular"**; you have to recognise the shape.
- **In one file** the same cycle is worse: it crashed at import with `ReferenceError: Cannot access 'SlaSvc' before initialization`, before Nest even started (class declarations aren't hoisted).

The fix Nest offers, `forwardRef` on **both** sides:

```ts
@Injectable() class CasesService { constructor(@Inject(forwardRef(() => SlaService)) readonly sla: SlaService) {} }
@Injectable() class SlaService   { constructor(@Inject(forwardRef(() => CasesService)) readonly cases: CasesService) {} }
```

Measured: created, and `cases.sla.cases === cases` is `true`. (Modules can cycle too: `imports: [forwardRef(() => OtherModule)]`.)

**But a cycle is a design smell.** Two services that need each other usually share a responsibility that belongs in a third. Better fixes:

| Fix | How |
|---|---|
| Extract the shared part | both depend on a new `SlaCalculator`; neither depends on the other |
| Invert with events | `CasesService` emits "ticket created"; `SlaService` listens (event emitter, outbox) |
| Pass data, not services | `SlaService.computeDeadline(ticket)` takes values; `CasesService` calls it |

`forwardRef` also has a runtime catch: during construction, the forwarded instance may not be fully initialised yet, so don't **call** it in a constructor.

---

## 6. `ModuleRef`: resolving at runtime

Sometimes the class you need is only known at runtime: a channel name from a message, a plugin from configuration.

```ts
@Injectable() class NotifyService {
  constructor(private readonly moduleRef: ModuleRef) {}
  pick(channel: 'email' | 'sms'): Notifier { return this.moduleRef.get(channel === 'email' ? EmailNotifier : SmsNotifier); }
}
```

Measured:

```text
pick(email): email to a@bank | pick(sms): sms to +61...
get() returns the singleton: true | create() returns a new one: true
```

| Method | Returns | Use |
|---|---|---|
| `moduleRef.get(Token)` | the existing instance (singletons only); `{ strict: false }` searches other modules | strategy lookup |
| `await moduleRef.resolve(Token)` | a request- or transient-scoped instance (a new one per call unless you pass a context ID) | scoped providers |
| `await moduleRef.create(Class)` | a **new**, unregistered instance with its dependencies injected | factories that need fresh objects |

Prefer explicit injection when the set is small and fixed: `constructor(email: EmailNotifier, sms: SmsNotifier)` is easier to read and test. `ModuleRef` is a service locator; use it when the choice is truly dynamic.

---

## 7. Optional dependencies

```ts
constructor(@Optional() @Inject(METRICS) private readonly metrics?: MetricsService) {}
```

Measured: with no `METRICS` provider, the service started and `metrics` was `undefined`. Without `@Optional()`, start-up failed:

```text
Nest can't resolve dependencies of the NeedsMetrics (?). Please make sure that the argument Symbol(METRICS) at index [0] is available in the MissingDepModule module.
```

Use it for genuinely optional collaborators (metrics, tracing). For required ones, the start-up failure is the feature.

---

## 8. Configuration: read once, validate once

Reading `process.env.X` wherever it's needed has three problems: a typo is silently `undefined`, a bad value fails at **first use** (maybe hours after deploy), and nobody can see the full list of settings. The standard answer is a typed configuration object validated at start-up. `@nestjs/config` provides `ConfigModule.forRoot({ validate })` and `ConfigService`; the same idea works with class-validator alone (the demo doesn't need the package):

```ts
class AppConfig {
  @IsUrl({ require_tld: false, require_protocol: true, protocols: ['postgres', 'postgresql'] }) DATABASE_URL!: string;
  @IsInt() @Min(1) @Max(100) DATABASE_POOL_MAX!: number;
  @IsIn(['log', 'kafka']) OUTBOX_PUBLISHER!: string;
}
function loadConfig(env: Record<string, string | undefined>): AppConfig {
  const config = plainToInstance(AppConfig, env, { enableImplicitConversion: true });
  const errors = validateSync(config);
  if (errors.length) throw new Error('Invalid configuration:\n - ' + errors.flatMap((e) => Object.values(e.constraints ?? {})).join('\n - '));
  return config;
}
// provide it: { provide: AppConfig, useFactory: () => loadConfig(process.env) }
```

Measured:

```text
good: {"DATABASE_URL":"postgresql://app@db:5432/cases","DATABASE_POOL_MAX":20,"OUTBOX_PUBLISHER":"kafka"}
bad:  Invalid configuration:
       - DATABASE_URL must be a URL address
       - DATABASE_POOL_MAX must not be greater than 100
       - OUTBOX_PUBLISHER must be one of the following values: log, kafka
```

Every problem at once, at start-up, and `"20"` became the number `20`. (Implicit conversion is acceptable here, unlike in request DTOs: environment variables are all strings, and you control them.)

---

## 9. See it happen

```bash
cd docs/learn-nestjs/examples
npx tsc -p tsconfig.compiled.json && node .build/di-demo.js
```

Experiments:

1. Change `RequestInfo` to a plain `@Injectable()` (no scope) and rerun. **Nothing changes**: still 3 instances, still the right users. Injecting `REQUEST` makes a provider request-scoped by itself (measured), so `@Inject(REQUEST)` anywhere is another silent source of bubbling.
2. Remove `forwardRef` from one side only. Start-up fails again.
3. Replace `pick()`'s `moduleRef.get` with constructor injection of both notifiers and compare readability.

---

## 10. Rules to remember

1. Default to singletons. Never store per-request data in a singleton's fields.
2. One `Scope.REQUEST` provider makes every dependent per-request. Check the chain before using it.
3. For request context, prefer `AsyncLocalStorage` opened in an `onRequest` hook.
4. Infrastructure that needs options = a dynamic module; use `ConfigurableModuleBuilder`.
5. Async factories delay start-up until resolved: give them timeouts.
6. A dependency shown as `(?)` / "undefined at index" usually means an import cycle. Break the cycle; `forwardRef` is the fallback.
7. `ModuleRef` is for truly dynamic choices; explicit injection is clearer.
8. Validate all configuration once, at start-up, and list every problem.

---

## 11. Questions

1. What does "scope bubbling" mean? Which classes were rebuilt per request in the demo, and why the controller?
2. Why can't a worker started in `onModuleInit` depend on a request-scoped provider?
3. How does `AsyncLocalStorage` give per-request values to a singleton? Where must `run()` be called?
4. `forRoot` vs `register` vs `forFeature`?
5. What does `ConfigurableModuleBuilder` generate?
6. In what order do an async factory and `onModuleInit` complete?
7. The error says `Nest can't resolve dependencies of the SlaService (?)`. What do you check first?
8. `moduleRef.get` vs `resolve` vs `create`?
9. When is `@Optional()` appropriate, and when is it hiding a bug?
10. Why validate configuration at start-up instead of where each value is used?

## 12. Exercise

Turn this project's object storage into a dynamic module:

1. `StorageModule.forRootAsync({ useFactory: (config: AppConfig) => ({ endpoint, bucket, region, forcePathStyle }), inject: [AppConfig] })`.
2. If `bucket` is empty, the module should still start but `isConfigured()` returns `false` (the portal shows "uploads unavailable"). Where does that decision live: the factory, the service, or the module?
3. In a test, how would you replace it? (Hint: `Test.createTestingModule(...).overrideProvider(MODULE_OPTIONS_TOKEN)` or import `StorageModule.forRoot({...test values})`.)

---

## 13. Answers

1. A provider's effective scope becomes the narrowest scope among its dependencies. `RequestInfo` (REQUEST), `ReportService` (depends on it) and `ScopesController` (depends on `ReportService`) were each built 3 times for 3 requests: the controller is a dependent too.
2. Request-scoped instances only exist while a request is being handled; at start-up there's no request, and a background loop never has one.
3. `run(store, fn)` attaches the store to the async chain started inside `fn`; `getStore()` anywhere in that chain returns it. It must be called inside the request's own chain, as a Fastify `onRequest` hook does. Calling it outside (around `app.inject`) didn't propagate, as measured.
4. `forRoot`: configure once, app-wide. `register`: a separately configured instance per import. `forFeature`: add feature-specific pieces to a module configured with `forRoot`.
5. The static `forRoot`/`forRootAsync` (or your chosen name), the `DynamicModule` definition with the options provider under `MODULE_OPTIONS_TOKEN`, and the types.
6. The factory resolves first; `onModuleInit` runs after every provider exists (measured order).
7. Whether that class's constructor dependency is a class from a file that imports this one (a cycle), an `import type`, or a missing `@Injectable()`.
8. `get`: the existing singleton. `resolve`: a scoped (request/transient) instance. `create`: a brand-new, unregistered instance with dependencies injected.
9. Appropriate for genuinely optional collaborators (metrics, tracing). Hiding a bug when the code then fails later because the dependency is "required in practice": better to fail at start-up.
10. Fail fast with every problem listed, before taking traffic; one source of truth for names, types and defaults; no typos silently becoming `undefined`.

Exercise discussion: keep the **decision** in the service (`isConfigured()` checks the options), keep the factory dumb (it only maps config to options), and let the module stay importable in both states. Tests import `StorageModule.forRoot({ bucket: 'test', ... })` or override the options token.

---

## 14. Glossary

| Term | Plain meaning |
|---|---|
| Injection scope | How many instances of a provider exist: one, one per request, or one per consumer |
| Scope bubbling | A dependency's narrower scope spreading to everything that depends on it |
| `REQUEST` token | Injects the current request into a request-scoped provider |
| AsyncLocalStorage | Node's per-async-chain storage; request context without request scope |
| Dynamic module | A module configured by the importer through a static method |
| `ConfigurableModuleBuilder` | Nest's generator for `forRoot`/`forRootAsync` boilerplate |
| Async provider | A factory returning a Promise; start-up waits for it |
| `forwardRef` | Defers resolving a token, to break an import cycle |
| `ModuleRef` | Runtime access to the module's providers |
| Service locator | Asking a container for dependencies at runtime instead of declaring them |

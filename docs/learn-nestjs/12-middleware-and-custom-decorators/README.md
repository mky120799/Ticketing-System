# Lesson 12: Middleware, custom decorators and metadata

Lesson navigation: **core chapter** · [repository code trace](code-walkthrough.md) · [practice and interview drill](practice-and-interview.md) · [course index](../README.md)

Goal: after this lesson you can (1) write middleware and explain exactly what it can and can't see, especially under Fastify; (2) attach your own metadata to routes with `SetMetadata` or `Reflector.createDecorator` and read it in a guard; (3) write custom parameter decorators like `@CurrentUser()`; (4) compose decorators with `applyDecorators`; and (5) explain why "secure by default" (a global guard plus `@Public()`) is safer than the per-controller guards this project uses.

Every output below comes from running [examples/decorators-demo.ts](../examples/decorators-demo.ts) on NestJS 11.2.7 with the Fastify adapter.

Builds on [Lesson 4](../04-guards/README.md) (guards) and [Lesson 6](../06-request-lifecycle/README.md) (where middleware sits).

---

## 1. The big picture (mind map)

```mermaid
mindmap
  root((Middleware and decorators))
    Middleware
      runs before guards
      knows the URL not the handler
      function or class with DI
      forRoutes and exclude
      can end the request
      under Fastify gets the raw Node request
    Metadata
      a label attached to a class or method
      SetMetadata key value
      Reflector createDecorator typed
      read with Reflector get
      getAllAndOverride method beats class
      getAllAndMerge combines both
    Parameter decorators
      createParamDecorator data ctx
      CurrentUser instead of request user
      can take pipes
    Composition
      applyDecorators many as one
      AdminRoute equals Roles plus Permission plus Header
    Security design
      per controller UseGuards is opt in
      global APP_GUARD plus Public is opt out
```

Plain-text version:

```
Middleware and decorators
├── Middleware: runs first (before guards); sees the raw request and URL, NOT which handler will run
│   ├── a function, or a class implementing NestMiddleware (can inject providers)
│   ├── bound in a module's configure(): consumer.apply(...).exclude(...).forRoutes(...)
│   ├── may end the response itself (then nothing else runs)
│   └── Fastify adapter: receives Node's IncomingMessage; url is relative to the mount path
├── Metadata: labels on classes/methods, read at request time
│   ├── SetMetadata('roles', ['admin'])   or   Reflector.createDecorator<string>()
│   └── Reflector: get, getAllAndOverride (method wins), getAllAndMerge (both)
├── Parameter decorators: createParamDecorator((data, ctx) => value) → @CurrentUser('subject')
├── Composition: applyDecorators(Roles('admin'), RequirePermission('x'), Header(...)) → @AdminRoute('x')
└── Security design: global guard + @Public() is secure by default; @UseGuards per controller is not
```

---

## 2. Middleware

### 2.1 What it is

- **Technical:** a function `(req, res, next) => void` (or a class implementing `NestMiddleware` with a `use(req, res, next)` method) that Nest runs for matching routes **before** guards, interceptors and pipes. It must either call `next()` or finish the response.
- **Plain words:** the doorman at the building entrance. They see everyone who walks in and can turn people away, but they don't know which office each person is going to. That's decided later, at the reception desk (routing to a handler).

```ts
// a function middleware
function timingMiddleware(req, res, next) { /* ... */ next(); }

// a class middleware: can inject providers through the constructor
@Injectable()
class TenantMiddleware implements NestMiddleware {
  use(req: any, res: any, next: () => void) {
    if (req.headers['x-tenant'] === 'blocked') {
      res.statusCode = 403; res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ blockedBy: 'TenantMiddleware' }));
      return;                       // next() not called: guards and handler never run
    }
    req.tenant = req.headers['x-tenant'] ?? 'default';
    next();
  }
}
```

### 2.2 Binding middleware to routes

Middleware isn't a decorator. A module binds it in `configure()`:

```ts
@Module({ controllers: [CasesController], providers: [TenantMiddleware] })
class CasesModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(timingMiddleware, TenantMiddleware)                // run in this order
      .exclude({ path: 'cases/health', method: RequestMethod.GET })   // except here
      .forRoutes(CasesController);                                     // for every route of this controller
  }
}
```

| Method | Plain meaning | Accepts |
|---|---|---|
| `apply(a, b, ...)` | which middleware, in order | functions and classes |
| `forRoutes(...)` | where | a controller class, a path string (`'cases/*'`), or `{ path, method }` |
| `exclude(...)` | except where | path strings or `{ path, method }` |

`app.use(fn)` in `main.ts` registers **global** middleware (for every request, even unmatched URLs).

### 2.3 What middleware can see, and what it can't (measured)

From the demo, `GET /cases/mine` with headers `x-user`, `x-roles`, `x-tenant: bank-au`:

```text
function middleware: req is Request, has .url=/, has .user=false
class middleware: x-tenant=bank-au
guard: handler=CasesController.mine public=false roles(override)=["agent"] ...
handler: mine
→ 200 {"subject":"arjun","tenant":"bank-au"}
```

And with `x-tenant: blocked`:

```text
function middleware: ...
class middleware: x-tenant=blocked
→ 403 {"blockedBy":"TenantMiddleware"}          ← no guard line, no handler line
```

Four facts to remember:

1. **Middleware runs before guards.** It can't rely on `req.user`: `has .user=false`. The guard creates the user later.
2. **Middleware doesn't know the handler.** There's no `ExecutionContext`, so it can't read route metadata (`@Public()`, `@Roles()`). That's why authorization belongs in guards, not middleware.
3. **Middleware can short-circuit.** Ending the response skips everything else, including guards and exception filters. (The 403 body above is plain JSON written by hand, not Nest's standard error shape.)
4. **`exclude` and `forRoutes` work on URLs.** `/cases/health` had no middleware lines; the guard ran directly.

### 2.4 Middleware under Fastify: three surprises

This project uses the Fastify adapter, where Nest runs middleware through Fastify's `@fastify/middie` compatibility layer. Measured on a **real** listening server (not `inject()`):

```text
middleware saw {"ctor":"IncomingMessage","url":"/","originalUrl":"/cases/mine"}
handler        {"handlerSees":"Request","rawTenant":"bank-au","wrapperTenant":null,"url":"/cases/mine"}
```

| Surprise | Explanation | Consequence |
|---|---|---|
| `req` is Node's `IncomingMessage`, not a Fastify request | middie gives middleware the raw Node objects, Express-style. (Under `app.inject()` the class name is `Request` from the test library, but it's still the raw request.) | No `req.query`, `req.body` or `reply.send()`. Use `res.statusCode`, `res.setHeader`, `res.end`. |
| `req.url` is `/`, not `/cases/mine` | path-mounted middleware sees the URL **relative to its mount point**; the full path is `req.originalUrl`. | Logging `req.url` in middleware logs the wrong path. |
| `req.tenant` set in middleware is **not** on the request the handler sees | handlers and guards get the `FastifyRequest` wrapper; middleware decorated the raw object underneath. | Read it as `request.raw.tenant` (the demo's `@Tenant()` decorator does exactly this). |

This is why Fastify-based Nest apps (including this one) often use **Fastify hooks** (`addHook('onRequest', ...)`) instead of Nest middleware for cross-cutting work: hooks receive the real `FastifyRequest` and `FastifyReply`. See the [code trace](code-walkthrough.md#1-no-nest-middleware-fastify-hooks-instead).

### 2.5 When to use middleware

| Use middleware for | Use something else for |
|---|---|
| things that don't need to know the handler: request IDs, logging the raw request, body-size checks, legacy Express-style libraries | authentication and authorization → **guards** (they see the handler and its metadata) |
| cheap rejects before routing work | input validation → **pipes** |
| | response shaping, timing that includes the handler → **interceptors** |

---

## 3. Metadata: labels on routes

### 3.1 The idea

- **Technical:** decorators like `SetMetadata(key, value)` store a value on a class or method using `Reflect.defineMetadata`. At request time, a guard or interceptor reads it with `Reflector`, using `context.getHandler()` (the method) and `context.getClass()` (the controller).
- **Plain words:** sticky labels on office doors ("staff only", "managers only"). The receptionist (guard) reads the label on the door you're heading to before letting you in.

```ts
const Public = () => SetMetadata('isPublic', true);
const Roles = (...roles: string[]) => SetMetadata('roles', roles);
const RequirePermission = Reflector.createDecorator<string>();   // Nest 10+: typed, no key string
```

`Reflector.createDecorator<T>()` returns a decorator **and** serves as its own lookup key: `reflector.get(RequirePermission, handler)` is typed as `string | undefined`. It removes the classic bug of writing `'role'` in one place and `'roles'` in another.

### 3.2 Reading it: `get`, `getAllAndOverride`, `getAllAndMerge`

The demo controller has `@Roles('agent')` on the **class**, and some methods add their own `@Roles(...)`:

```ts
@Controller('cases') @Roles('agent')
class CasesController {
  @Get('health') @Public() health() {}
  @Get('mine') mine() {}
  @Get('admin') @AdminRoute('config:write') admin() {}      // includes Roles('admin')
  @Get('supervisors') @Roles('supervisor') supervisors() {}
}
```

What the guard read (measured):

| Route | `getAllAndOverride('roles', [handler, class])` | `getAllAndMerge('roles', [handler, class])` |
|---|---|---|
| `mine` (no method label) | `["agent"]` (from the class) | `["agent"]` |
| `admin` | `["admin"]` (method **wins**) | `["admin","agent"]` (both) |
| `supervisors` | `["supervisor"]` | `["supervisor","agent"]` |
| `ForgottenController.run` (no labels) | `undefined` | `[]` |

| Method | Returns | Use when |
|---|---|---|
| `reflector.get(key, target)` | the value on one target | you only label methods |
| `getAllAndOverride(key, [handler, class])` | the first defined value, in the order given | a method label should **replace** the class default (most common) |
| `getAllAndMerge(key, [handler, class])` | arrays concatenated, objects merged | labels should **add up** (for example required scopes) |

The order of the targets array matters: `[handler, class]` means "method first". Swap it and the class wins.

### 3.3 A global guard that reads metadata

```ts
@Injectable()
class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}
  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>('isPublic', targets)) return true;
    const req = context.switchToHttp().getRequest();
    if (!req.headers['x-user']) throw new UnauthorizedException('No user');
    req.user = { subject: req.headers['x-user'], roles: String(req.headers['x-roles'] ?? '').split(',').filter(Boolean) };
    const roles = this.reflector.getAllAndOverride<string[]>('roles', targets);
    if (roles && !roles.some((r) => req.user.roles.includes(r))) throw new ForbiddenException(`Needs one of ${roles.join(', ')}`);
    return true;
  }
}

@Module({ imports: [CasesModule], providers: [{ provide: APP_GUARD, useClass: AuthGuard }] })
class AppModule {}
```

`APP_GUARD` registers the guard **globally through DI**, so it can inject `Reflector` (and anything else). Measured:

```text
GET /cases/health                         → 200   (public: guard returned true immediately)
GET /cases/mine                           → 401 "No user"
GET /cases/admin    as agent              → 403 "Needs one of admin"
GET /cases/admin    as admin              → 200   [cache-control: no-store]
GET /cases/supervisors as agent           → 403 "Needs one of supervisor"
GET /forgotten      (a controller with no decorators at all) → 401
```

### 3.4 Secure by default vs opt-in (the design lesson)

The same `/forgotten` controller, in an app **without** `APP_GUARD`, where only `OldStyleController` has `@UseGuards(AuthGuard)`:

```text
GET /old-style  → 401
GET /forgotten  → 200 {"reachable":"yes, without any guard on this controller"}
```

| Style | How a route becomes protected | Failure mode when someone forgets |
|---|---|---|
| **Opt-in**: `@UseGuards(AuthGuard)` on each controller (this project) | the developer remembers the decorator | the new controller is **public**: fails open |
| **Opt-out**: `APP_GUARD` + `@Public()` | automatic | the new public route returns 401 until someone adds `@Public()`: fails **closed** |

For a bank, failing closed is the right default. This project currently uses opt-in. The [code trace](code-walkthrough.md#3-guards-are-opt-in-here-17-controllers-checked) checks all 17 controllers and sketches the migration.

---

## 4. Custom parameter decorators

### 4.1 `createParamDecorator`

- **Technical:** `createParamDecorator((data, ctx: ExecutionContext) => value)` creates a parameter decorator whose value is computed per request. `data` is whatever you pass in the parentheses.
- **Plain words:** a little helper that fetches one thing for your method, so the method doesn't have to dig through the whole request.

```ts
export const CurrentUser = createParamDecorator((field: string | undefined, ctx: ExecutionContext) => {
  const user = ctx.switchToHttp().getRequest().user;
  return field ? user?.[field] : user;
});

@Get('mine') mine(@CurrentUser('subject') subject: string) { ... }        // → "arjun"
@Get('admin') admin(@CurrentUser() user: UserContext) { ... }             // → the whole object
```

Benefits over `@Req() request` + `request.user!`:

| | `@Req()` | `@CurrentUser()` |
|---|---|---|
| The handler depends on | the whole HTTP request (Fastify types) | just the user |
| Unit-testing the handler | build a fake request | pass a plain object |
| Non-null assertion `!` | needed everywhere | handled once, inside the decorator |
| Pipes | not pipeable | pipeable (`type: 'custom'`, [Lesson 11](../11-pipes-in-depth/README.md#29-custom-parameter-decorators-and-pipes)) |

### 4.2 Decorators run after guards

A parameter decorator's factory runs while Nest builds the handler's arguments, which is after guards and interceptors (before-part). So `@CurrentUser()` can safely read what the guard put on the request. Middleware can't (§2.3).

### 4.3 Passing pipes to a custom decorator

```ts
@Post() create(@IdempotencyKey(new ParseIdempotencyKeyPipe()) key: string) {}
```

Arguments after the `data` value are pipes, and they run on the decorator's output.

---

## 5. Composing decorators: `applyDecorators`

```ts
const AdminRoute = (permission: string) =>
  applyDecorators(Roles('admin'), RequirePermission(permission), Header('Cache-Control', 'no-store'));

@Get('admin') @AdminRoute('config:write') admin() {}
```

Measured: the guard saw `roles(override)=["admin"]` and `permission=config:write`, and the response carried `cache-control: no-store`. One decorator now expresses a policy ("an admin route: admin role, this permission, never cached") that would otherwise be three lines, repeated and drifting apart.

`applyDecorators` accepts any class, method or property decorators, including `UseGuards`, `UseInterceptors`, `HttpCode` and Swagger's `ApiBearerAuth`.

---

## 6. `ExecutionContext` in one table

| Method | Returns | Used for |
|---|---|---|
| `getHandler()` | the method that will run (`CasesController.prototype.admin`) | method metadata |
| `getClass()` | the controller class | class metadata |
| `getType()` | `'http'`, `'rpc'` or `'ws'` | one guard for several transports |
| `switchToHttp().getRequest()` / `.getResponse()` | the adapter's request/reply (`FastifyRequest`/`FastifyReply` here) | reading headers, setting `user` |
| `getArgs()` | the raw handler arguments | rarely needed |

---

## 7. See it happen

```bash
cd docs/learn-nestjs/examples
npx tsc -p tsconfig.compiled.json && node .build/decorators-demo.js
```

✅ Section A prints the 8 requests above with their middleware, guard and handler lines; section B prints `/old-style → 401` and `/forgotten → 200`.

Experiments:

1. Move `exclude(...)` so it excludes `cases/mine`, and see the middleware lines disappear for that route only.
2. Change `[context.getHandler(), context.getClass()]` to `[context.getClass(), context.getHandler()]` in the guard: `/cases/admin` as admin now gets **403**, because the class's `agent` label wins.
3. In `@Tenant()`, read `getRequest().tenant` instead of `.raw.tenant`: the response's `tenant` becomes missing (on a real server).

---

## 8. Rules to remember

1. Middleware runs first and knows only the URL. Never put authorization there.
2. Under Fastify, middleware gets the raw Node request; data it attaches lives on `request.raw`.
3. Route metadata is read with `Reflector`, using `[handler, class]` so the method can override the class.
4. Prefer `Reflector.createDecorator<T>()` over string keys.
5. Register global guards with `APP_GUARD` so they can inject `Reflector` and other providers.
6. Secure by default: a global guard plus `@Public()` fails closed; per-controller guards fail open.
7. Replace `@Req()` + `request.user!` with a `@CurrentUser()` decorator.
8. Name a policy once with `applyDecorators`.

---

## 9. Questions

1. Why can't middleware decide whether a route needs an admin?
2. A middleware sets `req.requestStart = Date.now()`. Where does a guard find it with the Fastify adapter?
3. What's the difference between `getAllAndOverride` and `getAllAndMerge`? Give an example where merging is right.
4. Why register the guard with `APP_GUARD` rather than `app.useGlobalGuards(new AuthGuard())`?
5. Explain "fails open" vs "fails closed" for route protection.
6. When does a `createParamDecorator` factory run relative to the guard?
7. What does `applyDecorators` give you that a code comment doesn't?
8. A middleware calls `res.end()` without `next()`. Which later layers run?

## 10. Exercise

Design `@RequirePermission('ticket:assign')` for this project:

1. Define it with `Reflector.createDecorator<Permission>()`.
2. Extend a global guard so that, after authentication, it calls `policy.assertPermission(user, permission)` when the label exists.
3. Decide: which checks from `TicketsService.assign` could move to the decorator, and which must stay in the service? Why?

---

## 11. Answers

1. Middleware runs before routing to a handler and has no `ExecutionContext`, so it can't read the handler's metadata. It only knows the URL.
2. On `request.raw.requestStart`: middleware decorated the raw `IncomingMessage`; guards get the `FastifyRequest` wrapper.
3. Override returns the first defined value in the targets list (method replaces class). Merge concatenates arrays and merges objects. Merge is right when both levels add requirements, such as a controller requiring `ticket:read` and a method also requiring `ticket:assign`.
4. `APP_GUARD` creates the guard inside DI, so its constructor can receive `Reflector`, `PolicyService` and so on, and it's part of the module graph (present in tests that build the module). `new AuthGuard()` in `main.ts` must be given its dependencies by hand.
5. Fails open: forgetting the protection leaves the route accessible. Fails closed: forgetting leaves it inaccessible until fixed. Global guard + `@Public()` fails closed.
6. After: parameter decorators are evaluated while arguments are built, after guards and interceptors' before-part.
7. It's executable: one name applies the same set of decorators everywhere, and changing the definition changes every route. A comment can be ignored or go stale.
8. None: no guard, interceptor, pipe, handler or exception filter. The middleware's response is final.

Exercise discussion: the decorator can carry the **permission** check (it depends only on the user's roles, known after authentication). Queue scope, entity/country scope, sensitivity and the "is the ticket stale?" check need the loaded ticket and must stay in the service, inside the transaction. That split (declarative coarse permission, imperative row policy) is what [authorization policy](../../auth/authorization-policy.md) describes.

---

## 12. Glossary

| Term | Plain meaning |
|---|---|
| Middleware | Code run for matching URLs before guards; knows the request, not the handler |
| `MiddlewareConsumer` | The builder used in `configure()` to bind middleware to routes |
| middie | Fastify's plugin that lets Express-style middleware run; gives middleware raw Node objects |
| Metadata | A value attached to a class or method at definition time |
| `SetMetadata` | The basic decorator that stores a key/value label |
| `Reflector` | The service that reads labels at request time |
| `APP_GUARD` | A provider token that registers a global guard through DI |
| Secure by default | Everything is protected unless explicitly marked public |
| Parameter decorator | A decorator that supplies one handler argument |
| `applyDecorators` | Combine several decorators into one named decorator |

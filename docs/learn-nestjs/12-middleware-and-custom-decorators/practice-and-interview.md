# Lesson 12 practice and interview drill

Lesson navigation: [core chapter](README.md) · [repository code trace](code-walkthrough.md) · **practice and interview drill** · [course index](../README.md)

---

## 1. Predict the result

```ts
@Controller('reports') @Roles('auditor')
class ReportsController {
  @Get('daily') daily() {}
  @Get('export') @Roles('admin') export() {}
  @Get('status') @Public() status() {}
}
```

A global guard uses `getAllAndOverride('roles', [handler, class])` and `getAllAndOverride('isPublic', [handler, class])`.

| # | Request | Prediction |
|---|---|---|
| 1 | `GET /reports/status`, no token | |
| 2 | `GET /reports/daily` as an `auditor` | |
| 3 | `GET /reports/export` as an `auditor` | |
| 4 | `GET /reports/export` as an `admin` | |
| 5 | same as 3, but the guard uses `getAllAndMerge` and requires **all** listed roles | |

<details><summary>Answers</summary>

1. 200: public, the guard returns `true` before looking for a token.
2. 200: no method label, so the class's `auditor` applies.
3. 403: the method's `admin` overrides the class's `auditor`.
4. 200.
5. 403 for an auditor and for an admin unless one user has **both** roles: merge gives `["admin","auditor"]`. Merge semantics change the policy, so choose deliberately.

</details>

## 2. Find the bug: the user that isn't there

```ts
@Injectable()
export class AuditUserMiddleware implements NestMiddleware {
  use(req: any, _res: any, next: () => void) {
    console.log('request by', req.user.subject);
    next();
  }
}
```

<details><summary>Answer</summary>

Middleware runs before guards, so `req.user` is `undefined` and this throws `TypeError: Cannot read properties of undefined`. Under Fastify it's also the raw request, which the guard never touches. Log the user in an **interceptor** (after guards) or in the guard itself.

</details>

## 3. Find the bug: metadata that never matches

```ts
export const Roles = (...r: string[]) => SetMetadata('role', r);
// in the guard:
const required = this.reflector.get<string[]>('roles', context.getHandler());
```

<details><summary>Answer</summary>

Key mismatch: `'role'` vs `'roles'`, so `required` is always `undefined` and the guard lets everyone through. Use `Reflector.createDecorator<string[]>()`, where the decorator itself is the key, or export one constant for both sides. Also: `get(..., getHandler())` ignores class-level labels; use `getAllAndOverride` with `[handler, class]`.

</details>

## 4. Find the bug: middleware data lost on Fastify

```ts
consumer.apply((req, _res, next) => { req.startedAt = Date.now(); next(); }).forRoutes('*');
// interceptor:
const ms = Date.now() - context.switchToHttp().getRequest().startedAt;   // NaN
```

<details><summary>Answer</summary>

Under the Fastify adapter, middleware receives the raw `IncomingMessage`; the interceptor gets the `FastifyRequest` wrapper. Read `getRequest().raw.startedAt`, or better, measure in the interceptor itself, or use a Fastify `onRequest` hook that writes to the Fastify request.

</details>

## 5. Design: where does it go?

Middleware, Fastify hook, guard, interceptor, pipe, decorator? Decide, then check.

1. Add a correlation ID to every request, including 404s.
2. Reject requests for admin routes from non-admins.
3. Measure handler time per route template.
4. Make `@Get('export')` always `Cache-Control: no-store` and admin-only.
5. Give handlers the current user without `@Req()`.
6. Reject bodies larger than 1 MiB.

<details><summary>Answer</summary>

1. Fastify `onRequest` hook (every request, real request object; Nest middleware wouldn't run for unmatched URLs).
2. Guard with route metadata.
3. Interceptor (it wraps the handler and knows the route; the project's `HttpMetricsInterceptor` does this).
4. `applyDecorators(Roles('admin'), Header('Cache-Control', 'no-store'))`.
5. `createParamDecorator` → `@CurrentUser()`.
6. The HTTP adapter's body limit (`bodyLimit` in the Fastify adapter options; this project's `MAX_BODY_BYTES`), before any Nest code.

</details>

## 6. Interview answer at three depths

### 30 seconds

> "Middleware runs first and only knows the URL, so I use it, or on Fastify a hook, for request-wide concerns like context and IDs, never for authorization. Authorization goes in guards, which can read route metadata through `Reflector`. I attach that metadata with decorators like `@Public()` or `@Roles()`, compose them with `applyDecorators`, and give handlers clean inputs with `createParamDecorator`, like `@CurrentUser()`."

### Two minutes

> "In this codebase there's no Nest middleware at all. Because we run on Fastify, Nest middleware would receive the raw Node request, with a mount-relative URL, and anything it sets lives on `request.raw`. So request context is a Fastify `onRequest` hook that opens an `AsyncLocalStorage` scope; the guard later adds the token ID and `acr`, and the audit service reads them. Security plugins are Fastify plugins too. Authentication is a guard attached per controller, which works but fails open: a new controller without `@UseGuards` would be public. I'd make it secure by default with an `APP_GUARD` that reads `@Public()` and `@CustomerRoute()` labels via `getAllAndOverride([handler, class])`, so the method label beats the class one, and add a test that every route is either guarded or explicitly public."

### Code-level follow-up

> "Two more refactors I'd point to: `request.user!` appears 50 times, so a `@CurrentUser()` decorator removes the Fastify dependency and the non-null assertions, and turns a missing user into one explicit 401. And `@Header('Cache-Control', 'no-store')` repeats 12 times on personal-data routes, so `applyDecorators` gives that rule a name. Row-level policy stays in services, because it needs the ticket inside the transaction; only coarse permissions belong in metadata."

## 7. Common follow-ups

| Question | Answer |
|---|---|
| Middleware vs interceptor? | Middleware: before routing, no handler knowledge, can't see the response stream. Interceptor: wraps the handler with an RxJS stream, sees the result and errors, knows the handler. |
| Can a guard be async? | Yes: return `Promise<boolean>` or an `Observable<boolean>`. `AuthGuard.canActivate` is async (JWKS, introspection). |
| What happens if a guard returns `false`? | Nest throws `ForbiddenException('Forbidden resource')`: a generic 403. Throwing your own exception gives a better message or a 401. |
| Global middleware? | `app.use(fn)` in `main.ts`, or `forRoutes('*')`. |
| Can middleware be async? | Yes: call `next()` when done, or `next(error)` to fail. |
| Where does Swagger fit? | Its decorators (`@ApiTags`, `@ApiBearerAuth`) are metadata too, and compose well with `applyDecorators`. |

## 8. Hands-on exercise

1. Run the demo and read the trace lines for each request.
2. Add `@RequirePermission('cases:read')` to `CasesController.mine` and make the guard reject a user without an `x-perms` header containing it.
3. Write a test that lists all routes and fails if any route has neither a guard nor `@Public()`. (Hint: `app.get(DiscoveryService)` lists controllers; `Reflector` reads their labels.)

## 9. Self-assessment

- [ ] I can explain why authorization doesn't belong in middleware.
- [ ] I can describe the three Fastify middleware surprises.
- [ ] I can write `@Public()`, `@Roles()` and a global guard that honours both.
- [ ] I can explain `getAllAndOverride` vs `getAllAndMerge` with an example.
- [ ] I can argue for secure by default using this repository's 17 controllers.

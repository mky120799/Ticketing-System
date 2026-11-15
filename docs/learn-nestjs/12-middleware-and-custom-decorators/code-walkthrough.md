# Lesson 12 code walkthrough: middleware, metadata and decorators in this repository

Lesson navigation: [core chapter](README.md) · **repository code trace** · [practice and interview drill](practice-and-interview.md) · [course index](../README.md)

The interesting thing about this codebase is what it **doesn't** use: no Nest middleware, no `SetMetadata`, no `Reflector`, no custom parameter decorators. Each absence was either a deliberate choice or a gap, and knowing which is which is what makes an interview answer convincing.

---

## 1. No Nest middleware: Fastify hooks instead

Cross-cutting request work is done with a **Fastify hook**, registered in [main.ts#L19](../../../apps/api/src/main.ts#L19) and defined in [request-context.ts#L18-L23](../../../apps/api/src/audit/request-context.ts#L18-L23):

```ts
export const requestContext = new AsyncLocalStorage<RequestAuditContext>();

export function registerRequestContext(fastify: FastifyInstance): void {
  fastify.addHook('onRequest', (request, _reply, done) => {
    const userAgent = typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'].slice(0, 200) : undefined;
    requestContext.run({ ip: request.ip, userAgent }, done);
  });
}
```

Line by line:

| Part | Plain meaning |
|---|---|
| `AsyncLocalStorage` | Node's "per-request global": a value available anywhere in the async call chain started inside `run()`, without passing it as an argument. |
| `addHook('onRequest', ...)` | Run for **every** request, first, before Nest routing. |
| `request.ip` | The client IP as Fastify computed it, honouring `TRUST_PROXY`. Middleware would get the raw socket and have to parse `X-Forwarded-For` itself. |
| `.slice(0, 200)` | Bound attacker-controlled input before storing it in audit events. |
| `requestContext.run(store, done)` | Start the async context and continue the request **inside** it, so every later step (guard, service, `AuditService`) sees the same store. |

Who reads it later:

- the guard adds identity facts once the token is verified ([auth.guard.ts#L66-L71](../../../apps/api/src/auth/auth.guard.ts#L66-L71));
- `AuditService` copies IP, user agent, token ID and `acr` into every audit event ([audit.service.ts#L21](../../../apps/api/src/audit/audit.service.ts#L21)).

### Why a hook and not `NestMiddleware`

| Concern | Nest middleware under Fastify | Fastify `onRequest` hook |
|---|---|---|
| Request object | raw `IncomingMessage` (lesson §2.4) | real `FastifyRequest` with `ip`, `id` |
| Client IP behind a proxy | parse headers yourself | `request.ip` (with `trustProxy`) |
| Coverage | only routes bound with `forRoutes` | every request, including 404s and preflights |
| `AsyncLocalStorage.run` wrapping the rest | works if `next` is called inside `run` | works: `run(store, done)` |

Security plugins follow the same logic: Helmet and rate limiting are **Fastify plugins** ([main.ts#L17-L18](../../../apps/api/src/main.ts#L17-L18)), not Express-style middleware, so they run natively on Fastify's request lifecycle.

**Rule for this codebase:** need it for every request and don't need the handler → a Fastify hook or plugin. Need the handler or its metadata → a guard or interceptor.

---

## 2. Identity is set by a guard, not middleware

[auth.guard.ts#L45-L78](../../../apps/api/src/auth/auth.guard.ts#L45-L78), abridged:

```ts
async canActivate(context: ExecutionContext): Promise<boolean> {
  const request = context.switchToHttp().getRequest<FastifyRequest>();
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith("Bearer ")) throw new UnauthorizedException("Missing bearer access token");
  ...
  const { payload } = await jwtVerify(authorization.slice(7), this.jwks, { issuer, audience, algorithms: [...] });
  assertAllowedClient(payload);
  await assertTokenActive(authorization.slice(7));
  request.user = this.toUserContext(payload, await lookupEntitlements(...));
  ...
  request.correlationId = this.headerValue(request.headers["x-correlation-id"]) ?? crypto.randomUUID();
  return true;
}
```

Why a guard is the right home:

1. A guard runs **after** routing, so a 404 for an unknown URL costs no token verification.
2. A guard's exception (`UnauthorizedException`) goes through Nest's exception layer and the denied-audit interceptor, so refusals are recorded consistently ([Lesson 5](../05-interceptors-and-exceptions/README.md)).
3. A guard **can** read route metadata, which the "secure by default" design below needs.

One honest oddity: the correlation ID is assigned in the guard, so unauthenticated and public requests never get one. A Fastify `onRequest` hook (next to the request context) would give every request an ID, including 401s.

---

## 3. Guards are opt-in here: 17 controllers checked

Every controller, with how it's protected:

| Controller | Protection | Intentional? |
|---|---|---|
| `tickets`, `configuration`, `me`, `compliance`, `operations/outbox`, `directory`, `intake`, `dashboard`, `integrations`, `configuration/workflows`, `audit`, `events`, `notifications` (13) | `@UseGuards(AuthGuard)` on the class | yes |
| `portal` | `@UseGuards(PortalAuthGuard)` ([portal.controller.ts#L11](../../../apps/api/src/portal/portal.controller.ts#L11)) | yes: customer tokens |
| `health` | none | yes: probes must not need a token |
| `metrics` | none at Nest level; checks its own bearer `METRICS_TOKEN` | yes |
| `upload` | none at Nest level; checks the `x-upload-token` header in the service | yes: customers without an account |

Today that's correct. The risk is the **next** controller: if someone adds `@Controller('reports')` and forgets `@UseGuards`, it's public. The demo proved the difference: `/forgotten` returned **200** without a global guard and **401** with one.

### Migration sketch: secure by default

```ts
// auth/public.decorator.ts
export const Public = Reflector.createDecorator<true>();             // health, metrics, upload
export const CustomerRoute = Reflector.createDecorator<true>();      // portal

// auth/global-auth.guard.ts
@Injectable()
export class GlobalAuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly staff: AuthGuard, private readonly customers: PortalAuthGuard) {}
  canActivate(context: ExecutionContext) {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride(Public, targets)) return true;
    if (this.reflector.getAllAndOverride(CustomerRoute, targets)) return this.customers.canActivate(context);
    return this.staff.canActivate(context);
  }
}

// app.module.ts
providers: [{ provide: APP_GUARD, useClass: GlobalAuthGuard }]
```

Then delete the 14 `@UseGuards(...)` lines and add `@Public()` to the three public controllers and `@CustomerRoute()` to the portal. A unit test can list every route in the router and assert it's either guarded or explicitly public.

Trade-off to mention: `APP_GUARD` also runs for SSE and every other route, so a guard that's expensive (introspection call, entitlement lookup) is now paid on public routes **only up to the `Public` check**, which returns first. Order the checks accordingly.

---

## 4. `request.user!` in 50 places: a `@CurrentUser()` candidate

Typical handler ([tickets.controller.ts#L75-L80](../../../apps/api/src/tickets/tickets.controller.ts#L75-L80)):

```ts
@Get(":ticketId") get(
  @Req() request: FastifyRequest,
  @Param("ticketId") ticketId: string,
) {
  return this.tickets.get(request.user!, ticketId, request.correlationId!);
}
```

```bash
grep -rn "request.user!" apps/api/src | wc -l      # 50
```

With two small decorators:

```ts
export const CurrentUser = createParamDecorator((_d: unknown, ctx: ExecutionContext): UserContext => {
  const user = ctx.switchToHttp().getRequest<FastifyRequest>().user;
  if (!user) throw new UnauthorizedException();     // one place instead of 50 non-null assertions
  return user;
});
export const CorrelationId = createParamDecorator((_d: unknown, ctx: ExecutionContext) =>
  ctx.switchToHttp().getRequest<FastifyRequest>().correlationId ?? randomUUID());

@Get(":ticketId") get(@CurrentUser() user: UserContext, @Param("ticketId", ParseUUIDPipe) ticketId: string, @CorrelationId() cid: string) {
  return this.tickets.get(user, ticketId, cid);
}
```

What improves: handlers no longer depend on Fastify types; the `!` assertions (which would hide a missing guard as a runtime `TypeError`) become one explicit 401; controller unit tests pass plain objects.

---

## 5. Repeated decorators: an `applyDecorators` candidate

```bash
grep -rln "Cache-Control', 'no-store'" apps/api/src
# metrics/metrics.controller.ts  uploads/uploads.controller.ts  compliance/compliance.controller.ts  portal/portal.controller.ts
```

`@Header('Cache-Control', 'no-store')` appears 12 times, for example on every portal route ([portal.controller.ts#L14-L18](../../../apps/api/src/portal/portal.controller.ts#L14-L18)). These are responses with personal data that must never be stored by a browser or proxy cache. A named decorator documents the **reason**, and makes "every customer route is no-store" a one-line review check:

```ts
export const PersonalData = () => applyDecorators(Header('Cache-Control', 'no-store'));
export const CustomerEndpoint = () => applyDecorators(CustomerRoute(), PersonalData());
```

Alternatively, an interceptor could set the header for a whole controller. Choose the decorator when it's per-route intent, and the interceptor when it's a blanket rule.

---

## 6. Permissions: imperative today, declarative possible

Permissions are checked inside services, for example `this.policy.assertPermission(user, 'ticket:create')` at the top of [TicketsService.create](../../../apps/api/src/tickets/tickets.service.ts#L31-L32), implemented in [policy.service.ts#L18](../../../apps/api/src/auth/policy.service.ts#L18).

| | Imperative (today) | Declarative (`@RequirePermission('ticket:create')` + guard) |
|---|---|---|
| Where you read the rule | inside the service method | on the route, next to the URL |
| Runs before | — | pipes and the handler (cheaper refusal) |
| Works for non-HTTP callers (workers, scripts) | ✅ the service enforces it | ❌ only HTTP routes have guards |
| Row-level scope (queue, entity, sensitivity) | ✅ | ❌ needs the loaded row: stays in the service |

**A trap to check before moving any 403 into a guard (measured):** this project records refused access with `DeniedAuthorizationInterceptor`, an interceptor that catches 403s ([Lesson 13](../13-exception-filters/README.md#7-interceptor-or-filter-who-sees-which-error)). Guards run **before** interceptors, so a `ForbiddenException` thrown by a guard never passes through it. In a test app, a guard's 403 printed `interceptor saw NOTHING`, while a service's 403 was seen. A declarative permission guard would therefore silently stop the "authorization denied" audit events, unless the guard writes them itself or the auditing moves to an exception filter (filters see guard errors too).

The best of both: keep `assertPermission` in services (defence in depth, and the only check for non-HTTP callers), and **add** a declarative permission label so the route table documents and enforces coarse access early. That's the exercise in the [chapter](README.md#10-exercise).

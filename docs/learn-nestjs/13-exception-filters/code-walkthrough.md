# Lesson 13 code walkthrough: how this repository fails

Lesson navigation: [core chapter](README.md) · **repository code trace** · [practice and interview drill](practice-and-interview.md) · [course index](../README.md)

This project registers **no** exception filter. Everything goes through Nest's default handler. This trace shows what that gives you, the two places where the API extends the error contract, the interceptor that audits refusals and its blind spot, how the browser consumes errors, and where a filter would close real gaps.

---

## 1. The default handler is the whole error layer

```bash
grep -rn "@Catch\|APP_FILTER\|useGlobalFilters" apps/api/src     # no results
```

So, for every request:

| Thrown | Response |
|---|---|
| any `HttpException` subclass | its status and body |
| anything else (driver errors, `TypeError`, timeouts) | `500 {"statusCode":500,"message":"Internal server error"}`, logged under `ExceptionsHandler` |

That's a sound default for a security-sensitive API: unknown failures leak nothing to the client. The cost is that **expected** database outcomes become 500s too (§4).

---

## 2. Two places the contract carries a machine-readable `code`

### `step_up_required`: re-authenticate before a sensitive action

[token-checks.ts#L87](../../../apps/api/src/auth/token-checks.ts#L87):

```ts
if (!strongEnough && !recentEnough) throw new ForbiddenException({ statusCode: 403, error: 'Forbidden', code: 'step_up_required', message: `Please sign in again ...` });
```

Thrown with an **object**, so the body is exactly that object (chapter §2). The console's API client reacts to the code, not the message, at [apps/web/src/api.ts#L74](../../../apps/web/src/api.ts#L74):

```ts
if (body.code === 'step_up_required') window.dispatchEvent(new CustomEvent('step-up-required'));
```

The UI then sends the user through a fresh login. The message can be reworded or translated without breaking that flow, which is the point of a `code`.

### `stale_ticket`: optimistic concurrency

[tickets.service.ts#L370](../../../apps/api/src/tickets/tickets.service.ts#L370):

```ts
if (expectedUpdatedAt && new Date(expectedUpdatedAt).getTime() !== ticket.updated_at.getTime())
  throw new ConflictException({ statusCode: 409, error: 'Conflict', code: 'stale_ticket', message: 'This ticket was changed by someone else...' });
```

409 is the right status: the request was valid but conflicts with the resource's current state. Both object-style throws repeat `statusCode` and `error` by hand to keep the shape consistent with Nest's string form; a small helper (or the problem+json filter) would make that impossible to forget.

### The web side

[api.ts#L62](../../../apps/web/src/api.ts#L62) defines `ApiError`, which carries the status and parsed body so React Query hooks can branch on `status` and `code`. The fewer shapes the API emits, the simpler that client stays.

---

## 3. The denied-audit interceptor, and its blind spot

[denied-authorization.interceptor.ts#L10-L22](../../../apps/api/src/audit/denied-authorization.interceptor.ts#L10-L22), registered globally as `APP_INTERCEPTOR` in [app.module.ts#L27](../../../apps/api/src/app.module.ts#L27):

```ts
intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
  return next.handle().pipe(catchError((error: unknown) => {
    const status = ... error.getStatus() ... : 500;
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    if (status === 403 && request.user && request.correlationId) {
      const ticketId = (request.params as { ticketId?: string } | undefined)?.ticketId ?? 'not-applicable';
      return from(this.db.transaction((client) => this.audit.write(client, { ..., action: 'authorization.denied', targetId: ticketId, ... }))).pipe(
        mergeMap(() => throwError(() => error)),   // audit written: re-throw the ORIGINAL error
        catchError(() => throwError(() => error))  // audit failed: still re-throw the original error
      );
    }
    return throwError(() => error);
  }));
}
```

What it does well:

- **It re-throws the original error in both branches**, so the client always gets the real 403. An audit failure can't turn a refusal into a 500, or (worse) into a success.
- It writes the audit event in **its own transaction**, because the business transaction that threw has already rolled back. A denial must be recorded even though nothing else was.
- It requires `request.user`: unauthenticated 401s aren't "authorization denied" events.

Why it's an **interceptor**, not a filter: it needs to run *and then let the error continue* to the normal handler. A filter would have to produce the response itself.

**The blind spot (measured in the [chapter](README.md#7-interceptor-or-filter-who-sees-which-error)):** an interceptor's `catchError` never sees errors thrown by **guards**. Today that's fine, because every 403 is thrown by a service's `assertPermission` / `assertTicketAccess`, inside `next.handle()`. But the "declarative permission guard" idea from [Lesson 12](../12-middleware-and-custom-decorators/code-walkthrough.md#6-permissions-imperative-today-declarative-possible) would silently remove those audit events. If you move any 403 into a guard, move the auditing into a filter (filters see guard errors) or write the audit in the guard.

---

## 4. Where a filter would close real gaps

| Gap | Today | With the [PostgreSQL filter](README.md#5-a-postgresql-error-filter-the-useful-one) |
|---|---|---|
| `GET /v1/tickets/abc` (35 routes lack `ParseUUIDPipe`) | 500, logged as a server error | 400 `A value has the wrong format` |
| Two concurrent first uses of one idempotency key ([known race](../../tickets/create-read-search.md#24-the-idempotency-race-know-this-one)) | the loser gets 500 (`23505`) | 409 `This already exists`; better still, catch `23505` in the service and **replay** the stored response |
| `statement_timeout` (60 s) cancels a query (`57014`) | 500 | 503 `The request took too long`, a signal to retry later |
| Errors have no correlation ID | support must match timestamps | add `correlationId` to every error body |

The limitations list in [interview prep](../../interview-prep/README.md#honest-limitations-worth-volunteering) (#4 and #8) names exactly these two 500s.

### Where the filter would go

```ts
// app.module.ts
providers: [
  { provide: APP_INTERCEPTOR, useClass: DeniedAuthorizationInterceptor },
  { provide: APP_FILTER, useClass: GlobalProblemFilter },
]
```

Order note: interceptors see the error **first** (inside the handler pipeline), then it reaches the filter. The denied-audit interceptor keeps working unchanged, and the filter shapes the final response.

---

## 5. Logs: the other audience of errors

The API's logger redacts credentials from request logs ([main.ts#L15](../../../apps/api/src/main.ts#L15): `redact: ['req.headers.authorization', 'req.headers.cookie']`). But the default handler logs an unknown error's **message** verbatim, and the demo showed a connection-string password ending up in the log line. In this codebase:

- node-postgres messages can contain **user input** (`invalid input syntax for type uuid: "abc"`), so a crafted path can put attacker-chosen text into logs (log injection), bounded by the URL length.
- Constraint errors keep row values in `error.detail` (not logged by default, since only the message is).

Practical rules: don't build `Error` messages from secrets or personal data; give errors a `cause` instead of concatenating; and if a filter logs unknown errors, log the SQLSTATE and constraint name, not `detail`.

---

## 6. Test coverage of the error layer

E2E tests assert refusals at the boundary, for example 401 without a token in [unauthenticated.e2e-spec.ts](../../../apps/api/test/unauthenticated.e2e-spec.ts). What's not covered (and would be the first test to write with a filter): a request with a malformed ID returning 400, and a forced unique violation returning 409. Integration tests can force `23505` easily by inserting the same idempotency key twice.

# Lesson 13 practice and interview drill

Lesson navigation: [core chapter](README.md) · [repository code trace](code-walkthrough.md) · **practice and interview drill** · [course index](../README.md)

---

## 1. Predict the response

No custom filters (this project's setup):

| # | Code | Prediction |
|---|---|---|
| 1 | `throw new UnauthorizedException()` | |
| 2 | `throw new ForbiddenException({ code: 'step_up_required', message: 'Sign in again' })` | |
| 3 | `throw new Error('Ticket not found')` | |
| 4 | `await db.query('SELECT * FROM tickets WHERE id = $1', ['abc'])` | |
| 5 | A guard returns `false` | |

<details><summary>Answers</summary>

1. `401 {"message":"Unauthorized","statusCode":401}`. With no argument the message is the default description.
2. `403 {"code":"step_up_required","message":"Sign in again"}`: the object **is** the body, with no `statusCode` or `error` unless you include them (which is why the project's throws include them).
3. `500 {"statusCode":500,"message":"Internal server error"}`. A plain `Error` is unknown to Nest, whatever its message says. The message is logged.
4. 500: PostgreSQL raises `22P02`, node-postgres throws a plain `Error` with `code: '22P02'`.
5. `403 {"message":"Forbidden resource","error":"Forbidden","statusCode":403}`.

</details>

## 2. Predict which filter answers

```ts
@Catch() class AllFilter extends BaseExceptionFilter {}                         // registered with APP_FILTER
@Catch(HttpException) class HttpFilter implements ExceptionFilter { ... }
@Catch(QueryFailedError) class DbFilter implements ExceptionFilter { ... }       // QueryFailedError: TypeORM's error class (any class works)

@Controller('x') @UseFilters(HttpFilter)
class X {
  @Get('a') a() { throw new NotFoundException(); }
  @Get('b') @UseFilters(DbFilter) b() { throw new NotFoundException(); }
  @Get('c') @UseFilters(DbFilter) c() { throw new QueryFailedError('', [], new Error()); }
  @Get('d') d() { throw new TypeError('oops'); }
}
```

<details><summary>Answers</summary>

- `a`: `HttpFilter` (controller scope, matches).
- `b`: `HttpFilter`. The method's `DbFilter` is checked first but doesn't match a `NotFoundException`, so the search moves out to the controller.
- `c`: `DbFilter` (method scope, matches).
- `d`: `AllFilter` (only the global catch-all matches a `TypeError`) → `super.catch` → 500.

</details>

## 3. Find the bug: the swallowed error

```ts
@Injectable()
export class AuditDenials implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler) {
    return next.handle().pipe(catchError(async (error) => {
      if (error.getStatus?.() === 403) await this.audit.writeDenied(ctx);
      return { denied: true };
    }));
  }
}
```

<details><summary>Answer</summary>

`catchError` must return an Observable that **re-throws**. This version turns every error into a **success value**: the client gets `200 {"denied":true}` for a 403, and also for 500s and 400s, because it returns for every error. (Returning a Promise from `catchError` is also accepted by RxJS and emits that value.) The project's interceptor does it right: `mergeMap(() => throwError(() => error))`, plus `catchError(() => throwError(() => error))` so an audit failure still re-throws the original.

</details>

## 4. Find the bug: the leaking filter

```ts
@Catch()
export class DebugFilter implements ExceptionFilter {
  catch(e: any, host: ArgumentsHost) {
    host.switchToHttp().getResponse().status(500).send({ error: e.message, stack: e.stack, detail: e.detail });
  }
}
```

<details><summary>Answer</summary>

Three problems. (1) It leaks internals to clients: stack traces, SQL constraint names and `detail` (which can contain row values). (2) It turns **every** error into a 500, including 401/403/404. (3) It doesn't log anything, so the server loses the record. Extend `BaseExceptionFilter`, map known cases, delegate the rest with `super.catch()`.

</details>

## 5. Design: which status?

1. A UUID path parameter is `abc`.
2. Inserting an idempotency record hits `23505` because a concurrent request used the same key.
3. A query is cancelled by `statement_timeout`.
4. The connection pool times out waiting for a free connection.
5. A customer replies to a closed request.

<details><summary>Answer</summary>

1. 400, ideally from `ParseUUIDPipe` before the query; 400 via the SQLSTATE filter as a safety net.
2. Best: catch it in the service and **replay** the stored response (it's the same logical request). Otherwise 409.
3. 503 (or 504): a transient server-side condition; clients may retry later.
4. 503: the server is overloaded. Don't blame the client with a 4xx.
5. 409 (`ConflictException`): valid request, wrong current state.

</details>

## 6. Interview answer at three depths

### 30 seconds

> "Expected failures throw `HttpException` subclasses, and anything else becomes a generic 500 that's logged but not exposed. We rely on Nest's default filter, and add a machine-readable `code` where the client must react, like `step_up_required` and `stale_ticket`. Refusals are audited by a global interceptor that writes an event in its own transaction and re-throws the original error."

### Two minutes

> "Nest's exceptions handler runs the closest matching filter (method, then controller, then global), and only one handles each error; a catch-all should extend `BaseExceptionFilter` and delegate. Framework errors (bad JSON, 413, 415, unknown routes, middleware errors) arrive as `HttpException`s too, so a global filter can shape every error response. Interceptors can't: a 403 from a guard never reaches an interceptor's `catchError`, which I measured. That's why our denied-audit interceptor works only because permission checks throw from services. The gap I'd close is database errors: node-postgres throws plain errors with SQLSTATE codes, so a malformed UUID (`22P02`) or an idempotency race (`23505`) becomes a 500. I'd add an `APP_FILTER` that maps those few client-attributable codes to 400/409 in problem+json, with a correlation ID, and keeps everything else as a logged 500."

### Code-level follow-up

> "Concretely: `@Catch() class GlobalProblemFilter extends BaseExceptionFilter`, a small SQLSTATE table, `reply.status(...).header('content-type', 'application/problem+json').send({ type, title, status, instance, code })`, and `super.catch()` for the rest. It's registered as `APP_FILTER` so it gets the HTTP adapter through DI. For the idempotency race I'd still fix it in the service, catching `23505` and replaying the stored ticket, because a 409 for a legitimate retry is wrong. And I'd stop building error messages from data that shouldn't reach logs: the demo logged a password from a connection string."

## 7. Common follow-ups

| Question | Answer |
|---|---|
| Can a filter be async? | Nest calls `filter.func(exception, ctx)` **without awaiting it** (`exceptions-handler.js`). An async filter works if it always ends by sending the response, but an error thrown after an `await` is no longer Nest's to handle (an unhandled rejection and a hanging request), so wrap its body in `try`/`catch`. |
| Filters for WebSockets / microservices? | Same `@Catch` model, with `host.switchToWs()` / `switchToRpc()` and `BaseWsExceptionFilter` / `BaseRpcExceptionFilter`. |
| How do you test a filter? | Unit: call `filter.catch(error, fakeHost)` with a fake reply. E2E: a route that throws, and assert the body. The demo is effectively an E2E test. |
| `HttpException` from a library you don't control? | A filter for its error class maps it: the reason filters accept any class in `@Catch()`. |
| Why not return error objects instead of throwing? | Throwing unwinds the transaction helper (rollback) and every layer above in one step; returning would need checks at every level. |

## 8. Hands-on exercise

1. Run the demo; compare sections A and B line by line.
2. Implement the chapter's `ProblemDetailsFilter` in the demo and replace `GlobalProblemFilter` with it.
3. Add a guard that throws `ForbiddenException` and a global interceptor with `catchError` that logs. Confirm the interceptor stays silent for the guard's 403 while the filter still shapes it.

## 9. Self-assessment

- [ ] I can predict the body for string, object and unknown errors.
- [ ] I can explain scope precedence and why only one filter runs.
- [ ] I can write a catch-all that extends `BaseExceptionFilter`.
- [ ] I can list which errors an interceptor can't see.
- [ ] I can map SQLSTATE codes and defend which stay 500.

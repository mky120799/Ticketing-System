# Lesson 13: Exception filters and the error contract

Lesson navigation: **core chapter** · [repository code trace](code-walkthrough.md) · [practice and interview drill](practice-and-interview.md) · [course index](../README.md)

Goal: after this lesson you can predict the exact HTTP response for any error thrown anywhere in a Nest app, write exception filters (scoped and global, specific and catch-all), choose between a filter and an interceptor, and design a stable error contract. You'll also turn this project's "bad UUID → 500" limitation into a proper 400 with a PostgreSQL error filter.

Every output in this chapter comes from [examples/filters-demo.ts](../examples/filters-demo.ts), run on NestJS 11.2.7 with the Fastify adapter.

Builds on [Lesson 5](../05-interceptors-and-exceptions/README.md), which introduced `HttpException`, the status-per-situation table and the built-in filter. This lesson opens the built-in filter and replaces it where useful.

---

## 1. The big picture (mind map)

```mermaid
mindmap
  root((Exceptions))
    Throwing
      HttpException and subclasses
      message string or response object
      options cause and description
      any other Error is unknown
    Default handler
      HttpException becomes its response
      unknown error becomes 500 Internal server error
      unknown error message is logged
      framework errors arrive as HttpException
    Filters
      Catch with classes or Catch for everything
      ArgumentsHost to reach request and reply
      extend BaseExceptionFilter to reuse defaults
      scopes method controller global
      one filter handles each error
    Design
      stable error shape for clients
      machine readable code
      problem json RFC 9457
      map database SQLSTATE codes
      never leak internals
    Filter or interceptor
      interceptors miss guard errors
      filters see everything
```

Plain-text version:

```
Exceptions
├── Throw: HttpException (or a subclass) with a message string or a response object; options { cause, description }
├── Default handler (BaseExceptionFilter)
│   ├── HttpException → its status + its response body
│   ├── anything else → 500 {"statusCode":500,"message":"Internal server error"} + the error is LOGGED
│   └── framework errors (bad JSON, 413, 415, unknown route, middleware errors) arrive as HttpException too
├── Filters: @Catch(Types...) or @Catch() for all; reach request/reply through ArgumentsHost
│   ├── scopes: method → controller → global; the closest matching filter handles it, alone
│   └── extend BaseExceptionFilter and call super.catch() to keep the defaults for what you don't handle
├── Design: one stable shape, a machine-readable code, RFC 9457 problem+json, map SQLSTATE, hide internals
└── Filter vs interceptor: interceptors never see guard errors; filters see everything
```

---

## 2. Throwing: what each form produces (measured)

| You throw | Response |
|---|---|
| `new NotFoundException('Ticket not found')` | `404 {"message":"Ticket not found","error":"Not Found","statusCode":404}` |
| `new ConflictException({ statusCode: 409, error: 'Conflict', code: 'stale_ticket', message: '...' })` | `409` with **exactly that object** as the body |
| `new HttpException('Slow down', HttpStatus.TOO_MANY_REQUESTS)` | `429 {"statusCode":429,"message":"Slow down"}`: no `error` field for the base class |
| `new BadRequestException('Bad reference', { cause: new Error('regex failed'), description: 'Reference format' })` | `400 {"message":"Bad reference","error":"Reference format","statusCode":400}`: `description` becomes `error`; **`cause` is never sent** |
| `new Error('connect ECONNREFUSED 10.0.0.5:5432 password=hunter2')` | `500 {"statusCode":500,"message":"Internal server error"}` and the server **logs** `[ExceptionsHandler] Error: connect ECONNREFUSED ... password=hunter2` |

Four rules come straight out of that table:

1. **A string message** gets Nest's standard shape: `message`, `error`, `statusCode`.
2. **An object** replaces the body entirely. That's how this project adds `code: 'step_up_required'` and `code: 'stale_ticket'`. You're then responsible for including `statusCode` and `message` yourself, so every error still looks the same.
3. **`cause`** is for **you**: it chains the underlying error for logs and debuggers (`error.cause`), never for the client. Use it instead of pasting internals into the message.
4. **Unknown errors are safe for the client but not for the logs.** The client sees nothing; the log line contains the full message, which in the demo included a password from a connection string. Logs are data too: redact at the source, and don't build error messages from secrets or customer data.

### `HttpException` subclasses you'll use

| Class | Status | Class | Status |
|---|---|---|---|
| `BadRequestException` | 400 | `ConflictException` | 409 |
| `UnauthorizedException` | 401 | `GoneException` | 410 |
| `ForbiddenException` | 403 | `PayloadTooLargeException` | 413 |
| `NotFoundException` | 404 | `UnsupportedMediaTypeException` | 415 |
| `MethodNotAllowedException` | 405 | `UnprocessableEntityException` | 422 |
| `NotAcceptableException` | 406 | `InternalServerErrorException` | 500 |
| `RequestTimeoutException` | 408 | `ServiceUnavailableException` | 503 |

Need 429? There's no `TooManyRequestsException` class in `@nestjs/common`: use `new HttpException(msg, HttpStatus.TOO_MANY_REQUESTS)`, as above.

---

## 3. The default handler and framework errors

Nest wraps every route in an **exceptions handler**. If no filter you registered matches, Nest's `BaseExceptionFilter` runs:

```mermaid
flowchart TB
  E["error thrown"] --> Q{"instanceof HttpException?"}
  Q -->|yes| R1["status = getStatus<br/>body = getResponse<br/>string becomes message, error, statusCode"]
  Q -->|no| L["log it under ExceptionsHandler"] --> R2["500<br/>statusCode 500, message Internal server error"]
```

Errors raised by the **framework** reach the same machinery, already converted to `HttpException`s. Measured with a catch-all filter that tags what it handles:

| Situation | Status | Reached your global filter? | Message |
|---|---|---|---|
| Invalid JSON with `Content-Type: application/json` | 400 | ✅ | `Body is not valid JSON but content-type is set to 'application/json'` |
| Body above the adapter's `bodyLimit` | 413 | ✅ | `Request body is too large` |
| Body with an unknown content type | 415 | ✅ | `Unsupported Media Type` |
| Unknown route | 404 | ✅ | `Cannot GET /nope` |
| Middleware calling `next(new Error(...))` | 500 | ✅ | the error |
| Guard throwing `ForbiddenException` | 403 | ✅ | the guard's message |
| Pipe rejecting (`ParseIntPipe`) | 400 | ✅ | `Validation failed (numeric string is expected)` |

So a **global** filter is the one place where **every** error response in the app can be shaped, including ones your code never threw.

---

## 4. Writing a filter

### 4.1 The anatomy

```ts
@Catch(HttpException)                                   // which errors this filter handles
export class HttpShapeFilter implements ExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost) {
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    reply.status(exception.getStatus()).send({ handledBy: 'HttpShapeFilter', status: exception.getStatus() });
  }
}
```

| Part | Plain meaning |
|---|---|
| `@Catch(A, B)` | Handle errors that are `instanceof A` or `B`. `@Catch()` with nothing = **every** error. |
| `ExceptionFilter.catch(exception, host)` | Called instead of the default handler; it **must** send a response (or delegate). |
| `ArgumentsHost` | The same idea as `ExecutionContext` without handler info: `switchToHttp().getRequest()` / `.getResponse()`, or `switchToRpc()`/`switchToWs()` for other transports. |
| `getResponse<FastifyReply>()` | Under Fastify, use `reply.status(...).send(...)`, not Express's `res.status().json()`. |

### 4.2 Extending the default: `BaseExceptionFilter`

Usually you want to handle **some** errors and keep Nest's behaviour for the rest:

```ts
@Catch()
export class GlobalProblemFilter extends BaseExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    if (/* I know how to answer this one */) { /* send my response */ return; }
    super.catch(exception, host);       // HttpExceptions and unknowns: exactly the default behaviour
  }
}
```

Register it with `{ provide: APP_FILTER, useClass: GlobalProblemFilter }`. Inside DI, `BaseExceptionFilter` receives the HTTP adapter automatically. If you register it with `app.useGlobalFilters(new GlobalProblemFilter(httpAdapter))` instead, you must pass `app.get(HttpAdapterHost).httpAdapter` yourself.

### 4.3 Scopes and precedence (measured)

Filters attach like guards and pipes: `@UseFilters(X)` on a method or controller, `APP_FILTER` / `useGlobalFilters` globally. The demo has a global catch-all `GlobalProblemFilter` **and** `@UseFilters(HttpShapeFilter)` (which catches only `HttpException`) on `ScopedController`:

| Request | Thrown | Who answered | Why |
|---|---|---|---|
| `GET /scoped/http` | `NotFoundException` | `HttpShapeFilter` → `{"handledBy":"HttpShapeFilter (controller scope)","status":404}` | the closest scope whose `@Catch` matches wins |
| `GET /scoped/pg` | pg error `23505` | `GlobalProblemFilter` → 409 problem+json | the controller filter doesn't catch it, so Nest looks further out |
| `GET /scoped/plain` | `Error('boom')` | global → `super.catch` → 500 | |
| `GET /e/http-string` | `NotFoundException` | global → `super.catch` → standard 404 | no scoped filter on that controller |

Rules:

1. Nest searches **method → controller → global** for the first filter whose `@Catch` matches. Internally it builds `[...global, ...controller, ...method]` and **reverses** it (`router-exception-filters.js`), so within one `@UseFilters(A, B)` the **last** listed filter is tried first. Measured: two `@Catch(HttpException)` filters as `@UseFilters(A, B)` → `B` answered.
2. **Exactly one** filter handles an error. Filters don't chain; if you want layering, delegate explicitly with `super.catch()`.
3. A filter that **itself throws** produces a bare 500. Keep filters simple and defensive.

---

## 5. A PostgreSQL error filter (the useful one)

node-postgres throws plain `Error`s with a five-character **SQLSTATE** in `error.code`. Without a filter, every database refusal is a 500, which the demo shows:

```text
GET /e/pg-uuid   → 500 {"statusCode":500,"message":"Internal server error"}
                   server log: [ExceptionsHandler] Error: invalid input syntax for type uuid: "abc"
GET /e/pg-unique → 500 ...   server log: ... duplicate key value violates unique constraint "idempotency_records_pkey"
```

The filter maps the codes that represent **client** or **concurrency** situations, and answers in the standard **problem+json** format ([RFC 9457](https://www.rfc-editor.org/rfc/rfc9457)):

```ts
@Catch()
class GlobalProblemFilter extends BaseExceptionFilter {
  private static readonly SQLSTATE: Record<string, { status: number; title: string }> = {
    '22P02': { status: 400, title: 'A value has the wrong format' },          // invalid_text_representation (bad uuid)
    '23505': { status: 409, title: 'This already exists' },                   // unique_violation
    '23503': { status: 409, title: 'A referenced record does not exist' },    // foreign_key_violation
    '40001': { status: 409, title: 'Concurrent update, please retry' },       // serialization_failure
    '57014': { status: 503, title: 'The request took too long' },             // query_canceled (statement_timeout)
  };
  catch(exception: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const code = (exception as { code?: unknown })?.code;
    const mapped = typeof code === 'string' ? GlobalProblemFilter.SQLSTATE[code] : undefined;
    if (mapped) {
      http.getResponse<FastifyReply>().status(mapped.status).header('content-type', 'application/problem+json')
        .send({ type: 'about:blank', title: mapped.title, status: mapped.status, instance: http.getRequest<FastifyRequest>().url, sqlstate: code });
      return;
    }
    super.catch(exception, host);
  }
}
```

Measured with the filter:

```text
GET /e/pg-uuid   → 400 application/problem+json {"type":"about:blank","title":"A value has the wrong format","status":400,"instance":"/e/pg-uuid","sqlstate":"22P02"}
GET /e/pg-unique → 409 application/problem+json {"type":"about:blank","title":"This already exists","status":409,"instance":"/e/pg-unique","sqlstate":"23505"}
GET /e/plain-error → 500 (unchanged, still logged)
```

Design notes:

- **Map only codes whose meaning is unambiguous to the client.** `22P02` (bad text representation) and `23505` (duplicate) are; `53300` (too many connections) or `42P01` (missing table) are server faults and must stay 500.
- **Don't echo the database message.** `duplicate key value violates unique constraint "idempotency_records_pkey"` reveals table names. The filter sends a generic title; the original stays in the log.
- **Including `sqlstate`** is a judgement call: useful for API clients, slightly revealing. Many teams send their own `code` instead (`duplicate`, `bad_format`).
- **It's a safety net, not validation.** `ParseUUIDPipe` should still reject `abc` before any database round trip ([Lesson 11](../11-pipes-in-depth/code-walkthrough.md#3-the-35-unpiped-route-ids)).

---

## 6. Designing the error contract

Clients (the React console, the portal, partner systems) branch on errors. They need a **contract**, not whatever happened to be thrown.

| Property | Why | This project today |
|---|---|---|
| One shape for every error | Clients parse one format | Mostly Nest's `{statusCode, message, error}`; some add `code` |
| A stable machine-readable `code` | Messages change and get translated; codes don't | `step_up_required`, `stale_ticket` |
| The HTTP status means what it says | Monitoring and retries key off it | Good, except DB errors become 500 |
| A correlation ID | Support can find the log line | Not in error bodies (the guard sets `request.correlationId` for authenticated calls) |
| No internals | Security | Unknown errors are hidden ✅; logs need care |
| Validation errors listed per field | Forms can highlight fields | A flat `message` array (field paths are inside the text) |

**RFC 9457 problem details** is the standard shape worth knowing by name:

```json
{
  "type": "https://errors.bank.example/stale-ticket",
  "title": "This ticket was changed by someone else",
  "status": 409,
  "detail": "Reload the ticket and try again.",
  "instance": "/v1/tickets/2b6e.../status",
  "code": "stale_ticket",
  "correlationId": "7f3c..."
}
```

`type` (a URI identifying the problem kind), `title`, `status`, `detail` and `instance` are standard; extra members like `code` and `correlationId` are allowed. Content type `application/problem+json`.

---

## 7. Interceptor or filter: who sees which error

Interceptors can also react to errors (`catchError`, [Lesson 5](../05-interceptors-and-exceptions/README.md)). The difference matters. Measured with a global interceptor that records every error it sees:

| Error thrown by | Response | Interceptor `catchError` saw it? | A global filter sees it? |
|---|---|---|---|
| a **guard** (`ForbiddenException`) | 403 | **no** | yes |
| a **pipe** (`ParseIntPipe`) | 400 | yes | yes |
| the **handler/service** | 403 | yes | yes |
| middleware, body parser, unknown route | 4xx/500 | no | yes |

Why: guards run **before** interceptors; middleware and parsing run before routing. Pipes and the handler run **inside** `next.handle()`.

| Use an interceptor when | Use a filter when |
|---|---|
| you need the handler context and the stream (timing, metrics, transforming success values) | you need to shape **every** error response |
| you want to react to errors **and re-throw** them (audit a denial, then let it continue) | you need to catch errors from guards, middleware or the framework |

This project audits refusals in an **interceptor** (`DeniedAuthorizationInterceptor`), which works because its permission checks throw from services. A 403 from a guard would bypass it ([code trace](code-walkthrough.md#3-the-denied-audit-interceptor-and-its-blind-spot)).

---

## 8. See it happen

```bash
cd docs/learn-nestjs/examples
npx tsc -p tsconfig.compiled.json && node .build/filters-demo.js
```

✅ Section A (no filters) shows the three 500s with their server-log lines; section B shows the same requests with the PostgreSQL ones turned into 400/409 problem+json, and `/scoped/http` handled by the controller filter.

Experiments:

1. Remove `@Catch()`'s emptiness: change `GlobalProblemFilter` to `@Catch(HttpException)`. The pg errors are 500 again, because the filter no longer matches them.
2. Make the filter throw inside `catch()`. You get a bare 500 for **every** error.
3. Add `@UseFilters(HttpShapeFilter)` to a single method of `ErrorsController` and confirm only that route changes.

---

## 9. Rules to remember

1. Throw `HttpException` subclasses for expected failures; anything else is a 500.
2. Put details for **humans** in `message`, details for **code** in a stable `code`, details for **you** in `cause` (logged, never sent).
3. The closest matching filter handles an error, alone. Delegate with `super.catch()` for the rest.
4. Register global filters with `APP_FILTER` so they get DI (and the HTTP adapter for `BaseExceptionFilter`).
5. Only a filter sees errors from guards, middleware, parsing and unknown routes.
6. Map database errors you can attribute to the client (`22P02`, `23505`, `23503`, `40001`); keep server faults as 500.
7. Never send internals, and remember unknown errors' messages go to the logs verbatim.

---

## 10. Questions

1. What's the response body for `throw new HttpException('Slow down', 429)`, and why does it lack an `error` field?
2. What happens to `cause` in `new BadRequestException('x', { cause })`?
3. A guard throws `ForbiddenException`. Will an interceptor's `catchError` see it? Will a global filter?
4. Two filters could handle a `NotFoundException`: one on the controller (`@Catch(HttpException)`) and one global (`@Catch()`). Which runs? Do both run?
5. Why does a catch-all filter usually extend `BaseExceptionFilter`?
6. Which SQLSTATE codes are safe to map to 4xx, and which must stay 500?
7. Why shouldn't the filter echo PostgreSQL's message?
8. What problem does RFC 9457 solve?

## 11. Exercise

Write `ProblemDetailsFilter` that converts **every** error into problem+json:

- `HttpException` with a string → `title` = the message, `status` = the status;
- `HttpException` with an object containing `code` → keep `code` as an extra member;
- `ValidationPipe` errors (a `message` array) → `errors: string[]`;
- unknown errors → 500 with `title: "Internal server error"`, logged with `cause`;
- always add `correlationId` from `request.correlationId` or a new UUID.

Predict the output for `/e/http-object`, `/e/pipe/abc` and `/e/plain-error`.

---

## 12. Answers

1. `{"statusCode":429,"message":"Slow down"}`. The `error` text ("Not Found", ...) is supplied by the subclasses; the base class has no default description.
2. It's attached as `error.cause` for logging and debugging and is never included in the response.
3. Interceptor: no, because guards run before interceptors. Global filter: yes.
4. The controller's filter, alone: the closest matching scope wins, and filters don't chain.
5. To delegate everything it doesn't specifically handle to Nest's default behaviour (standard HttpException bodies, the 500 and its logging), without reimplementing it.
6. 4xx: `22P02` (bad format), `23505` (duplicate), `23503` (missing reference), `40001`/`40P01` (concurrency, retryable, often 409). Stay 500: connection limits (`53300`), missing objects (`42P01`), permission errors (`42501`) and anything unexpected: those are server faults.
7. It reveals schema details (table and constraint names, sometimes values in `detail`), which helps attackers, and it isn't meaningful to end users.
8. A standard, machine-readable error body (`type`, `title`, `status`, `detail`, `instance`, plus extensions) so clients don't need a custom parser per API.

Exercise expectations: `/e/http-object` → 409 problem+json with `title: "This ticket was changed by someone else"`, `code: "stale_ticket"`; `/e/pipe/abc` → 400 with `title: "Validation failed (numeric string is expected)"` (a string, so no `errors` array); `/e/plain-error` → 500 `title: "Internal server error"`, the real message only in the log. Every body has a `correlationId`.

---

## 13. Glossary

| Term | Plain meaning |
|---|---|
| `HttpException` | An error that carries its own HTTP status and response body |
| Exception filter | A class that turns a thrown error into a response |
| `@Catch()` | Declares which error types a filter handles; empty = all |
| `ArgumentsHost` | Gives a filter the request and response for the current transport |
| `BaseExceptionFilter` | Nest's default filter; extend it to keep default behaviour |
| `APP_FILTER` | A provider token that registers a global filter through DI |
| SQLSTATE | PostgreSQL's five-character error code (`23505` = duplicate) |
| Problem details (RFC 9457) | The standard JSON shape for HTTP API errors |
| `cause` | The underlying error, kept for logs and never sent to clients |

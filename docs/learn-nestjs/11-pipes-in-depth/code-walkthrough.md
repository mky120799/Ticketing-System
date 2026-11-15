# Lesson 11 code walkthrough: every pipe decision in this repository

Lesson navigation: [core chapter](README.md) · **repository code trace** · [practice and interview drill](practice-and-interview.md) · [course index](../README.md)

Open the files as you read. Each section is one decision the codebase makes about pipes, why it made it, and what it costs.

---

## 1. One global `ValidationPipe`, three switches

[main.ts#L23](../../../apps/api/src/main.ts#L23):

```ts
app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
```

| Switch | What it buys this API | Proof in the demo |
|---|---|---|
| `whitelist` | DTO classes are the complete allow-list for body and query input. | `{"rating":4,"hack":true}` → `hack` stripped |
| `forbidNonWhitelisted` | Unknown fields fail loudly (400) instead of disappearing, which surfaces client bugs and blocks mass assignment. | → `400 ["property hack should not exist"]` |
| `transform` | Handlers receive real DTO instances with defaults (`limit = 25`), and primitive path/query values are converted to their declared type. | `isRateDtoInstance: true` |

What it deliberately **doesn't** enable: `transformOptions.enableImplicitConversion`. The demo shows why: implicit conversion turned `{"active":"false"}` into `true`. Instead, the few fields that arrive as text and must be numbers say so explicitly with `@Type(() => Number)`:

- [ticket.dto.ts#L55](../../../apps/api/src/tickets/ticket.dto.ts#L55): `SearchTicketsQuery.limit`
- [audit-search.dto.ts#L11](../../../apps/api/src/audit/audit-search.dto.ts#L11): `AuditSearchQuery.limit`

Explicit beats implicit: you can see every conversion by reading the DTO.

### Registered by hand in tests, too

Because the pipe is created with `new` in `main.ts` (not as `APP_PIPE`), an app built from `Test.createTestingModule` wouldn't have it. Each integration test therefore repeats it, for example [workflow.integration-spec.ts#L24](../../../apps/api/test/workflow.integration-spec.ts#L24):

```ts
app.setGlobalPrefix('v1'); app.useGlobalPipes(new ValidationPipe({ whitelist: true, ... }));
```

Five test files do this. The risk: a test configured differently from `main.ts` proves a different contract. Moving the pipe to `{ provide: APP_PIPE, useFactory: () => new ValidationPipe({...}) }` in `AppModule` would give tests the identical pipe for free. (Trade-off: you then can't build the module in a test *without* the pipe.)

---

## 2. Before any pipe: the body parser

Pipes only see what the HTTP adapter produced. [request-context.ts#L10-L15](../../../apps/api/src/audit/request-context.ts#L10-L15):

```ts
export function acceptEmptyJsonBodies(app: NestFastifyApplication): void {
  app.useBodyParser('application/json', {}, (_request, body: Buffer, done) => {
    if (!body || body.length === 0) { done(null, {}); return; }
    try { done(null, JSON.parse(body.toString('utf8'))); } catch (error) { (error as { statusCode?: number }).statusCode = 400; done(error as Error, undefined); }
  });
}
```

| Input | Who answers | Why it matters |
|---|---|---|
| Empty body with `Content-Type: application/json` | parser returns `{}`, then `ValidationPipe` lists the missing fields | Fastify's default parser would reject an empty JSON body with its own error, before validation could explain what's missing. Clients such as "approve" buttons send `POST` with no body. |
| `{bad json` | the parser: 400 `"Expected property name or '}' in JSON at position 1"` | Never reaches a pipe. |
| Valid JSON, wrong shape | `ValidationPipe`: 400 with a list | |

So a 400 can come from **two** layers. The message tells you which: parser errors are a single JSON-syntax string; pipe errors are a `message` array of field rules.

---

## 3. The 35 unpiped route IDs

Count them yourself:

```bash
grep -rn "@Param(" apps/api/src | wc -l                    # 47
grep -rn "@Param(" apps/api/src | grep -c ParseUUIDPipe    # 12
```

12 of 47 route parameters use `ParseUUIDPipe`: for example [tickets.controller.ts#L230](../../../apps/api/src/tickets/tickets.controller.ts#L230) (`linkId`) and the portal routes ([portal.controller.ts#L16-L18](../../../apps/api/src/portal/portal.controller.ts#L16-L18)). The other 35, including every `ticketId` in [tickets.controller.ts](../../../apps/api/src/tickets/tickets.controller.ts#L75-L80), have **no** pipe:

```ts
@Get(":ticketId") get(
  @Req() request: FastifyRequest,
  @Param("ticketId") ticketId: string,      // metatype String → ValidationPipe skips it
) { return this.tickets.get(request.user!, ticketId, request.correlationId!); }
```

Follow `GET /v1/tickets/abc` with a valid token:

```mermaid
sequenceDiagram
  participant C as Client
  participant G as AuthGuard
  participant P as Global ValidationPipe
  participant S as TicketsService
  participant DB as PostgreSQL
  C->>G: GET /v1/tickets/abc
  G->>P: token OK
  P->>S: ticketId "abc" - String metatype, skipped
  S->>DB: SELECT ... WHERE id = $1 with abc
  DB-->>S: ERROR 22P02 invalid input syntax for type uuid
  S-->>C: not an HttpException, so 500 Internal server error
```

The column is a PostgreSQL `uuid`, so the database refuses the text and the driver throws a plain `Error` with `code: '22P02'`. Nest's default exception filter only knows `HttpException`s; everything else becomes a 500. This is limitation #8 in the [interview prep list](../../interview-prep/README.md#honest-limitations-worth-volunteering) and in the [request lifecycle doc](../../api-bootstrap/request-lifecycle.md#4-errors).

Why it matters beyond tidiness:

- A **500** is reported as a server fault: it pages on-call and pollutes error-rate SLOs for what is a client mistake.
- The request **reached the database**, costing a pool connection, for input that could have been refused at the edge.

Three fixes, smallest first:

| Fix | Code | Trade-off |
|---|---|---|
| Add the pipe to each param | `@Param('ticketId', ParseUUIDPipe) ticketId: string` | 35 edits; easy to forget on the next route |
| A params DTO | `class TicketParams { @IsUUID() ticketId!: string }` and `@Param() params: TicketParams` | the global `ValidationPipe` now checks it (a class metatype); one class reused everywhere |
| Map the SQLSTATE in an exception filter | `22P02 → 400`, `23505 → 409` | catches every route at once, but the request still costs a database round trip ([Lesson 13](../13-exception-filters/README.md)) |

Best answer: a pipe or params DTO **and** the filter as a safety net.

---

## 4. Query DTOs: text in, typed values out

[ticket.dto.ts#L55](../../../apps/api/src/tickets/ticket.dto.ts#L55):

```ts
export class SearchTicketsQuery { @IsString() @Length(1, 80) q!: string; @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) limit = 25; }
```

Used as `@Query() query: SearchTicketsQuery` ([tickets.controller.ts#L71](../../../apps/api/src/tickets/tickets.controller.ts#L71)). `@Query()` **without a key** gives the pipe the whole query object, with metatype `SearchTicketsQuery`, so `ValidationPipe` treats it like a body:

| Request | What the handler gets |
|---|---|
| `?q=card` | `{ q: 'card', limit: 25 }` (default applied by `transform`) |
| `?q=card&limit=10` | `{ q: 'card', limit: 10 }` (number, thanks to `@Type`) |
| `?q=card&limit=500` | 400 `limit must not be greater than 50` |
| `?q=card&sort=desc` | 400 `property sort should not exist` |
| no `q` | 400 `q must be longer than or equal to 1 characters`, `q must be a string` |

(Verified by calling the same `ValidationPipe` configuration directly: `await pipe.transform(value, { type: 'query', metatype: SearchTicketsQuery })`. That's also a neat way to unit-test a DTO without starting an app.)

Compare with the per-key style from the demo, `@Query('limit', new DefaultValuePipe(25), ParseIntPipe)`. A DTO keeps all query rules in one documented, testable class and rejects unknown keys; per-key pipes can't reject keys you didn't declare.

[directory.controller.ts#L8](../../../apps/api/src/directory/directory.controller.ts#L8) shows the same pattern with a DTO declared next to its controller: `class PeopleQuery { @IsOptional() @IsString() @Length(2, 80) queue?: string; }`.

---

## 5. Headers are never piped: the idempotency key

[tickets.controller.ts#L43-L52](../../../apps/api/src/tickets/tickets.controller.ts#L43-L52):

```ts
@Post() create(
  @Req() request: FastifyRequest,
  @Headers("idempotency-key") key: string | undefined,
  @Body() dto: CreateTicketDto,
) {
  if (!key || key.length > 128)
    throw new BadRequestException("A valid Idempotency-Key header is required");
  return this.tickets.create(request.user!, dto, key, request.correlationId!);
}
```

`@Headers()` isn't a pipeable parameter type (see `isPipeable` in the [chapter](README.md#23-argumentmetadata-what-nest-tells-the-pipe)), and the decorator doesn't even accept pipes. So the check is written inline. It runs **after** the body was validated (pipes run before the handler), which is why a request with both a bad body and no key gets the body errors first.

If header checks multiply, the idiomatic upgrade is a **custom parameter decorator** that reads the header (custom decorators *are* piped), then a pipe on it:

```ts
const IdempotencyKey = createParamDecorator((_d, ctx: ExecutionContext) => ctx.switchToHttp().getRequest().headers['idempotency-key']);
@Post() create(@IdempotencyKey(new IdempotencyKeyPipe()) key: string, ...)
```

Pipes passed to a custom decorator run on its value, including when `validateCustomDecorators` is off (that option only concerns the **global** `ValidationPipe`). Lesson 12 builds this.

---

## 6. Nested DTOs: the pipe needs `@Type`

[ticket.dto.ts#L25](../../../apps/api/src/tickets/ticket.dto.ts#L25):

```ts
@IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => ReferenceDto) references!: ReferenceDto[];
```

`ValidationPipe` calls `plainToInstance(CreateTicketDto, body)`. For `references`, class-transformer only builds `ReferenceDto` objects if `@Type` tells it to; without `@Type`, the items stay plain objects, `@ValidateNested` finds no class rules on them, and **nothing inside is validated**. The pipe can't guess an array's element type, because TypeScript emits `Array` as the metadata for `ReferenceDto[]`.

---

## 7. Where pipes stop and the service starts

Look at what each layer refuses in the create flow:

| Layer | Refuses | Example |
|---|---|---|
| Body parser | malformed JSON | `{bad` |
| `ValidationPipe` | wrong shape, type, length, unknown keys | `references` with 11 items |
| Controller | missing or oversized `Idempotency-Key` header | no header |
| `TicketsService.create` | permission and scope | creating in a queue you don't belong to ([tickets.service.ts#L31-L35](../../../apps/api/src/tickets/tickets.service.ts#L31-L35)) |
| Database | constraints | duplicate idempotency key under a race |

The pipe layer is the **cheapest** refusal (no I/O), so it should catch everything that can be decided from the request alone, and nothing that can't.

---

## 8. Code-review checklist for pipes

- [ ] Every `@Body()` and `@Query()` is typed with a DTO **class**.
- [ ] Every UUID path parameter has `ParseUUIDPipe` or a params DTO with `@IsUUID()`.
- [ ] Numeric query values use `@Type(() => Number)` in the DTO, or `DefaultValuePipe` + `ParseIntPipe`.
- [ ] Nested objects and arrays have `@ValidateNested` **and** `@Type`.
- [ ] No pipe performs authorization or loads rows that the service will write.
- [ ] Custom pipes `return` the value on success.
- [ ] Header checks are explicit (inline or via a custom decorator), because headers aren't piped.
- [ ] Tests register the same `ValidationPipe` options as `main.ts` (or use `APP_PIPE`).

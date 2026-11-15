# Lesson 11 practice and interview drill

Lesson navigation: [core chapter](README.md) · [repository code trace](code-walkthrough.md) · **practice and interview drill** · [course index](../README.md)

---

## 1. Predict the result

The app has the project's global pipe: `new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`.

```ts
class NoteDto { @IsString() @Length(1, 2000) body!: string; @IsOptional() @IsBoolean() internal = true; }

@Post(':ticketId/notes')
add(@Param('ticketId') id: string, @Query('limit', new DefaultValuePipe(5), ParseIntPipe) limit: number, @Body() dto: NoteDto) {}
```

| # | Request | Your prediction |
|---|---|---|
| 1 | `POST /t-1/notes` body `{"body":"hi"}` | |
| 2 | `POST /t-1/notes` body `{"body":"hi","internal":"false"}` | |
| 3 | `POST /t-1/notes?limit=ten` body `{"body":"hi"}` | |
| 4 | `POST /t-1/notes` body `{"body":"","author":"me"}` | |
| 5 | `POST /t-1/notes` body `{}` and no `Content-Type` | |

<details><summary>Answers</summary>

1. Accepted. `id = "t-1"` (no UUID pipe, so any text passes), `limit = 5`, `dto` is a `NoteDto` with `internal: true` (default).
2. 400 `internal must be a boolean value`: `"false"` is a string and there's no `@Type` or implicit conversion. (With `enableImplicitConversion` it would become `true`, a worse bug.)
3. **201 with `limit = 5`**, a trap almost everyone gets wrong (measured). The *global* `ValidationPipe` runs first and, with `transform: true` and a `number` metatype, converts `"ten"` to `NaN`. `DefaultValuePipe` treats `NaN` like a missing value and substitutes 5, and `ParseIntPipe` happily accepts the number 5. Invalid input is silently replaced by the default. Without the global transform you'd get the expected 400 `Validation failed (numeric string is expected)`. Fix: use a query DTO (`@IsOptional() @Type(() => Number) @IsInt() limit = 5`), which rejects `"ten"`.
4. 400 with both `property author should not exist` and `body must be longer than or equal to 1 characters`: all problems are listed together.
5. **415 Unsupported Media Type** from Fastify: a body with no `Content-Type` has no parser, so the request never reaches a pipe. (With no body at all, the pipe sees `undefined` and answers 400 `body must be longer than or equal to 1 characters`, `body must be a string`.)

</details>

## 2. Find the bug: the pipe that ate the value

```ts
@Injectable()
export class LowercaseEmailPipe implements PipeTransform<string, string> {
  transform(value: string) {
    if (typeof value !== 'string') throw new BadRequestException('email must be text');
    value.toLowerCase();
  }
}
```

<details><summary>Answer</summary>

It never returns, so the handler receives `undefined`. And `toLowerCase()` returns a new string; it doesn't change `value`. Fix: `return value.toLowerCase();`.

</details>

## 3. Find the bug: the validation that never runs

A teammate's E2E test passes `{"rating":"9"}` and gets 201, but production returns 400. Their test script runs with `tsx`; the server is built with `tsc`.

<details><summary>Answer</summary>

`tsx` (esbuild) doesn't emit `design:paramtypes`, so `metatype` is `undefined` and `ValidationPipe` returns the value untouched. Measured in the demo: under `tsx` the strict route accepted `hack` and `{"n":"x"}`. Run tests with `ts-jest` or a compiled build, or set `expectedType` on the pipe.

</details>

## 4. Find the bug: order of pipes

```ts
@Get() list(@Query('page', ParseIntPipe, new DefaultValuePipe(1)) page: number) {}
```

<details><summary>Answer</summary>

`GET /` without `page` throws 400: `ParseIntPipe` runs first on `undefined`. Swap them: `new DefaultValuePipe(1), ParseIntPipe`.

</details>

## 5. Design question: a pipe or the service?

For each rule, decide: DTO/pipe, or service. Then check.

1. `subject` is 3-200 characters.
2. `queue` must be one of the queues the **user** belongs to.
3. `ticketId` is a UUID.
4. The ticket must not be closed.
5. `attachmentIds` has at most 10 items.
6. The assignee must be a member of the target queue.

<details><summary>Answer</summary>

Pipe/DTO: 1, 3, 5 (decidable from the request alone). Service: 2 (needs the user), 4 (needs current database state, ideally inside the transaction), 6 (needs the database; today it's [not validated at all](../../assignment-and-routing/manual-assignment.md#3-the-known-gap-the-assignee-is-not-validated)).

</details>

## 6. Interview answer at three depths

### 30 seconds

> "A pipe is a class with `transform(value, metadata)` that runs on each handler argument after guards and before the handler; it returns the value the handler receives or throws. We use one global `ValidationPipe` with whitelist, forbid-non-whitelisted and transform, so DTO classes are the exact allow-list for input, plus `ParseUUIDPipe` on some IDs. Business and permission checks stay in services."

### Two minutes

> "Nest passes each pipe the value plus metadata: where it came from (body, query, param or a custom decorator), the key, and the declared type, which comes from TypeScript's emitted decorator metadata. That's how `ValidationPipe` knows which DTO to build: it runs class-transformer to create an instance, then class-validator against the decorators. Pipes stack global, controller, method, parameter, and each receives the previous one's output, so `DefaultValuePipe` goes before `ParseIntPipe`. Different parameters are resolved concurrently, so pipes must not depend on each other. We don't enable implicit conversion, because it turns `"false"` into `true`; numeric query fields use explicit `@Type(() => Number)`. Headers aren't pipeable, which is why the idempotency key is checked inline. And we don't load entities in pipes: authorization needs the user and the row together, and writes must read the row inside their transaction."

### Code-level follow-up

> "The honest gap: only 12 of 47 route params have `ParseUUIDPipe`. The global `ValidationPipe` skips primitive params because their metatype is `String`, so `/tickets/abc` reaches PostgreSQL, fails with SQLSTATE 22P02 and becomes a 500. I'd add a params DTO with `@IsUUID()` for every resource route, and an exception filter mapping 22P02 to 400 and 23505 to 409 as a safety net. I'd also move the global pipe to `APP_PIPE`, so the five integration test files stop duplicating its options."

## 7. Common follow-ups

| Question | Answer |
|---|---|
| Pipe vs guard? | A guard decides *whether the request may proceed* (identity, roles) and returns a boolean; a pipe decides *whether an argument is valid* and returns the value. Guards run first. |
| Pipe vs interceptor? | An interceptor wraps the whole handler call (before and after, sees the response stream); a pipe sees one argument, before only. |
| Pipe vs middleware for validation? | Middleware runs before routing metadata is known: it doesn't know the DTO or parameter types. Pipes do. |
| Can a pipe return a different type? | Yes, that's transformation: `ParseIntPipe` returns a number for a string. Type the parameter as the output type. |
| How do you unit-test a pipe? | Call `transform()` directly with a value and metadata. No app needed: `await new ValidationPipe(opts).transform(body, { type: 'body', metatype: Dto })`. |
| How do you change the error format? | `exceptionFactory` on `ValidationPipe`, or an exception filter for `BadRequestException`. |
| `PartialType` for update DTOs? | From `@nestjs/mapped-types` (or `@nestjs/swagger`): it copies validation rules and makes every field optional. Not installed here; this project writes update DTOs explicitly. |

## 8. Debugging sequence for an unexpected 400

1. Read the body. **A string message about JSON syntax** → the body parser. **A `message` array** → `ValidationPipe`. **`Validation failed (... is expected)`** → a parse pipe.
2. Find the handler; list its parameters and their declared types.
3. Is the failing field a body/query field sent as text that should be a number or boolean? → `@Type()` missing.
4. `property X should not exist` → the DTO lacks a decorator on `X`, or the client sends an extra field.
5. Nested field ignored or not validated → `@Type(() => Child)` missing.
6. Works in production but not in tests (or the reverse) → compare the test's `useGlobalPipes` options with `main.ts`, and check the test runner emits decorator metadata.

## 9. Hands-on exercise

1. Run the demo: `cd docs/learn-nestjs/examples && npx tsc -p tsconfig.compiled.json && node .build/pipes-demo.js`.
2. Add a route `@Get('cursor') c(@Query('cursor', ParseCursorPipe) cursor?: object)` using your pipe from the chapter exercise. Recompile and call it with no cursor, `abc`, and a valid base64url cursor.
3. Add a `TicketParams` class with `@IsUUID('4') ticketId!: string` and a route `@Get('t/:ticketId') t(@Param() p: TicketParams)` behind a `ValidationPipe`. Confirm `t/abc` is a 400 and a v4 UUID is accepted.

## 10. Self-assessment

- [ ] I can write a pipe from memory and explain `ArgumentMetadata`.
- [ ] I can state the order of pipe scopes, and why parameters must not depend on each other.
- [ ] I can explain each `ValidationPipe` option and what the demo showed for it.
- [ ] I can explain why `/v1/tickets/abc` is a 500 today, and fix it two ways.
- [ ] I can defend "no entity-loading pipes" in this codebase.

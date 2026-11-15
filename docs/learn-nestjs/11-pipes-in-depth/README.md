# Lesson 11: Pipes in depth

Lesson navigation: **core chapter** · [repository code trace](code-walkthrough.md) · [practice and interview drill](practice-and-interview.md) · [course index](../README.md)

Goal: after this lesson you can explain exactly what a pipe is, what Nest passes to it, where it runs and in what order, how every option of `ValidationPipe` changes the result, when to write your own pipe, and when a pipe is the **wrong** tool. Every output in this chapter was produced by running [examples/pipes-demo.ts](../examples/pipes-demo.ts) against NestJS 11.2.7, so you can rerun it and see the same thing.

Builds on [Lesson 3](../03-dtos-and-validation/README.md) (DTOs, the global `ValidationPipe`, `ParseUUIDPipe`) and [Lesson 6](../06-request-lifecycle/README.md) (where pipes sit in the request). Lesson 3 showed *what* pipes do for this project; this lesson opens the box.

---

## 1. The big picture (mind map)

```mermaid
mindmap
  root((Pipes))
    What
      class with transform value metadata
      runs after guards and interceptors before the handler
      returns the value the handler receives
      or throws to stop the request
    Two jobs
      transformation turns text into the right type
      validation rejects bad input
    What Nest passes
      value the raw argument
      metadata type body query param custom
      metadata data the key name
      metadata metatype the declared TypeScript type
    Where they apply
      global useGlobalPipes or APP_PIPE
      controller UsePipes
      method UsePipes
      parameter Param id SomePipe
    Built in pipes
      ParseIntPipe ParseFloatPipe
      ParseBoolPipe ParseUUIDPipe
      ParseEnumPipe ParseArrayPipe
      DefaultValuePipe ParseFilePipe
      ValidationPipe
    ValidationPipe
      plainToInstance then validate
      whitelist forbidNonWhitelisted
      transform enableImplicitConversion
      stopAtFirstError errorHttpStatusCode
      exceptionFactory
    Custom pipes
      sync or async
      can throw any HttpException
      can be injected with providers
    Limits
      not for permission checks
      not for loading resources that need a transaction
      Req and Res are never piped
```

Plain-text version:

```
Pipes
├── A pipe is a class with transform(value, metadata). Whatever it returns is what your handler receives; if it throws, the handler never runs.
├── Two jobs: TRANSFORM ("42" → 42) and VALIDATE (reject "abc" with 400)
├── Nest tells the pipe: the value, the source (body/query/param/custom), the key ('id'), and the declared type (metatype)
├── Scopes, outermost first: global → controller → method → parameter
├── Built-ins: ParseInt/Float/Bool/UUID/Enum/Array, DefaultValue, ParseFile, Validation
├── ValidationPipe = class-transformer (plain JSON → class instance) + class-validator (check decorators)
├── Custom pipes: sync or async, may inject providers, may throw any HttpException (400, 404, 422...)
└── Not for: authorization, or loading data that must be read inside the service's transaction
```

---

## 2. The ideas, one at a time

### 2.1 What a pipe is

- **Technical:** a class implementing `PipeTransform<T, R>` with one method, `transform(value: T, metadata: ArgumentMetadata): R | Promise<R>`. Nest calls it for a handler argument after guards and interceptors (before-part), and passes the **return value** to the handler.
- **Plain words:** a checkpoint on a conveyor belt. Each parcel (argument) passes the checkpoint before it reaches the worker (your method). The checkpoint can relabel the parcel (convert `"42"` into `42`), or reject it and send it back (throw an exception), and the worker never sees it.

```ts
import { ArgumentMetadata, PipeTransform } from '@nestjs/common';

export class TrimPipe implements PipeTransform<string, string> {
  transform(value: string, metadata: ArgumentMetadata): string {
    return typeof value === 'string' ? value.trim() : value;
  }
}
```

Three facts that follow from that signature:

1. **The return value replaces the argument.** A pipe that forgets to `return value` makes your handler receive `undefined`.
2. **Throwing stops the request.** Any exception thrown inside a pipe goes to the exception layer (Lesson 5), exactly like one thrown in a service. A `BadRequestException` becomes a 400, a `NotFoundException` a 404.
3. **It may be async.** Returning a `Promise` is allowed; Nest awaits it (see §2.6).

### 2.2 The two jobs: transformation and validation

| Job | Question it answers | Example | On failure |
|---|---|---|---|
| **Transformation** | "Is this the type my code expects?" | `ParseIntPipe` turns `"42"` into the number `42` | throws 400 if it can't convert |
| **Validation** | "Is this value acceptable?" | `ValidationPipe` checks a body against a DTO's decorators | throws 400 with every problem |

Most real pipes do both: `ParseUUIDPipe` *validates* the format and returns the string unchanged; `ParseArrayPipe` *transforms* `"3,1,2"` into `[3, 1, 2]` and *validates* each item.

Why this matters: HTTP gives you **text**. Path segments, query strings and headers are always strings, and only a JSON body carries real numbers and booleans. Pipes are where text becomes typed data, so the rest of your code can trust its types.

### 2.3 `ArgumentMetadata`: what Nest tells the pipe

```ts
interface ArgumentMetadata {
  type: 'body' | 'query' | 'param' | 'custom';   // where the value came from
  metatype?: Type<unknown>;                       // the declared TypeScript type, e.g. RateDto or String
  data?: string;                                  // the key, e.g. 'id' for @Param('id'); undefined for @Body()
}
```

The demo puts a `SpyPipe` (which only records what it's given) on this handler:

```ts
@Post(':id')
run(@Param('id', new SpyPipe('param pipe')) id: string, @Query('q') q: string, @Body() body: RateDto,
    @Req() _req: unknown, @CurrentUser() user: string) { ... }
```

Real output for `POST /meta/abc?q=hello` with body `{"rating":4}` and header `x-user: arjun` (global spy only):

```text
global pipe: type=custom data=- metatype=String value="arjun"
global pipe: type=body   data=- metatype=RateDto value={"rating":4}
global pipe: type=query  data=q metatype=String value="hello"
global pipe: type=param  data=id metatype=String value="abc"
```

Read it slowly:

| Parameter | `type` | `data` | `metatype` | Lesson |
|---|---|---|---|---|
| `@Body() body: RateDto` | `body` | none (the whole body) | `RateDto` | the **class** is what lets `ValidationPipe` know which rules to apply |
| `@Query('q') q: string` | `query` | `q` | `String` | a named key, so the pipe gets one value |
| `@Param('id') id: string` | `param` | `id` | `String` | |
| `@CurrentUser() user: string` | `custom` | none | `String` | custom decorators **are** piped, with `type: 'custom'` |
| `@Req()` | — | — | — | **never appears**: only body, query, param, file and custom-decorator arguments are "pipeable". `@Req()`, `@Res()`, `@Next()`, `@Headers()`, `@Ip()` and `@Session()` reach the handler untouched |

The rule lives in Nest's own source (`@nestjs/core/router/router-execution-context.js`, `isPipeable`):

```js
isPipeable(type) {
  return type === RouteParamtypes.BODY || type === RouteParamtypes.RAW_BODY || type === RouteParamtypes.QUERY ||
         type === RouteParamtypes.PARAM || type === RouteParamtypes.FILE || type === RouteParamtypes.FILES ||
         isString(type);   // custom decorators
}
```

That's why this project validates the `Idempotency-Key` **header** by hand in the controller instead of with a pipe ([code trace](code-walkthrough.md#5-headers-are-never-piped-the-idempotency-key)).

Where does `metatype` come from? From the `design:paramtypes` metadata the TypeScript compiler writes when `emitDecoratorMetadata` is on ([Lesson 3 §2b](../03-dtos-and-validation/README.md#2b-how-does-nestjs-know-which-dto-a-request-must-pass-through)). That's why the demo **must be compiled with `tsc`**: tools like `tsx` and esbuild don't emit that metadata, and then `metatype` would be `undefined` and `ValidationPipe` would skip validation entirely.

### 2.4 Scopes and order

A pipe can be attached at four levels:

| Level | How | Applies to |
|---|---|---|
| Global | `app.useGlobalPipes(new ValidationPipe(...))` in `main.ts`, or a provider `{ provide: APP_PIPE, useClass: ValidationPipe }` | every handler in the app |
| Controller | `@UsePipes(X)` on the class | every handler in that controller |
| Method | `@UsePipes(X)` on the handler | every piped argument of that handler |
| Parameter | `@Param('id', X)`, `@Query('limit', A, B)` | that one argument |

Real order for the `id` argument when all four exist:

```text
global pipe → controller pipe → method pipe → param pipe → controller method runs
```

**Outermost first, then inwards**, and each pipe receives the value returned by the previous one. That's why `@Query('limit', new DefaultValuePipe(25), ParseIntPipe)` works: the default fills a missing value *before* the integer conversion sees it.

The full demo trace also shows something most tutorials don't mention:

```text
global pipe: type=custom ...     ← parameter 5
global pipe: type=body ...       ← parameter 3
global pipe: type=query ...      ← parameter 2
global pipe: type=param ...      ← parameter 1
controller pipe: type=custom ...
controller pipe: type=body ...
...
```

The pipe chains of **different parameters run concurrently** (Nest resolves arguments with `Promise.all`, and each chain awaits between pipes), so their steps interleave. They also start from the **last** parameter, because TypeScript applies parameter decorators right to left. The practical rule: **never write a pipe for one parameter that depends on another parameter having been processed first.** If two inputs must be checked together, validate them in a DTO or in the service.

#### `useGlobalPipes` vs `APP_PIPE`

```ts
// main.ts: created with `new`, outside the DI container: it can't inject providers
app.useGlobalPipes(new ValidationPipe({ whitelist: true }));

// a module: Nest creates it inside the container, so it can inject ConfigService, a repository, etc.
@Module({ providers: [{ provide: APP_PIPE, useClass: ValidationPipe }] })
export class AppModule {}
```

A second difference that bites in tests: a pipe registered with `useGlobalPipes` in `main.ts` **isn't** present in an app built by `Test.createTestingModule(...)` unless the test registers it again. `APP_PIPE` lives in a module, so it comes along automatically. This project uses `useGlobalPipes` ([main.ts#L23](../../../apps/api/src/main.ts#L23)), and its E2E tests set the pipe up themselves.

### 2.5 The built-in pipes (all measured)

| Pipe | Converts / checks | Request | Real response |
|---|---|---|---|
| `ParseIntPipe` | text → integer | `GET /builtin/int/42` | `200 {"n":42,"type":"number"}` |
| | | `GET /builtin/int/abc` | `400 "Validation failed (numeric string is expected)"` |
| `new ParseIntPipe({ errorHttpStatusCode: 422 })` | same, different status | `GET /builtin/int422/abc` | `422 ... "Unprocessable Entity"` |
| `new ParseUUIDPipe({ version: '4' })` | UUID format (optionally a version) | valid v4 | `200` |
| | | `not-a-uuid` | `400 "Validation failed (uuid v 4 is expected)"` |
| `new ParseEnumPipe(Status)` | one of an enum's values | `?status=closed` | `200 {"status":"closed"}` |
| | | `?status=archived` | `400 "Validation failed (enum string is expected)"` |
| `ParseBoolPipe` | `"true"`/`"false"` → boolean | `?flag=true` | `200 {"flag":true,"type":"boolean"}` |
| | | `?flag=yes` | `400 "Validation failed (boolean string is expected)"` |
| `new DefaultValuePipe(25), ParseIntPipe` | fill a missing value, then convert | no `limit` | `200 {"limit":25,"type":"number"}` |
| | | `?limit=10` | `200 {"limit":10,"type":"number"}` |
| `new ParseArrayPipe({ items: Number, separator: ',' })` | `"3,1,2"` → `[3,1,2]`, each item validated | `?ids=3,1,2` | `200 {"ids":[3,1,2]}` |
| | | `?ids=3,x` | `400 "[1] item must be a number"` |

Also built in, not in the demo: `ParseFloatPipe`, `ParseFilePipe` (with `MaxFileSizeValidator`, `FileTypeValidator`) for multipart uploads, and `ParseDatePipe` (newer Nest versions).

Every built-in parse pipe accepts options: `errorHttpStatusCode` (which status to use), `exceptionFactory` (build your own error), and `optional: true` (let `undefined` through instead of failing).

> **Missing vs invalid.** `ParseIntPipe` on a *missing* query value throws (there's nothing to parse). That's why optional numeric query values need `DefaultValuePipe` in front, or `optional: true`, or a DTO with `@IsOptional()`.

> **Trap: global transform + `DefaultValuePipe` hides bad input (measured).** In an app with this project's global `new ValidationPipe({ ..., transform: true })`, `@Query('limit', new DefaultValuePipe(5), ParseIntPipe) limit: number` answers `?limit=ten` with **201 and `limit = 5`**. The global pipe runs first and converts `"ten"` to `Number("ten")` = `NaN` (the declared type is `number`). `DefaultValuePipe` treats `NaN` as "missing" and returns 5. `ParseIntPipe` then accepts the number 5. Without the global pipe, the same route returns 400. Pipes compose, so test them **with** the global pipes your app really has. The safe pattern is a query DTO: `@IsOptional() @Type(() => Number) @IsInt() limit = 5` rejects `"ten"`.

### 2.6 Custom pipes: sync, async, and any status code

**A converting pipe** (from the demo): turn a human ticket reference into a structured value, or 404:

```ts
@Injectable()
class TicketRefPipe implements PipeTransform<string, { year: number; number: number }> {
  transform(value: string) {
    const match = /^CASE-(\d{4})-(\d{6})$/.exec(value);
    if (!match) throw new NotFoundException('Ticket reference not recognised');
    return { year: Number(match[1]), number: Number(match[2]) };
  }
}
```

```text
GET /builtin/ref/CASE-2026-000123 -> 200 {"year":2026,"number":123}
GET /builtin/ref/T-123            -> 404 {"message":"Ticket reference not recognised","error":"Not Found","statusCode":404}
```

**An async pipe** that looks something up:

```ts
@Injectable()
class QueueByCodePipe implements PipeTransform {
  async transform(code: string) {
    const queue = await this.queues.findByCode(code);   // the demo uses a Map and a 5 ms delay
    if (!queue) throw new NotFoundException(`Queue ${code} not found`);
    return queue;
  }
}
```

```text
GET /builtin/queue/payments -> 200 {"code":"payments","active":true}
GET /builtin/queue/unknown  -> 404 {"message":"Queue unknown not found",...}
```

Pipes are providers: mark them `@Injectable()` and they can receive dependencies through the constructor. To get those dependencies injected, pass the **class** (`@Param('code', QueueByCodePipe)`), not an instance (`new QueueByCodePipe()`). With `new`, you construct it yourself and DI isn't involved.

### 2.7 Why this project doesn't use "entity-loading" pipes

The async pipe above is a popular pattern ("give me the `Ticket`, not the `ticketId`"). This codebase deliberately doesn't do it for its main resources, and that's a design point worth making in an interview:

1. **Authorization needs the loaded row and the user together.** The service loads the ticket and then runs `PolicyService.assertTicketAccess(user, ticket, permission)`. A pipe would load it with no policy check, so a bug could hand an unauthorised row to a handler.
2. **Transactions.** Writes load the row **inside** `db.transaction(...)` with the same client (often with a lock). A pipe runs before the transaction exists, so a row it loads could be stale by the time the transaction starts.
3. **Information leaks.** "Not found" vs "forbidden" must be decided by policy (this project answers "not available" for both). A pipe answering 404 for missing rows but passing existing ones would let a caller probe which IDs exist.

So pipes here stay **pure input checks**: shape, type and format. Everything that needs the database, the user or a transaction lives in the service.

### 2.8 `ValidationPipe`, opened up

`ValidationPipe` is a pipe like any other. For each argument it does roughly this:

```mermaid
flowchart TB
  A["value + metadata"] --> B{"metatype is a class<br/>and not String, Number,<br/>Boolean, Array, Object?"}
  B -->|no| R1["return value unchanged"]
  B -->|yes| C{"type is custom and<br/>validateCustomDecorators off?"}
  C -->|yes| R1
  C -->|no| D["plainToInstance metatype, value<br/>class-transformer"]
  D --> E["validate instance, options<br/>class-validator"]
  E -->|errors| X["exceptionFactory errors<br/>default: 400 BadRequestException<br/>with a flat list of messages"]
  E -->|ok| F{"transform: true?"}
  F -->|yes| R2["return the class instance"]
  F -->|no| R3["return a plain copy<br/>or the original value"]
```

The same DTO and the same two bodies sent to five differently configured routes. The DTO:

```ts
class RateDto {
  @IsInt() @Min(1) @Max(5) rating!: number;
  @IsOptional() @IsString() @Length(1, 500) comment?: string;
  @IsOptional() @IsIn(['email', 'sms']) channel: string = 'email';   // a default value
}
```

Body 1 = `{"rating":4,"hack":true}` (an extra field). Body 2 = `{"rating":"4"}` (a number sent as text).

| Options | Body 1 (extra field) | Body 2 (`"4"`) |
|---|---|---|
| `new ValidationPipe()` | `201`, received `{"rating":4,"hack":true}`, **not** a `RateDto` instance | `400`: three messages |
| `{ whitelist: true }` | `201`, received `{"rating":4,"channel":"email"}`: `hack` **stripped**, default applied, still not an instance | `400` |
| `{ whitelist: true, forbidNonWhitelisted: true }` | `400 ["property hack should not exist"]` | `400` |
| `{ whitelist: true, transform: true }` | `201`, received `{"rating":4,"channel":"email"}`, **is** a `RateDto` instance | `400` |
| `{ transform: true, transformOptions: { enableImplicitConversion: true } }` | `201`, `hack` **kept** (no whitelist) | **`201`, `rating` became the number `4`** |

What each switch really does:

| Option | Plain meaning | What surprised people in the demo |
|---|---|---|
| `whitelist` | Remove properties that have **no** class-validator decorator. | Even without `transform`, the handler got the default `channel: "email"`: when any validator option is set, the pipe returns a plain copy of the *transformed instance*, not your original object. |
| `forbidNonWhitelisted` | Instead of removing them, **reject** the request. Only works together with `whitelist`. | |
| `transform` | Hand the handler the **class instance** built by class-transformer (so `instanceof` works, defaults apply, class methods exist). Also converts path/query primitives to the declared `metatype` (`id: number` gets `Number(...)`). | It does **not** convert `"4"` to `4` inside a body DTO. Body properties are only converted with `@Type(() => Number)` or implicit conversion. |
| `transformOptions.enableImplicitConversion` | Let class-transformer convert values to the property's TypeScript type automatically. | Convenient, but `"false"` becomes `true` for a `boolean` (any non-empty string is truthy). Prefer explicit `@Type()` on the fields that need it. |
| `stopAtFirstError` | Report only the first failing rule **per property**. | See below: "first" isn't what you think. |
| `errorHttpStatusCode` | Status for validation failures. | `422` instead of `400`. |
| `exceptionFactory` | `(errors: ValidationError[]) => Error`: build your own error body (nested paths, codes). | |
| `skipMissingProperties`, `skipNullProperties`, `skipUndefinedProperties` | Don't validate absent/null/undefined values. | Dangerous on create DTOs: a required field can silently disappear. |
| `groups`, `always` | Apply different rule sets (for example "create" vs "update"). | Usually clearer to write two DTOs. |
| `validateCustomDecorators` | Also validate `type: 'custom'` arguments. | Off by default: a `@CurrentUser()` value isn't validated. |
| `disableErrorMessages` | Send `400` with no details. | Hides your contract from clients; rarely worth it. |
| `forbidUnknownValues` | Reject values that aren't class instances after transformation (class-validator 0.14 defaults it to `true`). | |

#### The order of error messages

Body 2 (`"4"`) produced, in this order:

```text
"rating must not be greater than 5", "rating must not be less than 1", "rating must be an integer number"
```

That's the **reverse** of how the decorators are written (`@IsInt() @Min(1) @Max(5)`), because decorators are applied bottom-up and right-to-left. With `stopAtFirstError: true` the same body returned **only** `"rating must not be greater than 5"`: a misleading message for a value that is really "not a number". If you rely on `stopAtFirstError`, write the type check **last** (rightmost), so it's evaluated first: `@Min(1) @Max(5) @IsInt() rating`.

#### `ValidationPipe` and primitive parameters

`metatype` is `String` for `@Param('id') id: string`. `ValidationPipe` skips primitives (there are no decorators to check), so **the global `ValidationPipe` doesn't validate path and query primitives at all**. An `id` that should be a UUID needs `ParseUUIDPipe` (or a DTO for the params object). That's exactly the gap in this project's controllers: see the [code trace](code-walkthrough.md#3-the-35-unpiped-route-ids).

### 2.9 Custom parameter decorators and pipes

```ts
const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext) =>
  ctx.switchToHttp().getRequest().headers['x-user'] ?? 'anonymous');

@Post('custom-param') h(@CurrentUser() user: string) { return { user }; }
```

```text
POST /v/custom-param  (header x-user: priya) -> 201 {"user":"priya"}
```

Custom decorators get `type: 'custom'` and **are** passed through global, controller and method pipes (the spy saw them). `ValidationPipe` ignores them unless `validateCustomDecorators: true`. Lesson 12 covers custom decorators properly.

---

## 3. See it happen

```bash
cd docs/learn-nestjs/examples
npx tsc -p tsconfig.compiled.json && node .build/pipes-demo.js
```

| Part | Meaning |
|---|---|
| `npx tsc -p tsconfig.compiled.json` | Compile every demo with the real TypeScript compiler into `.build/` (git-ignored), with `emitDecoratorMetadata` on. |
| `node .build/pipes-demo.js` | Start a NestJS app in memory with the Fastify adapter and send requests with `app.inject()`: no port, no database. |

✅ You should see the sections A-D printed with the exact responses quoted in this chapter (Nest 11.2.7, class-validator 0.14.4).

**Experiments to try** (edit, recompile, rerun):

1. Remove `return value;` from `SpyPipe`. Every handler receives `undefined`.
2. Change `@IsInt() @Min(1) @Max(5)` to `@Min(1) @Max(5) @IsInt()` and rerun `/v/first-error`: the message becomes "rating must be an integer number".
3. Run it with `npx tsx pipes-demo.ts` instead. `metatype` becomes `-` (undefined) and every DTO validation is silently skipped. This is why metadata matters.

---

## 4. Rules to remember

1. A pipe **returns** the value the handler gets, or **throws**. Nothing else.
2. Path, query and header values are **text**. Use a parse pipe, `@Type()`, or a DTO to make them real types.
3. The global `ValidationPipe` only validates **class**-typed `@Body()`, `@Query()` and `@Param()` objects. Primitive params need their own pipe.
4. Order: global → controller → method → parameter; within one parameter, left to right. Different parameters run concurrently, so don't couple them.
5. `whitelist` strips, `forbidNonWhitelisted` rejects, `transform` gives you instances; none of them converts body strings to numbers without `@Type()` or implicit conversion.
6. Pass a pipe **class** to get DI; pass an **instance** to configure it yourself.
7. Pipes check **input**. Permission, ownership and anything needing a transaction belong in the service.
8. Compile with metadata. Without `emitDecoratorMetadata`, `ValidationPipe` silently does nothing.

---

## 5. Questions

1. What two things can a pipe do with a value, and what happens to the handler if it throws?
2. What are the three fields of `ArgumentMetadata`, and where does `metatype` come from?
3. Why is `@Req()` never seen by a pipe?
4. In what order do global, controller, method and parameter pipes run? Which parameter's pipes run first?
5. Why does `@Query('limit', new DefaultValuePipe(25), ParseIntPipe)` work but `@Query('limit', ParseIntPipe, new DefaultValuePipe(25))` not?
6. With `whitelist: true` and no `transform`, does the handler receive the original object?
7. Why is `{"rating":"4"}` rejected even with `transform: true`?
8. Why doesn't the global `ValidationPipe` reject `GET /v1/tickets/abc`?
9. Name two reasons this project doesn't load tickets in a pipe.
10. `useGlobalPipes` vs `APP_PIPE`: give one practical difference.

## 6. Exercise

Write a pipe `ParseCursorPipe` for a query parameter `cursor` that:

- is optional (missing → `undefined`);
- must be a base64url string that decodes to JSON `{ "createdAt": ISO date, "id": UUID }`;
- returns the decoded object;
- answers 400 `"Invalid cursor"` for anything else.

Then attach it to `@Query('cursor', ParseCursorPipe) cursor?: { createdAt: string; id: string }` and predict the result for: no cursor; `cursor=abc`; a valid encoded cursor; a valid encoding of `{"createdAt":"yesterday","id":"x"}`.

---

## 7. Answers (try the questions first)

1. Transform it (return a different value) or validate it (return it unchanged or throw). If it throws, the handler doesn't run; the exception layer turns the error into the response (400 for `BadRequestException`, and so on).
2. `type` (body, query, param or custom), `data` (the key, such as `'id'`), `metatype` (the declared type). `metatype` comes from the `design:paramtypes` metadata the compiler emits with `emitDecoratorMetadata`.
3. Nest only pipes body, query, param, file and custom-decorator arguments (`isPipeable`). `@Req()`, `@Res()`, `@Next()`, `@Headers()`, `@Ip()` and `@Session()` are passed through untouched.
4. Outermost first: global, controller, method, parameter. Parameters are processed concurrently, starting from the last parameter, so their steps interleave.
5. Pipes in one list run left to right. The first version fills the default before converting; the second tries to parse a missing value first and throws.
6. No. With any validator option set, it returns a plain copy of the transformed instance (defaults applied, unknown fields removed). With no options it returns the original value.
7. `transform` builds a class instance but doesn't change property types; class-validator then sees a string for `@IsInt()`. You need `@Type(() => Number)` on the field or `enableImplicitConversion`.
8. The `ticketId` parameter's metatype is `String`, a primitive, which `ValidationPipe` skips. Only a `ParseUUIDPipe` (or a params DTO) would reject it.
9. Any two of: authorization needs the user and the row together in the service; writes must load the row inside the transaction (often locked); a pipe's 404 for missing rows would leak which IDs exist.
10. `APP_PIPE` is created by the DI container (can inject providers) and is part of the module graph, so `Test.createTestingModule` includes it automatically; `useGlobalPipes(new ...)` is created by hand in `main.ts` and must be re-registered in tests.

Exercise sketch:

```ts
@Injectable()
export class ParseCursorPipe implements PipeTransform<string | undefined, { createdAt: string; id: string } | undefined> {
  transform(value: string | undefined) {
    if (value === undefined) return undefined;
    try {
      const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
      const validDate = typeof parsed.createdAt === 'string' && !Number.isNaN(Date.parse(parsed.createdAt));
      const validId = typeof parsed.id === 'string' && /^[0-9a-f-]{36}$/i.test(parsed.id);
      if (validDate && validId) return { createdAt: parsed.createdAt, id: parsed.id };
    } catch { /* fall through */ }
    throw new BadRequestException('Invalid cursor');
  }
}
```

Predictions: no cursor → handler gets `undefined`; `abc` → 400 (decodes to bytes that aren't JSON); a valid cursor → the decoded object; `{"createdAt":"yesterday","id":"x"}` → 400 (bad date and bad ID).

---

## 8. Glossary

| Term | Plain meaning |
|---|---|
| Pipe | A checkpoint that converts or rejects one handler argument before the handler runs |
| `PipeTransform` | The interface a pipe implements: one `transform(value, metadata)` method |
| `ArgumentMetadata` | What Nest tells the pipe: source, key and declared type of the argument |
| Metatype | The class or primitive constructor the argument was declared as |
| Parse pipe | A built-in pipe that turns text into a typed value (`ParseIntPipe`, ...) |
| `ValidationPipe` | The pipe that runs class-transformer then class-validator against a DTO class |
| Implicit conversion | class-transformer converting a value to the property's declared type automatically |
| `APP_PIPE` | A provider token that registers a global pipe through the DI container |
| Entity-loading pipe | A pipe that swaps an ID for a database row; avoided here for authorization and transaction reasons |

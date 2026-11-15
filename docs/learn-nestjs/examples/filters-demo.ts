/**
 * Lesson 13 demo: the default exception handler, custom filters, scope precedence, and a PostgreSQL error filter.
 * Run from docs/learn-nestjs/examples:
 *   npx tsc -p tsconfig.compiled.json && node .build/filters-demo.js
 */
import 'reflect-metadata';
import {
  ArgumentsHost, BadRequestException, Body, CanActivate, Catch, ConflictException, Controller, ExceptionFilter, ForbiddenException, Get,
  HttpException, HttpStatus, Injectable, LoggerService, Module, NotFoundException, Param, ParseIntPipe, Post, UseFilters, UseGuards
} from '@nestjs/common';
import { APP_FILTER, BaseExceptionFilter, NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';

const logged: string[] = [];
class CapturingLogger implements LoggerService {
  log() {} warn() {} debug() {} verbose() {}
  error(message: unknown, ...rest: unknown[]) { logged.push(`[${rest[rest.length - 1]}] ${String(message).split('\n')[0]}`); }
}

const pgError = (code: string, message: string) => Object.assign(new Error(message), { code });   // what node-postgres throws

@Injectable() class DenyGuard implements CanActivate { canActivate(): boolean { throw new ForbiddenException('Guard says no'); } }

// ---------- Filters ----------
/** Handles only HttpExceptions, and only where it's attached. */
@Catch(HttpException)
class HttpShapeFilter implements ExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost) {
    host.switchToHttp().getResponse<FastifyReply>().status(exception.getStatus()).send({ handledBy: 'HttpShapeFilter (controller scope)', status: exception.getStatus() });
  }
}

/** Catch-all: maps PostgreSQL SQLSTATE codes, answers RFC 9457 problem+json, defers everything else to Nest's default. */
@Catch()
class GlobalProblemFilter extends BaseExceptionFilter {
  private static readonly SQLSTATE: Record<string, { status: number; title: string }> = {
    '22P02': { status: 400, title: 'A value has the wrong format' },          // invalid_text_representation (e.g. bad uuid)
    '23505': { status: 409, title: 'This already exists' },                   // unique_violation
    '23503': { status: 409, title: 'A referenced record does not exist' },    // foreign_key_violation
    '40001': { status: 409, title: 'Concurrent update, please retry' },       // serialization_failure
    '57014': { status: 503, title: 'The request took too long' },             // query_canceled (statement_timeout)
  };
  catch(exception: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const code = (exception as { code?: unknown })?.code;
    const mapped = typeof code === 'string' ? GlobalProblemFilter.SQLSTATE[code] : undefined;
    if (mapped) {
      http.getResponse<FastifyReply>().status(mapped.status).header('content-type', 'application/problem+json')
        .send({ type: 'about:blank', title: mapped.title, status: mapped.status, instance: request.url, sqlstate: code });
      return;
    }
    super.catch(exception, host);                       // everything else: Nest's normal behaviour
  }
}

@Controller('e')
class ErrorsController {
  @Get('http-string') a() { throw new NotFoundException('Ticket not found'); }
  @Get('http-object') b() { throw new ConflictException({ statusCode: 409, error: 'Conflict', code: 'stale_ticket', message: 'This ticket was changed by someone else' }); }
  @Get('http-status') c() { throw new HttpException('Slow down', HttpStatus.TOO_MANY_REQUESTS); }
  @Get('http-cause') d() { throw new BadRequestException('Bad reference', { cause: new Error('regex failed'), description: 'Reference format' }); }
  @Get('plain-error') e() { throw new Error('connect ECONNREFUSED 10.0.0.5:5432 password=hunter2'); }
  @Get('pg-uuid') f() { throw pgError('22P02', 'invalid input syntax for type uuid: "abc"'); }
  @Get('pg-unique') g() { throw pgError('23505', 'duplicate key value violates unique constraint "idempotency_records_pkey"'); }
  @Get('guard') @UseGuards(DenyGuard) h() { return 'unreachable'; }
  @Get('pipe/:n') i(@Param('n', ParseIntPipe) n: number) { return { n }; }
  @Post('body') j(@Body() body: unknown) { return body; }
}

@Controller('scoped')
@UseFilters(HttpShapeFilter)
class ScopedController {
  @Get('http') a() { throw new NotFoundException('missing'); }
  @Get('plain') b() { throw new Error('boom'); }
  @Get('pg') c() { throw pgError('23505', 'duplicate'); }
}

@Module({ controllers: [ErrorsController, ScopedController] })
class DefaultModule {}

@Module({ controllers: [ErrorsController, ScopedController], providers: [{ provide: APP_FILTER, useClass: GlobalProblemFilter }] })
class FilteredModule {}

async function run(title: string, module: unknown, requests: Array<[string, string, string?]>) {
  console.log(`\n===== ${title} =====`);
  const app = await NestFactory.create<NestFastifyApplication>(module as never, new FastifyAdapter(), { logger: new CapturingLogger() });
  await app.init(); await app.getHttpAdapter().getInstance().ready();
  for (const [method, url, payload] of requests) {
    logged.length = 0;
    const r = await app.inject({ method: method as 'GET', url, payload, headers: payload ? { 'content-type': 'application/json' } : {} });
    console.log(`${method} ${url}${payload ? ' ' + payload : ''}\n  -> ${r.statusCode} ${r.headers['content-type']?.toString().split(';')[0]} ${r.body}`);
    for (const line of logged) console.log(`     server log: ${line}`);
  }
  await app.close();
}

async function main() {
  const all: Array<[string, string, string?]> = [
    ['GET', '/e/http-string'], ['GET', '/e/http-object'], ['GET', '/e/http-status'], ['GET', '/e/http-cause'],
    ['GET', '/e/plain-error'], ['GET', '/e/pg-uuid'], ['GET', '/e/pg-unique'],
    ['GET', '/e/guard'], ['GET', '/e/pipe/abc'], ['POST', '/e/body', '{bad json'], ['GET', '/no-such-route'],
    ['GET', '/scoped/http'], ['GET', '/scoped/plain'], ['GET', '/scoped/pg'],
  ];
  await run('A. Default behaviour (no custom filters, like this project)', DefaultModule, all);
  await run('B. Global catch-all filter (APP_FILTER) + a controller-scoped HttpException filter', FilteredModule, all);
}
void main();

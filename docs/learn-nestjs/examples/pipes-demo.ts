/**
 * Lesson 11 demo: every kind of pipe, run against a real NestJS app in memory (no network, no database).
 * Run from docs/learn-nestjs/examples:
 *   npx tsc -p tsconfig.compiled.json && node .build/pipes-demo.js
 * It must be compiled with tsc (not tsx): ValidationPipe needs the "design:paramtypes" metadata that only tsc emits.
 */
import 'reflect-metadata';
import {
  ArgumentMetadata, Body, Controller, createParamDecorator, DefaultValuePipe, ExecutionContext, Get, Injectable, Module, NotFoundException,
  Param, ParseArrayPipe, ParseBoolPipe, ParseEnumPipe, ParseIntPipe, ParseUUIDPipe, PipeTransform, Post, Query, Req, UsePipes, ValidationPipe
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { IsIn, IsInt, IsOptional, IsString, Length, Max, Min } from 'class-validator';

const trace: string[] = [];

// ---------- A DTO used by every ValidationPipe experiment ----------
class RateDto {
  @IsInt() @Min(1) @Max(5) rating!: number;
  @IsOptional() @IsString() @Length(1, 500) comment?: string;
  @IsOptional() @IsIn(['email', 'sms']) channel: string = 'email';
}

// ---------- A pipe that only reports what Nest tells it ----------
@Injectable()
class SpyPipe implements PipeTransform {
  constructor(private readonly label: string) {}
  transform(value: unknown, metadata: ArgumentMetadata) {
    trace.push(`${this.label}: type=${metadata.type} data=${metadata.data ?? '-'} metatype=${metadata.metatype?.name ?? '-'} value=${JSON.stringify(value)}`);
    return value;
  }
}

// ---------- A custom pipe that converts AND validates ----------
@Injectable()
class TicketRefPipe implements PipeTransform<string, { year: number; number: number }> {
  transform(value: string) {
    const match = /^CASE-(\d{4})-(\d{6})$/.exec(value);
    if (!match) throw new NotFoundException('Ticket reference not recognised');   // a pipe may throw any HttpException
    return { year: Number(match[1]), number: Number(match[2]) };
  }
}

// ---------- An async pipe: looks something up ----------
const fakeQueues = new Map([['payments', { code: 'payments', active: true }]]);
@Injectable()
class QueueByCodePipe implements PipeTransform {
  async transform(code: string) {
    await new Promise((resolve) => setTimeout(resolve, 5));                       // pretend this is a database call
    const queue = fakeQueues.get(code);
    if (!queue) throw new NotFoundException(`Queue ${code} not found`);
    return queue;
  }
}

// ---------- A custom parameter decorator ----------
const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest().headers['x-user'] ?? 'anonymous');

enum Status { New = 'new', Closed = 'closed' }

@Controller('builtin')
class BuiltinController {
  @Get('int/:n') int(@Param('n', ParseIntPipe) n: number) { return { n, type: typeof n }; }
  @Get('int422/:n') int422(@Param('n', new ParseIntPipe({ errorHttpStatusCode: 422 })) n: number) { return { n }; }
  @Get('uuid/:id') uuid(@Param('id', new ParseUUIDPipe({ version: '4' })) id: string) { return { id }; }
  @Get('enum') enumRoute(@Query('status', new ParseEnumPipe(Status)) status: Status) { return { status }; }
  @Get('bool') bool(@Query('flag', ParseBoolPipe) flag: boolean) { return { flag, type: typeof flag }; }
  @Get('page') page(@Query('limit', new DefaultValuePipe(25), ParseIntPipe) limit: number) { return { limit, type: typeof limit }; }
  @Get('ids') ids(@Query('ids', new ParseArrayPipe({ items: Number, separator: ',' })) ids: number[]) { return { ids }; }
  @Get('ref/:ref') ref(@Param('ref', TicketRefPipe) ref: { year: number; number: number }) { return ref; }
  @Get('queue/:code') queue(@Param('code', QueueByCodePipe) queue: { code: string }) { return queue; }
}

@Controller('meta')
@UsePipes(new SpyPipe('controller pipe'))
class MetaController {
  @Post(':id')
  @UsePipes(new SpyPipe('method pipe'))
  run(@Param('id', new SpyPipe('param pipe')) id: string, @Query('q') q: string, @Body() body: RateDto, @Req() _req: unknown, @CurrentUser() user: string) {
    trace.push(`controller method runs: id=${id} q=${q} user=${user}`);
    return { ok: true };
  }
}

const echo = (dto: RateDto) => ({ received: dto, isRateDtoInstance: dto instanceof RateDto, typeofRating: typeof dto.rating });

@Controller('v')
class ValidationController {
  @Post('default') @UsePipes(new ValidationPipe()) a(@Body() dto: RateDto) { return echo(dto); }
  @Post('whitelist') @UsePipes(new ValidationPipe({ whitelist: true })) b(@Body() dto: RateDto) { return echo(dto); }
  @Post('strict') @UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })) c(@Body() dto: RateDto) { return echo(dto); }
  @Post('transform') @UsePipes(new ValidationPipe({ whitelist: true, transform: true })) d(@Body() dto: RateDto) { return echo(dto); }
  @Post('implicit') @UsePipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } })) e(@Body() dto: RateDto) { return echo(dto); }
  @Post('first-error') @UsePipes(new ValidationPipe({ stopAtFirstError: true })) f(@Body() dto: RateDto) { return echo(dto); }
  @Post('status-422') @UsePipes(new ValidationPipe({ errorHttpStatusCode: 422 })) g(@Body() dto: RateDto) { return echo(dto); }
  @Post('custom-param') h(@CurrentUser() user: string) { return { user }; }
}

@Module({ controllers: [BuiltinController, MetaController, ValidationController] })
class DemoModule {}

async function main(): Promise<void> {
  const app = await NestFactory.create<NestFastifyApplication>(DemoModule, new FastifyAdapter(), { logger: false });
  app.useGlobalPipes(new SpyPipe('global pipe'));
  await app.init(); await app.getHttpAdapter().getInstance().ready();

  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    trace.length = 0;
    const r = await app.inject({ method, url, payload: payload as object, headers });
    console.log(`${method} ${url}${payload !== undefined ? ' ' + JSON.stringify(payload) : ''}\n  -> ${r.statusCode} ${r.body}`);
  };

  console.log('\n===== A. Built-in pipes =====');
  await call('GET', '/builtin/int/42');
  await call('GET', '/builtin/int/abc');
  await call('GET', '/builtin/int422/abc');
  await call('GET', '/builtin/uuid/1b4e28ba-2fa1-41d2-883f-0016d3cca427');
  await call('GET', '/builtin/uuid/not-a-uuid');
  await call('GET', '/builtin/enum?status=closed');
  await call('GET', '/builtin/enum?status=archived');
  await call('GET', '/builtin/bool?flag=true');
  await call('GET', '/builtin/bool?flag=yes');
  await call('GET', '/builtin/page');
  await call('GET', '/builtin/page?limit=10');
  await call('GET', '/builtin/ids?ids=3,1,2');
  await call('GET', '/builtin/ids?ids=3,x');

  console.log('\n===== B. Custom and async pipes =====');
  await call('GET', '/builtin/ref/CASE-2026-000123');
  await call('GET', '/builtin/ref/T-123');
  await call('GET', '/builtin/queue/payments');
  await call('GET', '/builtin/queue/unknown');

  console.log('\n===== C. What a pipe is told (ArgumentMetadata), and the order pipes run in =====');
  await call('POST', '/meta/abc?q=hello', { rating: 4 }, { 'x-user': 'arjun' });
  for (const line of trace) console.log('   ', line);

  console.log('\n===== D. ValidationPipe options, same DTO, same bodies =====');
  const extra = { rating: 4, hack: true };
  const asText = { rating: '4' };
  const bad = { rating: 9, comment: '' };
  for (const route of ['default', 'whitelist', 'strict', 'transform', 'implicit']) {
    await call('POST', `/v/${route}`, extra);
    await call('POST', `/v/${route}`, asText);
  }
  await call('POST', '/v/default', bad);
  await call('POST', '/v/first-error', asText);
  await call('POST', '/v/status-422', bad);
  await call('POST', '/v/custom-param', {}, { 'x-user': 'priya' });

  await app.close();
}
void main();

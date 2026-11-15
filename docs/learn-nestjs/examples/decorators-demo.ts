/**
 * Lesson 12 demo: middleware, metadata decorators, Reflector, custom parameter decorators and composed decorators.
 * Run from docs/learn-nestjs/examples:
 *   npx tsc -p tsconfig.compiled.json && node .build/decorators-demo.js
 */
import 'reflect-metadata';
import {
  applyDecorators, CanActivate, Controller, createParamDecorator, ExecutionContext, ForbiddenException, Get, Header, Injectable,
  MiddlewareConsumer, Module, NestMiddleware, NestModule, RequestMethod, SetMetadata, UnauthorizedException, UseGuards
} from '@nestjs/common';
import { APP_GUARD, NestFactory, Reflector } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';

const trace: string[] = [];

// ---------- Middleware: a function and a class (the class can use DI) ----------
function timingMiddleware(req: any, _res: any, next: () => void) {
  trace.push(`function middleware: req is ${req.constructor.name}, has .url=${req.url}, has .user=${'user' in req}`);
  next();
}

@Injectable()
class TenantMiddleware implements NestMiddleware {
  use(req: any, res: any, next: () => void) {
    trace.push(`class middleware: x-tenant=${req.headers['x-tenant'] ?? '-'}`);
    if (req.headers['x-tenant'] === 'blocked') {               // a middleware can end the request itself
      res.statusCode = 403; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ blockedBy: 'TenantMiddleware' }));
      return;                                                     // next() is not called: no guard, no handler
    }
    req.tenant = req.headers['x-tenant'] ?? 'default';
    next();
  }
}

// ---------- Metadata decorators ----------
const IS_PUBLIC = 'isPublic';
const Public = () => SetMetadata(IS_PUBLIC, true);
const ROLES = 'roles';
const Roles = (...roles: string[]) => SetMetadata(ROLES, roles);
const RequirePermission = Reflector.createDecorator<string>();     // typed, no key string to keep in sync

// ---------- A global guard that reads the metadata ----------
@Injectable()
class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}
  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets);
    const overridden = this.reflector.getAllAndOverride<string[]>(ROLES, targets);
    const merged = this.reflector.getAllAndMerge<string[]>(ROLES, targets);
    const permission = this.reflector.get(RequirePermission, context.getHandler());
    trace.push(`guard: handler=${context.getClass().name}.${context.getHandler().name} public=${!!isPublic} roles(override)=${JSON.stringify(overridden)} roles(merge)=${JSON.stringify(merged)} permission=${permission ?? '-'}`);
    if (isPublic) return true;
    const req = context.switchToHttp().getRequest();
    const user = req.headers['x-user'];
    if (!user) throw new UnauthorizedException('No user');
    req.user = { subject: user, roles: String(req.headers['x-roles'] ?? '').split(',').filter(Boolean) };
    if (overridden && !overridden.some((r) => req.user.roles.includes(r))) throw new ForbiddenException(`Needs one of ${overridden.join(', ')}`);
    return true;
  }
}

// ---------- Custom parameter decorators ----------
const CurrentUser = createParamDecorator((field: string | undefined, ctx: ExecutionContext) => {
  const user = ctx.switchToHttp().getRequest().user;
  return field ? user?.[field] : user;
});
const Tenant = createParamDecorator((_data: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest().raw?.tenant ?? ctx.switchToHttp().getRequest().tenant);

// ---------- Composition: several decorators as one ----------
const AdminRoute = (permission: string) => applyDecorators(Roles('admin'), RequirePermission(permission), Header('Cache-Control', 'no-store'));

@Controller('cases')
@Roles('agent')
class CasesController {
  @Get('health') @Public() health() { return { ok: true }; }
  @Get('mine') mine(@CurrentUser('subject') subject: string, @Tenant() tenant: string) { trace.push('handler: mine'); return { subject, tenant }; }
  @Get('admin') @AdminRoute('config:write') admin(@CurrentUser() user: { subject: string; roles: string[] }) { trace.push('handler: admin'); return { user }; }
  @Get('supervisors') @Roles('supervisor') supervisors() { trace.push('handler: supervisors'); return { ok: true }; }
}

@Controller('old-style')
@UseGuards(AuthGuard)               // per-controller guard: works, but a controller that forgets it is public
class OldStyleController { @Get() run() { return { ok: true }; } }

@Controller('forgotten')
class ForgottenController { @Get() run() { return { reachable: 'yes, without any guard on this controller' }; } }

@Module({ controllers: [CasesController, OldStyleController, ForgottenController], providers: [TenantMiddleware] })
class LocalGuardModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(timingMiddleware, TenantMiddleware)
      .exclude({ path: 'cases/health', method: RequestMethod.GET })
      .forRoutes(CasesController);
  }
}

@Module({ imports: [LocalGuardModule], providers: [{ provide: APP_GUARD, useClass: AuthGuard }] })
class SecureByDefaultModule {}

async function run(title: string, module: unknown, requests: Array<[string, Record<string, string>?]>) {
  console.log(`\n===== ${title} =====`);
  const app = await NestFactory.create<NestFastifyApplication>(module as never, new FastifyAdapter(), { logger: false });
  await app.init(); await app.getHttpAdapter().getInstance().ready();
  for (const [url, headers = {}] of requests) {
    trace.length = 0;
    const r = await app.inject({ method: 'GET', url, headers });
    console.log(`GET ${url} ${JSON.stringify(headers)}\n  -> ${r.statusCode} ${r.body}${r.headers['cache-control'] ? `  [cache-control: ${r.headers['cache-control']}]` : ''}`);
    for (const line of trace) console.log('     ', line);
  }
  await app.close();
}

async function main() {
  await run('A. Global guard (APP_GUARD) + metadata: secure by default', SecureByDefaultModule, [
    ['/cases/health'],
    ['/cases/mine'],
    ['/cases/mine', { 'x-user': 'arjun', 'x-roles': 'agent', 'x-tenant': 'bank-au' }],
    ['/cases/mine', { 'x-user': 'arjun', 'x-roles': 'agent', 'x-tenant': 'blocked' }],
    ['/cases/admin', { 'x-user': 'arjun', 'x-roles': 'agent' }],
    ['/cases/admin', { 'x-user': 'ana', 'x-roles': 'admin' }],
    ['/cases/supervisors', { 'x-user': 'arjun', 'x-roles': 'agent' }],
    ['/forgotten'],
  ]);
  await run('B. Per-controller guards only (no APP_GUARD): opt-in security', LocalGuardModule, [
    ['/old-style'],
    ['/forgotten'],
  ]);
}
void main();

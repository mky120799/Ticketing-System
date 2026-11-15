/**
 * Lesson 14 demo: injection scopes and scope bubbling, AsyncLocalStorage as the alternative, dynamic modules,
 * async providers, circular dependencies, ModuleRef, @Optional and validated configuration.
 * Run from docs/learn-nestjs/examples:
 *   npx tsc -p tsconfig.compiled.json && node .build/di-demo.js
 */
import 'reflect-metadata';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  ConfigurableModuleBuilder, Controller, forwardRef, Get, Inject, Injectable, Module, OnModuleInit, Optional, Scope
} from '@nestjs/common';
import { ModuleRef, NestFactory, REQUEST } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { plainToInstance } from 'class-transformer';
import { IsIn, IsInt, IsUrl, Max, Min, validateSync } from 'class-validator';
import { CasesService } from './circular/cases.service';
import { SlaService } from './circular/sla.service';

const created: Record<string, number> = {};
const born = (name: string) => { created[name] = (created[name] ?? 0) + 1; };

// =====================================================================================================
// A. Scopes and scope bubbling
// =====================================================================================================
@Injectable() class Singleton { constructor() { born('Singleton'); } }

@Injectable({ scope: Scope.REQUEST })
class RequestInfo {
  readonly user: string;
  constructor(@Inject(REQUEST) request: { headers: Record<string, string> }) { born('RequestInfo (REQUEST)'); this.user = request.headers['x-user'] ?? 'anonymous'; }
}

@Injectable({ scope: Scope.TRANSIENT }) class Helper { constructor() { born('Helper (TRANSIENT)'); } }

/** Declared as a normal singleton, but it depends on a request-scoped provider... */
@Injectable() class ReportService {
  constructor(private readonly info: RequestInfo, private readonly singleton: Singleton) { born('ReportService (declared DEFAULT)'); }
  whoAmI() { return this.info.user; }
}

@Injectable() class Exporter { constructor(readonly helper: Helper) { born('Exporter'); } }
@Injectable() class Importer { constructor(readonly helper: Helper) { born('Importer'); } }

@Controller('scopes')
class ScopesController {
  constructor(private readonly reports: ReportService, private readonly exporter: Exporter, private readonly importer: Importer) { born('ScopesController'); }
  @Get() run() { return { user: this.reports.whoAmI(), sameHelper: this.exporter.helper === this.importer.helper }; }
}

// ---------- The alternative this project uses: AsyncLocalStorage ----------
const context = new AsyncLocalStorage<{ user: string }>();
@Injectable() class AlsReportService { constructor() { born('AlsReportService (singleton + ALS)'); } whoAmI() { return context.getStore()?.user ?? 'anonymous'; } }
@Controller('als') class AlsController { constructor(private readonly reports: AlsReportService) { born('AlsController'); } @Get() run() { return { user: this.reports.whoAmI() }; } }

@Module({ controllers: [ScopesController, AlsController], providers: [Singleton, RequestInfo, Helper, ReportService, Exporter, Importer, AlsReportService] })
class ScopesModule {}

// =====================================================================================================
// B. A dynamic module built with ConfigurableModuleBuilder, plus an async provider
// =====================================================================================================
interface StorageOptions { bucket: string; region: string }
const { ConfigurableModuleClass, MODULE_OPTIONS_TOKEN } = new ConfigurableModuleBuilder<StorageOptions>().setClassMethodName('forRoot').build();

@Injectable() class StorageService {
  constructor(@Inject(MODULE_OPTIONS_TOKEN) readonly options: StorageOptions) {}
  describe() { return `bucket=${this.options.bucket} region=${this.options.region}`; }
}
@Module({ providers: [StorageService], exports: [StorageService] })
class StorageModule extends ConfigurableModuleClass {}

const SLOW_CLIENT = Symbol('SLOW_CLIENT');
const events: string[] = [];
@Injectable() class UsesStorage implements OnModuleInit {
  constructor(private readonly storage: StorageService, @Inject(SLOW_CLIENT) private readonly client: { ready: boolean }) {}
  onModuleInit() { events.push(`onModuleInit: client.ready=${this.client.ready}, storage ${this.storage.describe()}`); }
}

@Module({
  imports: [StorageModule.forRootAsync({ useFactory: async () => ({ bucket: 'cases-prod', region: 'ap-southeast-2' }) })],
  providers: [UsesStorage, {
    provide: SLOW_CLIENT,
    useFactory: async () => { events.push('async factory started'); await new Promise((r) => setTimeout(r, 50)); events.push('async factory resolved'); return { ready: true }; },
  }],
})
class DynamicModuleDemo {}

// =====================================================================================================
// C. Circular dependency
// =====================================================================================================
// The two services import each other from separate files (./circular). In ONE file the same cycle would crash
// at import time with "ReferenceError: Cannot access 'SlaSvc' before initialization", before Nest even starts.
@Module({ providers: [CasesService, SlaService] }) class CircularModule {}

@Injectable() class CasesSvc2 { constructor(@Inject(forwardRef(() => SlaSvc2)) readonly sla: any) {} }
@Injectable() class SlaSvc2 { constructor(@Inject(forwardRef(() => CasesSvc2)) readonly cases: CasesSvc2) {} }
@Module({ providers: [CasesSvc2, SlaSvc2] }) class ForwardRefModule {}

// =====================================================================================================
// D. ModuleRef and @Optional
// =====================================================================================================
interface Notifier { send(to: string): string }
@Injectable() class EmailNotifier implements Notifier { send(to: string) { return `email to ${to}`; } }
@Injectable() class SmsNotifier implements Notifier { send(to: string) { return `sms to ${to}`; } }
const METRICS = Symbol('METRICS');

@Injectable() class NotifyService {
  constructor(private readonly moduleRef: ModuleRef, @Optional() @Inject(METRICS) private readonly metrics?: unknown) {}
  pick(channel: 'email' | 'sms'): Notifier { return this.moduleRef.get(channel === 'email' ? EmailNotifier : SmsNotifier); }
  async fresh() { return this.moduleRef.create(EmailNotifier); }      // a new, unmanaged instance
  hasMetrics() { return this.metrics !== undefined; }
}
@Module({ providers: [NotifyService, EmailNotifier, SmsNotifier] }) class ModuleRefDemo {}

@Injectable() class NeedsMetrics { constructor(@Inject(METRICS) readonly metrics: unknown) {} }
@Module({ providers: [NeedsMetrics] }) class MissingDepModule {}

// =====================================================================================================
// E. Validated configuration at start-up
// =====================================================================================================
class AppConfig {
  @IsUrl({ require_tld: false, require_protocol: true, protocols: ['postgres', 'postgresql'] }) DATABASE_URL!: string;
  @IsInt() @Min(1) @Max(100) DATABASE_POOL_MAX!: number;
  @IsIn(['log', 'kafka']) OUTBOX_PUBLISHER!: string;
}
function loadConfig(env: Record<string, string | undefined>): AppConfig {
  const config = plainToInstance(AppConfig, env, { enableImplicitConversion: true });
  const errors = validateSync(config, { skipMissingProperties: false });
  if (errors.length) throw new Error('Invalid configuration:\n - ' + errors.flatMap((e) => Object.values(e.constraints ?? {})).join('\n - '));
  return config;
}

// =====================================================================================================
async function main() {
  console.log('\n===== A. Scopes: instances created at start-up and during 3 requests =====');
  const app = await NestFactory.create<NestFastifyApplication>(ScopesModule, new FastifyAdapter(), { logger: false });
  // Exactly what this project does in registerRequestContext(): open the context in a Fastify onRequest hook.
  app.getHttpAdapter().getInstance().addHook('onRequest', (request, _reply, done) => {
    context.run({ user: String(request.headers['x-user'] ?? 'anonymous') }, done);
  });
  await app.init(); await app.getHttpAdapter().getInstance().ready();
  console.log('after start-up:', JSON.stringify(created));
  for (const user of ['arjun', 'priya', 'ana']) {
    const r = await app.inject({ method: 'GET', url: '/scopes', headers: { 'x-user': user } });
    console.log(`GET /scopes as ${user} -> ${r.body}`);
  }
  for (const user of ['arjun', 'priya', 'ana']) {
    const r = await app.inject({ method: 'GET', url: '/als', headers: { 'x-user': user } });
    console.log(`GET /als    as ${user} -> ${r.body}`);
  }
  console.log('after 3+3 requests:', JSON.stringify(created, null, 1));
  await app.close();

  console.log('\n===== B. Dynamic module + async provider =====');
  const app2 = await NestFactory.createApplicationContext(DynamicModuleDemo, { logger: false });
  events.push('createApplicationContext returned');
  for (const e of events) console.log('  ', e);
  await app2.close();

  console.log('\n===== C. Circular dependency =====');
  try { await NestFactory.createApplicationContext(CircularModule, { logger: false, abortOnError: false }); console.log('  created?!'); }
  catch (error) { console.log('  without forwardRef ->\n    ' + String((error as Error).message).trim().split('\n').filter(Boolean).join('\n    ')); }
  const app3 = await NestFactory.createApplicationContext(ForwardRefModule, { logger: false });
  const cases = app3.get(CasesSvc2);
  console.log('  with forwardRef    -> created; cases.sla.cases === cases:', cases.sla.cases === cases);
  await app3.close();

  console.log('\n===== D. ModuleRef and @Optional =====');
  const app4 = await NestFactory.createApplicationContext(ModuleRefDemo, { logger: false });
  const notify = app4.get(NotifyService);
  console.log('  pick(email):', notify.pick('email').send('a@bank'), '| pick(sms):', notify.pick('sms').send('+61...'));
  console.log('  get() returns the singleton:', notify.pick('email') === app4.get(EmailNotifier), '| create() returns a new one:', (await notify.fresh()) !== app4.get(EmailNotifier));
  console.log('  @Optional METRICS missing -> injected undefined, hasMetrics =', notify.hasMetrics());
  await app4.close();
  try { await NestFactory.createApplicationContext(MissingDepModule, { logger: false, abortOnError: false }); }
  catch (error) { console.log('  without @Optional ->', String((error as Error).message).split('\n').slice(0, 2).join(' | ')); }

  console.log('\n===== E. Validated configuration =====');
  console.log('  good:', JSON.stringify(loadConfig({ DATABASE_URL: 'postgresql://app@db:5432/cases', DATABASE_POOL_MAX: '20', OUTBOX_PUBLISHER: 'kafka' })));
  try { loadConfig({ DATABASE_URL: 'db:5432', DATABASE_POOL_MAX: '500', OUTBOX_PUBLISHER: 'kafak' }); }
  catch (error) { console.log('  bad: ', (error as Error).message.replace(/\n/g, '\n        ')); }
}
void main();

import { jest } from '@jest/globals';
import { PolicyService } from '../src/auth/policy.service.js';
import type { UserContext } from '../src/auth/user-context.js';
import { RedisCacheService } from '../src/cache/redis-cache.service.js';
import { ComplianceService } from '../src/compliance/compliance.service.js';
import { CaseConfigurationService } from '../src/configuration/configuration.service.js';
import { PortalService } from '../src/portal/portal.service.js';

function createMemoryCache() {
  const store = new Map<string, unknown>();
  const service = new RedisCacheService();
  jest.spyOn(service, 'getJson').mockImplementation(async <T>(key: string) => (store.has(key) ? (store.get(key) as T) : null));
  jest.spyOn(service, 'setJson').mockImplementation(async (key: string, value: unknown) => { store.set(key, value); });
  jest.spyOn(service, 'delete').mockImplementation(async (key: string) => { store.delete(key); });
  return { store, service };
}

const staffUser = (over: Partial<UserContext> = {}): UserContext => ({
  subject: 'staff-1',
  roles: ['case-agent', 'administrator'],
  branch: 'B1',
  queues: ['payments'],
  department: 'ops',
  legalEntity: 'BANK-AU',
  country: 'AU',
  ...over,
});

describe('RedisCacheService', () => {
  const originalUrl = process.env.REDIS_URL;

  afterEach(() => {
    if (originalUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = originalUrl;
  });

  it('fails open when Redis is not configured', async () => {
    delete process.env.REDIS_URL;
    const cache = new RedisCacheService();

    await expect(cache.getJson('missing')).resolves.toBeNull();
    await expect(cache.setJson('key', { safe: true }, 30)).resolves.toBeUndefined();
    await expect(cache.setJson('bad-ttl', {}, Number.NaN)).rejects.toThrow(RangeError);
    await expect(cache.getOrSetJson('computed', 30, async () => [{ ok: true }])).resolves.toEqual([{ ok: true }]);
    await expect(cache.delete('key')).resolves.toBeUndefined();
    await expect(cache.consumeSlidingWindow('portal-rate-limit:requests:test', 10, 3600, 'member-1')).resolves.toBeNull();
    await expect(cache.onModuleDestroy()).resolves.toBeUndefined();
  });

  it('caches values with getOrSetJson and returns cached hits without calling loader', async () => {
    delete process.env.REDIS_URL;
    const { service } = createMemoryCache();
    const loader = jest.fn(async () => []);

    await expect(service.getOrSetJson('empty:v1', 30, loader)).resolves.toEqual([]);
    await expect(service.getOrSetJson('empty:v1', 30, loader)).resolves.toEqual([]);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(service.setJson).toHaveBeenCalledWith('empty:v1', [], 30);
  });
});

describe('Configuration & Compliance Redis caching', () => {
  it('caches queues, categories, and SLA policies and invalidates after upsert', async () => {
    delete process.env.REDIS_URL;
    const { store, service } = createMemoryCache();
    const dbQuery = jest.fn(async (sql: string) => {
      if (sql.includes('FROM case_queues')) return { rows: [{ queue_key: 'payments', department: 'ops' }, { queue_key: 'fraud', department: 'risk' }] };
      if (sql.includes('FROM ticket_categories')) return { rows: [{ category_key: 'wire', default_queue: 'payments' }, { category_key: 'scam', default_queue: 'fraud' }] };
      if (sql.includes('FROM sla_policies')) return { rows: [{ policy_key: 'standard', priority: 'high', first_response_minutes: 60, resolution_minutes: 480, active: true, calendar: 'wall', pause_while_pending_customer: false }] };
      return { rows: [] };
    });
    const txClient = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('INSERT INTO case_queues')) return { rows: [{ queue_key: 'payments', department: 'ops', legal_entity: 'BANK-AU', country: 'AU', active: true }] };
        if (sql.includes('SELECT q.legal_entity,q.country FROM case_queues q')) return { rows: [{ legal_entity: 'BANK-OLD', country: 'NZ' }] };
        if (sql.includes('SELECT q.legal_entity,q.country FROM ticket_categories')) return { rows: [{ legal_entity: 'BANK-OLD', country: 'NZ' }] };
        if (sql.includes('SELECT legal_entity,country FROM case_queues')) return { rows: [{ legal_entity: 'BANK-AU', country: 'AU' }] };
        if (sql.includes('INSERT INTO ticket_categories')) return { rows: [{ category_key: 'wire', default_queue: 'payments', active: true }] };
        if (sql.includes('INSERT INTO sla_policies')) return { rows: [{ policy_key: 'standard', priority: 'high', first_response_minutes: 30, resolution_minutes: 240, active: true }] };
        return { rows: [], rowCount: 1 };
      }),
    };
    const db = { query: dbQuery, transaction: async <T>(fn: (c: unknown) => Promise<T>) => fn(txClient) };
    const audit = { previous: async () => null, write: async () => undefined };
    const outbox = { enqueue: async () => undefined };
    const cfg = new CaseConfigurationService(db as never, new PolicyService(), audit as never, outbox as never, service);

    const userPayments = staffUser({ queues: ['payments'] });
    const userFraud = staffUser({ queues: ['fraud'] });

    await expect(cfg.queues(userPayments)).resolves.toEqual([{ queue: 'payments', department: 'ops' }]);
    await expect(cfg.queues(userFraud)).resolves.toEqual([{ queue: 'fraud', department: 'risk' }]);
    await expect(cfg.categories(userPayments)).resolves.toEqual([{ category: 'wire', defaultQueue: 'payments' }]);
    await expect(cfg.categories(userFraud)).resolves.toEqual([{ category: 'scam', defaultQueue: 'fraud' }]);
    await expect(cfg.listSlaPolicies(userPayments)).resolves.toHaveLength(1);
    await expect(cfg.listSlaPolicies(userPayments)).resolves.toHaveLength(1);
    expect(dbQuery).toHaveBeenCalledTimes(3);

    store.set('configuration:queues:BANK-OLD:NZ:v1', []);
    store.set('configuration:categories:BANK-OLD:NZ:v1', []);
    await cfg.upsertQueue(userPayments, 'payments', { department: 'ops', legalEntity: 'BANK-AU', country: 'AU', active: true }, 'corr-1');
    expect(store.has('configuration:queues:BANK-AU:AU:v1')).toBe(false);
    expect(store.has('configuration:categories:BANK-AU:AU:v1')).toBe(false);
    expect(store.has('configuration:queues:BANK-OLD:NZ:v1')).toBe(false);
    expect(store.has('configuration:categories:BANK-OLD:NZ:v1')).toBe(false);

    await cfg.categories(userPayments);
    expect(store.has('configuration:categories:BANK-AU:AU:v1')).toBe(true);
    store.set('configuration:categories:BANK-OLD:NZ:v1', []);
    await cfg.upsertCategory(userPayments, 'wire', { defaultQueue: 'payments', active: true } as never, 'corr-2');
    expect(store.has('configuration:categories:BANK-AU:AU:v1')).toBe(false);
    expect(store.has('configuration:categories:BANK-OLD:NZ:v1')).toBe(false);

    await cfg.upsertSlaPolicy(userPayments, 'standard', 'high', { firstResponseMinutes: 30, resolutionMinutes: 240, active: true }, 'corr-3');
    expect(store.has('configuration:sla-policies:v1')).toBe(false);
  });

  it('caches regulatory profiles and holidays per country and invalidates after upsert', async () => {
    delete process.env.REDIS_URL;
    const { store, service } = createMemoryCache();
    const dbQuery = jest.fn(async (sql: string) => {
      if (sql.includes('FROM regulatory_profiles')) return { rows: [{ profile_key: 'au-idr', label: 'AU IDR', jurisdiction: 'AU', acknowledge_business_days: 1, final_response_calendar_days: 30, at_risk_days: 5, active: true }] };
      if (sql.includes('FROM business_holidays')) return { rows: [{ holiday_date: '2026-01-26', name: 'Australia Day' }] };
      return { rows: [] };
    });
    const txClient = { query: jest.fn(async () => ({ rows: [] })) };
    const db = { query: dbQuery, transaction: async <T>(fn: (c: unknown) => Promise<T>) => fn(txClient) };
    const audit = { previous: async () => null, write: async () => undefined };
    const outbox = { enqueue: async () => undefined };
    const compliance = new ComplianceService(db as never, new PolicyService(), audit as never, outbox as never, {} as never, {} as never, service);

    const user = staffUser();
    await expect(compliance.listProfiles(user)).resolves.toHaveLength(1);
    await expect(compliance.listProfiles(user)).resolves.toHaveLength(1);
    await expect(compliance.listHolidays(user)).resolves.toHaveLength(1);
    await expect(compliance.listHolidays(user)).resolves.toHaveLength(1);
    expect(dbQuery).toHaveBeenCalledTimes(2);

    await compliance.upsertProfile(user, 'au-idr', { label: 'AU IDR', jurisdiction: 'AU', acknowledgeBusinessDays: 1, finalResponseCalendarDays: 30, atRiskDays: 5, active: true }, 'corr-4');
    expect(store.has('compliance:regulatory-profiles:AU:v1')).toBe(false);

    await compliance.upsertHoliday(user, '2026-01-26', 'Australia Day', 'corr-5');
    expect(store.has('compliance:holidays:AU:v1')).toBe(false);
  });
});

describe('Portal Redis sliding-window limits', () => {
  it('blocks from the shared counter without querying PostgreSQL', async () => {
    const cache = { consumeSlidingWindow: jest.fn(async () => ({ allowed: false, count: 10 })) };
    const portal = new PortalService({} as never, {} as never, {} as never, cache as never);
    const databaseCount = jest.fn(async () => 0);

    await expect(portal.assertCustomerLimit('PORTAL-customer-1', 'requests', 10, databaseCount)).rejects.toMatchObject({ getStatus: expect.any(Function) });
    expect(databaseCount).not.toHaveBeenCalled();
  });

  it('falls back to the database when Redis is unavailable', async () => {
    const cache = { consumeSlidingWindow: jest.fn(async () => null) };
    const portal = new PortalService({} as never, {} as never, {} as never, cache as never);
    const databaseCount = jest.fn(async () => 2);

    await expect(portal.assertCustomerLimit('PORTAL-customer-1', 'uploads', 20, databaseCount)).resolves.toBeUndefined();
    expect(databaseCount).toHaveBeenCalledTimes(1);
  });
});

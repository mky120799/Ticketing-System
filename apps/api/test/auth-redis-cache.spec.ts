import { createHash, randomUUID } from 'node:crypto';
import { jest } from '@jest/globals';
import { assertTokenActive, lookupEntitlements } from '../src/auth/token-checks.js';

type FakeCache = {
  values: Map<string, unknown>;
  getJson: <T>(key: string) => Promise<T | null>;
  setJson: (key: string, value: unknown) => Promise<void>;
};

const fakeCache = (): FakeCache => {
  const values = new Map<string, unknown>();
  return {
    values,
    getJson: async <T>(key: string) => (values.has(key) ? values.get(key) as T : null),
    setJson: async (key: string, value: unknown) => { values.set(key, value); },
  };
};

const key = (kind: string, value: string, issuer: string, audience: string): string => `auth:${kind}:v1:${createHash('sha256').update(`${issuer}\u0000${audience}\u0000${value}`).digest('hex')}`;

describe('shared Redis authentication cache', () => {
  const envBackup = { ...process.env };

  afterEach(() => {
    process.env = { ...envBackup };
    jest.restoreAllMocks();
  });

  it('accepts a shared introspection result without contacting the IdP', async () => {
    process.env.REDIS_URL = 'redis://shared-cache';
    process.env.AUTH_INTROSPECTION_URL = 'https://idp.example/introspect';
    const issuer = 'https://idp.example/realms/staff'; const audience = 'bank-case-api'; const token = `token-${randomUUID()}`;
    const cache = fakeCache(); cache.values.set(key('introspection', token, issuer, audience), { active: true });
    const fetch = jest.spyOn(globalThis, 'fetch');

    await expect(assertTokenActive(token, { cache, issuer, audience, expiresAt: Math.floor(Date.now() / 1000) + 300 })).resolves.toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('falls through to the IdP and stores the shared result on a miss', async () => {
    process.env.REDIS_URL = 'redis://shared-cache';
    process.env.AUTH_INTROSPECTION_URL = 'https://idp.example/introspect';
    process.env.AUTH_INTROSPECTION_CACHE_SECONDS = '30';
    const issuer = 'https://idp.example/realms/staff'; const audience = 'bank-case-api'; const token = `token-${randomUUID()}`;
    const cache = fakeCache();
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ active: true }), { status: 200, headers: { 'content-type': 'application/json' } }));

    await expect(assertTokenActive(token, { cache, issuer, audience, expiresAt: Math.floor(Date.now() / 1000) + 300 })).resolves.toBeUndefined();
    expect(cache.values.get(key('introspection', token, issuer, audience))).toEqual({ active: true });
  });

  it('uses a shared negative entitlement result without contacting the entitlement service', async () => {
    process.env.REDIS_URL = 'redis://shared-cache';
    process.env.ENTITLEMENT_URL = 'https://entitlements.example/subjects';
    const issuer = 'https://idp.example/realms/staff'; const audience = 'bank-case-api'; const subject = `subject-${randomUUID()}`;
    const cache = fakeCache(); cache.values.set(key('entitlements', subject, issuer, audience), { found: false });
    const fetch = jest.spyOn(globalThis, 'fetch');

    await expect(lookupEntitlements(subject, { cache, issuer, audience })).rejects.toThrow('No entitlements are recorded');
    expect(fetch).not.toHaveBeenCalled();
  });
});

import { createClient, type RedisClientType } from 'redis';
import type { RouteOptions } from 'fastify';

type RateLimitCallback = (error: Error | null, result?: { current: number; ttl: number }) => void;
type RouteInfo = { method?: string; url?: string };
type ChildOptions = RouteOptions & { path: string; prefix: string; routeInfo?: RouteInfo };

const LUA_INCREMENT = `
  local key = KEYS[1]
  local timeWindow = tonumber(ARGV[1])
  local max = tonumber(ARGV[2])
  local current = redis.call('INCR', key)
  if current == 1 then redis.call('PEXPIRE', key, timeWindow) end
  return {current, redis.call('PTTL', key)}
`;

const LUA_READ = `
  local key = KEYS[1]
  local current = redis.call('GET', key)
  if not current then return {0, 0} end
  local ttl = redis.call('PTTL', key)
  if ttl < 0 then ttl = 0 end
  return {tonumber(current), ttl}
`;

/**
 * Shared Redis rate-limit store for multi-pod deployments. It intentionally uses a separate
 * key namespace from RedisCacheService and lets the Fastify plugin fail open if Redis is down.
 */
export class RedisRateLimitStore {
  private static client: RedisClientType | null = null;
  private static connecting: Promise<void> | null = null;
  private keyPrefix: string;

  constructor(options?: unknown) {
    const configuredPrefix = process.env.REDIS_RATE_LIMIT_KEY_PREFIX?.trim();
    this.keyPrefix = `${configuredPrefix || `bank-case:${process.env.NODE_ENV ?? 'development'}:rate-limit`}:`;
    void options;
  }

  incr(key: string, callback: RateLimitCallback, timeWindow: number, max: number): void {
    void this.runIncrement(key, timeWindow, max).then(
      (result) => callback(null, result),
      (error: unknown) => callback(error instanceof Error ? error : new Error('Redis rate-limit operation failed')),
    );
  }

  read(key: string, callback: RateLimitCallback): void {
    void this.runRead(key).then(
      (result) => callback(null, result),
      (error: unknown) => callback(error instanceof Error ? error : new Error('Redis rate-limit read failed')),
    );
  }

  child(options: ChildOptions): RedisRateLimitStore {
    const child = new RedisRateLimitStore(options);
    const route = options.routeInfo;
    child.keyPrefix = `${this.keyPrefix}${route?.method ?? 'unknown'}:${route?.url ?? 'unknown'}:`;
    return child;
  }

  private async runIncrement(key: string, timeWindow: number, max: number): Promise<{ current: number; ttl: number }> {
    const client = await RedisRateLimitStore.readyClient();
    const result = await client.sendCommand([
      'EVAL', LUA_INCREMENT, '1', `${this.keyPrefix}${key}`,
      String(timeWindow), String(max),
    ]) as Array<string | number>;
    return { current: Number(result[0]), ttl: Number(result[1]) };
  }

  private async runRead(key: string): Promise<{ current: number; ttl: number }> {
    const client = await RedisRateLimitStore.readyClient();
    const result = await client.sendCommand(['EVAL', LUA_READ, '1', `${this.keyPrefix}${key}`]) as Array<string | number>;
    return { current: Number(result[0]), ttl: Number(result[1]) };
  }

  private static async readyClient(): Promise<RedisClientType> {
    if (!process.env.REDIS_URL) throw new Error('REDIS_URL is not configured');
    RedisRateLimitStore.client ??= createClient({
      url: process.env.REDIS_URL,
      socket: { connectTimeout: 1000, reconnectStrategy: false },
    });
    if (RedisRateLimitStore.client.listenerCount('error') === 0)
      RedisRateLimitStore.client.on('error', () => undefined);
    if (RedisRateLimitStore.client.isReady) return RedisRateLimitStore.client;
    RedisRateLimitStore.connecting ??= RedisRateLimitStore.client.connect().then(() => undefined).finally(() => {
      RedisRateLimitStore.connecting = null;
    });
    await RedisRateLimitStore.connecting;
    return RedisRateLimitStore.client;
  }
}

import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { createClient } from 'redis';

export interface RedisCacheStats {
  configured: boolean;
  ready: boolean;
  disabled: boolean;
  hits: number;
  misses: number;
  errors: number;
  writes: number;
  deletes: number;
}

const defaultKeyPrefix = `bank-case:${process.env.NODE_ENV ?? 'development'}`;
const keyPrefix = (process.env.REDIS_KEY_PREFIX?.trim() || defaultKeyPrefix).replace(/:+$/, '');
const connectTimeoutMs = Number(process.env.REDIS_CONNECT_TIMEOUT_MS ?? 1000);
const retryDelayMs = Number(process.env.REDIS_RETRY_DELAY_MS ?? 5000);

/**
 * Redis is deliberately a non-authoritative, fail-open cache. PostgreSQL remains
 * the source of truth for every configuration and case decision.
 */
@Injectable()
export class RedisCacheService implements OnModuleDestroy {
  private readonly client = process.env.REDIS_URL
    ? createClient({
        url: process.env.REDIS_URL,
        socket: {
          connectTimeout: Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0 ? connectTimeoutMs : 1000,
          reconnectStrategy: false,
        },
      })
    : null;
  private connecting: Promise<void> | null = null;
  private disabled = false;
  private retryAfter = 0;
  private readonly stats = { hits: 0, misses: 0, errors: 0, writes: 0, deletes: 0 };

  constructor() {
    this.client?.on('error', () => this.markUnavailable());
    this.client?.on('ready', () => {
      this.disabled = false;
      this.retryAfter = 0;
    });
  }

  async getJson<T>(key: string): Promise<T | null> {
    if (!(await this.ready())) {
      this.stats.misses++;
      return null;
    }
    try {
      const value = await this.client!.get(this.redisKey(key));
      if (value === null) {
        this.stats.misses++;
        return null;
      }
      try {
        const parsed = JSON.parse(value) as T;
        this.stats.hits++;
        return parsed;
      } catch {
        // Corrupt data should invalidate only this entry, not disable the entire Redis client.
        this.stats.errors++;
        await this.client!.del(this.redisKey(key)).catch(() => this.markUnavailable());
        this.stats.misses++;
        return null;
      }
    } catch {
      this.markUnavailable();
      this.stats.misses++;
      return null;
    }
  }

  async setJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    this.assertTtl(ttlSeconds);
    if (!(await this.ready())) return;
    try {
      const serialized = JSON.stringify(value);
      if (serialized === undefined) throw new TypeError('Cache value is not JSON-serializable');
      await this.client!.set(this.redisKey(key), serialized, { EX: ttlSeconds });
      this.stats.writes++;
    } catch {
      this.markUnavailable();
    }
  }

  /** Reads `key` from Redis or computes, stores (with TTL), and returns `load()`. */
  async getOrSetJson<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
    const cached = await this.getJson<T>(key);
    if (cached !== null) return cached;
    const value = await load();
    await this.setJson(key, value, ttlSeconds);
    return value;
  }

  async delete(key: string): Promise<void> {
    if (!(await this.ready())) return;
    try {
      await this.client!.del(this.redisKey(key));
      this.stats.deletes++;
    } catch {
      this.markUnavailable();
    }
  }

  getStats(): RedisCacheStats {
    return {
      configured: this.client !== null,
      ready: this.client?.isReady === true && !this.disabled,
      disabled: this.disabled,
      ...this.stats,
    };
  }

  async onModuleDestroy(): Promise<void> {
    if (this.client?.isOpen) await this.client.quit();
  }

  private async ready(): Promise<boolean> {
    if (!this.client) return false;
    if (this.client.isReady) return true;
    if (Date.now() < this.retryAfter) return false;
    this.connecting ??= this.reconnect().catch(() => {
      this.markUnavailable();
    }).finally(() => {
      this.connecting = null;
    });
    await this.connecting;
    return this.client.isReady && !this.disabled;
  }

  private async reconnect(): Promise<void> {
    if (!this.client) return;
    if (this.client.isOpen && !this.client.isReady) await this.client.disconnect();
    if (!this.client.isOpen) await this.client.connect();
  }

  private markUnavailable(): void {
    this.disabled = true;
    this.retryAfter = Date.now() + (Number.isFinite(retryDelayMs) && retryDelayMs >= 0 ? retryDelayMs : 5000);
    this.stats.errors++;
  }

  private redisKey(key: string): string {
    return `${keyPrefix}:${key}`;
  }

  private assertTtl(ttlSeconds: number): void {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 0) {
      throw new RangeError('Redis cache TTL must be a non-negative integer');
    }
  }
}

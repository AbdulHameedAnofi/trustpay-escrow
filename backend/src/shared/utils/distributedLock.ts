import { createHash, randomUUID } from 'crypto';
import { env } from '../../config/env.js';
import { prisma } from '../../config/prisma.js';
import { redisCache } from '../../config/redis.js';
import { logger } from './logger.js';

export type LockBackendType = 'redis' | 'postgres' | 'memory';

export interface LockLease {
  key: string;
  token: string;
  ttlMs: number;
  acquiredAt: number;
  backend: LockBackendType;
}

/**
 * Minimal subset of ioredis used by DistributedLockManager so unit tests can inject
 * an in-memory or mocked Redis client without a live Redis server.
 */
export interface RedisLockClient {
  set(key: string, value: string, pxMode: 'PX', ttlMs: number, nxMode: 'NX'): Promise<string | null>;
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

// Token-verified Lua release: only deletes the key if the stored token matches ARGV[1].
// Prevents an expired leader from deleting another replica's newly acquired lock.
export const LUA_SAFE_UNLOCK = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

// Token-verified Lua renew: extends TTL only if the caller still owns the lock.
export const LUA_SAFE_RENEW = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0
`;

// Atomic leader acquire-or-renew: succeeds if the key does not exist OR is already owned by ARGV[1].
export const LUA_ACQUIRE_OR_RENEW = `
local current = redis.call('GET', KEYS[1])
if not current or current == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return 1
end
return 0
`;

/**
 * Hashes an arbitrary lock key string into a deterministic signed 32-bit integer pair
 * suitable for PostgreSQL `pg_try_advisory_lock(int4, int4)`.
 */
export function hashLockKeyToIntPair(key: string): [number, number] {
  const digest = createHash('sha256').update(key).digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

export interface DistributedLockManagerOptions {
  /** Optional custom Redis client (overrides global redisCache for tests). */
  redisClient?: RedisLockClient | null;
  /** Whether to allow PostgreSQL advisory lock fallback when Redis is unavailable. */
  usePostgresFallback?: boolean;
  /** Optional clock provider for deterministic TTL/failover testing. */
  now?: () => number;
}

interface MemoryLockEntry {
  token: string;
  expiresAt: number;
}

export class DistributedLockManager {
  private readonly customRedisClient?: RedisLockClient | null;
  private readonly usePostgresFallback: boolean;
  private readonly now: () => number;
  private readonly memoryLocks = new Map<string, MemoryLockEntry>();

  constructor(options: DistributedLockManagerOptions = {}) {
    this.customRedisClient = options.redisClient;
    this.usePostgresFallback = options.usePostgresFallback ?? true;
    this.now = options.now ?? (() => Date.now());
  }

  private resolveRedis(): RedisLockClient | null {
    if (this.customRedisClient !== undefined) {
      return this.customRedisClient;
    }
    if (redisCache.isReady()) {
      return redisCache.getClient() as unknown as RedisLockClient | null;
    }
    return null;
  }

  private canUsePostgres(): boolean {
    return this.usePostgresFallback && Boolean(env.databaseUrl) && env.nodeEnv !== 'test';
  }

  /**
   * Attempts to acquire a new distributed lock for `key` with lease duration `ttlMs`.
   * Returns a `LockLease` if acquired, or `null` if held by another replica.
   */
  public async acquire(key: string, ttlMs: number, token: string = randomUUID()): Promise<LockLease | null> {
    const redis = this.resolveRedis();
    if (redis) {
      try {
        const res = await redis.set(key, token, 'PX', ttlMs, 'NX');
        if (res === 'OK') {
          return { key, token, ttlMs, acquiredAt: this.now(), backend: 'redis' };
        }
        return null;
      } catch (err: any) {
        logger.warn(`[DistributedLock] Redis acquire failed for '${key}': ${err?.message || err}`);
      }
    }

    if (this.canUsePostgres()) {
      try {
        const [k1, k2] = hashLockKeyToIntPair(key);
        const rows = (await prisma.$queryRaw<{ locked: boolean }[]>`
          SELECT pg_try_advisory_lock(${k1}::int4, ${k2}::int4) AS locked
        `) as Array<{ locked: boolean }>;
        if (rows?.[0]?.locked) {
          return { key, token, ttlMs, acquiredAt: this.now(), backend: 'postgres' };
        }
        return null;
      } catch (err: any) {
        logger.warn(`[DistributedLock] Postgres advisory lock acquire failed for '${key}': ${err?.message || err}`);
      }
    }

    // In-memory single-instance fallback
    const currentNow = this.now();
    const existing = this.memoryLocks.get(key);
    if (existing && existing.expiresAt > currentNow) {
      return null;
    }
    this.memoryLocks.set(key, { token, expiresAt: currentNow + ttlMs });
    return { key, token, ttlMs, acquiredAt: currentNow, backend: 'memory' };
  }

  /**
   * Acquires the leader lease if unheld, or renews it if already held by `ownerToken`.
   * Ideal for periodic background workers (indexer, auto-release) so the elected leader
   * keeps running across ticks while standbys fail over automatically after `ttlMs`.
   */
  public async acquireOrRenew(key: string, ownerToken: string, ttlMs: number): Promise<LockLease | null> {
    const redis = this.resolveRedis();
    if (redis) {
      try {
        const res = await redis.eval(LUA_ACQUIRE_OR_RENEW, 1, key, ownerToken, ttlMs);
        if (Number(res) === 1) {
          return { key, token: ownerToken, ttlMs, acquiredAt: this.now(), backend: 'redis' };
        }
        return null;
      } catch (err: any) {
        logger.warn(`[DistributedLock] Redis acquireOrRenew failed for '${key}': ${err?.message || err}`);
      }
    }

    if (this.canUsePostgres()) {
      try {
        const [k1, k2] = hashLockKeyToIntPair(key);
        const rows = (await prisma.$queryRaw<{ locked: boolean }[]>`
          SELECT pg_try_advisory_lock(${k1}::int4, ${k2}::int4) AS locked
        `) as Array<{ locked: boolean }>;
        if (rows?.[0]?.locked) {
          return { key, token: ownerToken, ttlMs, acquiredAt: this.now(), backend: 'postgres' };
        }
        return null;
      } catch (err: any) {
        logger.warn(`[DistributedLock] Postgres advisory lock acquireOrRenew failed for '${key}': ${err?.message || err}`);
      }
    }

    const currentNow = this.now();
    const existing = this.memoryLocks.get(key);
    if (existing && existing.expiresAt > currentNow && existing.token !== ownerToken) {
      return null;
    }
    this.memoryLocks.set(key, { token: ownerToken, expiresAt: currentNow + ttlMs });
    return { key, token: ownerToken, ttlMs, acquiredAt: currentNow, backend: 'memory' };
  }

  /**
   * Renews an active lease if and only if the lock is still owned by `lease.token`.
   */
  public async renew(lease: LockLease, ttlMs: number = lease.ttlMs): Promise<boolean> {
    if (lease.backend === 'redis') {
      const redis = this.resolveRedis();
      if (!redis) return false;
      try {
        const res = await redis.eval(LUA_SAFE_RENEW, 1, lease.key, lease.token, ttlMs);
        return Number(res) === 1;
      } catch (err: any) {
        logger.warn(`[DistributedLock] Redis renew failed for '${lease.key}': ${err?.message || err}`);
        return false;
      }
    }

    if (lease.backend === 'postgres') {
      // Session-level Postgres advisory locks remain held until explicitly unlocked or session drops
      return true;
    }

    const currentNow = this.now();
    const existing = this.memoryLocks.get(lease.key);
    if (!existing || existing.token !== lease.token || existing.expiresAt <= currentNow) {
      return false;
    }
    existing.expiresAt = currentNow + ttlMs;
    return true;
  }

  /**
   * Safely releases a lock using token verification so an expired leader can never
   * delete a lock that has already been acquired by a new replica.
   */
  public async release(lease: LockLease): Promise<boolean> {
    if (lease.backend === 'redis') {
      const redis = this.resolveRedis();
      if (!redis) return false;
      try {
        const res = await redis.eval(LUA_SAFE_UNLOCK, 1, lease.key, lease.token);
        return Number(res) === 1;
      } catch (err: any) {
        logger.warn(`[DistributedLock] Redis release failed for '${lease.key}': ${err?.message || err}`);
        return false;
      }
    }

    if (lease.backend === 'postgres') {
      try {
        const [k1, k2] = hashLockKeyToIntPair(lease.key);
        const rows = (await prisma.$queryRaw<{ unlocked: boolean }[]>`
          SELECT pg_advisory_unlock(${k1}::int4, ${k2}::int4) AS unlocked
        `) as Array<{ unlocked: boolean }>;
        return Boolean(rows?.[0]?.unlocked);
      } catch (err: any) {
        logger.warn(`[DistributedLock] Postgres advisory unlock failed for '${lease.key}': ${err?.message || err}`);
        return false;
      }
    }

    const existing = this.memoryLocks.get(lease.key);
    if (!existing || existing.token !== lease.token) {
      return false;
    }
    this.memoryLocks.delete(lease.key);
    return true;
  }

  /**
   * Runs `fn` exclusively under a distributed lock, releasing it automatically on completion.
   */
  public async withLock<T>(
    key: string,
    ttlMs: number,
    fn: () => Promise<T>
  ): Promise<{ acquired: boolean; result?: T }> {
    const lease = await this.acquire(key, ttlMs);
    if (!lease) {
      return { acquired: false };
    }
    try {
      const result = await fn();
      return { acquired: true, result };
    } finally {
      await this.release(lease);
    }
  }

  /** Clears all in-memory locks (useful for tests). */
  public resetMemoryLocks(): void {
    this.memoryLocks.clear();
  }
}

export const distributedLock = new DistributedLockManager();

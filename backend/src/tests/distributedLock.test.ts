import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  DistributedLockManager,
  LUA_ACQUIRE_OR_RENEW,
  LUA_SAFE_RENEW,
  LUA_SAFE_UNLOCK,
  type RedisLockClient,
} from '../shared/utils/distributedLock.js';
import { SorobanIndexerService } from '../services/indexer.service.js';
import { AutoReleaseWorker } from '../modules/auto-release/autoRelease.service.js';
import { milestoneRepository } from '../shared/repositories/index.js';

/**
 * Deterministic in-memory mock of Redis supporting SET NX PX and the exact Lua scripts
 * used by DistributedLockManager, driven by an injectable virtual clock.
 */
function createMockRedisLockClient(getNow: () => number): RedisLockClient & {
  store: Map<string, { value: string; expiresAt: number }>;
  evalCalls: Array<{ script: string; args: (string | number)[] }>;
} {
  const store = new Map<string, { value: string; expiresAt: number }>();
  const evalCalls: Array<{ script: string; args: (string | number)[] }> = [];

  const getValid = (key: string) => {
    const entry = store.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= getNow()) {
      store.delete(key);
      return null;
    }
    return entry;
  };

  return {
    store,
    evalCalls,
    async set(key, value, _pxMode, ttlMs, _nxMode) {
      if (getValid(key)) return null;
      store.set(key, { value, expiresAt: getNow() + ttlMs });
      return 'OK';
    },
    async eval(script, _numKeys, ...args) {
      evalCalls.push({ script, args });
      const key = String(args[0]);
      const token = String(args[1]);
      const current = getValid(key);

      if (script === LUA_SAFE_UNLOCK) {
        if (current && current.value === token) {
          store.delete(key);
          return 1;
        }
        return 0;
      }

      if (script === LUA_SAFE_RENEW) {
        const ttlMs = Number(args[2]);
        if (current && current.value === token) {
          current.expiresAt = getNow() + ttlMs;
          return 1;
        }
        return 0;
      }

      if (script === LUA_ACQUIRE_OR_RENEW) {
        const ttlMs = Number(args[2]);
        if (!current || current.value === token) {
          store.set(key, { value: token, expiresAt: getNow() + ttlMs });
          return 1;
        }
        return 0;
      }

      throw new Error('Unexpected Lua script in mock Redis client');
    },
  };
}

describe('Distributed Leader Election & Advisory Lock (#364)', () => {
  let virtualTime: number;

  beforeEach(() => {
    virtualTime = 1_700_000_000_000;
    vi.restoreAllMocks();
  });

  it('enforces mutual exclusion in Redis and prevents an expired leader from unlocking a new leader via Lua script', async () => {
    const mockRedis = createMockRedisLockClient(() => virtualTime);
    const lockManager = new DistributedLockManager({
      redisClient: mockRedis,
      usePostgresFallback: false,
      now: () => virtualTime,
    });

    const lease1 = await lockManager.acquire('trustpay:lock:test', 5000, 'replica-1');
    expect(lease1).not.toBeNull();
    expect(lease1?.backend).toBe('redis');

    // Replica 2 cannot acquire while Replica 1 holds the lease
    const blocked = await lockManager.acquire('trustpay:lock:test', 5000, 'replica-2');
    expect(blocked).toBeNull();

    // Advance past Replica 1's lease TTL (simulating crash / GC pause)
    virtualTime += 6000;

    // Replica 2 now acquires the expired lock
    const lease2 = await lockManager.acquire('trustpay:lock:test', 5000, 'replica-2');
    expect(lease2).not.toBeNull();

    // Replica 1 wakes up and calls release() with its stale token -> Lua script MUST reject it
    const staleUnlock = await lockManager.release(lease1!);
    expect(staleUnlock).toBe(false);
    expect(mockRedis.store.get('trustpay:lock:test')?.value).toBe('replica-2');

    // Replica 2 releases its own lock cleanly
    const cleanUnlock = await lockManager.release(lease2!);
    expect(cleanUnlock).toBe(true);
    expect(mockRedis.store.has('trustpay:lock:test')).toBe(false);
  });

  it('works seamlessly in single-instance local dev mode without Redis', async () => {
    const lockManager = new DistributedLockManager({
      redisClient: null,
      usePostgresFallback: false,
      now: () => virtualTime,
    });

    const lease = await lockManager.acquire('trustpay:lock:local', 3000, 'local-1');
    expect(lease).not.toBeNull();
    expect(lease?.backend).toBe('memory');

    // Second caller blocked until expiry
    expect(await lockManager.acquire('trustpay:lock:local', 3000, 'local-2')).toBeNull();

    // After TTL expires, failover succeeds
    virtualTime += 3500;
    const lease2 = await lockManager.acquire('trustpay:lock:local', 3000, 'local-2');
    expect(lease2).not.toBeNull();
    expect(await lockManager.release(lease!)).toBe(false);
    expect(await lockManager.release(lease2!)).toBe(true);
  });

  it('ensures only 1 of 2 concurrent SorobanIndexerService replicas polls per tick and fails over when worker 1 stops', async () => {
    const mockRedis = createMockRedisLockClient(() => virtualTime);
    const sharedLock = new DistributedLockManager({
      redisClient: mockRedis,
      usePostgresFallback: false,
      now: () => virtualTime,
    });

    const worker1 = new SorobanIndexerService({
      pollIntervalMs: 1000,
      lockManager: sharedLock,
      lockTtlMs: 5000,
      instanceToken: 'indexer-replica-1',
    });
    const worker2 = new SorobanIndexerService({
      pollIntervalMs: 1000,
      lockManager: sharedLock,
      lockTtlMs: 5000,
      instanceToken: 'indexer-replica-2',
    });

    (worker1 as any).currentLedger = 100;
    (worker2 as any).currentLedger = 100;

    const getEvents1 = vi
      .spyOn((worker1 as any).rpcServer, 'getEvents')
      .mockResolvedValue({ events: [], latestLedger: 100 } as any);
    const getEvents2 = vi
      .spyOn((worker2 as any).rpcServer, 'getEvents')
      .mockResolvedValue({ events: [], latestLedger: 100 } as any);

    // Tick 1: both replicas run concurrently -> only 1 executes getEvents
    await Promise.all([worker1.pollEventsOnce(), worker2.pollEventsOnce()]);
    expect(getEvents1.mock.calls.length + getEvents2.mock.calls.length).toBe(1);

    const leader = getEvents1.mock.calls.length === 1 ? worker1 : worker2;
    const standby = leader === worker1 ? worker2 : worker1;
    const leaderSpy = leader === worker1 ? getEvents1 : getEvents2;
    const standbySpy = leader === worker1 ? getEvents2 : getEvents1;

    // Tick 2: leader renews its lease, standby still skips
    virtualTime += 1000;
    await Promise.all([leader.pollEventsOnce(), standby.pollEventsOnce()]);
    expect(leaderSpy).toHaveBeenCalledTimes(2);
    expect(standbySpy).toHaveBeenCalledTimes(0);

    // Leader stops (releasing its lock) -> standby immediately fails over on next tick
    leader.stop();
    await new Promise((r) => setTimeout(r, 10));

    await standby.pollEventsOnce();
    expect(standbySpy).toHaveBeenCalledTimes(1);

    // Now test crash failover (without calling stop): advance past lease TTL
    virtualTime += 6000;
    await leader.pollEventsOnce();
    expect(leaderSpy).toHaveBeenCalledTimes(3);

    standby.stop();
    leader.stop();
  });

  it('ensures only 1 of 2 concurrent AutoReleaseWorker instances runs per tick and fails over when worker 1 stops', async () => {
    const mockRedis = createMockRedisLockClient(() => virtualTime);
    const sharedLock = new DistributedLockManager({
      redisClient: mockRedis,
      usePostgresFallback: false,
      now: () => virtualTime,
    });

    const reminderSpy = vi
      .spyOn(milestoneRepository, 'findSubmittedForReminders')
      .mockResolvedValue({ data: [], error: null });
    const expiredSpy = vi
      .spyOn(milestoneRepository, 'findExpiredForAutoRelease')
      .mockResolvedValue({ data: [], error: null });

    const worker1 = new AutoReleaseWorker({
      lockManager: sharedLock,
      lockTtlMs: 5000,
      ownerToken: 'autorelease-1',
    });
    const worker2 = new AutoReleaseWorker({
      lockManager: sharedLock,
      lockTtlMs: 5000,
      ownerToken: 'autorelease-2',
    });

    // Tick 1: concurrent execution -> exactly 1 acquires lease and executes queries
    const [ran1, ran2] = await Promise.all([worker1.runTick(), worker2.runTick()]);
    expect([ran1, ran2].filter(Boolean)).toHaveLength(1);
    expect(reminderSpy).toHaveBeenCalledTimes(1);
    expect(expiredSpy).toHaveBeenCalledTimes(1);

    const active = ran1 ? worker1 : worker2;
    const standby = ran1 ? worker2 : worker1;

    // Tick 2 while active is alive -> standby still does not run
    expect(await standby.runTick()).toBe(false);
    expect(reminderSpy).toHaveBeenCalledTimes(1);

    // Active worker stops -> standby immediately takes over
    await active.stop();
    expect(await standby.runTick()).toBe(true);
    expect(reminderSpy).toHaveBeenCalledTimes(2);
    expect(expiredSpy).toHaveBeenCalledTimes(2);

    await standby.stop();
  });
});

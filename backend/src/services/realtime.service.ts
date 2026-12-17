import { randomUUID } from 'crypto';
import { Response } from 'express';
import type { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { redisCache } from '../config/redis.js';
import { logger } from '../shared/utils/logger.js';

export const SSE_USER_CHANNEL = 'trustpay:sse:user';
export const SSE_PROJECT_CHANNEL = 'trustpay:sse:project';

export interface RealtimeEventData {
  event: string;
  data: any;
  timestamp: string;
}

export interface PubSubEnvelope {
  instanceId: string;
  target: string;
  event: string;
  data: any;
}

export interface PubSubBus {
  publish(channel: string, message: string): Promise<number | void> | number | void;
  subscribe(channel: string, handler: (message: string) => void): Promise<void> | void;
  unsubscribe?(channel: string, handler?: (message: string) => void): Promise<void> | void;
  disconnect?(): Promise<void> | void;
}

export interface RealtimeServiceOptions {
  instanceId?: string;
  pubSub?: PubSubBus;
  /** When false, skips automatic Redis Pub/Sub wiring even if REDIS_URL is configured. */
  autoConnectRedis?: boolean;
}

/**
 * Real-Time Server-Sent Events (SSE) Push Gateway
 * Manages low-latency real-time connections for user notifications and project chat/on-chain events.
 * Supports horizontal multi-instance fan-out over Redis Pub/Sub when REDIS_URL is configured,
 * falling back seamlessly to single-node in-memory delivery when Redis is disabled.
 */
export class RealtimeService {
  private static readonly MAX_USER_STREAMS = 5;
  // Map of recipientAddress (uppercase) -> Set of active Express Response streams
  private userStreams: Map<string, Set<Response>> = new Map();

  // Map of projectId -> Set of active Express Response streams
  private projectStreams: Map<string, Set<Response>> = new Map();

  private heartbeatInterval: NodeJS.Timeout | null = null;
  private readonly instanceId: string;
  private pubSub: PubSubBus | null = null;
  private redisSubscriber: Redis | null = null;
  private pubSubHandlers: Map<string, (message: string) => void> = new Map();

  constructor(options: RealtimeServiceOptions = {}) {
    this.instanceId = options.instanceId || randomUUID();
    this.startHeartbeat();

    if (options.pubSub) {
      this.attachPubSub(options.pubSub);
    } else if (options.autoConnectRedis !== false && env.redisUrl) {
      this.initRedisBackplane();
    }
  }

  public getInstanceId(): string {
    return this.instanceId;
  }

  public isPubSubEnabled(): boolean {
    return this.pubSub !== null;
  }

  private attachPubSub(bus: PubSubBus): void {
    this.pubSub = bus;

    const userHandler = (raw: string) => this.handleIncomingPubSub('user', raw);
    const projectHandler = (raw: string) => this.handleIncomingPubSub('project', raw);

    this.pubSubHandlers.set(SSE_USER_CHANNEL, userHandler);
    this.pubSubHandlers.set(SSE_PROJECT_CHANNEL, projectHandler);

    Promise.resolve(bus.subscribe(SSE_USER_CHANNEL, userHandler)).catch((err) => {
      logger.warn(`[RealtimeService] Failed to subscribe to ${SSE_USER_CHANNEL}: ${err?.message || err}`);
    });
    Promise.resolve(bus.subscribe(SSE_PROJECT_CHANNEL, projectHandler)).catch((err) => {
      logger.warn(`[RealtimeService] Failed to subscribe to ${SSE_PROJECT_CHANNEL}: ${err?.message || err}`);
    });
  }

  private initRedisBackplane(): void {
    const sub = redisCache.createSubscriberClient();
    if (!sub) return;

    this.redisSubscriber = sub;
    const channelHandlers = new Map<string, (message: string) => void>();

    sub.on('message', (channel: string, message: string) => {
      const handler = channelHandlers.get(channel);
      if (handler) {
        handler(message);
      }
    });

    const redisBus: PubSubBus = {
      publish: (channel, message) => redisCache.publish(channel, message),
      subscribe: async (channel, handler) => {
        channelHandlers.set(channel, handler);
        if (sub.status === 'wait') {
          await sub.connect();
        }
        await sub.subscribe(channel);
      },
      unsubscribe: async (channel) => {
        channelHandlers.delete(channel);
        if (sub.status === 'ready') {
          await sub.unsubscribe(channel);
        }
      },
      disconnect: async () => {
        channelHandlers.clear();
        try {
          if (sub.status === 'ready') {
            await sub.unsubscribe(SSE_USER_CHANNEL, SSE_PROJECT_CHANNEL);
          }
          await sub.quit();
        } catch {
          sub.disconnect();
        }
      },
    };

    this.attachPubSub(redisBus);
    logger.info(`[RealtimeService] Redis Pub/Sub backplane initialized (instance: ${this.instanceId})`);
  }

  private handleIncomingPubSub(kind: 'user' | 'project', raw: string): void {
    try {
      const envelope = JSON.parse(raw) as PubSubEnvelope;
      if (!envelope || typeof envelope !== 'object') return;
      // Ignore messages originated by this replica to prevent duplicate delivery / echo loops
      if (envelope.instanceId === this.instanceId) {
        return;
      }

      if (kind === 'user') {
        this.deliverToLocalUser(envelope.target, envelope.event, envelope.data);
      } else {
        this.deliverToLocalProject(envelope.target, envelope.event, envelope.data);
      }
    } catch (err: any) {
      logger.warn(`[RealtimeService] Failed to parse Pub/Sub message on ${kind} channel: ${err?.message || err}`);
    }
  }

  private publishEnvelope(channel: string, target: string, event: string, data: any): void {
    if (!this.pubSub) return;

    const envelope: PubSubEnvelope = {
      instanceId: this.instanceId,
      target,
      event,
      data,
    };

    try {
      const result = this.pubSub.publish(channel, JSON.stringify(envelope));
      if (result && typeof (result as Promise<unknown>).catch === 'function') {
        (result as Promise<unknown>).catch((err: any) => {
          logger.warn(`[RealtimeService] Pub/Sub publish failed on ${channel}: ${err?.message || err}`);
        });
      }
    } catch (err: any) {
      logger.warn(`[RealtimeService] Pub/Sub publish threw on ${channel}: ${err?.message || err}`);
    }
  }

  /**
   * Initializes periodic keep-alive heartbeat comments (: keep-alive\n\n)
   * to prevent Cloudflare, Nginx, or corporate proxies from dropping idle SSE connections.
   */
  public startHeartbeat(intervalMs = 25000): void {
    if (this.heartbeatInterval) return;

    this.heartbeatInterval = setInterval(() => {
      this.sendHeartbeat();
    }, intervalMs);

    // Unref so the interval timer does not hold the Node process open in test suites
    if (this.heartbeatInterval && typeof this.heartbeatInterval.unref === 'function') {
      this.heartbeatInterval.unref();
    }
  }

  public stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  /**
   * Gracefully shuts down heartbeat timers, Redis Pub/Sub subscriber connections, and local streams.
   */
  public async shutdown(): Promise<void> {
    this.stopHeartbeat();

    const bus = this.pubSub;
    this.pubSub = null;

    if (bus) {
      for (const [channel, handler] of this.pubSubHandlers.entries()) {
        if (bus.unsubscribe) {
          try {
            await bus.unsubscribe(channel, handler);
          } catch (err: any) {
            logger.warn(`[RealtimeService] Failed to unsubscribe from ${channel}: ${err?.message || err}`);
          }
        }
      }
      this.pubSubHandlers.clear();

      if (bus.disconnect) {
        try {
          await bus.disconnect();
        } catch (err: any) {
          logger.warn(`[RealtimeService] Failed to disconnect Pub/Sub bus: ${err?.message || err}`);
        }
      }
    }

    this.redisSubscriber = null;
    this.reset();
  }

  private sendHeartbeat(): void {
    const heartbeatComment = `: keep-alive\n\n`;

    // Ping all user streams
    for (const [address, clients] of this.userStreams.entries()) {
      for (const res of Array.from(clients)) {
        try {
          res.write(heartbeatComment);
        } catch {
          clients.delete(res);
        }
      }
      if (clients.size === 0) {
        this.userStreams.delete(address);
      }
    }

    // Ping all project streams
    for (const [projectId, clients] of this.projectStreams.entries()) {
      for (const res of Array.from(clients)) {
        try {
          res.write(heartbeatComment);
        } catch {
          clients.delete(res);
        }
      }
      if (clients.size === 0) {
        this.projectStreams.delete(projectId);
      }
    }
  }

  /**
   * Registers a client response stream for user-specific events (e.g. notifications).
   */
  public registerUserStream(address: string, res: Response): void {
    const key = address.trim().toUpperCase();
    if (!this.userStreams.has(key)) {
      this.userStreams.set(key, new Set());
    }
    const clients = this.userStreams.get(key)!;
    if (clients.size >= RealtimeService.MAX_USER_STREAMS) {
      res.status(429).json({ error: 'Too many realtime connections for this user' });
      return;
    }
    clients.add(res);

    logger.info(`[RealtimeService] User connected to SSE stream: ${key} (connections: ${clients.size})`);

    // Setup standard SSE headers
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (typeof (res as any).flushHeaders === 'function') {
      (res as any).flushHeaders();
    }

    // Send initial connection handshake event
    this.sendEventToResponse(res, 'connected', {
      status: 'connected',
      channel: `user:${key}`,
      timestamp: new Date().toISOString(),
    });

    res.on('close', () => {
      this.unregisterUserStream(key, res);
    });
  }

  public unregisterUserStream(address: string, res: Response): void {
    const key = address.trim().toUpperCase();
    const clients = this.userStreams.get(key);
    if (clients) {
      clients.delete(res);
      logger.info(`[RealtimeService] User disconnected from SSE: ${key} (remaining: ${clients.size})`);
      if (clients.size === 0) {
        this.userStreams.delete(key);
      }
    }
  }

  /**
   * Registers a client response stream for project-specific events (e.g. chat messages, on-chain events).
   */
  public registerProjectStream(projectId: string, res: Response): void {
    const key = projectId.trim();
    if (!this.projectStreams.has(key)) {
      this.projectStreams.set(key, new Set());
    }
    this.projectStreams.get(key)!.add(res);

    logger.info(`[RealtimeService] Client joined project SSE stream: ${key} (connections: ${this.projectStreams.get(key)!.size})`);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (typeof (res as any).flushHeaders === 'function') {
      (res as any).flushHeaders();
    }

    this.sendEventToResponse(res, 'connected', {
      status: 'connected',
      channel: `project:${key}`,
      timestamp: new Date().toISOString(),
    });

    res.on('close', () => {
      this.unregisterProjectStream(key, res);
    });
  }

  public unregisterProjectStream(projectId: string, res: Response): void {
    const key = projectId.trim();
    const clients = this.projectStreams.get(key);
    if (clients) {
      clients.delete(res);
      logger.info(`[RealtimeService] Client left project SSE stream: ${key} (remaining: ${clients.size})`);
      if (clients.size === 0) {
        this.projectStreams.delete(key);
      }
    }
  }

  private deliverToLocalUser(address: string, event: string, data: any): number {
    const key = address.trim().toUpperCase();
    const clients = this.userStreams.get(key);
    if (!clients || clients.size === 0) {
      return 0;
    }

    let sent = 0;
    for (const res of Array.from(clients)) {
      try {
        this.sendEventToResponse(res, event, data);
        sent++;
      } catch {
        clients.delete(res);
      }
    }
    return sent;
  }

  private deliverToLocalProject(projectId: string, event: string, data: any): number {
    const key = projectId.trim();
    const clients = this.projectStreams.get(key);
    if (!clients || clients.size === 0) {
      return 0;
    }

    let sent = 0;
    for (const res of Array.from(clients)) {
      try {
        this.sendEventToResponse(res, event, data);
        sent++;
      } catch {
        clients.delete(res);
      }
    }
    return sent;
  }

  /**
   * Broadcasts an event to all active streams for a specific user (locally and across Redis replicas).
   */
  public broadcastToUser(address: string, event: string, data: any): number {
    const key = address.trim().toUpperCase();
    const sent = this.deliverToLocalUser(key, event, data);
    this.publishEnvelope(SSE_USER_CHANNEL, key, event, data);
    return sent;
  }

  /**
   * Broadcasts an event to all active streams in a project channel (locally and across Redis replicas).
   */
  public broadcastToProject(projectId: string, event: string, data: any): number {
    const key = projectId.trim();
    const sent = this.deliverToLocalProject(key, event, data);
    this.publishEnvelope(SSE_PROJECT_CHANNEL, key, event, data);
    return sent;
  }

  private sendEventToResponse(res: Response, event: string, data: any): void {
    const formattedData = typeof data === 'string' ? data : JSON.stringify(data);
    res.write(`event: ${event}\ndata: ${formattedData}\n\n`);
  }

  public getStats() {
    return {
      instanceId: this.instanceId,
      pubSubEnabled: this.pubSub !== null,
      activeUserChannels: this.userStreams.size,
      activeProjectChannels: this.projectStreams.size,
      totalUserConnections: Array.from(this.userStreams.values()).reduce((acc, set) => acc + set.size, 0),
      totalProjectConnections: Array.from(this.projectStreams.values()).reduce((acc, set) => acc + set.size, 0),
    };
  }

  public reset(): void {
    this.userStreams.clear();
    this.projectStreams.clear();
  }
}

export const realtimeService = new RealtimeService();

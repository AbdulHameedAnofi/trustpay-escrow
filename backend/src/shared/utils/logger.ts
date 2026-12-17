import winston from 'winston';
import { env } from '../../config/env.js';
import { getRequestId } from '../middleware/correlation.js';

const { combine, timestamp, printf, colorize } = winston.format;

const SENSITIVE_KEYS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'token',
  'jwt',
  'password',
  'secret',
  'stellarserversecret',
  'supabaseservicekey',
  'apikey',
]);

export function redactString(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED_JWT]')
    .replace(/\bS[A-Z2-7]{55}\b/g, '[REDACTED_STELLAR_SECRET]')
    .replace(/([a-zA-Z0-9._%+-]+)@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g, '[REDACTED_EMAIL]');
}

export function redactValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return redactString(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = redactValue(val, seen);
    }
  }
  return out;
}

const correlationAndRedactionFormat = winston.format((info) => {
  const requestId = info.requestId ?? getRequestId();
  if (requestId) {
    info.requestId = requestId;
  }

  if (typeof info.message === 'string') {
    info.message = redactString(info.message);
  }
  if (typeof info.stack === 'string') {
    info.stack = redactString(info.stack);
  }

  for (const key of Object.keys(info)) {
    if (key === 'level' || key === 'message' || key === 'timestamp' || key === 'stack') {
      continue;
    }
    if (SENSITIVE_KEYS.has(key.toLowerCase())) {
      info[key] = '[REDACTED]';
    } else {
      info[key] = redactValue(info[key]);
    }
  }

  return info;
});

const myFormat = printf(({ level, message, timestamp, stack, requestId }) => {
  const reqPrefix = requestId ? ` [req:${requestId}]` : '';
  return `${timestamp} [${level}]${reqPrefix}: ${stack || message}`;
});

export const logger = winston.createLogger({
  level: env.nodeEnv === 'development' ? 'debug' : 'info',
  format: combine(
    timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    winston.format.errors({ stack: true }),
    correlationAndRedactionFormat(),
    env.nodeEnv === 'development' ? colorize() : winston.format.uncolorize(),
    myFormat,
  ),
  transports: [
    new winston.transports.Console(),
  ],
});

export const stream = {
  write: (message: string) => {
    logger.info(message.trim());
  },
};

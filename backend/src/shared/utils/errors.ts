import type { Response } from 'express';
import { logger } from './logger.js';
import { getRequestId } from '../middleware/correlation.js';

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;
  readonly isOperational: boolean;

  constructor(
    message: string,
    statusCode = 500,
    code = 'INTERNAL_ERROR',
    details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.isOperational = statusCode < 500;
  }
}

export function sendServerError(
  res: Response,
  message: string,
  err: unknown,
  details?: unknown,
): Response {
  const requestId = getRequestId();
  logger.error(message, {
    requestId,
    error: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
  });

  if (process.env.NODE_ENV === 'production') {
    return res.status(500).json({
      error: 'Internal server error',
      ...(requestId ? { requestId } : {}),
    });
  }

  return res.status(500).json({
    error: message,
    ...(requestId ? { requestId } : {}),
    ...(details !== undefined ? { details } : {}),
  });
}

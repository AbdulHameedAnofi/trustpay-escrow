import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { logger } from '../utils/logger.js';
import { redeemSseTicket } from '../../modules/auth/sseTicketStore.js';

export interface AuthenticatedUser {
  stellar_address: string;
  role?: string;
  is_client?: boolean;
  is_freelancer?: boolean;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser;
}

function extractSessionToken(req: Request): string | undefined {
  let token: string | undefined = req.cookies?.token || req.cookies?.trustpay_session;

  if (!token && req.headers.authorization) {
    const authHeader = req.headers.authorization;
    if (authHeader.startsWith('Bearer ')) {
      token = authHeader.substring(7).trim();
    }
  }

  return token;
}

function verifyJwtToUser(token: string): AuthenticatedUser {
  const decoded = jwt.verify(token, env.jwtSecret) as any;
  return {
    stellar_address: decoded.sub || decoded.stellar_address,
    role: decoded.role,
    is_client: decoded.is_client,
    is_freelancer: decoded.is_freelancer,
  };
}

export const authenticate = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const token = extractSessionToken(req);

    if (!token) {
      return res.status(401).json({
        error: 'Authentication required. Please authenticate via Stellar SEP-0010 Web Auth.',
      });
    }

    req.user = verifyJwtToUser(token);
    next();
  } catch (err: any) {
    logger.warn(`Authentication failed: ${err.message}`);
    return res.status(401).json({
      error: 'Invalid or expired authentication session. Please sign in again.',
      details: err.message,
    });
  }
};

/**
 * Authenticates Server-Sent Events (SSE) stream requests via:
 *  1. HttpOnly session cookie (`token` / `trustpay_session`)
 *  2. `Authorization: Bearer <jwt>` header
 *  3. Short-lived, single-use opaque `?ticket=<opaque>` minted by `POST /api/auth/sse-ticket` (#362)
 *
 * Plaintext `?token=<jwt>` query parameters are intentionally rejected to prevent JWT leakage
 * in access logs, browser history, and proxy Referer headers.
 */
export const authenticateSse = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const sessionToken = extractSessionToken(req);
    if (sessionToken) {
      req.user = verifyJwtToUser(sessionToken);
      return next();
    }

    const rawTicket = req.query?.ticket;
    if (typeof rawTicket === 'string' && rawTicket.trim().length > 0) {
      const user = await redeemSseTicket(rawTicket.trim());
      if (!user) {
        return res.status(401).json({
          error: 'Invalid, expired, or already-used SSE stream ticket. Please request a new ticket.',
        });
      }
      req.user = user;
      return next();
    }

    return res.status(401).json({
      error: 'Authentication required. Provide an HttpOnly session cookie or a single-use ?ticket= from POST /api/auth/sse-ticket.',
    });
  } catch (err: any) {
    logger.warn(`SSE authentication failed: ${err.message}`);
    return res.status(401).json({
      error: 'Invalid or expired authentication session. Please sign in again.',
      details: err.message,
    });
  }
};

export const optionalAuthenticate = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const token = extractSessionToken(req);

    if (token) {
      req.user = verifyJwtToUser(token);
    }
  } catch (err: any) {
    // Graceful fallback for optional auth
    logger.debug(`Optional auth skipped: ${err.message}`);
  }
  next();
};

import { randomBytes } from 'crypto';
import { redisCache } from '../../config/redis.js';
import type { AuthenticatedUser } from '../../shared/middleware/auth.js';

export const SSE_TICKET_TTL_SECONDS = 30;
const TICKET_KEY_PREFIX = 'sse_ticket:';

interface TicketEntry {
  user: AuthenticatedUser;
  expiresAt: number;
}

// In-memory fallback store used when Redis is unavailable (single-node / local dev / tests)
const memoryTickets = new Map<string, TicketEntry>();

function pruneExpired(now = Date.now()): void {
  for (const [key, entry] of memoryTickets.entries()) {
    if (entry.expiresAt <= now) {
      memoryTickets.delete(key);
    }
  }
}

/**
 * Issues a cryptographically random 32-byte opaque, single-use SSE stream ticket
 * bound to the authenticated user, valid for `ttlSeconds` (default 30s).
 */
export async function issueSseTicket(
  user: AuthenticatedUser,
  ttlSeconds: number = SSE_TICKET_TTL_SECONDS
): Promise<{ ticket: string; expiresIn: number }> {
  const ticket = randomBytes(32).toString('base64url');
  const payload = JSON.stringify({
    stellar_address: user.stellar_address,
    role: user.role,
    is_client: user.is_client,
    is_freelancer: user.is_freelancer,
  });

  if (redisCache.isReady()) {
    await redisCache.set(`${TICKET_KEY_PREFIX}${ticket}`, payload, ttlSeconds);
  } else {
    pruneExpired();
    memoryTickets.set(ticket, {
      user: {
        stellar_address: user.stellar_address,
        role: user.role,
        is_client: user.is_client,
        is_freelancer: user.is_freelancer,
      },
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  return { ticket, expiresIn: ttlSeconds };
}

/**
 * Atomically redeems and invalidates a single-use SSE stream ticket.
 * Returns the bound AuthenticatedUser on first valid redemption, or null if the
 * ticket is unknown, expired, or has already been redeemed.
 */
export async function redeemSseTicket(ticket: string): Promise<AuthenticatedUser | null> {
  if (!ticket || typeof ticket !== 'string') return null;

  const redisResult = await redisCache.getAndDelete(`${TICKET_KEY_PREFIX}${ticket}`);
  if (redisResult !== undefined) {
    if (redisResult === null) return null;
    try {
      const parsed = JSON.parse(redisResult) as AuthenticatedUser;
      return parsed?.stellar_address ? parsed : null;
    } catch {
      return null;
    }
  }

  // Fallback to in-memory store
  const entry = memoryTickets.get(ticket);
  if (!entry) return null;

  // Delete immediately before checking expiry so redemption is strictly single-use
  memoryTickets.delete(ticket);

  if (entry.expiresAt <= Date.now()) {
    return null;
  }

  return entry.user;
}

/**
 * Clears in-memory SSE tickets (for unit tests).
 */
export function clearSseTickets(): void {
  memoryTickets.clear();
}

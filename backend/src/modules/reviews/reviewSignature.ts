import { createHash } from 'crypto';
import { Keypair } from '@stellar/stellar-sdk';

export interface ReviewPayload {
  projectId: string;
  reviewer: string;
  reviewee: string;
  rating: number;
  comment: string;
  skills: string[];
}

/**
 * Canonical text a reviewer signs. Must stay byte-identical to
 * `buildReviewMessage` in frontend/src/lib/reviewSignature.ts.
 */
export function buildReviewMessage(p: ReviewPayload): string {
  return JSON.stringify({
    project_id: p.projectId,
    reviewer: p.reviewer,
    reviewee: p.reviewee,
    rating: p.rating,
    comment: p.comment,
    skills: p.skills,
  });
}

/**
 * Verifies a base64 or hex Ed25519 signature by `address` over `message`, made either over the raw
 * bytes or via SEP-53 (what wallets such as Freighter produce from `signMessage`).
 */
export function verifyReviewSignature(address: string, message: string, signature: string): boolean {
  const bytes = /^[0-9a-f]{128}$/i.test(signature)
    ? Buffer.from(signature, 'hex')
    : Buffer.from(signature, 'base64');
  if (bytes.length !== 64) return false;

  try {
    const keypair = Keypair.fromPublicKey(address);
    const sep53 = createHash('sha256').update(`Stellar Signed Message:\n${message}`, 'utf8').digest();
    return keypair.verify(sep53, bytes) || keypair.verify(Buffer.from(message, 'utf8'), bytes);
  } catch {
    return false;
  }
}

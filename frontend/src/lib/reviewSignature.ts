import { signMessage } from '@stellar/freighter-api';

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
 * `buildReviewMessage` in backend/src/modules/reviews/reviewSignature.ts.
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
 * Signs the review with Freighter (SEP-53) and returns the base64 signature, or undefined when the
 * wallet declines or cannot sign messages. The API accepts unsigned reviews but marks them as such.
 */
export async function signReview(payload: ReviewPayload): Promise<string | undefined> {
  try {
    const result = await signMessage(buildReviewMessage(payload), { address: payload.reviewer });
    if (result.error || !result.signedMessage) return undefined;
    return typeof result.signedMessage === 'string'
      ? result.signedMessage
      : result.signedMessage.toString('base64');
  } catch (err) {
    console.warn('Review was not signed:', err);
    return undefined;
  }
}

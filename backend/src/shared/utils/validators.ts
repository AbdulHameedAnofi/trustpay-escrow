import { z } from 'zod';
import { StrKey } from '@stellar/stellar-sdk';

/**
 * Normalizes a Stellar account address to its canonical uppercase form (#342).
 * Returns null when the value is not a valid Ed25519 `G...` public key.
 */
export function normalizeStellarAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toUpperCase();
  return StrKey.isValidEd25519PublicKey(normalized) ? normalized : null;
}

export function normalizeContractId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toUpperCase();
  return StrKey.isValidContract(normalized) ? normalized : null;
}

export function normalizeTokenIdentifier(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  if (StrKey.isValidContract(upper)) return upper;
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const code = trimmed.slice(0, colonIdx).trim();
    const issuer = trimmed.slice(colonIdx + 1).trim().toUpperCase();
    if (/^[A-Za-z0-9]{1,12}$/.test(code) && StrKey.isValidEd25519PublicKey(issuer)) {
      return `${code.toUpperCase()}:${issuer}`;
    }
  }
  return null;
}

export const stellarPublicKeySchema = z
  .string()
  .transform((v) => v.trim().toUpperCase())
  .refine((v) => StrKey.isValidEd25519PublicKey(v), {
    message: 'Must be a valid Stellar G... public key',
  });

export const sorobanContractIdSchema = z
  .string()
  .transform((v) => v.trim().toUpperCase())
  .refine((v) => StrKey.isValidContract(v), {
    message: 'Must be a valid Soroban C... contract ID',
  });

const optionalContractId = (label: string) =>
  z
    .string()
    .optional()
    .transform((v, ctx): string | undefined => {
      if (v === undefined || v.trim() === '') return undefined;
      const normalized = normalizeContractId(v);
      if (!normalized) {
        ctx.addIssue({ code: 'custom', message: `${label} must be a valid Soroban C... contract ID` });
        return z.NEVER;
      }
      return normalized;
    });

const optionalTokenAddress = () =>
  z
    .string()
    .optional()
    .transform((v, ctx): string | undefined => {
      if (v === undefined || v.trim() === '') return undefined;
      const normalized = normalizeTokenIdentifier(v);
      if (!normalized) {
        ctx.addIssue({
          code: 'custom',
          message: 'token_address must be a valid C... contract ID or CODE:G... asset identifier',
        });
        return z.NEVER;
      }
      return normalized;
    });

/** Optional Stellar `G...` public key, normalized to uppercase; empty string is treated as absent. */
const optionalStellarAddress = (label: string) =>
  z
    .string()
    .optional()
    .transform((v, ctx): string | undefined => {
      if (v === undefined || v.trim() === '') return undefined;
      const normalized = normalizeStellarAddress(v);
      if (!normalized) {
        ctx.addIssue({ code: 'custom', message: `${label} must be a valid Stellar G... public key` });
        return z.NEVER;
      }
      return normalized;
    });

export const projectSchema = z.object({
  title: z.string().min(3, 'Title must be at least 3 characters').max(200, 'Title is too long'),
  description: z.string().optional(),
  category: z.string().min(1, 'Category is required'),
  custom_category: z.string().optional(),
  budget: z.number().positive('Budget must be greater than 0'),
  deadline: z.string().optional(),
  visibility: z.string().optional(),
  attachments: z.array(z.any()).optional(),
  /**
   * Ignored as a source of truth: the client is always the authenticated wallet (#342).
   * If supplied it must match the session address, otherwise the request is rejected with 403.
   */
  client_address: optionalStellarAddress('Client wallet address'),
  freelancer_address: optionalStellarAddress('Freelancer wallet address'),
  status: z.string().optional(),
  contract_id: optionalContractId('Contract ID'),
  project_id_onchain: z.union([z.number(), z.string(), z.bigint()]).optional(),
  token: z.enum(['USDC', 'EURC', 'XLM', 'PYUSD']).optional().default('USDC'),
  token_address: optionalTokenAddress(),
  yield_enabled: z.boolean().optional().default(false),
  estimated_yield: z.number().optional().default(0),
  blend_pool_address: optionalContractId('Blend pool address'),
  retainer_config: z.any().optional(),
  milestones: z.array(z.any()).optional()
});

export type ProjectFormData = z.infer<typeof projectSchema>;

export const PROJECT_STATUSES = ['draft', 'open', 'in_progress', 'disputed', 'completed', 'cancelled'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export const updateProjectSchema = z.object({
  status: z.enum(PROJECT_STATUSES).optional(),
  contract_id: optionalContractId('Contract ID'),
  project_id_onchain: z.union([z.number(), z.string().min(1), z.bigint()]).optional(),
  freelancer_address: optionalStellarAddress('Freelancer wallet address'),
  arbiter_address: optionalStellarAddress('Arbiter wallet address'),
});

export type UpdateProjectData = z.infer<typeof updateProjectSchema>;

export const milestoneSchema = z.object({
  title: z.string().min(2, 'Title must be at least 2 characters').max(150, 'Title is too long'),
  description: z.string().optional(),
  amount: z.number().positive('Amount must be greater than 0'),
  due_date: z.string().optional(),
  start_date: z.string().optional(),
  depends_on: z.array(z.number().int().nonnegative()).optional(),
  milestone_index: z.number().int().nonnegative('Order must be a non-negative integer').optional(),
  revision_limit: z.number().int().nonnegative('Revision limit must be non-negative').optional().default(0),
  deliverable_type: z.string().optional(),
});

export const milestoneArraySchema = z.array(milestoneSchema);
export type MilestoneFormData = z.infer<typeof milestoneSchema>;

export const proposalSchema = z.object({
  project_id: z.string().min(1, 'Project ID is required'),
  freelancer_address: stellarPublicKeySchema,
  cover_note: z.string().min(5, 'Cover note must be at least 5 characters'),
  portfolio_url: z.string().url('Invalid portfolio URL').optional().or(z.literal('')),
});

export type ProposalFormData = z.infer<typeof proposalSchema>;

export const updateProposalStatusSchema = z.object({
  status: z.union([z.literal('accepted'), z.literal('denied'), z.literal('pending')]),
  project_id_onchain: z.union([z.number(), z.string(), z.bigint()]).optional(),
  escrow_tx_hash: z.string().optional(),
  assign_tx_hash: z.string().optional(),
});

export type UpdateProposalStatusData = z.infer<typeof updateProposalStatusSchema>;

export const updateMilestoneStatusSchema = z.object({
  status: z.union([
    z.literal('pending'),
    z.literal('submitted'),
    z.literal('in_revision'),
    z.literal('approved'),
    z.literal('disputed'),
  ]),
  actor_address: z.string().optional(),
  deliverable_hash: z.string().optional(),
  deliverable_url: z.string().optional(),
  deliverable_notes: z.string().optional(),
  revision_note: z.string().optional(),
});

export type UpdateMilestoneStatusData = z.infer<typeof updateMilestoneStatusSchema>;

export const requestRevisionSchema = z.object({
  revision_note: z.string().min(3, 'Revision note must be at least 3 characters'),
  revision_checklist: z.array(z.string().min(1)).max(12).optional(),
  revision_attachments: z
    .array(
      z.object({
        name: z.string().min(1),
        size: z.number().nonnegative().optional(),
        type: z.string().optional(),
        url: z.string().min(1),
      })
    )
    .max(3)
    .optional(),
  actor_address: z.string().optional(),
});

export type RequestRevisionData = z.infer<typeof requestRevisionSchema>;

export const counterOfferMilestoneSchema = z.object({
  milestone_index: z.number().int().nonnegative(),
  title: z.string().min(1).max(200).optional(),
  amount: z.number().positive('Counter-offer amounts must be greater than 0'),
  due_date: z.string().optional(),
});

export const counterOfferSchema = z.object({
  action: z.enum(['counter', 'accept', 'decline']),
  milestones: z
    .array(counterOfferMilestoneSchema)
    .min(1)
    .max(60)
    .refine(
      (terms) => new Set(terms.map((t) => t.milestone_index)).size === terms.length,
      { message: 'Counter-offer milestone_index values must be unique' }
    )
    .optional(),
  note: z.string().max(2000).optional(),
  /** @deprecated Ignored by the server: the actor is always the authenticated wallet (#345). */
  actor_address: z.string().optional(),
});

export type CounterOfferData = z.infer<typeof counterOfferSchema>;

const starRating = z.number().int().min(1, 'Ratings must be between 1 and 5').max(5, 'Ratings must be between 1 and 5');
export const MAX_REVIEW_COMMENT_LENGTH = 2000;

/**
 * Accepts either an overall `rating`, or the three category scores sent by the review modal, in
 * which case the overall rating is their mean. `testimonial` is the modal's name for `comment`.
 */
export const reviewSchema = z
  .object({
    rating: starRating.optional(),
    quality: starRating.optional(),
    communication: starRating.optional(),
    timeliness: starRating.optional(),
    comment: z.string().trim().max(MAX_REVIEW_COMMENT_LENGTH, 'Comment is too long').optional(),
    testimonial: z.string().trim().max(MAX_REVIEW_COMMENT_LENGTH, 'Comment is too long').optional(),
    skills: z.array(z.string().trim().min(1).max(60)).max(20).optional().default([]),
    signature: z.string().trim().min(1).max(256).optional(),
  })
  .refine(
    (r) =>
      r.rating !== undefined ||
      (r.quality !== undefined && r.communication !== undefined && r.timeliness !== undefined),
    { message: 'Provide rating, or all of quality, communication and timeliness', path: ['rating'] }
  );

export type ReviewFormData = z.infer<typeof reviewSchema>;

export const createDisputeSchema = z.object({
  project_id: z.string().min(1, 'project_id is required'),
  /** Omit to dispute the project as a whole. */
  milestone_id: z.string().min(1).optional(),
  reason: z.string().trim().min(10, 'Reason must be at least 10 characters').max(5000, 'Reason is too long'),
});

export const disputeEvidenceSchema = z.object({
  file_name: z.string().trim().min(1, 'file_name is required').max(255),
  // Only link schemes that are safe to render; rejects javascript:, data:, etc.
  file_url: z
    .string()
    .trim()
    .max(2048)
    .regex(/^(https?|ipfs):\/\/\S+$/i, 'file_url must be an http(s):// or ipfs:// URL'),
  file_type: z.string().trim().max(100).optional(),
  file_size: z.number().int().nonnegative().optional(),
  content_hash: z.string().trim().max(128).optional(),
  description: z.string().trim().max(2000).optional(),
});

export const resolveDisputeSchema = z.object({
  resolution_details: z
    .string()
    .trim()
    .min(10, 'resolution_details must be at least 10 characters')
    .max(5000, 'resolution_details is too long'),
});

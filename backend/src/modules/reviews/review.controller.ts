import { Request, Response } from 'express';
import { supabase } from '../../config/supabase.js';
import { AuthenticatedRequest } from '../../shared/middleware/auth.js';
import { logger } from '../../shared/utils/logger.js';
import {
  auditDenied,
  getProjectParticipants,
  getProjectRoles,
  isUserAuthorizedForProject,
} from '../../shared/utils/projectAccess.js';
import { normalizeStellarAddress, reviewSchema } from '../../shared/utils/validators.js';
import { createNotification } from '../notifications/notification.service.js';
import { buildReviewMessage, verifyReviewSignature } from './reviewSignature.js';

const round = (value: number, decimals: number) => Number(value.toFixed(decimals));

const serializeReview = (review: any) => ({
  ...review,
  rating: Number(review.rating),
  /** True when the reviewer also signed the payload with their Stellar key. */
  verified: Boolean(review.signature),
});

/** POST /api/projects/:id/reviews */
export const createReview = async (req: AuthenticatedRequest, res: Response): Promise<any> => {
  try {
    const projectId = String(req.params.id);
    const validation = reviewSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: 'Validation failed', details: validation.error.issues });
    }
    const { quality, communication, timeliness, skills, signature } = validation.data;
    const comment = validation.data.comment ?? validation.data.testimonial ?? '';
    const rating = validation.data.rating ?? round((quality! + communication! + timeliness!) / 3, 1);

    const participants = await getProjectParticipants(projectId, ['status']);
    if (!participants) return res.status(404).json({ error: 'Project not found' });

    const actor = req.user!.stellar_address;
    const roles = getProjectRoles(actor, participants);
    const isClient = roles.includes('client');
    if (!isClient && !roles.includes('freelancer')) {
      auditDenied({
        action: 'review.create',
        actor,
        resource: 'project',
        resourceId: projectId,
        reason: 'not the client or freelancer',
      });
      return res.status(403).json({ error: 'Forbidden: only the project client or freelancer may submit a review' });
    }

    if (participants.project.status !== 'completed') {
      return res.status(400).json({ error: 'Reviews can only be submitted once the project is completed' });
    }

    const reviewer = isClient ? participants.clientAddress! : participants.freelancerAddress!;
    const reviewee = isClient ? participants.freelancerAddress : participants.clientAddress;
    if (!reviewee) {
      return res.status(400).json({ error: 'This project has no counterparty to review' });
    }

    if (signature) {
      const message = buildReviewMessage({ projectId, reviewer, reviewee, rating, comment, skills });
      if (!verifyReviewSignature(reviewer, message, signature)) {
        return res.status(400).json({ error: 'Invalid review signature' });
      }
    }

    const { data: existing, error: existingError } = await supabase
      .from('reviews')
      .select('id')
      .eq('project_id', projectId)
      .eq('reviewer_address', reviewer)
      .maybeSingle();
    if (existingError) {
      logger.error('Error checking for an existing review:', existingError);
      return res.status(500).json({ error: 'Failed to submit review' });
    }
    if (existing) return res.status(409).json({ error: 'You have already reviewed this project' });

    const { data: review, error } = await supabase
      .from('reviews')
      .insert([
        {
          project_id: projectId,
          reviewer_address: reviewer,
          reviewee_address: reviewee,
          rating,
          quality_rating: quality ?? null,
          communication_rating: communication ?? null,
          timeliness_rating: timeliness ?? null,
          comment: comment || null,
          skills,
          signature: signature || null,
        },
      ])
      .select('*')
      .single();
    // Unique violation: a concurrent request from the same reviewer won the race
    if (error?.code === '23505') {
      return res.status(409).json({ error: 'You have already reviewed this project' });
    }
    if (error || !review) {
      logger.error('Error inserting review:', error);
      return res.status(500).json({ error: 'Failed to submit review' });
    }

    await createNotification({
      recipient_address: reviewee,
      sender_address: reviewer,
      project_id: projectId,
      type: 'review_received',
      title: 'New Review Received ⭐',
      message: `You received a ${rating}/5 review for '${participants.project.title}'.`,
      link: `/projects/${projectId}`,
    });

    return res.status(201).json({ message: 'Review submitted successfully', review: serializeReview(review) });
  } catch (err) {
    logger.error('Unexpected error submitting review:', err);
    return res.status(500).json({ error: 'Failed to submit review' });
  }
};

/** GET /api/projects/:id/reviews: public, except that private projects stay hidden from outsiders. */
export const getProjectReviews = async (req: AuthenticatedRequest, res: Response): Promise<any> => {
  try {
    const projectId = String(req.params.id);
    const participants = await getProjectParticipants(projectId, ['visibility']);
    const hidden =
      participants?.project.visibility === 'private' &&
      !(req.user && isUserAuthorizedForProject(req.user.stellar_address, req.user.role, participants));
    if (!participants || hidden) return res.status(404).json({ error: 'Project not found' });

    const { data, error } = await supabase
      .from('reviews')
      .select('*')
      .eq('project_id', projectId)
      .order('created_at', { ascending: false });
    if (error) {
      logger.error('Error fetching project reviews:', error);
      return res.status(500).json({ error: 'Failed to fetch reviews' });
    }

    return res.json({ reviews: (data || []).map(serializeReview) });
  } catch (err) {
    logger.error('Unexpected error fetching project reviews:', err);
    return res.status(500).json({ error: 'Failed to fetch reviews' });
  }
};

/**
 * GET /api/users/:address/reputation
 * A valid wallet with no history yields an empty scorecard rather than 404.
 */
export const getUserReputation = async (req: Request, res: Response): Promise<any> => {
  try {
    const address = normalizeStellarAddress(req.params.address);
    if (!address) return res.status(400).json({ error: 'Invalid Stellar address' });

    const { data: user, error: userError } = await supabase
      .from('users')
      .select('id')
      .eq('stellar_address', address)
      .maybeSingle();
    if (userError) throw userError;

    let projects: any[] = [];
    let reviews: any[] = [];
    const disputedIds = new Set<string>();

    if (user) {
      const { data, error } = await supabase
        .from('projects')
        .select('id, status, budget, token')
        .or(`client_id.eq.${user.id},freelancer_id.eq.${user.id}`)
        .in('status', ['completed', 'disputed']);
      if (error) throw error;
      projects = data || [];
      projects.filter((p) => p.status === 'disputed').forEach((p) => disputedIds.add(p.id));

      if (projects.length > 0) {
        const { data: disputes, error: disputesError } = await supabase
          .from('disputes')
          .select('project_id')
          .in('project_id', projects.map((p) => p.id));
        if (disputesError) throw disputesError;
        (disputes || []).forEach((d: any) => disputedIds.add(d.project_id));
      }

      const { data: received, error: reviewsError } = await supabase
        .from('reviews')
        .select('*, project:project_id(title, visibility)')
        .eq('reviewee_address', address)
        .order('created_at', { ascending: false });
      if (reviewsError) throw reviewsError;
      reviews = received || [];
    }

    const completed = projects.filter((p) => p.status === 'completed');
    const volumeByToken: Record<string, number> = {};
    for (const p of completed) {
      const token = String(p.token || 'USDC').toUpperCase();
      volumeByToken[token] = round((volumeByToken[token] || 0) + Number(p.budget || 0), 7);
    }
    const totalVolume = Object.values(volumeByToken).reduce((sum, v) => sum + v, 0);
    const ratingSum = reviews.reduce((sum, r) => sum + Number(r.rating), 0);

    return res.json({
      reputation: {
        address,
        average_rating: reviews.length > 0 ? round(ratingSum / reviews.length, 2) : null,
        review_count: reviews.length,
        completed_escrows: completed.length,
        /** Escrows that were disputed at any point, including ones that have since settled. */
        disputed_escrows: disputedIds.size,
        total_escrows: projects.length,
        /** Nominal sum across tokens; use settled_volume_by_token for per-asset figures. */
        total_settled_volume: round(totalVolume, 7),
        settled_volume_by_token: volumeByToken,
        total_volume_usdc: volumeByToken.USDC || 0,
        // Reviews of private projects count towards the average but their content is not published.
        reviews: reviews
          .filter((r) => r.project?.visibility !== 'private')
          .map(({ project, ...review }) => ({ ...serializeReview(review), project_title: project?.title ?? null })),
      },
    });
  } catch (err) {
    logger.error('Unexpected error building reputation scorecard:', err);
    return res.status(500).json({ error: 'Failed to load reputation' });
  }
};

import { supabase } from '../../config/supabase.js';
import { getProjectParticipants, ProjectParticipantsInfo } from '../../shared/utils/projectAccess.js';
import { realtimeService } from '../../services/realtime.service.js';
import { logger } from '../../shared/utils/logger.js';
import { createNotification } from '../notifications/notification.service.js';

/** `resolved_by` marker for disputes closed by an indexed settlement rather than through the API. */
export const ON_CHAIN_RESOLVER = 'on-chain';

/** Addresses of the project's arbiter, or of every registered arbiter when none is assigned. */
async function getArbiterAddresses(participants: ProjectParticipantsInfo): Promise<string[]> {
  if (participants.arbiterAddress) return [participants.arbiterAddress];
  const { data, error } = await supabase.from('users').select('stellar_address').eq('role', 'arbiter');
  if (error) {
    logger.warn('Could not load platform arbiters for dispute notification:', error);
    return [];
  }
  return (data || []).map((u: any) => u.stellar_address);
}

/** Notifies client, freelancer and arbiter(s), and pushes the event to the project's SSE stream. */
export async function notifyDisputeParties(
  participants: ProjectParticipantsInfo,
  dispute: { id: string; status?: string | null },
  event: { type: string; title: string; message: string; sender?: string }
): Promise<void> {
  const recipients = new Set(
    [
      participants.clientAddress,
      participants.freelancerAddress,
      ...(await getArbiterAddresses(participants)),
    ].filter((a): a is string => Boolean(a))
  );

  await Promise.all(
    [...recipients].map((recipient) =>
      createNotification({
        recipient_address: recipient,
        sender_address: event.sender,
        project_id: participants.project.id,
        type: event.type,
        title: event.title,
        message: event.message,
        link: `/disputes/${dispute.id}`,
      })
    )
  );

  try {
    realtimeService.broadcastToProject(participants.project.id, event.type, {
      disputeId: dispute.id,
      status: dispute.status,
    });
  } catch (err) {
    logger.warn(`Failed to broadcast ${event.type} for dispute ${dispute.id}:`, err);
  }
}

/**
 * Closes every open dispute of a project after its settlement was indexed on-chain. Disputes an
 * arbiter already resolved through the API keep their rationale. Throws on database errors so the
 * indexer retries the event.
 */
export async function resolveDisputesFromChain(projectId: string, resolutionDetails: string): Promise<number> {
  const { data, error } = await supabase
    .from('disputes')
    .update({
      status: 'resolved',
      resolution_details: resolutionDetails,
      resolved_by: ON_CHAIN_RESOLVER,
      resolved_at: new Date().toISOString(),
    })
    .eq('project_id', projectId)
    .eq('status', 'open')
    .select('*');
  if (error) throw error;

  const resolved = Array.isArray(data) ? data : [];
  if (resolved.length > 0) {
    const participants = await getProjectParticipants(projectId);
    if (participants) {
      for (const dispute of resolved) {
        await notifyDisputeParties(participants, dispute, {
          type: 'dispute_resolved',
          title: 'Dispute Settled On-Chain',
          message: `The dispute on '${participants.project.title}' was settled. ${resolutionDetails}`,
        });
      }
    }
  }
  return resolved.length;
}

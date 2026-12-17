import { prisma } from '../../config/prisma.js';
import { supabase } from '../../config/supabase.js';
import { logger } from '../utils/logger.js';
import {
  isPrismaEnabled,
  mapPrismaMilestoneToWire,
  type EnrichedMilestoneWire,
  type MilestoneWire,
} from './types.js';
import { userRepository } from './user.repository.js';

export interface MilestoneWithProjectParticipants {
  milestone: MilestoneWire;
  project: {
    id: string;
    title: string;
    client_id: string | null;
    freelancer_id: string | null;
    arbiter_id: string | null;
  };
  clientAddress?: string;
  freelancerAddress?: string;
  arbiterAddress?: string;
  participantAddresses: string[];
}

function mapPrismaEnrichedMilestone(m: any): EnrichedMilestoneWire {
  const base = mapPrismaMilestoneToWire(m);
  const proj = m.project;
  return {
    ...base,
    projects: proj
      ? {
          id: proj.id,
          title: proj.title,
          client_id: proj.clientId ?? null,
          freelancer_id: proj.freelancerId ?? null,
          client: proj.client?.stellarAddress
            ? { stellar_address: proj.client.stellarAddress }
            : null,
          freelancer: proj.freelancer?.stellarAddress
            ? { stellar_address: proj.freelancer.stellarAddress }
            : null,
        }
      : null,
  };
}

export const milestoneRepository = {
  /**
   * Loads a milestone together with its parent project and participant addresses
   * in a single relational Prisma query.
   */
  async findByIdWithParticipants(milestoneId: string): Promise<MilestoneWithProjectParticipants | null> {
    if (isPrismaEnabled()) {
      const row = await prisma.milestone.findUnique({
        where: { id: milestoneId },
        include: {
          project: {
            include: {
              client: { select: { stellarAddress: true } },
              freelancer: { select: { stellarAddress: true } },
              arbiter: { select: { stellarAddress: true } },
            },
          },
        },
      });

      if (!row || !row.project) return null;

      const clientAddress = row.project.client?.stellarAddress;
      const freelancerAddress = row.project.freelancer?.stellarAddress;
      const arbiterAddress = row.project.arbiter?.stellarAddress;
      const participantAddresses = [clientAddress, freelancerAddress, arbiterAddress]
        .filter(Boolean)
        .map((a) => a!.toUpperCase());

      return {
        milestone: mapPrismaMilestoneToWire(row),
        project: {
          id: row.project.id,
          title: row.project.title,
          client_id: row.project.clientId ?? null,
          freelancer_id: row.project.freelancerId ?? null,
          arbiter_id: row.project.arbiterId ?? null,
        },
        clientAddress,
        freelancerAddress,
        arbiterAddress,
        participantAddresses,
      };
    }

    const { data: milestone, error } = await supabase
      .from('milestones')
      .select('*')
      .eq('id', milestoneId)
      .maybeSingle();

    if (error || !milestone) return null;

    const { data: project, error: pError } = await supabase
      .from('projects')
      .select('id, title, client_id, freelancer_id, arbiter_id')
      .eq('id', milestone.project_id)
      .maybeSingle();

    if (pError || !project) return null;

    const userIds = [project.client_id, project.freelancer_id, project.arbiter_id].filter(Boolean);
    const users = await userRepository.findByIds(userIds);
    const userMap = new Map(users.map((u) => [u.id, u.stellar_address]));

    const clientAddress = project.client_id ? userMap.get(project.client_id) : undefined;
    const freelancerAddress = project.freelancer_id ? userMap.get(project.freelancer_id) : undefined;
    const arbiterAddress = project.arbiter_id ? userMap.get(project.arbiter_id) : undefined;
    const participantAddresses = [clientAddress, freelancerAddress, arbiterAddress]
      .filter(Boolean)
      .map((a) => a!.toUpperCase());

    return {
      milestone: milestone as MilestoneWire,
      project: project as any,
      clientAddress,
      freelancerAddress,
      arbiterAddress,
      participantAddresses,
    };
  },

  async createMany(milestonesToInsert: Array<Record<string, any>>): Promise<{ data: MilestoneWire[] | null; error: any }> {
    if (isPrismaEnabled()) {
      try {
        const created = await prisma.$transaction(
          milestonesToInsert.map((m, idx) =>
            prisma.milestone.create({
              data: {
                projectId: m.project_id,
                milestoneIndex: m.milestone_index ?? idx,
                title: m.title,
                description: m.description ?? null,
                amount: m.amount,
                dueDate: m.due_date ? new Date(m.due_date) : null,
                revisionLimit: m.revision_limit ?? 0,
                deliverableType: m.deliverable_type ?? null,
                status: m.status || 'pending',
              },
            })
          )
        );
        return { data: created.map(mapPrismaMilestoneToWire), error: null };
      } catch (err: any) {
        return { data: null, error: err };
      }
    }

    const { data, error } = await supabase.from('milestones').insert(milestonesToInsert).select();
    return { data: (data as MilestoneWire[]) || null, error };
  },

  /**
   * Optimistically updates a milestone only if its current status matches `expectedStatus`.
   */
  async updateConditional(
    id: string,
    expectedStatus: string,
    payload: Record<string, any>
  ): Promise<{ data: MilestoneWire | null; error: any }> {
    if (isPrismaEnabled()) {
      try {
        const prismaData: Record<string, any> = {};
        if (payload.status !== undefined) prismaData.status = payload.status;
        if (payload.submitted_at !== undefined) {
          prismaData.submittedAt = payload.submitted_at ? new Date(payload.submitted_at) : null;
        }
        if (payload.auto_release_at !== undefined) {
          prismaData.autoReleaseAt = payload.auto_release_at ? new Date(payload.auto_release_at) : null;
        }
        if (payload.last_reminder_day !== undefined) {
          prismaData.lastReminderDay = payload.last_reminder_day;
        }

        const result = await prisma.milestone.updateMany({
          where: { id, status: expectedStatus },
          data: prismaData,
        });

        if (result.count === 0) {
          return { data: null, error: null };
        }

        const updated = await prisma.milestone.findUnique({ where: { id } });
        if (!updated) return { data: null, error: null };

        const wire = mapPrismaMilestoneToWire(updated);
        // Preserve optional fields returned in wire payload for revision/deliverable updates
        if (payload.revisions_remaining !== undefined) wire.revisions_remaining = payload.revisions_remaining;
        if (payload.deliverable_hash !== undefined) wire.deliverable_hash = payload.deliverable_hash;
        if (payload.deliverable_url !== undefined) wire.deliverable_url = payload.deliverable_url;
        if (payload.deliverable_notes !== undefined) wire.deliverable_notes = payload.deliverable_notes;
        if (payload.revision_note !== undefined) wire.revision_note = payload.revision_note;

        return { data: wire, error: null };
      } catch (err: any) {
        return { data: null, error: err };
      }
    }

    const { data, error } = await supabase
      .from('milestones')
      .update(payload)
      .eq('id', id)
      .eq('status', expectedStatus)
      .select('*')
      .maybeSingle();

    return { data: (data as MilestoneWire) || null, error };
  },

  /**
   * Fetches all submitted milestones eligible for timelock reminders with their project &
   * client/freelancer addresses in a single relational query.
   */
  async findSubmittedForReminders(): Promise<{ data: EnrichedMilestoneWire[]; error: any }> {
    if (isPrismaEnabled()) {
      try {
        const rows = await prisma.milestone.findMany({
          where: {
            status: 'submitted',
            submittedAt: { not: null },
          },
          include: {
            project: {
              include: {
                client: { select: { stellarAddress: true } },
                freelancer: { select: { stellarAddress: true } },
              },
            },
          },
        });
        return { data: rows.map(mapPrismaEnrichedMilestone), error: null };
      } catch (err: any) {
        return { data: [], error: err };
      }
    }

    const { data: rawMilestones, error } = await supabase
      .from('milestones')
      .select('*, projects:project_id(id, title, client_id, freelancer_id, client:client_id(stellar_address), freelancer:freelancer_id(stellar_address))')
      .eq('status', 'submitted')
      .not('submitted_at', 'is', null);

    if (error || !rawMilestones) {
      return { data: [], error };
    }

    return { data: rawMilestones as EnrichedMilestoneWire[], error: null };
  },

  /**
   * Fetches all submitted milestones whose auto_release_at timestamp has passed,
   * with project & client/freelancer addresses in a single relational query.
   */
  async findExpiredForAutoRelease(nowIso: string): Promise<{ data: EnrichedMilestoneWire[]; error: any }> {
    if (isPrismaEnabled()) {
      try {
        const rows = await prisma.milestone.findMany({
          where: {
            status: 'submitted',
            autoReleaseAt: { lte: new Date(nowIso) },
          },
          include: {
            project: {
              include: {
                client: { select: { stellarAddress: true } },
                freelancer: { select: { stellarAddress: true } },
              },
            },
          },
        });
        return { data: rows.map(mapPrismaEnrichedMilestone), error: null };
      } catch (err: any) {
        return { data: [], error: err };
      }
    }

    const { data: rawMilestones, error } = await supabase
      .from('milestones')
      .select('*, projects:project_id(id, title, client_id, freelancer_id, client:client_id(stellar_address), freelancer:freelancer_id(stellar_address))')
      .eq('status', 'submitted')
      .lte('auto_release_at', nowIso);

    if (error || !rawMilestones) {
      return { data: [], error };
    }

    return { data: rawMilestones as EnrichedMilestoneWire[], error: null };
  },

  async updateLastReminderDay(id: string, day: number): Promise<void> {
    if (isPrismaEnabled()) {
      await prisma.milestone.update({
        where: { id },
        data: { lastReminderDay: day },
      });
      return;
    }

    const { error } = await supabase
      .from('milestones')
      .update({ last_reminder_day: day })
      .eq('id', id);

    if (error) {
      logger.error(`Failed to update last_reminder_day for milestone ${id}:`, error);
    }
  },

  async markApproved(id: string): Promise<{ error: any }> {
    if (isPrismaEnabled()) {
      try {
        await prisma.milestone.update({
          where: { id },
          data: { status: 'approved' },
        });
        return { error: null };
      } catch (err: any) {
        return { error: err };
      }
    }

    const { error } = await supabase
      .from('milestones')
      .update({ status: 'approved' })
      .eq('id', id);

    return { error };
  },
};

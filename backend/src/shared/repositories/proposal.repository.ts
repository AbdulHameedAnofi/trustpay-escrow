import { prisma } from '../../config/prisma.js';
import { supabase } from '../../config/supabase.js';
import {
  isPrismaEnabled,
  mapPrismaProposalToWire,
  type ProposalWire,
} from './types.js';

export const proposalRepository = {
  async findByProjectId(projectId: string): Promise<ProposalWire[]> {
    if (isPrismaEnabled()) {
      const rows = await prisma.proposal.findMany({
        where: { projectId },
        orderBy: { createdAt: 'desc' },
      });
      return rows.map(mapPrismaProposalToWire);
    }

    const { data } = await supabase
      .from('proposals')
      .select('*')
      .eq('project_id', projectId)
      .order('created_at', { ascending: false });

    return (data as ProposalWire[]) || [];
  },

  async findById(id: string): Promise<ProposalWire | null> {
    if (isPrismaEnabled()) {
      const row = await prisma.proposal.findUnique({ where: { id } });
      return row ? mapPrismaProposalToWire(row) : null;
    }

    const { data } = await supabase
      .from('proposals')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    return (data as ProposalWire) || null;
  },

  async create(input: {
    project_id: string;
    freelancer_address: string;
    cover_note: string;
    portfolio_url?: string | null;
  }): Promise<ProposalWire> {
    if (isPrismaEnabled()) {
      const created = await prisma.proposal.create({
        data: {
          projectId: input.project_id,
          freelancerAddress: input.freelancer_address,
          coverNote: input.cover_note,
          portfolioUrl: input.portfolio_url ?? null,
          status: 'pending',
        },
      });
      return mapPrismaProposalToWire(created);
    }

    const { data, error } = await supabase
      .from('proposals')
      .insert([{ ...input, status: 'pending' }])
      .select('*')
      .single();

    if (error || !data) {
      throw error || new Error('Failed to create proposal');
    }
    return data as ProposalWire;
  },

  async updateStatus(id: string, status: string): Promise<ProposalWire | null> {
    if (isPrismaEnabled()) {
      const updated = await prisma.proposal.update({
        where: { id },
        data: { status },
      });
      return mapPrismaProposalToWire(updated);
    }

    const { data, error } = await supabase
      .from('proposals')
      .update({ status })
      .eq('id', id)
      .select('*')
      .maybeSingle();

    if (error) throw error;
    return (data as ProposalWire) || null;
  },
};

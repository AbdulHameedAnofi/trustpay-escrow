import { prisma } from '../../config/prisma.js';
import { supabase } from '../../config/supabase.js';
import { logger } from '../utils/logger.js';
import {
  isPrismaEnabled,
  mapApplicantFromProposal,
  mapPrismaProjectToWire,
  type ProjectWire,
} from './types.js';
import { userRepository } from './user.repository.js';

export interface ListProjectsParams {
  page: number;
  limit: number;
  clientAddress?: string;
  authUserId?: string | null;
}

export interface ListProjectsResult {
  projects: ProjectWire[];
  totalProjects: number;
}

export interface CreateProjectInput {
  projectPayload: Record<string, any>;
  milestones?: Array<Record<string, any>>;
  files?: Array<Record<string, any>>;
}

export const projectRepository = {
  /**
   * Lists paginated projects with client, freelancer, milestones, files, and proposals.
   * Uses a single relational Prisma query when DATABASE_URL is configured.
   */
  async listProjects(params: ListProjectsParams): Promise<ListProjectsResult> {
    const { page, limit, clientAddress, authUserId } = params;
    const offset = (page - 1) * limit;

    if (isPrismaEnabled()) {
      let filterClientId: string | undefined;
      if (clientAddress) {
        const clientUser = await userRepository.findByAddress(clientAddress);
        if (!clientUser?.id) {
          return { projects: [], totalProjects: 0 };
        }
        filterClientId = clientUser.id;
      }

      const visibilityFilter = authUserId
        ? {
            OR: [
              { visibility: null },
              { visibility: { not: 'private' } },
              { clientId: authUserId },
              { freelancerId: authUserId },
              { arbiterId: authUserId },
            ],
          }
        : {
            OR: [{ visibility: null }, { visibility: { not: 'private' } }],
          };

      const where: any = filterClientId
        ? { AND: [visibilityFilter, { clientId: filterClientId }] }
        : visibilityFilter;

      const [rows, totalProjects] = await Promise.all([
        prisma.project.findMany({
          where,
          include: {
            client: { select: { stellarAddress: true } },
            freelancer: { select: { stellarAddress: true } },
            milestones: true,
            projectFiles: true,
            proposals: { orderBy: { createdAt: 'desc' } },
          },
          orderBy: { createdAt: 'desc' },
          skip: offset,
          take: limit,
        }),
        prisma.project.count({ where }),
      ]);

      return {
        projects: rows.map(mapPrismaProjectToWire),
        totalProjects,
      };
    }

    // Supabase fallback (preserves single-query relational client/freelancer join)
    let query = supabase
      .from('projects')
      .select('*, client:client_id(stellar_address), freelancer:freelancer_id(stellar_address)', {
        count: 'exact',
      });

    if (authUserId) {
      query = query.or(
        `visibility.is.null,visibility.neq.private,client_id.eq.${authUserId},freelancer_id.eq.${authUserId},arbiter_id.eq.${authUserId}`
      );
    } else {
      query = query.or('visibility.is.null,visibility.neq.private');
    }

    if (clientAddress) {
      const { data: user } = await supabase
        .from('users')
        .select('id')
        .eq('stellar_address', clientAddress)
        .single();

      if (user && user.id) {
        query = query.eq('client_id', user.id);
      } else {
        return { projects: [], totalProjects: 0 };
      }
    }

    const { data: projects, count, error: pError } = await query
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (pError) {
      throw pError;
    }

    const projectIds = (projects || []).map((p: any) => p.id);
    let milestonesList: any[] = [];
    let filesList: any[] = [];
    let proposalsList: any[] = [];

    if (projectIds.length > 0) {
      const [{ data: milestones }, { data: projectFiles }, { data: proposals }] = await Promise.all([
        supabase.from('milestones').select('*').in('project_id', projectIds),
        supabase.from('project_files').select('*').in('project_id', projectIds),
        supabase
          .from('proposals')
          .select('*')
          .in('project_id', projectIds)
          .order('created_at', { ascending: false }),
      ]);

      milestonesList = milestones || [];
      filesList = projectFiles || [];
      proposalsList = proposals || [];
    }

    const enrichedProjects = (projects || []).map((proj: any) => {
      const projMilestones = milestonesList.filter((m) => m.project_id === proj.id);
      const projFiles = filesList.filter((f) => f.project_id === proj.id);
      const projProposals = proposalsList.filter((p) => p.project_id === proj.id);

      return {
        ...proj,
        client_address: proj.client?.stellar_address || null,
        freelancer_address: proj.freelancer?.stellar_address || null,
        milestones: projMilestones,
        files: projFiles,
        attachments: projFiles.map((f) => f.file_url || f.file_name),
        proposals: projProposals,
        applicants: projProposals.map(mapApplicantFromProposal),
      };
    });

    return {
      projects: enrichedProjects,
      totalProjects: count || 0,
    };
  },

  /**
   * Fetches a single project by ID with client, freelancer, arbiter, milestones, and files
   * in a single relational Prisma query (eliminating manual multi-query usersMap assembly).
   */
  async findByIdWithRelations(id: string): Promise<ProjectWire | null> {
    if (isPrismaEnabled()) {
      const project = await prisma.project.findUnique({
        where: { id },
        include: {
          client: { select: { stellarAddress: true } },
          freelancer: { select: { stellarAddress: true } },
          arbiter: { select: { stellarAddress: true } },
          milestones: true,
          projectFiles: true,
        },
      });
      return project ? mapPrismaProjectToWire(project) : null;
    }

    const { data: project, error: projectError } = await supabase
      .from('projects')
      .select(
        '*, client:client_id(stellar_address), freelancer:freelancer_id(stellar_address), arbiter:arbiter_id(stellar_address)'
      )
      .eq('id', id)
      .single();

    if (projectError || !project) {
      return null;
    }

    const [{ data: milestones }, { data: projectFiles }] = await Promise.all([
      supabase.from('milestones').select('*').eq('project_id', id),
      supabase.from('project_files').select('*').eq('project_id', id),
    ]);

    // Fallback user lookup only if embedded aliases were not populated by a lightweight test double
    let clientAddress = (project as any).client?.stellar_address ?? null;
    let freelancerAddress = (project as any).freelancer?.stellar_address ?? null;
    let arbiterAddress = (project as any).arbiter?.stellar_address ?? null;

    const missingIds = [
      !clientAddress ? (project as any).client_id : null,
      !freelancerAddress ? (project as any).freelancer_id : null,
      !arbiterAddress ? (project as any).arbiter_id : null,
    ].filter(Boolean) as string[];

    if (missingIds.length > 0) {
      const users = await userRepository.findByIds(missingIds);
      const map = new Map(users.map((u) => [u.id, u.stellar_address]));
      if (!clientAddress && (project as any).client_id) {
        clientAddress = map.get((project as any).client_id) ?? null;
      }
      if (!freelancerAddress && (project as any).freelancer_id) {
        freelancerAddress = map.get((project as any).freelancer_id) ?? null;
      }
      if (!arbiterAddress && (project as any).arbiter_id) {
        arbiterAddress = map.get((project as any).arbiter_id) ?? null;
      }
    }

    return {
      ...(project as any),
      client_address: clientAddress,
      freelancer_address: freelancerAddress,
      arbiter_address: arbiterAddress,
      milestones: milestones || [],
      files: projectFiles || [],
      attachments: (projectFiles || []).map((f: any) => f.file_url || f.file_name),
    };
  },

  /**
   * Creates a project along with optional milestones and attachments.
   * Executes inside a Prisma transaction when DATABASE_URL is configured.
   */
  async createWithRelations(input: CreateProjectInput): Promise<{
    project: ProjectWire;
    milestones: any[];
    files: any[];
  }> {
    const { projectPayload, milestones = [], files = [] } = input;

    if (isPrismaEnabled()) {
      const created = await prisma.project.create({
        data: {
          title: projectPayload.title,
          description: projectPayload.description || '',
          category: projectPayload.category ?? null,
          budget: projectPayload.budget,
          deadline: projectPayload.deadline ? new Date(projectPayload.deadline) : null,
          visibility: projectPayload.visibility || 'public',
          clientId: projectPayload.client_id,
          freelancerId: projectPayload.freelancer_id ?? null,
          status: projectPayload.status || 'draft',
          contractId: projectPayload.contract_id ?? null,
          projectIdOnchain:
            projectPayload.project_id_onchain !== undefined &&
            projectPayload.project_id_onchain !== null
              ? BigInt(projectPayload.project_id_onchain)
              : null,
          token: projectPayload.token || 'USDC',
          tokenAddress: projectPayload.token_address ?? null,
          yieldEnabled: projectPayload.yield_enabled ?? false,
          estimatedYield: projectPayload.estimated_yield ?? 0,
          blendPoolAddress: projectPayload.blend_pool_address ?? null,
          ...(milestones.length > 0
            ? {
                milestones: {
                  create: milestones.map((m, idx) => ({
                    milestoneIndex: m.milestone_index ?? idx,
                    title: m.title,
                    description: m.description || '',
                    amount: Number(m.amount) || 0,
                    dueDate: m.due_date ? new Date(m.due_date) : null,
                    deliverableType: m.deliverable_type || 'Deliverable',
                    revisionLimit: Number(m.revision_limit) || 0,
                    status: 'pending',
                  })),
                },
              }
            : {}),
          ...(files.length > 0
            ? {
                projectFiles: {
                  create: files.map((f) => ({
                    fileName: f.file_name,
                    fileUrl: f.file_url,
                    fileType: f.file_type ?? null,
                    fileSize: f.file_size !== null && f.file_size !== undefined ? BigInt(f.file_size) : null,
                    uploadedBy: f.uploaded_by ?? null,
                  })),
                },
              }
            : {}),
        },
        include: {
          client: { select: { stellarAddress: true } },
          freelancer: { select: { stellarAddress: true } },
          milestones: true,
          projectFiles: true,
        },
      });

      const wire = mapPrismaProjectToWire(created);
      return {
        project: wire,
        milestones: wire.milestones || [],
        files: wire.files || [],
      };
    }

    const payloadCopy = { ...projectPayload };
    let { data: insertedProject, error } = await supabase
      .from('projects')
      .insert([payloadCopy])
      .select()
      .single();

    if (
      error &&
      (error.message?.includes('schema cache') ||
        error.message?.includes('column') ||
        error.details?.includes('column'))
    ) {
      logger.warn('Supabase DB missing optional columns, falling back to basic project insert:', error.message);
      delete payloadCopy.yield_enabled;
      delete payloadCopy.estimated_yield;
      delete payloadCopy.blend_pool_address;
      delete payloadCopy.token;
      delete payloadCopy.token_address;
      delete payloadCopy.contract_id;
      delete payloadCopy.project_id_onchain;
      delete payloadCopy.retainer_config;

      const fallbackResult = await supabase
        .from('projects')
        .insert([payloadCopy])
        .select()
        .single();

      insertedProject = fallbackResult.data;
      error = fallbackResult.error;
    }

    if (error || !insertedProject) {
      throw error || new Error('Failed to insert project');
    }

    if (milestones.length > 0) {
      const milestonesToInsert = milestones.map((m) => ({
        ...m,
        project_id: insertedProject.id,
      }));
      await supabase.from('milestones').insert(milestonesToInsert);
    }

    if (files.length > 0) {
      const filesToInsert = files.map((f) => ({
        ...f,
        project_id: insertedProject.id,
      }));
      const { error: filesError } = await supabase.from('project_files').insert(filesToInsert);
      if (filesError) {
        const wrapped: any = new Error(
          `Failed to attach project files: ${filesError.message || JSON.stringify(filesError)}`
        );
        wrapped.details = filesError;
        throw wrapped;
      }
    }

    const [{ data: createdMilestones }, { data: createdFiles }] = await Promise.all([
      supabase.from('milestones').select('*').eq('project_id', insertedProject.id),
      supabase.from('project_files').select('*').eq('project_id', insertedProject.id),
    ]);

    return {
      project: insertedProject as ProjectWire,
      milestones: createdMilestones || [],
      files: createdFiles || [],
    };
  },

  /**
   * Optimistically updates a project row only if its current status matches `expectedStatus`.
   */
  async updateConditional(
    id: string,
    expectedStatus: string | null | undefined,
    updatePayload: Record<string, any>
  ): Promise<{ data: ProjectWire | null; error: any }> {
    if (isPrismaEnabled()) {
      try {
        const prismaData: Record<string, any> = {};
        if (updatePayload.status !== undefined) prismaData.status = updatePayload.status;
        if (updatePayload.contract_id !== undefined) prismaData.contractId = updatePayload.contract_id;
        if (updatePayload.project_id_onchain !== undefined) {
          prismaData.projectIdOnchain = BigInt(updatePayload.project_id_onchain);
        }
        if (updatePayload.freelancer_id !== undefined) prismaData.freelancerId = updatePayload.freelancer_id;
        if (updatePayload.arbiter_id !== undefined) prismaData.arbiterId = updatePayload.arbiter_id;

        const result = await prisma.project.updateMany({
          where: {
            id,
            status: expectedStatus ?? null,
          },
          data: prismaData,
        });

        if (result.count === 0) {
          return { data: null, error: null };
        }

        const updated = await prisma.project.findUnique({
          where: { id },
          include: {
            client: { select: { stellarAddress: true } },
            freelancer: { select: { stellarAddress: true } },
            arbiter: { select: { stellarAddress: true } },
          },
        });
        return { data: updated ? mapPrismaProjectToWire(updated) : null, error: null };
      } catch (err: any) {
        return { data: null, error: err };
      }
    }

    let query = supabase.from('projects').update(updatePayload).eq('id', id);
    query = expectedStatus ? query.eq('status', expectedStatus) : query.is('status', null);
    const { data, error } = await query.select('*').maybeSingle();
    return { data: (data as ProjectWire) || null, error };
  },
};

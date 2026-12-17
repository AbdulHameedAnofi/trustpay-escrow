import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { env } from '../config/env.js';
import { prisma } from '../config/prisma.js';
import { supabase } from '../config/supabase.js';
import { checkAndProcessTimelockReminders } from '../modules/auto-release/autoRelease.service.js';
import { DistributedLockManager } from '../shared/utils/distributedLock.js';
import { CLIENT, FREELANCER, ARBITER, bearer } from './helpers/actors.js';

describe('Typed Repository Layer & Prisma Wire-Format Contract (#363)', () => {
  const originalDatabaseUrl = env.databaseUrl;
  let supabaseFromSpy: ReturnType<typeof vi.spyOn>;

  const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
  const MILESTONE_ID = '22222222-2222-4222-8222-222222222222';
  const now = new Date('2026-11-15T12:00:00.000Z');

  beforeEach(() => {
    env.databaseUrl = 'postgresql://postgres:postgres@localhost:5432/trustpay_local';
    supabaseFromSpy = vi.spyOn(supabase, 'from');
  });

  afterEach(() => {
    env.databaseUrl = originalDatabaseUrl;
    vi.restoreAllMocks();
  });

  it('GET /api/projects uses a single relational Prisma query and preserves exact snake_case wire format without touching Supabase', async () => {
    const findManySpy = vi.spyOn(prisma.project, 'findMany').mockResolvedValueOnce([
      {
        id: PROJECT_ID,
        title: 'Soroban Treasury UI',
        description: 'Build treasury dashboard',
        category: 'Frontend',
        clientId: 'user-client',
        freelancerId: 'user-freelancer',
        arbiterId: 'user-arbiter',
        status: 'in_progress',
        budget: 2500,
        deadline: now,
        visibility: 'public',
        contractId: 'CESCROW123',
        projectIdOnchain: 42n,
        token: 'USDC',
        tokenAddress: 'CUSDC',
        yieldEnabled: true,
        estimatedYield: 12.5,
        yieldEarnedClient: 0,
        yieldEarnedPlatform: 0,
        blendPoolAddress: 'CBLEND',
        createdAt: now,
        client: { stellarAddress: CLIENT },
        freelancer: { stellarAddress: FREELANCER },
        milestones: [
          {
            id: MILESTONE_ID,
            projectId: PROJECT_ID,
            milestoneIndex: 0,
            title: 'Wireframes',
            description: 'Figma mockups',
            amount: 1000,
            status: 'pending',
            dueDate: now,
            revisionLimit: 2,
            deliverableType: 'Design',
            submittedAt: null,
            autoReleaseAt: null,
            lastReminderDay: 0,
            createdAt: now,
          },
        ],
        projectFiles: [
          {
            id: 'file-1',
            projectId: PROJECT_ID,
            fileName: 'spec.pdf',
            fileUrl: 'https://cdn.example.com/spec.pdf',
            fileType: 'application/pdf',
            fileSize: 2048n,
            uploadedBy: 'user-client',
            createdAt: now,
          },
        ],
        proposals: [
          {
            id: 'prop-1',
            projectId: PROJECT_ID,
            freelancerAddress: FREELANCER,
            coverNote: 'Experienced Rust & React engineer',
            portfolioUrl: 'https://portfolio.example.com',
            status: 'accepted',
            createdAt: now,
          },
        ],
      } as any,
    ]);
    vi.spyOn(prisma.project, 'count').mockResolvedValueOnce(1);

    const res = await request(app).get('/api/projects?page=1&limit=6');

    expect(res.status).toBe(200);
    expect(findManySpy).toHaveBeenCalledTimes(1);
    expect(supabaseFromSpy).not.toHaveBeenCalled();

    expect(res.body.pagination).toEqual({
      page: 1,
      limit: 6,
      totalProjects: 1,
      totalPages: 1,
      hasNextPage: false,
      hasPrevPage: false,
    });

    const proj = res.body.projects[0];
    expect(proj).toMatchObject({
      id: PROJECT_ID,
      title: 'Soroban Treasury UI',
      client_id: 'user-client',
      freelancer_id: 'user-freelancer',
      client_address: CLIENT,
      freelancer_address: FREELANCER,
      contract_id: 'CESCROW123',
      project_id_onchain: 42,
      yield_enabled: true,
      estimated_yield: 12.5,
      blend_pool_address: 'CBLEND',
      attachments: ['https://cdn.example.com/spec.pdf'],
    });
    expect(proj.milestones[0]).toMatchObject({
      id: MILESTONE_ID,
      project_id: PROJECT_ID,
      milestone_index: 0,
      revision_limit: 2,
    });
    expect(proj.files[0]).toMatchObject({
      file_name: 'spec.pdf',
      file_url: 'https://cdn.example.com/spec.pdf',
      file_size: 2048,
    });
    expect(proj.applicants[0]).toMatchObject({
      freelancer_address: FREELANCER,
      cover_note: 'Experienced Rust & React engineer',
      granted: true,
    });
  });

  it('GET /api/projects/:id fetches project and relations in one Prisma query without manual usersMap', async () => {
    const findUniqueSpy = vi.spyOn(prisma.project, 'findUnique').mockResolvedValueOnce({
      id: PROJECT_ID,
      title: 'Escrow Audit',
      description: 'Security audit',
      category: 'Security',
      clientId: 'user-client',
      freelancerId: 'user-freelancer',
      arbiterId: 'user-arbiter',
      status: 'in_progress',
      budget: 5000,
      deadline: now,
      visibility: 'public',
      contractId: 'CESCROW999',
      projectIdOnchain: 7n,
      token: 'USDC',
      tokenAddress: null,
      yieldEnabled: false,
      estimatedYield: 0,
      yieldEarnedClient: 0,
      yieldEarnedPlatform: 0,
      blendPoolAddress: null,
      createdAt: now,
      client: { stellarAddress: CLIENT },
      freelancer: { stellarAddress: FREELANCER },
      arbiter: { stellarAddress: ARBITER },
      milestones: [],
      projectFiles: [],
    } as any);

    const res = await request(app).get(`/api/projects/${PROJECT_ID}`);

    expect(res.status).toBe(200);
    expect(findUniqueSpy).toHaveBeenCalledTimes(1);
    expect(supabaseFromSpy).not.toHaveBeenCalled();
    expect(res.body.project).toMatchObject({
      id: PROJECT_ID,
      client_address: CLIENT,
      freelancer_address: FREELANCER,
      arbiter_address: ARBITER,
      project_id_onchain: 7,
      milestones: [],
      files: [],
      attachments: [],
    });
  });

  it('PATCH /api/milestones/:id/status uses Prisma milestoneRepository and preserves snake_case wire format', async () => {
    const submittedDate = new Date('2026-11-15T12:00:00.000Z');
    const autoReleaseDate = new Date(submittedDate.getTime() + 7 * 24 * 60 * 60 * 1000);

    vi.spyOn(prisma.milestone, 'findUnique')
      .mockResolvedValueOnce({
        id: MILESTONE_ID,
        projectId: PROJECT_ID,
        milestoneIndex: 0,
        title: 'Smart Contract Delivery',
        description: 'Audited contract',
        amount: 1500,
        status: 'pending',
        dueDate: now,
        revisionLimit: 2,
        deliverableType: 'Code',
        submittedAt: null,
        autoReleaseAt: null,
        lastReminderDay: 0,
        createdAt: now,
        project: {
          id: PROJECT_ID,
          title: 'Escrow Audit',
          clientId: 'user-client',
          freelancerId: 'user-freelancer',
          arbiterId: 'user-arbiter',
          client: { stellarAddress: CLIENT },
          freelancer: { stellarAddress: FREELANCER },
          arbiter: { stellarAddress: ARBITER },
        },
      } as any)
      .mockResolvedValueOnce({
        id: MILESTONE_ID,
        projectId: PROJECT_ID,
        milestoneIndex: 0,
        title: 'Smart Contract Delivery',
        description: 'Audited contract',
        amount: 1500,
        status: 'submitted',
        dueDate: now,
        revisionLimit: 2,
        deliverableType: 'Code',
        submittedAt: submittedDate,
        autoReleaseAt: autoReleaseDate,
        lastReminderDay: 0,
        createdAt: now,
      } as any);

    const updateManySpy = vi.spyOn(prisma.milestone, 'updateMany').mockResolvedValueOnce({ count: 1 });

    const res = await request(app)
      .patch(`/api/milestones/${MILESTONE_ID}/status`)
      .set('Authorization', bearer(FREELANCER))
      .send({
        status: 'submitted',
        deliverable_hash: 'sha256-deadbeef',
      });

    expect(res.status).toBe(200);
    expect(updateManySpy).toHaveBeenCalledTimes(1);
    expect(res.body.milestone).toMatchObject({
      id: MILESTONE_ID,
      project_id: PROJECT_ID,
      status: 'submitted',
      deliverable_hash: 'sha256-deadbeef',
      projects: {
        id: PROJECT_ID,
        title: 'Escrow Audit',
        client_id: 'user-client',
        freelancer_id: 'user-freelancer',
        client: { stellar_address: CLIENT },
        freelancer: { stellar_address: FREELANCER },
      },
    });
    expect(res.body.milestone.submitted_at).toBeTruthy();
    expect(res.body.milestone.auto_release_at).toBeTruthy();
  });

  it('checkAndProcessTimelockReminders queries Prisma in a single relational round-trip without Supabase', async () => {
    const findManySpy = vi.spyOn(prisma.milestone, 'findMany').mockResolvedValueOnce([]);
    const lockManager = new DistributedLockManager({ redisClient: null, usePostgresFallback: false });

    const ran = await checkAndProcessTimelockReminders({ lockManager });

    expect(ran).toBe(true);
    expect(findManySpy).toHaveBeenCalledTimes(1);
    expect(supabaseFromSpy).not.toHaveBeenCalled();
  });
});

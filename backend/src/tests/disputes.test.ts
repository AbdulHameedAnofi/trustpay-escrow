import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { fakeSupabase } from './helpers/fakeSupabase.js';
import { ARBITER, CLIENT, FREELANCER, OUTSIDER, USERS, bearer } from './helpers/actors.js';

vi.mock('../config/supabase.js', async () => {
  const { fakeSupabase } = await import('./helpers/fakeSupabase.js');
  return { supabase: fakeSupabase };
});

const { app } = await import('../app.js');

const REASON = 'Deliverable does not match the agreed scope';
const RULING = 'Scope was met for two of three items; 60/40 split.';
const OPEN = { id: 'disp-1', project_id: 'proj-1', raised_by: CLIENT, reason: REASON, status: 'open' };

function seed(project: Record<string, any> = {}, disputes: any[] = []) {
  fakeSupabase.reset({
    users: USERS,
    projects: [
      {
        id: 'proj-1',
        title: 'Escrowed build',
        client_id: 'user-client',
        freelancer_id: 'user-freelancer',
        arbiter_id: 'user-arbiter',
        status: 'in_progress',
        ...project,
      },
      { id: 'proj-2', title: 'Other', client_id: 'user-outsider', status: 'disputed' },
    ],
    milestones: [
      { id: 'ms-1', project_id: 'proj-1', milestone_index: 0 },
      { id: 'ms-2', project_id: 'proj-2', milestone_index: 0 },
    ],
    disputes,
  });
}

const call = (method: 'get' | 'post' | 'patch', path: string, as: string | null, body?: any, role?: string) => {
  const req = request(app)[method](`/api/disputes${path}`);
  if (as) req.set('Authorization', bearer(as, role));
  return body ? req.send(body) : req;
};
const notified = (type: string) =>
  fakeSupabase
    .table('notifications')
    .filter((n) => n.type === type)
    .map((n) => n.recipient_address)
    .sort();

describe('/api/disputes (#355)', () => {
  beforeEach(() => seed());

  it.each([
    ['post', '/'],
    ['get', '/'],
    ['get', '/disp-1'],
    ['post', '/disp-1/evidence'],
    ['patch', '/disp-1/resolve'],
  ] as const)('requires a session for %s %s', async (method, path) => {
    expect((await call(method, path, null)).status).toBe(401);
  });

  describe('POST /', () => {
    it.each([
      ['client', CLIENT],
      ['freelancer', FREELANCER],
    ])('lets the %s open a dispute and notifies every party', async (_role, actor) => {
      const res = await call('post', '/', actor, { project_id: 'proj-1', milestone_id: 'ms-1', reason: REASON });

      expect(res.status).toBe(201);
      expect(res.body.dispute).toMatchObject({ raised_by: actor, milestone_id: 'ms-1', status: 'open', reason: REASON });
      expect(fakeSupabase.row('projects', 'proj-1')!.status).toBe('disputed');
      expect(notified('dispute_opened')).toEqual([CLIENT, FREELANCER, ARBITER].sort());
    });

    it.each([
      ['an outsider', OUTSIDER, 'user'],
      ['the assigned arbiter', ARBITER, 'user'],
      ['a platform arbiter', OUTSIDER, 'arbiter'],
    ])('rejects %s with 403', async (_who, actor, role) => {
      const res = await call('post', '/', actor, { project_id: 'proj-1', reason: REASON }, role);
      expect(res.status).toBe(403);
      expect(fakeSupabase.table('disputes')).toHaveLength(0);
    });

    it('validates the body, the project and the milestone', async () => {
      expect((await call('post', '/', CLIENT, { project_id: 'proj-1', reason: 'short' })).status).toBe(400);
      expect((await call('post', '/', CLIENT, { project_id: 'nope', reason: REASON })).status).toBe(404);
      const foreign = await call('post', '/', CLIENT, { project_id: 'proj-1', milestone_id: 'ms-2', reason: REASON });
      expect(foreign.status).toBe(400);
    });

    it.each(['draft', 'completed', 'cancelled'])('rejects disputes on a %s project', async (status) => {
      seed({ status });
      expect((await call('post', '/', CLIENT, { project_id: 'proj-1', reason: REASON })).status).toBe(409);
    });

    it('allows one open dispute per project, and none while a ruling awaits settlement', async () => {
      seed({ status: 'disputed' }, [OPEN]);
      expect((await call('post', '/', FREELANCER, { project_id: 'proj-1', reason: REASON })).status).toBe(409);
      seed({ status: 'disputed' }, [{ ...OPEN, status: 'resolved' }]);
      expect((await call('post', '/', FREELANCER, { project_id: 'proj-1', reason: REASON })).status).toBe(409);
    });

    it('returns 409 when a concurrent request wins the unique index', async () => {
      fakeSupabase.failNext('disputes', 'insert');
      expect((await call('post', '/', CLIENT, { project_id: 'proj-1', reason: REASON })).status).toBe(409);
      expect(fakeSupabase.row('projects', 'proj-1')!.status).toBe('in_progress');
    });
  });

  describe('GET', () => {
    const other = { id: 'disp-2', project_id: 'proj-2', raised_by: OUTSIDER, reason: REASON, status: 'resolved' };
    beforeEach(() => seed({ status: 'disputed' }, [OPEN, other]));

    it.each([
      ['client', CLIENT, 'user', ['disp-1']],
      ['assigned arbiter', ARBITER, 'user', ['disp-1']],
      ['owner of another project', OUTSIDER, 'user', ['disp-2']],
      ['platform arbiter', OUTSIDER, 'arbiter', ['disp-1', 'disp-2']],
    ])('lists the disputes visible to the %s', async (_who, actor, role, ids) => {
      const res = await call('get', '/', actor, undefined, role);
      expect(res.status).toBe(200);
      expect(res.body.disputes.map((d: any) => d.id)).toEqual(ids);
      expect(res.body.pagination.total).toBe(ids.length);
    });

    it('filters the queue by status', async () => {
      const res = await call('get', '/?status=open', OUTSIDER, undefined, 'arbiter');
      expect(res.body.disputes.map((d: any) => d.id)).toEqual(['disp-1']);
      expect((await call('get', '/?status=bogus', CLIENT)).status).toBe(400);
    });

    it('shows details to participants and arbiters only', async () => {
      fakeSupabase.setTable('dispute_evidence', [{ id: 'ev-1', dispute_id: 'disp-1' }]);
      for (const [actor, role] of [[FREELANCER, 'user'], [ARBITER, 'user'], [OUTSIDER, 'arbiter']]) {
        const res = await call('get', '/disp-1', actor, undefined, role);
        expect(res.status).toBe(200);
        expect(res.body.dispute.evidence).toHaveLength(1);
        expect(res.body.dispute.project).toMatchObject({ client_address: CLIENT, arbiter_address: ARBITER });
      }
      expect((await call('get', '/disp-1', OUTSIDER)).status).toBe(403);
      expect((await call('get', '/missing', CLIENT)).status).toBe(404);
    });
  });

  describe('POST /:id/evidence', () => {
    const evidence = { file_name: 'diff.pdf', file_url: 'https://files.example/diff.pdf', file_size: 10 };
    beforeEach(() => seed({ status: 'disputed' }, [OPEN]));

    it('stores evidence from either party and notifies the others', async () => {
      const res = await call('post', '/disp-1/evidence', FREELANCER, evidence);
      expect(res.status).toBe(201);
      expect(fakeSupabase.table('dispute_evidence')).toEqual([
        expect.objectContaining({ ...evidence, dispute_id: 'disp-1', submitted_by: FREELANCER }),
      ]);
      expect(notified('dispute_evidence')).toContain(ARBITER);
    });

    it('rejects outsiders, arbiters and unsafe URLs', async () => {
      expect((await call('post', '/disp-1/evidence', OUTSIDER, evidence)).status).toBe(403);
      expect((await call('post', '/disp-1/evidence', ARBITER, evidence)).status).toBe(403);
      const unsafe = await call('post', '/disp-1/evidence', CLIENT, { ...evidence, file_url: 'javascript:alert(1)' });
      expect(unsafe.status).toBe(400);
    });

    it('is closed once the dispute is resolved', async () => {
      seed({ status: 'disputed' }, [{ ...OPEN, status: 'resolved' }]);
      expect((await call('post', '/disp-1/evidence', CLIENT, evidence)).status).toBe(409);
    });
  });

  describe('PATCH /:id/resolve', () => {
    beforeEach(() => seed({ status: 'disputed' }, [OPEN]));

    it.each([
      ['assigned arbiter', ARBITER, 'user'],
      ['platform arbiter', OUTSIDER, 'arbiter'],
    ])('lets the %s rule once', async (_who, actor, role) => {
      const res = await call('patch', '/disp-1/resolve', actor, { resolution_details: RULING }, role);
      expect(res.status).toBe(200);
      expect(res.body.dispute).toMatchObject({ status: 'resolved', resolution_details: RULING, resolved_by: actor });
      expect(notified('dispute_resolved')).toEqual([CLIENT, FREELANCER, ARBITER].sort());
      // Funds only move on-chain, so the project waits for the indexed settlement
      expect(fakeSupabase.row('projects', 'proj-1')!.status).toBe('disputed');

      const again = await call('patch', '/disp-1/resolve', actor, { resolution_details: RULING }, role);
      expect(again.status).toBe(409);
    });

    it.each([
      ['outsider', OUTSIDER, 'user'],
      ['client', CLIENT, 'user'],
      ['party holding the platform arbiter role', FREELANCER, 'arbiter'],
    ])('rejects the %s with 403', async (_who, actor, role) => {
      const res = await call('patch', '/disp-1/resolve', actor, { resolution_details: RULING }, role);
      expect(res.status).toBe(403);
      expect(fakeSupabase.row('disputes', 'disp-1')!.status).toBe('open');
    });
  });
});

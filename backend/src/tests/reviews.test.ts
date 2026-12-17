import { createHash } from 'crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { Keypair } from '@stellar/stellar-sdk';
import { fakeSupabase } from './helpers/fakeSupabase.js';
import { ARBITER, FREELANCER, OUTSIDER, USERS, bearer } from './helpers/actors.js';
import { buildReviewMessage } from '../modules/reviews/reviewSignature.js';

vi.mock('../config/supabase.js', async () => {
  const { fakeSupabase } = await import('./helpers/fakeSupabase.js');
  return { supabase: fakeSupabase };
});

const { app } = await import('../app.js');

const clientKeys = Keypair.random();
const CLIENT = clientKeys.publicKey();
const users = USERS.map((u) => (u.id === 'user-client' ? { ...u, stellar_address: CLIENT } : u));
const escrow = (id: string, over: Record<string, any> = {}) => ({
  id,
  title: id,
  client_id: 'user-client',
  freelancer_id: 'user-freelancer',
  arbiter_id: 'user-arbiter',
  status: 'completed',
  visibility: 'public',
  budget: 100,
  token: 'USDC',
  ...over,
});

const seed = (over: Record<string, any> = {}) =>
  fakeSupabase.reset({ users, projects: [escrow('proj-1', over)], reviews: [], disputes: [] });

const submit = (as: string | null, body: any, id = 'proj-1') => {
  const req = request(app).post(`/api/projects/${id}/reviews`).send(body);
  return as ? req.set('Authorization', bearer(as)) : req;
};

const sign = (keys: Keypair, data: Buffer, encoding: BufferEncoding = 'base64') =>
  Buffer.from(keys.sign(data)).toString(encoding);

describe('Project reviews (#356)', () => {
  beforeEach(() => seed());

  it('stores one review per participant about their counterparty', async () => {
    const byClient = await submit(CLIENT, { rating: 5, comment: ' Great ', skills: ['Rust'] });
    expect(byClient.status).toBe(201);
    expect(byClient.body.review).toMatchObject({
      reviewer_address: CLIENT,
      reviewee_address: FREELANCER,
      rating: 5,
      comment: 'Great',
      skills: ['Rust'],
      verified: false,
    });

    const byFreelancer = await submit(FREELANCER, { rating: 4 });
    expect(byFreelancer.status).toBe(201);
    expect(byFreelancer.body.review.reviewee_address).toBe(CLIENT);

    const list = await request(app).get('/api/projects/proj-1/reviews');
    expect(list.status).toBe(200);
    expect(list.body.reviews).toHaveLength(2);
  });

  it('accepts the category ratings sent by the review modal', async () => {
    const res = await submit(CLIENT, { quality: 5, communication: 4, timeliness: 4, testimonial: 'Solid', skills: [] });
    expect(res.status).toBe(201);
    expect(res.body.review).toMatchObject({ rating: 4.3, quality_rating: 5, comment: 'Solid' });
  });

  it('rejects anonymous callers (401) and non-participants (403)', async () => {
    expect((await submit(null, { rating: 5 })).status).toBe(401);
    expect((await submit(OUTSIDER, { rating: 5 })).status).toBe(403);
    expect((await submit(ARBITER, { rating: 5 })).status).toBe(403);
    expect((await submit(CLIENT, { rating: 5 }, 'missing')).status).toBe(404);
  });

  it.each(['draft', 'in_progress', 'disputed', 'cancelled'])('rejects reviews while the project is %s', async (status) => {
    seed({ status });
    expect((await submit(CLIENT, { rating: 5 })).status).toBe(400);
  });

  it.each([
    ['rating 0', { rating: 0 }],
    ['rating 6', { rating: 6 }],
    ['fractional rating', { rating: 4.5 }],
    ['no rating', { comment: 'hi' }],
    ['incomplete category ratings', { quality: 5 }],
    ['overlong comment', { rating: 5, comment: 'x'.repeat(2001) }],
  ])('rejects %s with 400', async (_name, body) => {
    expect((await submit(CLIENT, body)).status).toBe(400);
  });

  it('rejects duplicates with 409, including concurrent ones', async () => {
    expect((await submit(CLIENT, { rating: 5 })).status).toBe(201);
    expect((await submit(CLIENT, { rating: 1 })).status).toBe(409);
    expect(fakeSupabase.table('reviews')).toHaveLength(1);

    seed();
    fakeSupabase.failNext('reviews', 'insert');
    expect((await submit(CLIENT, { rating: 5 })).status).toBe(409);
  });

  describe('signatures', () => {
    const review = { rating: 5, comment: 'Great', skills: ['Rust'] };
    const message = buildReviewMessage({ projectId: 'proj-1', reviewer: CLIENT, reviewee: FREELANCER, ...review });
    const sep53 = createHash('sha256').update(`Stellar Signed Message:\n${message}`).digest();

    it.each([
      ['raw payload, base64', sign(clientKeys, Buffer.from(message))],
      ['raw payload, hex', sign(clientKeys, Buffer.from(message), 'hex')],
      ['SEP-53 wallet message', sign(clientKeys, sep53)],
    ])('accepts a valid signature (%s)', async (_name, signature) => {
      const res = await submit(CLIENT, { ...review, signature });
      expect(res.status).toBe(201);
      expect(res.body.review.verified).toBe(true);
    });

    it('rejects a foreign key, a tampered payload and garbage', async () => {
      const signature = sign(clientKeys, sep53);
      const foreign = sign(Keypair.random(), sep53);
      expect((await submit(CLIENT, { ...review, signature: foreign })).status).toBe(400);
      expect((await submit(CLIENT, { ...review, rating: 4, signature })).status).toBe(400);
      expect((await submit(CLIENT, { ...review, signature: 'mock-signature' })).status).toBe(400);
      expect(fakeSupabase.table('reviews')).toHaveLength(0);
    });
  });

  it('hides reviews of private projects from outsiders', async () => {
    seed({ visibility: 'private' });
    const get = (as?: string) => {
      const req = request(app).get('/api/projects/proj-1/reviews');
      return as ? req.set('Authorization', bearer(as)) : req;
    };
    expect((await get()).status).toBe(404);
    expect((await get(OUTSIDER)).status).toBe(404);
    expect((await get(CLIENT)).status).toBe(200);
  });
});

describe('GET /api/users/:address/reputation (#356)', () => {
  const reputation = (address: string) => request(app).get(`/api/users/${address}/reputation`);

  it('aggregates ratings, escrows, disputes and settled volume', async () => {
    const received = (project_id: string, rating: number, extra = {}) => ({
      id: `r-${project_id}`, project_id, reviewer_address: CLIENT, reviewee_address: FREELANCER, rating, ...extra,
    });
    fakeSupabase.reset({
      users,
      projects: [
        escrow('a', { budget: 100.1 }),
        escrow('b', { budget: 200.2, visibility: 'private' }),
        escrow('c', { budget: 50, token: 'XLM' }),
        escrow('d', { budget: 999, status: 'disputed' }),
        escrow('e', { budget: 999, status: 'in_progress' }),
        escrow('f', { budget: 999, freelancer_id: 'user-outsider' }),
      ],
      disputes: [{ id: 'x', project_id: 'a', status: 'resolved' }],
      reviews: [
        received('a', 5, { signature: 'sig' }),
        received('b', 4),
        received('c', 4),
        // written by the freelancer, so it must not count towards their own reputation
        { id: 'own', project_id: 'a', reviewer_address: FREELANCER, reviewee_address: CLIENT, rating: 1 },
      ],
    });

    const res = await reputation(FREELANCER);
    expect(res.status).toBe(200);
    expect(res.body.reputation).toMatchObject({
      address: FREELANCER,
      average_rating: 4.33,
      review_count: 3,
      completed_escrows: 3,
      disputed_escrows: 2,
      total_escrows: 4,
      total_settled_volume: 350.3,
      settled_volume_by_token: { USDC: 300.3, XLM: 50 },
      total_volume_usdc: 300.3,
    });
    // The private project's review counts, but its content is not published
    expect(res.body.reputation.reviews.map((r: any) => [r.id, r.verified])).toEqual([['r-a', true], ['r-c', false]]);
  });

  it('returns an empty scorecard for an unknown wallet and 400 for an invalid address', async () => {
    seed();
    const res = await reputation(Keypair.random().publicKey());
    expect(res.status).toBe(200);
    expect(res.body.reputation).toMatchObject({ average_rating: null, review_count: 0, completed_escrows: 0, reviews: [] });
    expect((await reputation('not-an-address')).status).toBe(400);
  });
});

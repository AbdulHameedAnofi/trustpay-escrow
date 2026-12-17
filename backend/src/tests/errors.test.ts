import { describe, expect, it, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { correlationMiddleware } from '../shared/middleware/correlation.js';
import { AppError, sendServerError } from '../shared/utils/errors.js';

describe('Error scrubbing in production (#390)', () => {
  const originalEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
  });

  it('scrubs stack traces and raw DB error messages in NODE_ENV=production', async () => {
    process.env.NODE_ENV = 'production';
    const testApp = express();
    testApp.use(correlationMiddleware);
    testApp.get('/boom', () => {
      throw new Error('duplicate key value violates unique constraint "users_pkey"');
    });
    testApp.get('/db-fail', (_req, res) => {
      sendServerError(
        res,
        'Failed to create project',
        new Error('relation "projects" does not exist'),
        { code: '42P01', table: 'projects' },
      );
    });
    testApp.get('/validation', () => {
      throw new AppError('Validation failed', 400, 'VALIDATION_ERROR', [
        { path: ['title'], message: 'Required' },
      ]);
    });
    testApp.use(
      (
        err: any,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        const statusCode = err instanceof AppError ? err.statusCode : 500;
        if (statusCode < 500) {
          return res.status(statusCode).json({ error: err.message, details: err.details });
        }
        return sendServerError(res, 'Internal server error', err, err.stack);
      },
    );

    const boomRes = await request(testApp).get('/boom');
    expect(boomRes.status).toBe(500);
    expect(boomRes.body.error).toBe('Internal server error');
    expect(boomRes.body.requestId).toBeTruthy();
    expect(JSON.stringify(boomRes.body)).not.toContain('users_pkey');
    expect(JSON.stringify(boomRes.body)).not.toContain('errors.test.ts');

    const dbRes = await request(testApp).get('/db-fail');
    expect(dbRes.status).toBe(500);
    expect(dbRes.body).toEqual({
      error: 'Internal server error',
      requestId: expect.any(String),
    });

    const valRes = await request(testApp).get('/validation');
    expect(valRes.status).toBe(400);
    expect(valRes.body).toEqual({
      error: 'Validation failed',
      details: [{ path: ['title'], message: 'Required' }],
    });
  });
});

import { Keypair } from '@stellar/stellar-sdk';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { correlationMiddleware, getRequestId } from '../shared/middleware/correlation.js';
import { redactString, redactValue } from '../shared/utils/logger.js';

describe('Request correlation IDs & logger redaction (#385)', () => {
  it('echoes valid X-Request-Id or generates a UUID and propagates it via AsyncLocalStorage', async () => {
    const testApp = express();
    testApp.use(correlationMiddleware);
    testApp.get('/ping', (_req, res) => {
      res.json({ requestId: getRequestId() });
    });

    const echoed = await request(testApp)
      .get('/ping')
      .set('X-Request-Id', 'req-trace-123');
    expect(echoed.headers['x-request-id']).toBe('req-trace-123');
    expect(echoed.body.requestId).toBe('req-trace-123');

    const generated = await request(testApp).get('/ping');
    expect(generated.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(generated.body.requestId).toBe(generated.headers['x-request-id']);
  });

  it('redacts Bearer tokens, Stellar secret keys, emails, and sensitive metadata keys', () => {
    const secret = Keypair.random().secret();
    const redactedText = redactString(
      `Authorization: Bearer my.secret.token secret=${secret} user=alice@example.com`,
    );
    expect(redactedText).not.toContain('my.secret.token');
    expect(redactedText).not.toContain(secret);
    expect(redactedText).not.toContain('alice@example.com');
    expect(redactedText).toContain('[REDACTED_STELLAR_SECRET]');

    const redactedObj = redactValue({
      authorization: 'Bearer abc',
      cookie: 'session=xyz',
      stellarServerSecret: secret,
      nested: { token: 'tok', safe: 'ok' },
    }) as Record<string, any>;
    expect(redactedObj.authorization).toBe('[REDACTED]');
    expect(redactedObj.cookie).toBe('[REDACTED]');
    expect(redactedObj.stellarServerSecret).toBe('[REDACTED]');
    expect(redactedObj.nested.token).toBe('[REDACTED]');
    expect(redactedObj.nested.safe).toBe('ok');
  });
});

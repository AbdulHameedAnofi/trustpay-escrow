import { describe, expect, it } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import { DEFAULT_DEV_JWT_SECRET, validateEnv } from '../config/env.js';

describe('validateEnv (#389)', () => {
  it('throws in production when JWT_SECRET is missing, weak, or uses the dev default', () => {
    const validSecret = Keypair.random().secret();
    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        JWT_SECRET: DEFAULT_DEV_JWT_SECRET,
        STELLAR_SERVER_SECRET: validSecret,
        SUPABASE_URL: 'https://abc.supabase.co',
        SUPABASE_SERVICE_KEY: 'live-service-key',
        DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/escrow',
      }),
    ).toThrow(/JWT_SECRET/);

    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        JWT_SECRET: 'too-short',
        STELLAR_SERVER_SECRET: validSecret,
        SUPABASE_URL: 'https://abc.supabase.co',
        SUPABASE_SERVICE_KEY: 'live-service-key',
        DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/escrow',
      }),
    ).toThrow(/JWT_SECRET/);
  });

  it('throws in production when STELLAR_SERVER_SECRET is invalid', () => {
    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        JWT_SECRET: 'a'.repeat(32),
        STELLAR_SERVER_SECRET: 'not-a-valid-secret',
        SUPABASE_URL: 'https://abc.supabase.co',
        SUPABASE_SERVICE_KEY: 'live-service-key',
        DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/escrow',
      }),
    ).toThrow(/STELLAR_SERVER_SECRET/);
  });

  it('passes in production with strong credentials and allows defaults in development', () => {
    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        JWT_SECRET: 'super_strong_production_jwt_secret_32_plus_chars',
        STELLAR_SERVER_SECRET: Keypair.random().secret(),
        SUPABASE_URL: 'https://abc.supabase.co',
        SUPABASE_SERVICE_KEY: 'live-service-key',
        DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/escrow',
      }),
    ).not.toThrow();

    expect(() => validateEnv({ NODE_ENV: 'development' })).not.toThrow();
  });
});

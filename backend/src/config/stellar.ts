import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { env } from './env.js';
import { logger } from '../shared/utils/logger.js';

let serverKeypair: Keypair;

if (env.stellarServerSecret && StrKey.isValidEd25519SecretSeed(env.stellarServerSecret)) {
  serverKeypair = Keypair.fromSecret(env.stellarServerSecret);
  logger.info(`Loaded server Stellar signing keypair: ${serverKeypair.publicKey()}`);
} else if (env.nodeEnv === 'production') {
  throw new Error('STELLAR_SERVER_SECRET must be a valid Ed25519 secret seed in production');
} else {
  if (env.stellarServerSecret) {
    logger.warn('Failed to parse STELLAR_SERVER_SECRET, falling back to default keypair');
  }
  // Deterministic fallback seed for development/test stability
  const fallbackSeed = 'SC24NW7QKHHVP6A3ID4ZNEI5R3V3VM47BEFOBVBWAFX3RXCMLMO6FD7C';
  serverKeypair = Keypair.fromSecret(fallbackSeed);
  logger.info(`Initialized default server Stellar signing keypair: ${serverKeypair.publicKey()}`);
}

export { serverKeypair };

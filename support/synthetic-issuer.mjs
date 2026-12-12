import { join } from 'node:path';
import { createIssuer, signEvent } from '../issuer.mjs';

export const context = {
  issuerId: 'issuer-a', keyId: 'key-1', campaign: 'trial', audience: 'writer',
  policyDigest: 'a'.repeat(64),
};
export const event = {
  eventId: 'event-1', subject: 'opaque_1', evidenceDigest: 'b'.repeat(64),
  issuedAt: 1_800_000_000, expiresAt: 1_800_003_600,
};

export async function createTestIssuer(root) {
  const dir = join(root, 'issuer');
  await createIssuer(dir, context);
  async function sign(changes = {}) {
    const input = Buffer.from(JSON.stringify({ ...event, ...changes }));
    return Buffer.from(JSON.stringify(await signEvent(dir, input)));
  }
  return { trustPath: join(dir, 'trust.json'), sign };
}

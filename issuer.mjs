import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  domain, parseJson, readTrust, requireFields, signReceipt, validateTrust,
} from './lib/receipt.mjs';

const limit = 8192;
const contextFields = ['issuerId', 'keyId', 'campaign', 'audience', 'policyDigest'];
const eventFields = ['eventId', 'subject', 'evidenceDigest', 'issuedAt', 'expiresAt'];

export async function readInput(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new Error('Input too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function createIssuer(dir, context) {
  requireFields(context, contextFields, 'Issuer context');
  const { issuerId, keyId, campaign, audience, policyDigest } = context;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const trust = validateTrust({
    issuerId, campaign, audience, policyDigest,
    keys: [{ issuerId, keyId, publicKey: publicKey.export({ format: 'jwk' }).x }],
  });
  if (Buffer.byteLength(JSON.stringify(context)) > limit) throw new Error('Context too large.');

  const options = { flag: 'wx', mode: 0o600, flush: true };
  await mkdir(dir, { mode: 0o700 });
  try {
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    await writeFile(join(dir, 'issuer.pem'), pem, options);
    await writeFile(join(dir, 'trust.json'), JSON.stringify(trust) + '\n', options);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return { status: 'initialized' };
}

export async function signEvent(dir, bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > limit) throw new Error('Invalid event input.');
  let event;
  try {
    event = parseJson(bytes);
  } catch {
    // JSON parser diagnostics can include the original event.
    throw new Error('Invalid event JSON.');
  }
  requireFields(event, eventFields, 'Completion event');
  for (const value of [event.eventId, event.subject]) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
      throw new Error('Use opaque event and subject identifiers.');
    }
  }
  if (event.expiresAt <= event.issuedAt) throw new Error('Invalid validity window.');
  const { issuerId, campaign, audience, policyDigest, keys } = await readTrust(join(dir, 'trust.json'));
  const privateKey = createPrivateKey(await readFile(join(dir, 'issuer.pem')));
  if (privateKey.asymmetricKeyType !== 'ed25519' || keys.length !== 1 ||
      keys[0].issuerId !== issuerId ||
      keys[0].publicKey !== createPublicKey(privateKey).export({ format: 'jwk' }).x) {
    throw new Error('Issuer key mismatch.');
  }
  return signReceipt({
    version: 1, domain, issuerId, keyId: keys[0].keyId, campaign, audience, policyDigest,
    subject: event.subject,
    eventId: event.eventId,
    issuedAt: event.issuedAt,
    expiresAt: event.expiresAt,
    evidenceDigest: event.evidenceDigest,
  }, privateKey);
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === 'init' && args.length === 2) {
      const context = parseJson(await readInput(createReadStream(args[1])));
      console.log(JSON.stringify(await createIssuer(args[0], context)));
    } else if (command === 'sign' && args.length === 1) {
      console.log(JSON.stringify(await signEvent(args[0], await readInput(process.stdin))));
    } else {
      console.error('Usage: node issuer.mjs init NEW_DIR CONTEXT_JSON | sign DIR < event.json');
      process.exitCode = 2;
    }
  } catch {
    console.error(command === 'init' ? 'Issuer setup failed.' : 'Receipt signing failed.');
    process.exitCode = 1;
  }
}

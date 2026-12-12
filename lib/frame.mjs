import { spawnSync } from 'node:child_process';
import {
  createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify,
} from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { admitFrame } from './policy.mjs';

export const MAX_RECEIPT = 64 * 1024;
const HEADER = 8 + 32 + 32 + 4;
const ED_BYTES = 64;
const ML_DSA_BYTES = 3309;
const SIGNATURES = ED_BYTES + ML_DSA_BYTES;
// age v1.4.0, one native ML-KEM-768 + X25519 recipient, two payload chunks.
const AGE_OVERHEAD = 1675;
export const FRAME_BYTES = SIGNATURES + AGE_OVERHEAD + HEADER + MAX_RECEIPT;
const algorithms = ['ed25519', 'ml-dsa-65'];

function age(command, args, input) {
  const result = spawnSync(command, args, { input, timeout: 10000, maxBuffer: 128 * 1024 });
  if (result.error || result.status !== 0) throw new Error('age operation failed.');
  return result.stdout;
}

export function provisionKeys(source, reader) {
  const routing = randomBytes(32);
  for (const dir of [source, reader]) {
    writeFileSync(join(dir, 'routing.key'), routing, { mode: 0o600 });
  }
  provisionFrameKeys(source, reader);
}

export function provisionFrameKeys(source, reader) {
  const identity = join(reader, 'identity.agekey');
  age('age-keygen', ['-pq', '-o', identity]);
  const recipient = age('age-keygen', ['-y', identity]);
  writeFileSync(join(source, 'recipient.txt'), recipient, { mode: 0o600 });
  for (const algorithm of algorithms) {
    const { privateKey, publicKey } = generateKeyPairSync(algorithm);
    writeFileSync(join(source, algorithm + '.pem'),
      privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    writeFileSync(join(reader, algorithm + '.pub'),
      publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o600 });
  }
}

export function routingKey(dir) {
  const key = readFileSync(join(dir, 'routing.key'));
  if (key.length !== 32) throw new Error('Invalid routing key.');
  return key;
}

export function opaqueId(key, purpose, value) {
  return createHmac('sha256', key).update(`foundra.poe.stream.v1/${purpose}/${value}`).digest('hex');
}

function signedBytes(name, ciphertext) {
  return Buffer.concat([Buffer.from('foundra.poe.frame.v1\0'), Buffer.from(name, 'hex'), ciphertext]);
}

export function seal(source, cursor, receipt, names) {
  if (receipt.length > MAX_RECEIPT) throw new Error('Receipt too large.');
  const recipient = readFileSync(join(source, 'recipient.txt'), 'utf8').trim();
  if (!/^age1pq1[a-z0-9]+$/.test(recipient)) throw new Error('Require one hybrid age recipient.');
  const [ed, pq] = algorithms.map(name => createPrivateKey(readFileSync(join(source, name + '.pem'))));
  const position = cursor.position + 1;
  if (!Number.isSafeInteger(position)) throw new Error('Stream position exhausted.');

  const plain = Buffer.alloc(HEADER + MAX_RECEIPT);
  plain.writeBigUInt64BE(BigInt(position));
  Buffer.from(cursor.digest, 'hex').copy(plain, 8);
  randomBytes(32).copy(plain, 40);
  plain.writeUInt32BE(receipt.length, 72);
  receipt.copy(plain, HEADER);
  const digest = createHash('sha256').update(plain).digest('hex');

  const copies = names.map(name => {
    const ciphertext = age('age', ['-e', '-r', recipient], plain);
    const message = signedBytes(name, ciphertext);
    const frame = Buffer.concat([sign(null, message, ed), sign(null, message, pq), ciphertext]);
    if (frame.length !== FRAME_BYTES) throw new Error('Unexpected encrypted frame size.');
    return frame;
  });
  return { position, digest, copies };
}

export function openFrame(reader, cursor, name, frame) {
  if (frame.length !== FRAME_BYTES) return null;
  const [ed, pq] = algorithms.map(alg => createPublicKey(readFileSync(join(reader, alg + '.pub'))));
  const ciphertext = frame.subarray(SIGNATURES);
  const message = signedBytes(name, ciphertext);
  const ed25519 = verify(null, message, ed, frame.subarray(0, ED_BYTES));
  const mlDsa = verify(null, message, pq, frame.subarray(ED_BYTES, SIGNATURES));
  if (!ed25519 || !mlDsa) return null;

  const plain = age('age', ['-d', '-i', join(reader, 'identity.agekey')], ciphertext);
  if (plain.length !== HEADER + MAX_RECEIPT) return null;
  const position = Number(plain.readBigUInt64BE());
  const length = plain.readUInt32BE(72);
  if (!Number.isSafeInteger(position) || length > MAX_RECEIPT) return null;
  const previous = plain.subarray(8, 40).toString('hex');
  const digest = createHash('sha256').update(plain).digest('hex');
  const next = admitFrame(cursor, { position, previous, digest, ed25519, mlDsa });
  if (!next) return null;
  return { next, receipt: plain.subarray(HEADER, HEADER + length) };
}

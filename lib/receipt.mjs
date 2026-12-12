import { createPublicKey, hash, sign, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const domain = 'foundra.proof-of-engagement.sdk-trial';
const contextFields = ['issuerId', 'campaign', 'audience', 'policyDigest'];
const textFields = [...contextFields, 'domain', 'keyId', 'subject', 'eventId', 'evidenceDigest'];
const numberFields = ['version', 'issuedAt', 'expiresAt'];
const payloadFields = [...textFields, ...numberFields];
const envelopeFields = ['payload', 'signature'];
const digest = /^[0-9a-f]{64}$/;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function parseJson(input) {
  try {
    if (typeof input !== 'string' && !(input instanceof Uint8Array)) throw new Error();
    const source = typeof input === 'string' ? input : utf8.decode(input);
    const result = JSON.parse(source);
    // JSON.parse checks the grammar but silently keeps only the last duplicate.
    // Scan complete string tokens so braces and quotes inside values stay inert.
    const scopes = [];
    for (const [token, quoted, colon] of source.matchAll(/[{}]|("(?:[^"\\]|\\.)*")([ \r\n\t]*:)?/g)) {
      if (token === '{') scopes.push(new Set());
      else if (token === '}') scopes.pop();
      else {
        const text = JSON.parse(quoted);
        if (!text.isWellFormed()) throw new Error();
        if (colon) {
          const keys = scopes.at(-1);
          if (keys.has(text)) throw new Error();
          keys.add(text);
        }
      }
    }
    return result;
  } catch {
    // Syntax errors from the native parser may include receipt data.
    throw new Error('Invalid JSON.');
  }
}

export function requireFields(value, fields, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== fields.length ||
      fields.some(name => !Object.hasOwn(value, name))) {
    throw new Error(label + ' has invalid fields.');
  }
}

function requireText(value, fields) {
  for (const name of fields) {
    const text = value[name];
    // Embedded NULs cannot round-trip reliably through SQLite text bindings.
    if (typeof text !== 'string' || !text.length || !text.isWellFormed() || text.includes('\0')) {
      throw new Error('Invalid text field.');
    }
  }
}

function decode(value, length) {
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === length && bytes.toString('base64url') === value ? bytes : null;
}

// Node imports any 32 bytes as an Ed25519 public key. Check the compressed
// point (RFC 8032 §5.1.3) before pinning. This operates only on public data.
function validPoint(bytes) {
  const p = (1n << 255n) - 19n;
  const y = BigInt('0x' + bytes.reverse().toString('hex')) & ((1n << 255n) - 1n);
  if (y >= p || y === 0n) return false;
  const yy = y * y % p;
  // x² = u/v. Exclude points of order eight (x² + y² = 0) as well
  // as orders one and two (u = 0) and four (y = 0).
  const u = 121666n * (yy - 1n);
  const v = 121666n - 121665n * yy;
  if ((u + yy * v) % p === 0n) return false;
  // Euler's criterion tests that u/v is a nonzero square, using u*v
  // to avoid an inversion. A zero numerator or denominator also fails.
  let base = u * v % p;
  let result = 1n;
  for (let power = (p - 1n) / 2n; power; power >>= 1n) {
    if (power & 1n) result = result * base % p;
    base = base * base % p;
  }
  return result === 1n;
}

export function validateTrust(trust) {
  requireFields(trust, [...contextFields, 'keys'], 'Trust');
  requireText(trust, contextFields);
  if (!digest.test(trust.policyDigest) || !Array.isArray(trust.keys) || !trust.keys.length) {
    throw new Error('Invalid trust configuration.');
  }
  const pairs = new Set();
  for (const key of trust.keys) {
    const fields = ['issuerId', 'keyId', 'publicKey'];
    requireFields(key, fields, 'Issuer key');
    requireText(key, fields);
    const pair = JSON.stringify([key.issuerId, key.keyId]);
    if (pairs.has(pair)) throw new Error('Duplicate issuer key.');
    pairs.add(pair);
    const bytes = decode(key.publicKey, 32);
    if (!bytes || !validPoint(bytes)) throw new Error('Invalid Ed25519 public key.');
  }
  return trust;
}

export async function readTrust(path) {
  if (path === undefined) throw new Error('Trust file required.');
  return validateTrust(parseJson(await readFile(path)));
}

function validatePayload(payload) {
  requireFields(payload, payloadFields, 'Receipt payload');
  requireText(payload, textFields);
  if (!digest.test(payload.policyDigest) || !digest.test(payload.evidenceDigest) ||
      numberFields.some(name => !Number.isSafeInteger(payload[name]) || payload[name] < 0)) {
    throw new Error('Invalid receipt payload.');
  }
  // Lean decides the supported version, context and time window.
}

// RFC 8785 for this closed schema. The sorted property list applies at
// both object levels. Leaves are Unicode strings and safe integers only.
const wireOrder = [...payloadFields, ...envelopeFields].sort();
const canonical = value => Buffer.from(JSON.stringify(value, wireOrder));

export function signReceipt(payload, privateKey) {
  validatePayload(payload);
  if (privateKey?.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Expected an Ed25519 private key.');
  }
  return { payload, signature: sign(null, canonical(payload), privateKey).toString('base64url') };
}

export function readReceipt(input, trust) {
  const envelope = parseJson(input);
  requireFields(envelope, envelopeFields, 'Receipt');
  const { payload, signature } = envelope;
  validatePayload(payload);
  if (typeof signature !== 'string') throw new Error('Invalid signature field.');
  const bytes = decode(signature, 64);
  const pin = validateTrust(trust).keys.find(key =>
    key.issuerId === payload.issuerId && key.keyId === payload.keyId);
  let signatureValid = false;
  if (bytes && pin) {
    const key = createPublicKey({
      format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: pin.publicKey },
    });
    signatureValid = verify(null, canonical(payload), key, bytes);
  }
  return { payload, signatureValid, fingerprint: hash('sha256', canonical(envelope)) };
}

import assert from 'node:assert/strict';
import { generateKeyPairSync, hash, verify } from 'node:crypto';
import { test } from 'node:test';
import {
  domain, parseJson, readReceipt, readTrust, signReceipt, validateTrust,
} from '../lib/receipt.mjs';

const context = {
  issuerId: 'issuer-a', campaign: 'SDK "trial"\n🧪', audience: 'reader', policyDigest: 'a'.repeat(64),
};
const payload = {
  version: 1, domain, ...context, keyId: 'key-1', eventId: 'é-1', subject: '受領',
  issuedAt: 0, expiresAt: Number.MAX_SAFE_INTEGER, evidenceDigest: 'b'.repeat(64),
};

function issuer() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pin = {
    issuerId: payload.issuerId, keyId: payload.keyId, publicKey: publicKey.export({ format: 'jwk' }).x,
  };
  return { privateKey, publicKey, pin, trust: { ...context, keys: [pin] } };
}

test('canonical UTF-8 signs just the payload and fingerprints the complete signed receipt', () => {
  const { publicKey, privateKey, trust } = issuer();
  const { signature } = signReceipt(payload, privateKey);
  const canonical = '{"audience":"reader","campaign":"SDK \\"trial\\"\\n🧪",' +
    '"domain":"foundra.proof-of-engagement.sdk-trial","eventId":"é-1",' +
    '"evidenceDigest":"' + 'b'.repeat(64) + '","expiresAt":9007199254740991,' +
    '"issuedAt":0,"issuerId":"issuer-a","keyId":"key-1","policyDigest":"' +
    'a'.repeat(64) + '","subject":"受領","version":1}';
  assert.equal(verify(null, Buffer.from(canonical), publicKey, Buffer.from(signature, 'base64url')), true);
  assert.match(signature, /^[\w-]{86}$/);
  const wire = '{"payload":' + canonical + ',"signature":"' + signature + '"}';
  const expected = { payload, signatureValid: true, fingerprint: hash('sha256', wire) };
  assert.deepEqual(readReceipt(wire, trust), expected);
  const reversed = Object.fromEntries(Object.entries(payload).reverse());
  assert.equal(signReceipt(reversed, privateKey).signature, signature);
  const pretty = JSON.stringify({ signature, payload: reversed }, null, 2).replace('é', '\\u00e9');
  assert.deepEqual(readReceipt(Buffer.from(pretty), trust), expected);
});

test('only the pinned issuer and key pair authenticates the signature', () => {
  const { privateKey, pin, trust } = issuer();
  const other = issuer();
  const receipt = signReceipt(payload, privateKey);
  const wire = JSON.stringify(receipt);
  const aliases = [
    { ...pin, issuerId: 'issuer-b' },
    { ...pin, keyId: 'key-2' },
  ];
  assert.equal(readReceipt(wire, { ...context, keys: aliases }).signatureValid, false);
  assert.equal(readReceipt(wire, { ...context, keys: [...aliases, pin] }).signatureValid, true);
  assert.equal(readReceipt(wire, other.trust).signatureValid, false);
  const changed = { ...receipt, payload: { ...payload, eventId: 'e\u0301-1' } };
  assert.equal(readReceipt(JSON.stringify(changed), trust).signatureValid, false);
  const { fingerprint } = readReceipt(wire, trust);
  for (const signature of [
    '', 'short', receipt.signature + '=', receipt.signature + '\n',
    signReceipt(payload, other.privateKey).signature,
  ]) {
    const result = readReceipt(JSON.stringify({ payload, signature }), trust);
    assert.equal(result.signatureValid, false);
    assert.notEqual(result.fingerprint, fingerprint);
  }
});

test('strict JSON checks UTF-8 and decoded keys in each object without leaking input', () => {
  const nested = [{ k: '{"k":"\\\\"}' }, { k: { k: '}' } }];
  assert.deepEqual(parseJson(new TextEncoder().encode(JSON.stringify(nested))), nested);
  for (const input of [
    '{"k":1,"k":2}', '{"outer":[{"k":1,"\\u006b":2}]}', '{"é":1,"\\u00e9":2}',
    '{"\\ud800":0}', '"\\udfff"', 'invalid-input', null,
    Buffer.from([0x22, 0xc0, 0x80, 0x22]),
  ]) {
    assert.throws(() => parseJson(input), { message: 'Invalid JSON.' });
  }
});

test('trust must be explicit, unambiguous and contain valid raw Ed25519 public keys', async () => {
  const { pin, trust } = issuer();
  await assert.rejects(readTrust(), /Trust file required/);
  assert.deepEqual(validateTrust(trust), trust);
  for (const invalid of [
    {}, { ...trust, extra: 1 }, { ...trust, keys: [] }, { ...trust, keys: [pin, issuer().pin] },
    { ...trust, keys: [{ ...pin, extra: 1 }] }, { ...trust, audience: '' },
    { ...trust, policyDigest: 'A'.repeat(64) },
  ]) assert.throws(() => validateTrust(invalid));
  for (const publicKey of [
    pin.publicKey + '=', pin.publicKey.slice(1), Buffer.alloc(32, 255).toString('base64url'),
    ...[0, 1, 2].map(y => Buffer.from([y, ...Array(31).fill(0)]).toString('base64url')),
  ]) assert.throws(() => validateTrust({ ...trust, keys: [{ ...pin, publicKey }] }));
});

test('signer and reader reject invalid structure, field types and digests', () => {
  const { privateKey, publicKey, trust } = issuer();
  assert.throws(() => signReceipt(payload, publicKey));
  assert.throws(() => signReceipt(payload, generateKeyPairSync('ed448').privateKey));
  const { signature } = signReceipt(payload, privateKey);
  for (const invalid of [
    null, [], { ...payload, extra: true }, { ...payload, campaign: null }, { ...payload, subject: '' },
    { ...payload, eventId: '\ud800' }, { ...payload, subject: 'test\0suffix' },
    { ...payload, keyId: undefined }, { ...payload, version: '1' },
    { ...payload, issuedAt: -1 }, { ...payload, issuedAt: 1.5 }, { ...payload, expiresAt: 2 ** 53 },
    { ...payload, policyDigest: 'a'.repeat(63) }, { ...payload, evidenceDigest: 'G'.repeat(64) },
  ]) {
    assert.throws(() => signReceipt(invalid, privateKey));
    assert.throws(() => readReceipt(JSON.stringify({ payload: invalid, signature }), trust));
  }
  for (const invalid of [{ payload }, { payload, signature: null }, { payload, signature, extra: 1 }]) {
    assert.throws(() => readReceipt(JSON.stringify(invalid), trust));
  }
});

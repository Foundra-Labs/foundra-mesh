import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createIssuer, signEvent } from '../issuer.mjs';
import { runPolicy } from '../lib/policy.mjs';
import { readReceipt, readTrust } from '../lib/receipt.mjs';
import { context, event } from '../support/synthetic-issuer.mjs';

const input = Buffer.from(JSON.stringify(event));

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'poe-issuer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'issuer');
}

function cli(args, stdin) {
  const path = fileURLToPath(new URL('../issuer.mjs', import.meta.url));
  return spawnSync(process.execPath, [path, ...args], { input: stdin, encoding: 'utf8', timeout: 10000 });
}

test('offline issuer produces reproducible receipts accepted by the pinned Lean verifier', async t => {
  const dir = await setup(t);
  const trustPath = join(dir, 'trust.json');
  await writeFile(dir + '.json', JSON.stringify(context));
  const init = cli(['init', dir, dir + '.json']);
  assert.equal(init.status, 0, init.stderr);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  for (const name of ['issuer.pem', 'trust.json']) {
    assert.equal((await stat(join(dir, name))).mode & 0o777, 0o600);
  }
  await assert.rejects(createIssuer(dir, context), { code: 'EEXIST' });
  const trust = await readTrust(trustPath);
  const signed = cli(['sign', dir], input);
  assert.equal(signed.status, 0, signed.stderr);
  const reordered = Buffer.from(JSON.stringify(Object.fromEntries(Object.entries(event).reverse())));
  assert.equal(signed.stdout, JSON.stringify(await signEvent(dir, reordered)) + '\n');
  const bytes = Buffer.from(signed.stdout);
  const { payload, signatureValid, fingerprint } = readReceipt(bytes, trust);
  assert.equal(signatureValid, true);
  await createIssuer(dir + '-other', context);
  const otherTrust = await readTrust(join(dir + '-other', 'trust.json'));
  assert.equal(readReceipt(bytes, otherTrust).signatureValid, false);
  const { issuerId, campaign, audience, policyDigest } = trust;
  const verification = runPolicy({
    operation: 'verify', receipt: payload, signatureValid, fingerprint,
    expected: { issuerId, campaign, audience, policyDigest, now: event.issuedAt },
  });
  assert.deepEqual(verification, { status: 'verified' });
});

test('invalid configuration and mismatched keys cannot sign', async t => {
  const dir = await setup(t);
  await assert.rejects(createIssuer(dir, { ...context, policyDigest: 'short' }));
  await assert.rejects(createIssuer(dir, { ...context, extra: 'unexpected' }));
  await createIssuer(dir, context);
  await createIssuer(dir + '-second', context);
  await copyFile(join(dir + '-second', 'issuer.pem'), join(dir, 'issuer.pem'));
  await assert.rejects(signEvent(dir, input), /key mismatch/);
});

test('invalid event data fails privately', async t => {
  const dir = await setup(t);
  await createIssuer(dir, context);
  for (const bad of [
    'private malformed input',
    input.toString().replace('{', '{"\\u0073ubject":"duplicate",'),
    JSON.stringify({ ...event, subject: 'private@example.org' }),
    JSON.stringify({ ...event, extra: 'private' }),
    JSON.stringify({ ...event, expiresAt: event.issuedAt }),
    JSON.stringify({ ...event, issuedAt: 1.5 }),
    JSON.stringify({ ...event, evidenceDigest: 'short' }),
    ' '.repeat(8192) + input,
  ]) {
    const rejected = cli(['sign', dir], bad);
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, '');
    assert.equal(rejected.stderr.trim(), 'Receipt signing failed.');
  }
});

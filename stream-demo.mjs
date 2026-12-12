import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { createTestIssuer } from './support/synthetic-issuer.mjs';
import { startRelay } from './lib/relay.mjs';

const { values } = parseArgs({ options: { anchor: { type: 'string' } } });
const directory = mkdtempSync(join(tmpdir(), 'poe-stream-'));
const root = join(directory, 'private');
const source = join(root, 'source');
const reader = join(root, 'reader');
const mirrors = { a: join(directory, 'a'), b: join(directory, 'b') };

function run(args, input) {
  return execFileSync(process.execPath, args, {
    cwd: import.meta.dirname, input, stdio: 'pipe', timeout: 30_000,
  });
}

async function send(position, sign) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const receipt = await sign({
    issuedAt, expiresAt: issuedAt + 3600,
    eventId: `synthetic-trial-${position}`,
    subject: hash('sha256', `synthetic-subject-${position}`),
    evidenceDigest: hash('sha256', `synthetic-evidence-${position}`),
  });
  run(['stream.mjs', 'send', source], receipt);
  for (const [route, path] of Object.entries(mirrors)) {
    run(['stream.mjs', 'mirror', source, route, path]);
  }
  return JSON.parse(receipt).payload;
}

function inspectMirrors(payloads) {
  const names = new Set();
  const digests = new Set();
  const sizes = new Set();
  for (const path of Object.values(mirrors)) {
    const files = readdirSync(path);
    assert.equal(files.length, payloads.length);
    for (const name of files) {
      assert.ok(/^[0-9a-f]{64}$/.test(name));
      const bytes = readFileSync(join(path, name));
      for (const { eventId, subject, campaign, evidenceDigest } of payloads) {
        for (const field of [eventId, subject, campaign, evidenceDigest]) {
          assert.ok(!bytes.includes(field), 'Relay contains a plaintext receipt field');
        }
      }
      names.add(name);
      digests.add(hash('sha256', bytes));
      sizes.add(bytes.length);
    }
  }
  assert.equal(names.size, payloads.length * 2);
  assert.equal(digests.size, names.size);
  assert.equal(sizes.size, 1);
  return { distinctNames: names.size, distinctCiphertexts: digests.size, bytesEach: [...sizes][0] };
}

function receive(position, route, a, b) {
  const result = JSON.parse(run(['stream.mjs', 'receive', reader, a, b]));
  assert.equal(result.position, position);
  assert.equal(result.route, route);
  assert.equal(result.status, 'awarded');
  const checkpoint = run(['stream.mjs', 'checkpoint', reader]);
  assert.equal(checkpoint.length, 32);
  assert.ok(checkpoint.equals(run(['stream.mjs', 'checkpoint', source])));
  return checkpoint;
}

let a, b;
try {
  const { trustPath, sign } = await createTestIssuer(directory);
  run(['stream.mjs', 'init', root, trustPath]);
  a = await startRelay(mirrors.a);
  b = await startRelay(mirrors.b);
  const payloads = [await send(1, sign)];
  receive(1, 'a', a.url, b.url);
  await a.stop();
  payloads.push(await send(2, sign));
  receive(2, 'b', a.url, b.url);
  await b.stop();
  payloads.push(await send(3, sign));
  const carrier = join(directory, 'carrier');
  cpSync(mirrors.b, carrier, { recursive: true });
  const checkpoint = receive(3, 'b', a.url, carrier);
  const db = new DatabaseSync(join(reader, 'awards.sqlite'), { readOnly: true });
  const { awards } = db.prepare('SELECT count(*) AS awards FROM awards').get();
  db.close();
  assert.equal(awards, 3);
  const summary = {
    delivery: ['primary', 'secondary after primary stopped', 'offline copy after both stopped'],
    awards, matchingCheckpoints: 3, mirrors: inspectMirrors(payloads),
  };
  if (values.anchor) {
    const file = join(directory, 'checkpoint');
    writeFileSync(file, checkpoint);
    const anchor = JSON.parse(run([resolve(values.anchor, 'smoke.mjs'), file]));
    assert.equal(anchor.localVm, 'LiteSVM');
    assert.ok(anchor.sealed.digest === hash('sha256', checkpoint));
    summary.receiptAnchor = 'Verified final checkpoint in local LiteSVM';
  }
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await Promise.all([a?.stop(), b?.stop()]);
  rmSync(directory, { recursive: true, force: true });
}

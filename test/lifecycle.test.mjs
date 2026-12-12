import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { readerKeys } from '../lib/epochs.mjs';
import { opaqueId, routingKey } from '../lib/frame.mjs';
import { configure, policyStatus, retention, rotate } from '../lib/lifecycle.mjs';
import { paths } from '../lib/pilot.mjs';
import { retentionCutoff } from '../lib/policy.mjs';
import { append, initialize, mirror, receive, streamStatus } from '../lib/stream.mjs';
import { createTestIssuer, event } from '../support/synthetic-issuer.mjs';

const now = event.issuedAt;

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'poe-lifecycle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirs = paths(root);
  const { trustPath, sign } = await createTestIssuer(root);
  await initialize(join(root, 'stream'), trustPath);
  function publish() {
    for (const route of ['a', 'b']) mirror(dirs.source, route, dirs[route]);
  }
  return {
    dirs, publish, receipt: await sign(),
    send: bytes => append(dirs.source, bytes, now, dirs.reader),
    read: route => receive(dirs.reader, route === 'a' ? dirs.a : '-', dirs.b, { now: () => now }),
  };
}

test('rotation handles a legacy backlog and failover across multiple key generations', async t => {
  const { dirs, publish, send, read, receipt } = await setup(t);
  const { source, reader } = dirs;
  await send(receipt);
  configure(source, { rotateEvery: 2 });
  for (let i = 0; i < 4; i++) await send(null);
  const first = readerKeys(reader, 2);
  const second = readerKeys(reader, 3);
  const third = readerKeys(reader, 5);
  assert.equal(first, reader);
  for (const file of ['identity.agekey', 'ed25519.pub', 'ml-dsa-65.pub']) {
    const values = [first, second, third].map(dir => readFileSync(join(dir, file), 'hex'));
    assert.equal(new Set(values).size, 3);
  }
  assert.equal(policyStatus(source).keyActiveFrom, 5);
  publish();
  for (let position = 1; position <= 5; position++) {
    const result = await read(position === 3 ? 'b' : 'a');
    assert.equal(result.position, position);
    assert.equal(result.status, position === 1 ? 'awarded' : 'heartbeat');
  }
  assert.equal(streamStatus(source, reader).checkpointsMatch, true);
});

test('a failed activation holds writes until paired provisioning resumes', async t => {
  const { dirs, publish, send, read, receipt } = await setup(t);
  const { source, reader } = dirs;
  configure(source);
  await send(null);
  const db = new DatabaseSync(join(source, 'stream.sqlite'));
  try {
    db.exec(`CREATE TRIGGER interrupt BEFORE UPDATE OF keyId ON lifecycle
      BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    assert.throws(() => rotate(source, reader, true), /interrupted/);
    assert.equal(policyStatus(source).rotationPending, true);
    await assert.rejects(append(source, null, now), /rotation required/);
    db.exec('DROP TRIGGER interrupt');
  } finally {
    db.close();
  }
  await send(receipt);
  assert.equal(policyStatus(source).rotationPending, false);
  assert.equal(policyStatus(source).keyActiveFrom, 2);
  publish();
  await read('a');
  assert.equal((await read('b')).status, 'awarded');
});

test('Lean retention rejects divergent heads, empty windows and underflow', () => {
  const head = { position: 12, digest: 'ok' };
  const wrong = { position: 12, digest: 'fork' };
  assert.equal(retentionCutoff(head, head, wrong, 2), 0);
  assert.equal(retentionCutoff(head, wrong, head, 2), 0);
  assert.equal(retentionCutoff(head, head, head, 0), 0);
  assert.equal(retentionCutoff(head, head, head, 13), 0);
  assert.equal(retentionCutoff(head, head, head, 2), 10);
});

test('preview and lag prevent cleanup, then retirement preserves deduplication and the newest slot', async t => {
  const { dirs, publish, send, read, receipt } = await setup(t);
  const { source, reader } = dirs;
  configure(source, { keep: 1 });
  await send(receipt);
  await send(null);
  await send(null);
  publish();
  await read('a');
  await read('b');
  assert.equal(retention(dirs).cutoff, 0);
  await read('a');
  assert.deepEqual(retention(dirs, { apply: true }), { cutoff: 2, eligible: 2, removed: 0, retiredThrough: 0 });
  assert.equal(readdirSync(dirs.a).length, 3);
  assert.throws(() => configure(source, { keep: 0, prune: 1 }));
  configure(source, { prune: 1 });
  assert.equal(retention(dirs).removed, 0);
  assert.equal(retention(dirs, { apply: true }).removed, 2);
  assert.equal(retention(dirs, { apply: true }).removed, 0);
  publish();
  for (const route of ['a', 'b']) {
    assert.deepEqual(readdirSync(dirs[route]), [opaqueId(routingKey(source), route, 3)]);
  }
  assert.deepEqual(await send(receipt), { position: 1, status: 'already_queued' });
  const db = new DatabaseSync(join(source, 'stream.sqlite'), { readOnly: true });
  try {
    const retired = db.prepare('SELECT count(*) AS n FROM outbox WHERE length(a) = 0 AND length(b) = 0').get();
    assert.equal(retired.n, 2);
  } finally {
    db.close();
  }
  await send(null);
  publish();
  assert.equal((await read('b')).position, 4);
  assert.equal(streamStatus(source, reader).awards, 1);
});

test('conflicting export contents are preserved and failed cleanup can be retried', async t => {
  const { dirs, publish, send, read } = await setup(t);
  configure(dirs.source, { keep: 1, prune: 1 });
  await send(null);
  await send(null);
  publish();
  await read('a');
  await read('b');
  const target = join(dirs.b, opaqueId(routingKey(dirs.source), 'b', 1));
  const original = readFileSync(target);
  writeFileSync(target, 'unrelated');
  assert.throws(() => retention(dirs, { apply: true }), /conflict/);
  assert.equal(readFileSync(target, 'utf8'), 'unrelated');
  assert.equal(policyStatus(dirs.source).retiredThrough, 0);
  writeFileSync(target, original);
  publish();
  assert.equal(readdirSync(dirs.a).length, 2);
  assert.equal(retention(dirs, { apply: true }).removed, 1);
});

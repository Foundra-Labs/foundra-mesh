import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { configure, rotate } from '../lib/lifecycle.mjs';
import { paths } from '../lib/pilot.mjs';
import { append, checkpoint, initialize, mirror, receive, streamStatus } from '../lib/stream.mjs';
import { createTestIssuer, event } from '../support/synthetic-issuer.mjs';

const repo = new URL('../', import.meta.url);
const issued = { now: () => event.issuedAt };
const expired = { now: () => event.expiresAt + 1 };

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'mesh-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const live = join(root, 'live');
  mkdirSync(live, { mode: 0o700 });
  const { trustPath, sign } = await createTestIssuer(live);
  await initialize(join(live, 'stream'), trustPath);
  return { root, live, sign, ...paths(live) };
}

// All writers have stopped. Copy whole role directories, including SQLite sidecars.
function copyRoles(from, to) {
  mkdirSync(to, { mode: 0o700 });
  for (const role of ['issuer', 'stream']) {
    cpSync(join(from, role), join(to, role), { recursive: true, force: false, errorOnExist: true });
  }
  return paths(to);
}

function awards(reader) {
  const db = new DatabaseSync(join(reader, 'awards.sqlite'), { readOnly: true });
  try {
    return db.prepare('SELECT * FROM awards ORDER BY eventId').all();
  } finally {
    db.close();
  }
}

function cli(args, input) {
  return execFileSync(process.execPath, args, { cwd: repo, input, timeout: 15_000 });
}

test('a fresh restore keeps the award, activates saved epoch keys and resumes on rebuilt B', async t => {
  const { root, live, source, reader, sign, a } = await setup(t);
  const now = Math.floor(Date.now() / 1000);
  const validity = { issuedAt: now, expiresAt: now + 3600 };
  await append(source, await sign(validity), now);
  mirror(source, 'a', a);
  assert.equal((await receive(reader, a, '-')).status, 'awarded');
  configure(source);
  assert.equal(rotate(source, reader, true).keyActiveFrom, 2);
  const prior = awards(reader);
  assert.equal(prior.length, 1);
  const witness = checkpoint(source);
  const backup = join(root, 'backup');
  copyRoles(live, backup);
  rmSync(live, { recursive: true });

  const restored = copyRoles(backup, join(root, 'restored'));
  assert.deepEqual(checkpoint(restored.reader), witness);
  assert.deepEqual(awards(restored.reader), prior);
  const input = { ...event, ...validity, eventId: 'event-2', subject: 'opaque_2' };
  const signed = cli(['issuer.mjs', 'sign', restored.issuer], JSON.stringify(input));
  cli(['stream.mjs', 'send', restored.source], signed);
  cli(['stream.mjs', 'mirror', restored.source, 'b', restored.b]);
  const result = cli(['stream.mjs', 'receive', restored.reader, '-', restored.b]);
  assert.deepEqual(JSON.parse(result), { position: 2, route: 'b', status: 'awarded' });
  assert.deepEqual(awards(restored.reader).slice(0, 1), prior);
  assert.deepEqual(streamStatus(restored.source, restored.reader), {
    queuedThrough: 2, readThrough: 2, ledgerThrough: 2, awards: 2, checkpointsMatch: true,
  });

  // A complete older backup can agree internally. Detect the rollback with a newer witness.
  const older = copyRoles(backup, join(root, 'older'));
  assert.equal(streamStatus(older.source, older.reader).checkpointsMatch, true);
  assert.deepEqual(checkpoint(older.source), witness);
  assert.notDeepEqual(checkpoint(older.source), checkpoint(restored.source));
  assert.deepEqual(awards(older.reader), prior);
});

test('a crash snapshot preserves a committed award after expiry but cannot award an expired backlog', async t => {
  const { root, live, source, reader, sign, a } = await setup(t);
  await append(source, await sign(), event.issuedAt);
  await append(source, await sign({ eventId: 'event-2', subject: 'opaque_2' }), event.issuedAt);
  mirror(source, 'a', a);
  const witness = checkpoint(source);
  const crash = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { receive } from './lib/stream.mjs';
    await receive(process.argv[1], process.argv[2], '-', {
      now: () => ${event.issuedAt},
      afterRedemption: () => process.kill(process.pid, 'SIGKILL'),
    });
  `, reader, a], { cwd: repo, timeout: 15_000 });
  assert.equal(crash.signal, 'SIGKILL');
  // Snapshot before opening either crashed database, so SQLite recovers only on the copy.
  const backup = join(root, 'backup');
  copyRoles(live, backup);
  const restored = copyRoles(backup, join(root, 'restored'));
  const saved = awards(restored.reader);
  assert.deepEqual(streamStatus(restored.source, restored.reader), {
    queuedThrough: 2, readThrough: 0, ledgerThrough: 1, awards: 1, checkpointsMatch: false,
  });
  mirror(restored.source, 'b', restored.b);
  const pull = () => receive(restored.reader, '-', restored.b, expired);
  assert.deepEqual(await pull(), { position: 1, route: 'b', status: 'retry' });
  assert.deepEqual(await pull(), { position: 2, route: 'b', status: 'expired' });
  assert.deepEqual(awards(restored.reader), saved);
  assert.deepEqual(checkpoint(restored.reader), witness);
});

test('mixing a newer cursor with an older award ledger blocks the next delivery', async t => {
  const { root, live, source, reader, sign, a, b } = await setup(t);
  await append(source, await sign(), event.issuedAt);
  mirror(source, 'a', a);
  await receive(reader, a, '-', issued);
  const mixed = copyRoles(live, join(root, 'mixed'));
  const original = awards(mixed.reader);
  await append(source, await sign({ eventId: 'event-2', subject: 'opaque_2' }), event.issuedAt);
  mirror(source, 'a', a);
  await receive(reader, a, '-', issued);
  const witness = checkpoint(reader);
  // Deliberately break only the disposable restore, never the authoritative writer.
  copyFileSync(join(reader, 'stream.sqlite'), join(mixed.reader, 'stream.sqlite'));
  await append(source, null, event.issuedAt);
  mirror(source, 'b', b);
  await assert.rejects(receive(mixed.reader, '-', b, issued), /checkpoints diverge/);
  assert.deepEqual(checkpoint(mixed.reader), witness);
  assert.deepEqual(awards(mixed.reader), original);
  assert.equal(awards(reader).length, 2);
});

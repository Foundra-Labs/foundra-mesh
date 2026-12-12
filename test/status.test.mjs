import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { configure } from '../lib/lifecycle.mjs';
import { transaction } from '../lib/state.mjs';
import { append, checkpoint, initialize, mirror, receive } from '../lib/stream.mjs';
import { createTestIssuer, event } from '../support/synthetic-issuer.mjs';

const cwd = new URL('../', import.meta.url);
const tooHigh = String(Number.MAX_SAFE_INTEGER);

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'mesh-ops-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { trustPath, sign } = await createTestIssuer(root);
  const roles = join(root, 'private');
  await initialize(roles, trustPath);
  return {
    source: join(roles, 'source'), reader: join(roles, 'reader'),
    b: join(root, 'export-b'), sign,
  };
}

function cli(args, min = '0', input) {
  return spawnSync(process.execPath, args, {
    cwd, encoding: 'utf8', timeout: 10000, input,
    env: { ...process.env, MESH_MIN_FREE_BYTES: min },
  });
}

function status(role, dir, code, min) {
  const result = cli(['status.mjs', role, dir], min);
  assert.equal(result.status, code, result.stdout + result.stderr);
  assert.equal(result.stderr, '');
  assert.ok(!result.stdout.includes(dir));
  assert.doesNotMatch(result.stdout, /[0-9a-f]{64}|eventId|subject|fingerprint/);
  return JSON.parse(result.stdout);
}

test('live status reports tail position, rotation and ledger recovery without sensitive fields', async t => {
  const { source, reader, b, sign } = await setup(t);
  configure(source, { rotateEvery: 1 });
  const fresh = status('source', source, 0);
  assert.equal(fresh.queuedThrough, 0);
  assert.ok(fresh.freeBytes > 0);
  await append(source, await sign(), event.issuedAt);
  mirror(source, 'b', b);
  const full = status('source', source, 3);
  assert.equal(full.status, 'rotation_due');
  assert.equal(full.retainedFrames, 1);
  assert.equal(status('reader', reader, 0).awards, 0);
  const now = () => event.issuedAt;
  await assert.rejects(receive(reader, '-', b, {
    now, afterRedemption: () => { throw new Error('stop'); },
  }), /stop/);
  const pending = status('reader', reader, 3);
  assert.equal(pending.status, 'ledger_ahead');
  assert.equal(pending.ledgerThrough, 1);
  assert.equal(pending.readThrough, 0);
  assert.equal((await receive(reader, '-', b, { now })).status, 'retry');
  const done = status('reader', reader, 0);
  assert.equal(done.readThrough, 1);
  assert.equal(done.awards, 1);
  assert.deepEqual(checkpoint(reader), checkpoint(source));
});

test('space floor blocks new data, permits idempotent resubmission and preserves old cursor', async t => {
  const { source, reader, sign } = await setup(t);
  const bytes = await sign();
  await append(source, bytes, event.issuedAt);
  const previous = checkpoint(source);
  const retry = cli(['stream.mjs', 'send', source], tooHigh, bytes);
  assert.equal(retry.status, 0);
  assert.equal(JSON.parse(retry.stdout).status, 'already_queued');
  for (const min of [tooHigh, '-1', 'invalid']) {
    assert.equal(cli(['stream.mjs', 'pulse', source], min).status, 1);
    assert.deepEqual(checkpoint(source), previous);
  }
  assert.equal(status('source', source, 3, tooHigh).status, 'low_space');
  assert.equal(status('reader', reader, 3, tooHigh).status, 'low_space');
  assert.equal(cli(['stream.mjs', 'pulse', source]).status, 0);
  assert.equal(status('source', source, 0).queuedThrough, 2);
});

test('inconsistent progress and missing role data never return a healthy status', async t => {
  const { source, reader } = await setup(t);
  assert.equal(status('reader', source, 1).status, 'unavailable');
  assert.equal(status('source', reader, 1).status, 'unavailable');
  assert.equal(status('reader', join(reader, 'missing'), 1).status, 'unavailable');
  for (const dir of [source, reader]) {
    const db = new DatabaseSync(join(dir, 'stream.sqlite'));
    try {
      db.exec('UPDATE cursor SET position = 10');
      assert.equal(status(dir === source ? 'source' : 'reader', dir, 1).status, 'unavailable');
      db.exec("UPDATE cursor SET digest = 'incomplete'");
      assert.throws(() => checkpoint(dir), /checkpoint/);
    } finally {
      db.close();
    }
  }
});

test('SQLite automatic rollback keeps the original write failure visible', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE probe(id INTEGER PRIMARY KEY)');
    assert.throws(() => transaction(db, () => {
      db.exec('INSERT INTO probe VALUES(1); INSERT OR ROLLBACK INTO probe VALUES(1)');
    }), /UNIQUE constraint failed/);
    assert.equal(db.isTransaction, false);
    assert.equal(db.prepare('SELECT count(*) AS rows FROM probe').get().rows, 0);
  } finally {
    db.close();
  }
});

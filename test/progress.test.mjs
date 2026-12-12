import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { answer, challenge, compare } from '../lib/progress.mjs';
import { append, checkpoint, initialize, mirror, receive } from '../lib/stream.mjs';
import { readCursor } from '../lib/state.mjs';
import { createTestIssuer, event } from '../support/synthetic-issuer.mjs';

const now = event.issuedAt;
const fixed = { now: () => now };

async function setup(t) {
  const base = mkdtempSync(join(tmpdir(), 'mesh-progress-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const { trustPath, sign } = await createTestIssuer(base);
  const state = join(base, 'state');
  await initialize(state, trustPath);
  return {
    base, source: join(state, 'source'), reader: join(state, 'reader'),
    b: join(base, 'b'), bytes: await sign(),
  };
}

test('progress comparison follows the current source and reports interrupted commits', async t => {
  const { source, reader, b, bytes } = await setup(t);
  const sample = () => {
    const q = challenge(source, now);
    return compare(source, q, answer(reader, q, now), now);
  };
  assert.equal(sample().status, 'caught_up');
  const q = challenge(source, now);
  const prior = answer(reader, q, now);
  await append(source, bytes, now);
  assert.deepEqual(compare(source, q, prior, now + 10), {
    status: 'behind', queuedThrough: 1, readThrough: 0, ledgerThrough: 0, sampleWindowSeconds: 10,
  });
  mirror(source, 'b', b);
  await assert.rejects(receive(reader, '-', b, {
    ...fixed, afterRedemption() { throw new Error('interrupted'); },
  }), /interrupted/);
  const original = checkpoint(reader);
  assert.equal(sample().status, 'retry_required');
  assert.deepEqual(checkpoint(reader), original);
  assert.equal((await receive(reader, '-', b, fixed)).status, 'retry');
  assert.equal(sample().status, 'caught_up');
  const db = new DatabaseSync(join(reader, 'awards.sqlite'));
  db.prepare('UPDATE cursor SET digest = ?').run('f'.repeat(64));
  db.close();
  assert.equal(sample().status, 'diverged');
});

test('authenticated samples reject mixed roles, other streams and mismatched exchanges', async t => {
  const { source, reader } = await setup(t);
  const other = await setup(t);
  const q = challenge(source, now);
  const reply = answer(reader, q, now);
  const next = challenge(source, now);
  assert.notEqual(answer(reader, next, now).reader.digest, reply.reader.digest);
  assert.throws(() => compare(source, next, reply, now));
  assert.throws(() => answer(other.reader, q, now));
  assert.throws(() => compare(other.source, q, reply, now));
  assert.throws(() => challenge(reader, now));
  assert.throws(() => answer(source, q, now));
  assert.throws(() => answer(reader, { ...q, issuedAt: now - 1 }, now));
  assert.throws(() => compare(source, q, { ...reply, extra: 1 }, now));
  for (const role of ['reader', 'ledger']) {
    const changed = { ...reply[role], position: 8 };
    assert.throws(() => compare(source, q, { ...reply, [role]: changed }, now));
  }
  assert.equal(compare(source, q, reply, now + 300).status, 'caught_up');
  for (const time of [now - 31, now + 301]) {
    assert.throws(() => answer(reader, q, time));
    assert.throws(() => compare(source, q, reply, time));
  }
});

function cli(args, input, code = 0) {
  const res = spawnSync(process.execPath, ['progress.mjs', ...args], {
    input, cwd: new URL('../', import.meta.url), timeout: 10000, encoding: 'utf8',
  });
  assert.equal(res.status, code, res.stderr);
  if (code === 1 || code === 2) {
    assert.equal(res.stdout, '');
    assert.doesNotMatch(res.stderr, /private-marker|mesh-progress-|[0-9a-f]{64}/);
    return;
  }
  assert.equal(res.stderr, '');
  return res.stdout;
}

test('CLI exchanges aggregate positions without exporting raw digests or receipt fields', async t => {
  const { base, source, reader, bytes, b } = await setup(t);
  await append(source, bytes, now);
  const file = join(base, 'question.json');
  const q = cli(['challenge', source]);
  writeFileSync(file, q, { mode: 0o600 });
  const reply = cli(['answer', reader], q);
  const lagging = cli(['compare', source, file], reply, 3);
  assert.equal(JSON.parse(lagging).status, 'behind');
  mirror(source, 'b', b);
  await receive(reader, '-', b, fixed);
  const updated = cli(['answer', reader], q);
  const done = cli(['compare', source, file], updated);
  assert.equal(JSON.parse(done).status, 'caught_up');
  const data = [q, reply, lagging, updated, done].join('');
  for (const item of [event.subject, event.eventId, readCursor(source).digest,
    readFileSync(join(source, 'routing.key')).toString('hex'), checkpoint(reader).toString('hex')]) {
    assert.ok(!data.includes(item));
  }
  const db = new DatabaseSync(join(reader, 'stream.sqlite'));
  db.prepare('UPDATE cursor SET digest = ?').run('f'.repeat(64));
  db.close();
  const conflict = cli(['answer', reader], q);
  assert.equal(JSON.parse(cli(['compare', source, file], conflict, 4)).status, 'diverged');
  cli(['compare', source, file], 'private-marker', 1);
  cli(['answer', reader], 'private-marker'.repeat(1024), 1);
  cli(['challenge'], undefined, 2);
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, lstatSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readerKeys } from '../lib/epochs.mjs';
import { configure, rotate } from '../lib/lifecycle.mjs';
import { append, initialize, mirror, receive } from '../lib/stream.mjs';
import { createTestIssuer, event } from '../support/synthetic-issuer.mjs';

const repo = new URL('../', import.meta.url);

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'mesh-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function setup(t) {
  const root = workspace(t);
  const { trustPath, sign } = await createTestIssuer(root);
  const dir = join(root, 'stream');
  const init = spawnSync(process.execPath, ['stream.mjs', 'init', dir, trustPath], { cwd: repo });
  assert.equal(init.status, 0);
  return { source: join(dir, 'source'), reader: join(dir, 'reader'), route: join(root, 'a'), sign };
}

function doctor(args, code, options = {}) {
  const result = spawnSync(process.execPath, ['doctor.mjs', ...args], {
    cwd: repo, encoding: 'utf8', timeout: 15000, ...options,
  });
  assert.equal(result.status, code);
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, ['ready', 'blocked', 'usage', 'retry_required'][code]);
  assert.ok(!result.stdout.includes('mesh-check-') && !result.stdout.includes('private-marker'));
  for (const value of Object.values(report.checks ?? {})) {
    assert.ok(['ok', 'failed', 'due', 'journal_pending', 'retry_required'].includes(value));
  }
  return report.checks;
}

function snapshot(dir) {
  return readdirSync(dir, { recursive: true }).sort().map(name => {
    const stat = lstatSync(join(dir, name), { bigint: true });
    return [name, stat.size, stat.ctimeNs];
  });
}

test('doctor runs real local tools and reports missing policy or dependency privately', t => {
  const root = workspace(t);
  doctor(['runtime'], 0);
  doctor(['private-marker'], 2);
  cpSync(new URL('lib/', repo), join(root, 'lib'), { recursive: true });
  cpSync(new URL('doctor.mjs', repo), join(root, 'doctor.mjs'));
  assert.equal(doctor(['runtime'], 1, { cwd: root }).policy, 'failed');
  assert.equal(doctor(['runtime'], 1, { env: { ...process.env, PATH: root } }).age, 'failed');
});

test('library provisioning keeps the databases private with an ordinary shell umask', async t => {
  const root = workspace(t);
  const { trustPath } = await createTestIssuer(root);
  const previous = process.umask(0o022);
  try {
    await initialize(join(root, 'stream'), trustPath);
  } finally {
    process.umask(previous);
  }
  for (const role of ['source', 'reader']) {
    const dir = join(root, 'stream', role);
    assert.equal(lstatSync(join(dir, 'stream.sqlite')).mode & 0o777, 0o600);
    assert.equal(doctor([role, dir], 0).permissions, 'ok');
  }
});

test('both CLI roles check cleanly without creating SQLite sidecars or modifying files', async t => {
  const { source, reader } = await setup(t);
  configure(source);
  rotate(source, reader, true);
  await append(source, null);
  for (const [role, dir] of [['source', source], ['reader', reader]]) {
    const before = snapshot(dir);
    assert.equal(doctor([role, dir], 0).material, 'ok');
    assert.deepEqual(snapshot(dir), before);
  }
  unlinkSync(join(readerKeys(reader, 1), 'identity.agekey'));
  assert.equal(doctor(['reader', reader], 1).material, 'failed');
  const db = new DatabaseSync(join(source, 'stream.sqlite'));
  db.exec('DELETE FROM outbox');
  db.close();
  assert.equal(doctor(['source', source], 1).stream, 'failed');
});

test('doctor distinguishes an interrupted commit from ledger divergence and missing state', async t => {
  const { source, reader, route, sign } = await setup(t);
  await append(source, await sign({ subject: 'private-marker' }), event.issuedAt);
  mirror(source, 'a', route);
  await assert.rejects(receive(reader, route, '-', {
    now: () => event.issuedAt,
    afterRedemption() { throw new Error('interrupted'); },
  }), /interrupted/);
  const before = snapshot(reader);
  assert.equal(doctor(['reader', reader], 3).progress, 'retry_required');
  assert.deepEqual(snapshot(reader), before);
  assert.equal((await receive(reader, route, '-', { now: () => event.expiresAt + 1 })).status, 'retry');
  assert.equal(doctor(['reader', reader], 0).progress, 'ok');
  const path = join(reader, 'awards.sqlite');
  const db = new DatabaseSync(path);
  db.prepare('UPDATE cursor SET digest = ?').run('0'.repeat(64));
  assert.equal(doctor(['reader', reader], 1).storage, 'journal_pending');
  db.close();
  assert.equal(doctor(['reader', reader], 1).progress, 'failed');
  unlinkSync(path);
  assert.equal(doctor(['reader', reader], 1).ledger, 'failed');
  assert.ok(!readdirSync(reader).includes('awards.sqlite'));
});

test('doctor blocks permissive state, invalid trust and damaged storage', async t => {
  const { source } = await setup(t);
  chmodSync(join(source, 'routing.key'), 0o644);
  assert.equal(doctor(['source', source], 1).permissions, 'failed');
  chmodSync(join(source, 'routing.key'), 0o600);
  writeFileSync(join(source, 'trust.json'), 'private-marker');
  writeFileSync(join(source, 'stream.sqlite'), 'private-marker');
  const checks = doctor(['source', source], 1);
  assert.equal(checks.trust, 'failed');
  assert.equal(checks.stream, 'failed');
});

import { spawnSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { readerKeys, sourceKeys } from './epochs.mjs';
import { FRAME_BYTES, opaqueId, routingKey } from './frame.mjs';
import { lifecycle, rotationDue } from './lifecycle.mjs';
import { admitFrame, canRecordProgress, retentionCutoff } from './policy.mjs';
import { parseJson, validateTrust } from './receipt.mjs';
import { loadCursor } from './state.mjs';

function requireValid(condition) {
  if (!condition) throw new Error('Check failed.');
}

function run(command, args, input) {
  const result = spawnSync(command, args, { input, timeout: 5000, maxBuffer: 65536 });
  requireValid(!result.error && result.status === 0);
  return result.stdout.toString().trim();
}

function policy() {
  const cursor = { position: 1, digest: 'previous' };
  const frame = { position: 2, previous: cursor.digest, digest: 'next', ed25519: true, mlDsa: true };
  const next = admitFrame(cursor, frame);
  requireValid(next && !admitFrame(cursor, { ...frame, mlDsa: false }));
  requireValid(canRecordProgress(cursor, next, next) && retentionCutoff(next, next, next, 1) === 1);
}

function privateState(dir, depth = 0) {
  const root = lstatSync(dir);
  requireValid(root.isDirectory() && root.uid === process.getuid() && !(root.mode & 0o077));
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const item = lstatSync(path);
    if (item.isDirectory()) {
      requireValid(depth === 0 ? name === 'epochs' : depth === 1);
      privateState(path, depth + 1);
    } else {
      requireValid(item.isFile() && item.nlink === 1 && item.uid === root.uid && !(item.mode & 0o077));
    }
  }
}

function frameKeys(role, dir) {
  const source = role === 'source';
  for (const algorithm of ['ed25519', 'ml-dsa-65']) {
    const bytes = readFileSync(join(dir, algorithm + (source ? '.pem' : '.pub')));
    if (!source) requireValid(bytes.toString().startsWith('-----BEGIN PUBLIC KEY-----'));
    const key = source ? createPrivateKey(bytes) : createPublicKey(bytes);
    requireValid(key.asymmetricKeyType === algorithm);
  }
  let recipient;
  if (source) {
    recipient = readFileSync(join(dir, 'recipient.txt'), 'utf8').trim();
  } else {
    const identity = readFileSync(join(dir, 'identity.agekey'), 'utf8');
    const lines = identity.split(/\r?\n/).filter(line => line && !line.startsWith('#'));
    requireValid(lines.length === 1 && /^AGE-SECRET-KEY-PQ-1[A-Z0-9]+$/.test(lines[0]));
    recipient = run('age-keygen', ['-y'], identity);
  }
  requireValid(/^age1pq1[a-z0-9]+$/.test(recipient));
  run('age', ['-e', '-R', '-', '/dev/null'], recipient + '\n');
}

function checkDatabase(path, routing, inspectTables) {
  // A read-only WAL connection can create sidecars. Immutable mode leaves the
  // directory untouched, but ignores journals, so only use it on stopped roles.
  const url = pathToFileURL(path).href + '?mode=ro&immutable=1';
  const db = new DatabaseSync(url, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON');
    requireValid(db.prepare('PRAGMA quick_check(1)').get().quick_check === 'ok');
    const cursor = loadCursor(db);
    if (cursor.position === 0) requireValid(cursor.digest === opaqueId(routing, 'genesis', 0));
    return { cursor, state: inspectTables?.(db, cursor) };
  } finally {
    db.close();
  }
}

function outbox(db, cursor) {
  const state = lifecycle(db);
  requireValid(Number.isSafeInteger(state.retired) && state.retired >= 0 && state.retired <= cursor.position);
  requireValid(state.firstPosition >= 1 && state.firstPosition <= cursor.position + 1);
  requireValid([0, 1].includes(state.pending) && [0, 1].includes(state.prune));
  requireValid([state.keep, state.rotateEvery].every(n => Number.isSafeInteger(n) && n >= 0));
  requireValid(!state.prune || state.keep > 0);
  const rows = db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE
    position NOT BETWEEN 1 AND ? OR (dedup IS NOT NULL AND length(dedup) != 64)
    OR length(a) != iif(position <= ?, 0, ?)
    OR length(b) != iif(position <= ?, 0, ?)) AS invalid FROM outbox`)
    .get(cursor.position, state.retired, FRAME_BYTES, state.retired, FRAME_BYTES);
  requireValid(rows.total === cursor.position && rows.invalid === 0);
  return state;
}

function awards(db, cursor) {
  db.prepare('SELECT issuerId, campaign, eventId, subject, fingerprint, outcome FROM awards LIMIT 0');
  requireValid(db.prepare('SELECT count(*) AS n FROM awards').get().n <= cursor.position);
  const indexes = db.prepare(`SELECT name FROM pragma_index_list('awards') WHERE "unique" AND NOT partial`).all();
  const columns = db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno');
  const keys = indexes.map(index => columns.all(index.name).map(row => row.name).join(','));
  requireValid(keys.includes('issuerId,campaign,eventId') && keys.includes('campaign,subject'));
}

function inspectRole(role, dir, checks, check) {
  check('permissions', () => privateState(dir));
  if (checks.permissions !== 'ok') return;
  check('trust', () => {
    const trust = validateTrust(parseJson(readFileSync(join(dir, 'trust.json'))));
    requireValid(trust.keys.some(key => key.issuerId === trust.issuerId));
  });
  const routing = check('routing', () => routingKey(dir));
  if (!routing) return;

  const stream = join(dir, 'stream.sqlite');
  const ledger = join(dir, 'awards.sqlite');
  const files = role === 'reader' ? [stream, ledger] : [stream];
  if (files.some(path => ['-wal', '-journal'].some(suffix =>
    lstatSync(path + suffix, { throwIfNoEntry: false })?.size > 0))) {
    checks.storage = 'journal_pending';
    return;
  }

  const result = check('stream', () => checkDatabase(stream, routing, role === 'source' ? outbox : null));
  if (!result) return;
  const { cursor, state } = result;
  if (role === 'source') {
    if (rotationDue(state, cursor.position)) checks.rotation = 'due';
    check('material', () => frameKeys(role, sourceKeys(dir, state.keyId)));
    return;
  }
  check('material', () => frameKeys(role, readerKeys(dir, cursor.position + 1)));
  const saved = check('ledger', () => checkDatabase(ledger, routing, awards));
  if (!saved) return;
  if (saved.cursor.position === cursor.position + 1) {
    // Only receive can confirm whether the next frame matches this digest.
    checks.progress = 'retry_required';
    return;
  }
  check('progress', () => requireValid(
    saved.cursor.position === cursor.position && saved.cursor.digest === cursor.digest));
}

export function inspect(role, dir) {
  const checks = {};
  function check(name, probe) {
    try {
      const value = probe();
      checks[name] = 'ok';
      return value;
    } catch {
      checks[name] = 'failed';
    }
  }
  check('native', () => {
    new DatabaseSync(':memory:').close();
    generateKeyPairSync('ml-dsa-65');
  });
  check('policy', policy);
  for (const command of ['age', 'age-keygen']) {
    check(command, () => requireValid(run(command, ['--version']) === 'v1.4.0'));
  }
  if (role !== 'runtime' && checks.age === 'ok' && checks['age-keygen'] === 'ok') {
    inspectRole(role, dir, checks, check);
  }
  const blocked = Object.values(checks).some(value => value !== 'ok' && value !== 'retry_required');
  const status = blocked ? 'blocked' : checks.progress === 'retry_required' ? 'retry_required' : 'ready';
  return { role, status, checks };
}

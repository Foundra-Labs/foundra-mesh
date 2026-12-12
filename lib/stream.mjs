import { lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readerKeys, sourceKeys } from './epochs.mjs';
import { FRAME_BYTES, opaqueId, openFrame, provisionKeys, routingKey, seal } from './frame.mjs';
import { decideAward, openLedger } from './ledger.mjs';
import { lifecycle, rotate, rotationDue } from './lifecycle.mjs';
import { fetchCopy, publish } from './mirror.mjs';
import { canRecordProgress, runPolicy } from './policy.mjs';
import { provisionDirectory } from './provision.mjs';
import { readReceipt, readTrust } from './receipt.mjs';
import { freeSpace } from './space.mjs';
import { database, loadCursor, readCursor, transaction } from './state.mjs';

const routes = ['a', 'b'];
const clock = () => Math.floor(Date.now() / 1000);

function createCursor(db, genesis) {
  db.exec('CREATE TABLE cursor(id INTEGER PRIMARY KEY CHECK(id = 1), position INTEGER, digest TEXT) STRICT');
  db.prepare('INSERT INTO cursor VALUES(1, 0, ?)').run(genesis);
}

function matches(left, right) {
  return left.position === right.position && left.digest === right.digest;
}

function advance(db, { position, digest }) {
  db.prepare('UPDATE cursor SET position = ?, digest = ? WHERE id = 1').run(position, digest);
}

export async function initialize(root, trustPath) {
  const trust = await readTrust(trustPath);
  return provisionDirectory(root, staging => provisionStream(staging, trust));
}

function provisionStream(root, trust) {
  const source = join(root, 'source');
  const reader = join(root, 'reader');
  for (const dir of [source, reader]) mkdirSync(dir, { mode: 0o700 });
  provisionKeys(source, reader);
  const genesis = opaqueId(routingKey(source), 'genesis', 0);
  for (const dir of [source, reader]) {
    writeFileSync(join(dir, 'trust.json'), JSON.stringify(trust), { mode: 0o600 });
    const db = database(dir, true);
    try {
      createCursor(db, genesis);
      if (dir === source) {
        if (db.prepare('PRAGMA journal_mode = WAL').get().journal_mode !== 'wal') {
          throw new Error('Source outbox requires WAL.');
        }
        db.exec(`CREATE TABLE outbox(
          position INTEGER PRIMARY KEY, dedup TEXT UNIQUE, a BLOB NOT NULL, b BLOB NOT NULL
        ) STRICT`);
      }
    } finally {
      db.close();
    }
  }
  const ledger = openLedger(reader, true);
  try {
    createCursor(ledger, genesis);
  } finally {
    ledger.close();
  }
  return { status: 'initialized' };
}

function expected({ issuerId, campaign, audience, policyDigest }, now) {
  return { issuerId, campaign, audience, policyDigest, now };
}

// NULL dedup keys give each empty heartbeat its own slot.
export async function append(source, bytes, now = clock(), pairedReader) {
  const key = routingKey(source);
  const trust = await readTrust(join(source, 'trust.json'));
  const parsed = bytes === null ? null : readReceipt(bytes, trust);
  const dedup = parsed && opaqueId(key, 'receipt', parsed.fingerprint);
  const db = database(source);
  try {
    function enqueue() {
      if (parsed) {
        const saved = db.prepare('SELECT position FROM outbox WHERE dedup = ?').get(dedup);
        if (saved) return { position: saved.position, status: 'already_queued' };
        const decision = runPolicy({
          operation: 'verify', receipt: parsed.payload, signatureValid: parsed.signatureValid,
          expected: expected(trust, now),
        });
        if (decision.status !== 'verified') throw new Error('Source receipt rejected.');
      }
      if (freeSpace(source).lowSpace) throw new Error('Source free space below configured minimum.');
      const cursor = loadCursor(db);
      const state = lifecycle(db);
      if (rotationDue(state, cursor.position)) return null;
      const names = routes.map(route => opaqueId(key, route, cursor.position + 1));
      const frame = seal(sourceKeys(source, state.keyId), cursor, bytes ?? Buffer.alloc(0), names);
      db.prepare('INSERT INTO outbox VALUES(?, ?, ?, ?)').run(frame.position, dedup, ...frame.copies);
      advance(db, frame);
      return { position: frame.position, status: 'queued' };
    }
    let result = transaction(db, enqueue);
    while (!result) {
      if (!pairedReader) throw new Error('Key rotation required.');
      rotate(source, pairedReader);
      result = transaction(db, enqueue);
    }
    return result;
  } finally {
    db.close();
  }
}

export function mirror(source, route, directory, { after = 0, limit = -1 } = {}) {
  if (!routes.includes(route)) throw new Error('Expected route a or b.');
  const key = routingKey(source);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  // A static server may expose every file in this directory, including dotfiles.
  if (!lstatSync(directory).isDirectory()) throw new Error('Use a dedicated mirror directory.');
  if (after === 0 && readdirSync(directory, { withFileTypes: true }).some(entry =>
    !entry.isFile() || !/^(?:[0-9a-f]{64}|\.[a-f0-9-]{36})$/.test(entry.name))) {
    throw new Error('Use a dedicated mirror directory.');
  }
  const db = database(source);
  try {
    // Serialize publication with retirement, including the filesystem writes.
    return transaction(db, () => {
      const { retired } = lifecycle(db);
      const start = Math.max(after, retired);
      const { position: head } = loadCursor(db);
      if (start > head) throw new Error('Outbox moved backwards.');
      const rows = db.prepare(`SELECT position, ${route} AS frame FROM outbox
        WHERE position > ? ORDER BY position LIMIT ?`);
      let count = 0;
      for (const { position, frame } of rows.iterate(start, limit)) {
        if (position !== start + count + 1) throw new Error('Outbox gap.');
        if (frame.length !== FRAME_BYTES) throw new Error('Invalid outbox frame.');
        publish(directory, opaqueId(key, route, position), Buffer.from(frame));
        count++;
      }
      if (count !== (limit === -1 ? head - start : Math.min(limit, head - start))) {
        throw new Error('Outbox gap.');
      }
      if (limit === -1) return { route, count };
      return { route, count, through: start + count, retired };
    });
  } finally {
    db.close();
  }
}

function redeem(reader, cursor, { receipt, next }, trust, now) {
  const ledger = openLedger(reader);
  try {
    return transaction(ledger, () => {
      // A committed ledger can be exactly one frame ahead after a crash.
      if (!canRecordProgress(cursor, next, loadCursor(ledger))) {
        throw new Error('Award ledger and reader checkpoints diverge.');
      }
      const status = receipt.length === 0 ? 'heartbeat'
        : decideAward(ledger, readReceipt(receipt, trust), expected(trust, now()));
      advance(ledger, next);
      return status;
    });
  } finally {
    ledger.close();
  }
}

export class NoFrame extends Error {
  constructor() {
    super('No verified next frame. Cursor held.');
  }
}

export async function receive(reader, primary, secondary, {
  now = clock, afterRedemption, signal, preferSecondary = false, onRoute,
} = {}) {
  const trust = await readTrust(join(reader, 'trust.json'));
  const key = routingKey(reader);
  const db = database(reader);
  try {
    const cursor = loadCursor(db);
    const candidates = [['a', primary], ['b', secondary]];
    if (preferSecondary) candidates.reverse();
    for (const [route, base] of candidates) {
      if (signal?.aborted) break;
      const name = opaqueId(key, route, cursor.position + 1);
      const { bytes, state } = await fetchCopy(base, name, signal);
      if (signal?.aborted) break;
      const opened = bytes && openFrame(readerKeys(reader, cursor.position + 1), cursor, name, bytes);
      onRoute?.(route, opened ? 'verified' : state ?? 'invalid');
      if (!opened) continue;

      return transaction(db, () => {
        const current = loadCursor(db);
        if (!matches(current, cursor)) {
          throw new Error('Reader advanced concurrently. Retry from its current cursor.');
        }
        // Keep this lock through redemption. A crash after its separate durable commit
        // replays the exact claim through the original Lean policy on the next pull.
        const status = redeem(reader, cursor, opened, trust, now);
        afterRedemption?.();
        advance(db, opened.next);
        return { position: opened.next.position, route, status };
      });
    }
    throw new NoFrame();
  } finally {
    db.close();
  }
}

function cursorTag(dir, { position, digest }) {
  return Buffer.from(opaqueId(routingKey(dir), 'checkpoint', `${position}/${digest}`), 'hex');
}

export function checkpoint(dir) {
  return cursorTag(dir, readCursor(dir));
}

export function streamStatus(source, reader) {
  const sent = readCursor(source);
  const received = readCursor(reader);
  const db = new DatabaseSync(join(reader, 'awards.sqlite'), { readOnly: true });
  try {
    const ledger = loadCursor(db);
    return {
      queuedThrough: sent.position,
      readThrough: received.position,
      ledgerThrough: ledger.position,
      awards: db.prepare('SELECT count(*) AS count FROM awards').get().count,
      checkpointsMatch: matches(received, ledger)
        && cursorTag(source, sent).equals(cursorTag(reader, received)),
    };
  } finally {
    db.close();
  }
}

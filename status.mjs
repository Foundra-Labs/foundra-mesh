import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FRAME_BYTES } from './lib/frame.mjs';
import { lifecycle, rotationDue } from './lib/lifecycle.mjs';
import { freeSpace } from './lib/space.mjs';
import { loadCursor } from './lib/state.mjs';

function snapshot(path, inspect) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 3000; BEGIN');
    return inspect(db, loadCursor(db));
  } finally {
    db.close();
  }
}

function sourceProgress(db, { position }) {
  const state = lifecycle(db);
  const last = db.prepare(`SELECT position, length(a) AS a, length(b) AS b
    FROM outbox ORDER BY position DESC LIMIT 1`).get();
  if ((last?.position ?? 0) !== position || state.retired > position ||
      (last && (last.a !== FRAME_BYTES || last.b !== FRAME_BYTES))) {
    throw new Error('Inconsistent outbox.');
  }
  return {
    queuedThrough: position, retiredThrough: state.retired,
    retainedFrames: position - state.retired, rotationDue: rotationDue(state, position),
  };
}

function readerProgress(dir, cursor) {
  return snapshot(join(dir, 'awards.sqlite'), (db, ledger) => {
    // The writer commits to the ledger before updating the separate cursor.
    // A single-slot lead is only a candidate until the frame is authenticated.
    const ahead = ledger.position === cursor.position + 1;
    if (!ahead && (ledger.position !== cursor.position || ledger.digest !== cursor.digest)) {
      throw new Error('Inconsistent checkpoints.');
    }
    const { awards } = db.prepare('SELECT count(*) AS awards FROM awards').get();
    if (awards > ledger.position) throw new Error('Inconsistent award count.');
    return { readThrough: cursor.position, ledgerThrough: ledger.position, awards, ledgerAhead: ahead };
  });
}

function inspect(role, dir) {
  const space = freeSpace(dir);
  const progress = snapshot(join(dir, 'stream.sqlite'), (db, cursor) =>
    role === 'source' ? sourceProgress(db, cursor) : readerProgress(dir, cursor));
  const status = space.lowSpace ? 'low_space' : progress.ledgerAhead ? 'ledger_ahead'
    : progress.rotationDue ? 'rotation_due' : 'ok';
  return { role, status, ...progress, ...space };
}

process.umask(0o077);
const [role, dir, ...extra] = process.argv.slice(2);
if (!['source', 'reader'].includes(role) || !dir || extra.length) {
  console.error('Usage: node status.mjs source|reader ROLE_DIR');
  process.exitCode = 2;
} else {
  try {
    const result = inspect(role, dir);
    console.log(JSON.stringify(result));
    process.exitCode = result.status === 'ok' ? 0 : 3;
  } catch {
    // Never expose private directory names, digests or SQLite errors.
    console.log(JSON.stringify({ role, status: 'unavailable' }));
    process.exitCode = 1;
  }
}

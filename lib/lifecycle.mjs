import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { provisionEpoch } from './epochs.mjs';
import { opaqueId, routingKey } from './frame.mjs';
import { retireCopy } from './mirror.mjs';
import { retentionCutoff } from './policy.mjs';
import { database, loadCursor, readCursor, transaction } from './state.mjs';

// Standalone sources keep using the original keys until a paired controller
// explicitly initializes a schedule. Older outboxes have no lifecycle table.
export function lifecycle(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lifecycle'").get()) {
    return { keyId: null, firstPosition: 1, pending: 0, rotateEvery: 0, keep: 0, prune: 0, retired: 0 };
  }
  const state = db.prepare('SELECT * FROM lifecycle WHERE id = 1').get();
  if (!state) throw new Error('Missing lifecycle policy.');
  return state;
}

function publicPolicy(state) {
  return {
    keyActiveFrom: state.firstPosition,
    rotationPending: Boolean(state.pending),
    rotateEvery: state.rotateEvery,
    keep: state.keep,
    retention: state.prune ? 'apply' : 'preview',
    retiredThrough: state.retired,
  };
}

export function policyStatus(source) {
  const db = database(source);
  try {
    return publicPolicy(lifecycle(db));
  } finally {
    db.close();
  }
}

export function configure(source, options = {}) {
  const db = database(source);
  try {
    return transaction(db, () => {
      db.exec(`CREATE TABLE IF NOT EXISTS lifecycle(
        id INTEGER PRIMARY KEY CHECK(id = 1), keyId TEXT, firstPosition INTEGER NOT NULL,
        pending INTEGER NOT NULL, rotateEvery INTEGER NOT NULL, keep INTEGER NOT NULL,
        prune INTEGER NOT NULL, retired INTEGER NOT NULL
      ) STRICT`);
      db.exec('INSERT OR IGNORE INTO lifecycle VALUES(1, NULL, 1, 0, 1000, 1000, 0, 0)');
      const current = lifecycle(db);
      const { rotateEvery, keep, prune } = { ...current, ...options };
      if (![rotateEvery, keep].every(n => Number.isSafeInteger(n) && n >= 0)
          || ![0, 1].includes(prune) || (prune && !keep)) {
        throw new Error('Invalid lifecycle policy.');
      }
      db.prepare('UPDATE lifecycle SET rotateEvery = ?, keep = ?, prune = ? WHERE id = 1')
        .run(rotateEvery, keep, prune);
      return publicPolicy(lifecycle(db));
    });
  } finally {
    db.close();
  }
}

export function rotationDue(state, position) {
  return state.pending === 1 ||
    (state.rotateEvery > 0 && position - state.firstPosition + 1 >= state.rotateEvery);
}

export function rotate(source, reader, force = false) {
  if (!routingKey(source).equals(routingKey(reader))) throw new Error('Different stream keys.');
  const db = database(source);
  try {
    // Commit the barrier before touching key files. Even after a hard stop
    // writers must finish this rotation before they can seal another frame.
    transaction(db, () => {
      const state = lifecycle(db);
      const { position } = loadCursor(db);
      if (state.keyId && state.firstPosition > position) return;
      if (force || rotationDue(state, position)) {
        db.exec('UPDATE lifecycle SET pending = 1 WHERE id = 1');
      }
    });
    return transaction(db, () => {
      const state = lifecycle(db);
      if (!state.pending) return publicPolicy(state);
      const firstPosition = loadCursor(db).position + 1;
      const { id } = provisionEpoch(source, reader, firstPosition);
      db.prepare('UPDATE lifecycle SET keyId = ?, firstPosition = ?, pending = 0 WHERE id = 1')
        .run(id, firstPosition);
      return publicPolicy(lifecycle(db));
    });
  } finally {
    db.close();
  }
}

export function retention(dirs, { apply = false } = {}) {
  const db = database(dirs.source);
  try {
    return transaction(db, () => {
      const state = lifecycle(db);
      const source = loadCursor(db);
      const reader = readCursor(dirs.reader);
      const key = routingKey(dirs.source);
      if (!key.equals(routingKey(dirs.reader))) throw new Error('Different stream keys.');
      const awards = new DatabaseSync(join(dirs.reader, 'awards.sqlite'), { readOnly: true });
      let ledger;
      try {
        ledger = loadCursor(awards);
      } finally {
        awards.close();
      }
      const cutoff = retentionCutoff(source, reader, ledger, state.keep);
      const eligible = Math.max(0, cutoff - state.retired);
      let through = state.retired;
      if (apply && state.prune && eligible) {
        db.exec('PRAGMA secure_delete = ON');
        // Bound the write lock. On interruption before commit, the publisher
        // can still reconstruct deleted objects from the original outbox rows.
        const rows = db.prepare(`SELECT position, a, b FROM outbox
          WHERE position > ? AND position <= ? ORDER BY position LIMIT 32`);
        for (const row of rows.iterate(through, cutoff)) {
          if (row.position !== through + 1) throw new Error('Outbox gap.');
          for (const route of ['a', 'b']) {
            const name = opaqueId(key, route, row.position);
            retireCopy(dirs[route], name, row[route]);
          }
          through = row.position;
        }
        if (through === state.retired) throw new Error('Outbox gap.');
        // Keep only keyed deduplication tags and sequence numbers for retries.
        db.prepare("UPDATE outbox SET a = X'', b = X'' WHERE position > ? AND position <= ?")
          .run(state.retired, through);
        db.prepare('UPDATE lifecycle SET retired = ? WHERE id = 1').run(through);
      }
      return { cutoff, eligible, removed: through - state.retired, retiredThrough: through };
    });
  } finally {
    db.close();
  }
}

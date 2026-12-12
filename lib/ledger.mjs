import { accessSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runPolicy } from './policy.mjs';

export function openLedger(reader, initialize = false) {
  const path = join(reader, 'awards.sqlite');
  if (!initialize) accessSync(path);
  const db = new DatabaseSync(path);
  try {
    if (initialize) chmodSync(path, 0o600);
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL');
    if (db.prepare('PRAGMA journal_mode = WAL').get().journal_mode !== 'wal') {
      throw new Error('Award ledger requires WAL.');
    }
    if (initialize) {
      db.exec(`CREATE TABLE awards(
        issuerId TEXT NOT NULL, campaign TEXT NOT NULL, eventId TEXT NOT NULL,
        subject TEXT NOT NULL, fingerprint TEXT NOT NULL, outcome TEXT NOT NULL,
        PRIMARY KEY (issuerId, campaign, eventId), UNIQUE (campaign, subject)
      ) STRICT`);
    }
    // Check the table even when the next frame is a heartbeat.
    db.prepare('SELECT issuerId, campaign, eventId, subject, fingerprint, outcome FROM awards LIMIT 0').all();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Run under the same BEGIN IMMEDIATE as the ledger checkpoint update.
// The two unique indexes cover all rows that sameEvent or sameSubject can match.
export function decideAward(db, { payload, signatureValid, fingerprint }, expected) {
  const { issuerId, campaign, eventId, subject } = payload;
  const awards = db.prepare(`SELECT issuerId, campaign, eventId, subject, fingerprint, outcome
    FROM awards WHERE (issuerId = ? AND campaign = ? AND eventId = ?)
      OR (campaign = ? AND subject = ?)`)
    .all(issuerId, campaign, eventId, campaign, subject)
    .map(({ outcome, ...award }) => ({ award, outcome }));
  const newOutcome = JSON.stringify({ status: 'awarded', awardId: fingerprint });
  const decision = runPolicy({
    operation: 'redeem', receipt: payload, signatureValid, expected, fingerprint, newOutcome, awards,
  });
  if (decision.status === 'awarded') {
    db.prepare('INSERT INTO awards VALUES (?, ?, ?, ?, ?, ?)')
      .run(issuerId, campaign, eventId, subject, fingerprint, newOutcome);
    return 'awarded';
  }
  if (decision.status === 'retry') return 'retry';
  if (['expired', 'event_already_awarded', 'subject_already_awarded'].includes(decision.reason)) {
    return decision.reason;
  }
  throw new Error('Receipt did not pass redemption policy.');
}

import { accessSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function database(dir, initialize = false) {
  const path = join(dir, 'stream.sqlite');
  if (!initialize) accessSync(path);
  const db = new DatabaseSync(path);
  try {
    if (initialize) chmodSync(path, 0o600);
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    // SQLITE_FULL and some I/O errors can roll back the transaction themselves.
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function loadCursor(db) {
  const cursor = db.prepare('SELECT position, digest FROM cursor WHERE id = 1').get();
  if (!cursor || !Number.isSafeInteger(cursor.position) || cursor.position < 0 ||
      typeof cursor.digest !== 'string' || !/^[0-9a-f]{64}$/.test(cursor.digest)) {
    throw new Error('Invalid stream checkpoint.');
  }
  return cursor;
}

export function readCursor(dir) {
  return snapshot(join(dir, 'stream.sqlite'), (_, cursor) => cursor);
}

export function snapshot(path, inspect) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 3000; BEGIN');
    return inspect(db, loadCursor(db));
  } finally {
    db.close();
  }
}

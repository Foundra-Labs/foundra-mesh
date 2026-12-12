import { accessSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function database(dir, initialize = false) {
  const path = join(dir, 'stream.sqlite');
  if (!initialize) accessSync(path);
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;');
  return db;
}

export function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function loadCursor(db) {
  return db.prepare('SELECT position, digest FROM cursor WHERE id = 1').get();
}

export function readCursor(dir) {
  const db = new DatabaseSync(join(dir, 'stream.sqlite'), { readOnly: true });
  try {
    return loadCursor(db);
  } finally {
    db.close();
  }
}

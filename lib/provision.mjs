import {
  closeSync, fchmodSync, fsyncSync, lstatSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

function requireAbsent(path) {
  if (lstatSync(path, { throwIfNoEntry: false })) {
    throw Object.assign(new Error('Provisioning target already exists.'), { code: 'EEXIST' });
  }
}

function flush(path, mode) {
  const fd = openSync(path, 'r');
  try {
    if (mode !== undefined) fchmodSync(fd, mode);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function flushTree(dir) {
  const entries = readdirSync(dir);
  for (const name of entries) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) flushTree(path);
    else if (stat.isFile() && stat.nlink === 1) flush(path, 0o600);
    else throw new Error('Expected only private directories and regular files.');
  }
  flush(dir, 0o700);
  return entries.length;
}

// The parent must exist and be trusted. The initializer must close all files
// and databases before returning. Keep staging on the destination filesystem.
export function provisionDirectory(target, initialize) {
  const destination = resolve(target);
  const parent = dirname(destination);
  requireAbsent(destination);
  const staging = mkdtempSync(join(parent, '.mesh-stage-'));
  let result;
  try {
    result = initialize(staging);
    if (typeof result?.then === 'function') throw new Error('Expected synchronous initialization.');
    // POSIX rename cannot replace a nonempty directory. Concurrent initializers
    // therefore cannot clobber the winner even if both pass the last check.
    if (!flushTree(staging)) throw new Error('Cannot provision an empty directory.');
    requireAbsent(destination);
    try {
      renameSync(staging, destination);
    } catch (error) {
      if (error.code === 'ENOTEMPTY') error.code = 'EEXIST';
      throw error;
    }
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  // Once visible, the complete state must survive even a parent sync error.
  flush(parent);
  return result;
}

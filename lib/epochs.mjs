import { randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, renameSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { provisionFrameKeys, routingKey } from './frame.mjs';
import { parseJson, requireFields } from './receipt.mjs';

function checkPosition(position) {
  if (!Number.isSafeInteger(position) || position < 1) throw new Error('Invalid epoch position.');
}

function syncPath(path) {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function newDirectory(root, id) {
  const parent = join(root, 'epochs');
  mkdirSync(parent, { mode: 0o700, recursive: true });
  if (!lstatSync(parent).isDirectory()) throw new Error('Invalid epoch directory.');
  const dir = join(parent, id);
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}

export function provisionEpoch(source, reader, firstPosition) {
  checkPosition(firstPosition);
  if (!routingKey(source).equals(routingKey(reader))) throw new Error('Different stream keys.');
  const id = randomBytes(16).toString('hex');
  const sourceDir = newDirectory(source, id);
  const readerDir = newDirectory(reader, id);
  provisionFrameKeys(sourceDir, readerDir);

  // Neither lookup can select a new key pair until both sides are durable.
  for (const [root, dir] of [[source, sourceDir], [reader, readerDir]]) {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      chmodSync(path, 0o400);
      syncPath(path);
    }
    syncPath(dir);
    syncPath(join(root, 'epochs'));
    syncPath(root);
  }

  // The serialized writer can replace a pending activation before its first frame.
  const activation = { id, firstPosition };
  const parent = join(reader, 'epochs');
  const temp = join(parent, '.' + id);
  writeFileSync(temp, JSON.stringify(activation), { flag: 'wx', mode: 0o600, flush: true });
  renameSync(temp, join(parent, firstPosition + '.json'));
  syncPath(parent);
  return activation;
}

function epochDirectory(root, id) {
  if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) throw new Error('Invalid epoch ID.');
  const parent = join(root, 'epochs');
  const dir = join(parent, id);
  if (!lstatSync(parent).isDirectory() || !lstatSync(dir).isDirectory()) {
    throw new Error('Invalid epoch directory.');
  }
  return dir;
}

export function sourceKeys(source, id) {
  return id === null ? source : epochDirectory(source, id);
}

export function readerKeys(reader, position) {
  checkPosition(position);
  const parent = join(reader, 'epochs');
  const directory = lstatSync(parent, { throwIfNoEntry: false });
  if (!directory) return reader;
  if (!directory.isDirectory()) throw new Error('Invalid epoch directory.');
  let latest = 0;
  for (const name of readdirSync(parent)) {
    if (!name.endsWith('.json')) continue;
    const start = Number(name.slice(0, -5));
    checkPosition(start);
    if (name !== start + '.json') throw new Error('Invalid activation name.');
    if (start <= position && start > latest) latest = start;
  }
  if (!latest) return reader;
  const path = join(parent, latest + '.json');
  const file = lstatSync(path);
  if (!file.isFile() || file.size > 512) throw new Error('Invalid activation file.');
  const record = parseJson(readFileSync(path));
  requireFields(record, ['id', 'firstPosition'], 'Epoch activation');
  if (record.firstPosition !== latest) throw new Error('Epoch position mismatch.');
  return epochDirectory(reader, record.id);
}

import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { FRAME_BYTES } from './frame.mjs';

function readLocal(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== FRAME_BYTES) return null;
    const result = Buffer.alloc(FRAME_BYTES);
    let offset = 0;
    while (offset < result.length) {
      const count = readSync(fd, result, offset, result.length - offset);
      if (!count) return null;
      offset += count;
    }
    return result;
  } finally {
    closeSync(fd);
  }
}

// Only remove the exact object the publisher wrote into this managed export.
export function retireCopy(directory, name, expected) {
  const parent = lstatSync(directory, { throwIfNoEntry: false });
  if (!parent) return;
  if (!parent.isDirectory()) throw new Error('Invalid export directory.');
  const path = join(directory, name);
  try {
    if (!readLocal(path)?.equals(expected)) throw new Error('Mirror object conflict.');
    unlinkSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// Keep an incomplete copy out of the public namespace and never overwrite a conflict.
export function publish(directory, name, bytes) {
  const path = join(directory, name);
  try {
    if (readLocal(path)?.equals(bytes)) return;
    throw new Error('Mirror object conflict.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const tmp = join(directory, '.' + randomUUID());
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeFileSync(fd, bytes, { flush: true });
    linkSync(tmp, path);
  } catch (error) {
    if (error.code !== 'EEXIST' || !readLocal(path)?.equals(bytes)) throw error;
  } finally {
    closeSync(fd);
    unlinkSync(tmp);
  }
}

async function download(base, name, signal) {
  const url = new URL(base);
  const loopback = url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!loopback && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) {
    throw new Error('Use a plain HTTPS base URL or loopback HTTP.');
  }
  url.pathname = url.pathname.replace(/\/?$/, '/') + name;
  const timeout = AbortSignal.timeout(3000);
  const response = await fetch(url, {
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { 'accept-encoding': 'identity' },
  });
  if (response.status !== 200 || response.headers.has('content-encoding')) {
    await response.body?.cancel();
    return null;
  }
  const result = Buffer.alloc(FRAME_BYTES);
  let offset = 0;
  for await (const chunk of response.body) {
    if (offset + chunk.length > result.length) return null;
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return offset === FRAME_BYTES ? result : null;
}

export async function fetchCopy(base, name, signal) {
  if (base === '-') return null;
  try {
    if (base.includes('://')) return await download(base, name, signal);
    return readLocal(join(base, name));
  } catch {
    // Treat transport errors as unavailability, including timeouts and failed media reads.
    return null;
  }
}

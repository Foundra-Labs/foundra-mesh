import { statfsSync } from 'node:fs';

// An operator may reserve headroom for SQLite, other writers and recovery.
// This is a preflight check, not a filesystem quota.
export function freeSpace(path) {
  const value = process.env.MESH_MIN_FREE_BYTES ?? '0';
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('Invalid MESH_MIN_FREE_BYTES.');
  }
  const { bavail, bsize } = statfsSync(path, { bigint: true });
  const freeBytes = Math.max(0, Math.min(Number(bavail * bsize), Number.MAX_SAFE_INTEGER));
  const minFreeBytes = Number(value);
  return { freeBytes, minFreeBytes, lowSpace: freeBytes < minFreeBytes };
}

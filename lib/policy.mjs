import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const binary = join(import.meta.dirname, '..', '.lake', 'build', 'bin', 'meshPolicy');

// Never put receipt contents on the command line or echo policy diagnostics.
function decide(request) {
  const result = spawnSync(binary, [], {
    input: JSON.stringify(request) + '\n', encoding: 'utf8',
    timeout: 5000, maxBuffer: 128 * 1024,
  });
  if (result.error?.code === 'ENOENT') throw new Error('Lean policy executable is missing. Run `lake build`.');
  if (result.error || result.status !== 0) throw new Error('Lean policy unavailable or failed.');
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error('Invalid Lean response.');
  }
}

export function runPolicy(request) {
  const decision = decide(request);
  if (decision?.status === 'rejected' && typeof decision.reason === 'string') return decision;
  if (request.operation === 'verify' && decision?.status === 'verified') return decision;
  if (request.operation === 'redeem') {
    if (decision?.status === 'awarded') return decision;
    if (decision?.status === 'retry' && typeof decision.outcome === 'string') return decision;
  }
  throw new Error('Invalid receipt decision.');
}

export function admitFrame(cursor, frame) {
  const next = decide({ cursor, frame });
  if (next === null) return null;
  if (!Number.isSafeInteger(next.position) || next.position !== frame.position ||
      next.digest !== frame.digest) throw new Error('Invalid proposed checkpoint.');
  return next;
}

export function canRecordProgress(cursor, next, ledger) {
  return decide({ cursor, next, ledger }) === true;
}

function checkpointTag(cursor) {
  const { position, digest } = cursor ?? {};
  if (!Number.isSafeInteger(position) || position < 0 ||
      typeof digest !== 'string' || !digest.length || !digest.isWellFormed()) {
    throw new Error('Invalid monitoring checkpoint.');
  }
  return { position, digest };
}

export function classifyProgress(source, reader, ledger) {
  const status = decide({ progress: {
    source: checkpointTag(source),
    reader: checkpointTag(reader),
    ledger: checkpointTag(ledger),
  } });
  if (!['caught_up', 'behind', 'retry_required', 'diverged'].includes(status)) {
    throw new Error('Invalid Lean progress classification.');
  }
  return status;
}

export function retentionCutoff(source, reader, ledger, keep) {
  const cutoff = decide({ retention: { source, reader, ledger, keep } });
  if (!Number.isSafeInteger(cutoff) || cutoff < 0 || cutoff > Math.max(0, source.position - keep)) {
    throw new Error('Invalid retention cutoff.');
  }
  return cutoff;
}

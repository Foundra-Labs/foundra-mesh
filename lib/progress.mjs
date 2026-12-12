import { randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { opaqueId, routingKey } from './frame.mjs';
import { classifyProgress } from './policy.mjs';
import { requireFields } from './receipt.mjs';
import { snapshot } from './state.mjs';

const clock = () => Math.floor(Date.now() / 1000);
const tagPattern = /^[a-f0-9]{64}$/;
const isTag = value => typeof value === 'string' && tagPattern.test(value);
const isNat = value => Number.isSafeInteger(value) && value >= 0;

function authenticate(received, expected) {
  if (!isTag(received) || !timingSafeEqual(Buffer.from(received, 'hex'), Buffer.from(expected, 'hex'))) {
    throw new Error('Progress authentication failed.');
  }
}

function sourceHead(dir) {
  return snapshot(join(dir, 'stream.sqlite'), (db, cursor) => {
    const { head } = db.prepare('SELECT coalesce(max(position), 0) AS head FROM outbox').get();
    if (head !== cursor.position) throw new Error('Inconsistent outbox.');
    return cursor;
  });
}

function requestTag(key, { nonce, issuedAt }) {
  return opaqueId(key, 'progress/request/v1', JSON.stringify([nonce, issuedAt]));
}

export function challenge(source, now = clock()) {
  sourceHead(source);
  const request = { version: 1, nonce: randomBytes(32).toString('hex'), issuedAt: now };
  return { ...request, auth: requestTag(routingKey(source), request) };
}

function validateRequest(key, request, now, skew) {
  requireFields(request, ['version', 'nonce', 'issuedAt', 'auth'], 'Challenge');
  if (request.version !== 1 || !isTag(request.nonce) || !isNat(request.issuedAt) ||
      !isNat(now) || request.issuedAt - now > skew || now - request.issuedAt > 300) {
    throw new Error('Invalid or stale progress challenge.');
  }
  authenticate(request.auth, requestTag(key, request));
}

function tagCursor(key, nonce, { position, digest }) {
  return { position, digest: opaqueId(key, 'progress/cursor/v1', JSON.stringify([nonce, position, digest])) };
}

// Bind both tagged positions to the authenticated challenge in a fixed order.
// Positions are operational metadata. Exchange reports over a private channel.
function responseTag(key, request, reader, ledger) {
  return opaqueId(key, 'progress/response/v1', JSON.stringify([
    request.auth, reader.position, reader.digest, ledger.position, ledger.digest,
  ]));
}

export function answer(readerDir, request, now = clock()) {
  const key = routingKey(readerDir);
  validateRequest(key, request, now, 30);
  // Match the writer's lock order. The cursor may trail a committed ledger by one.
  return snapshot(join(readerDir, 'stream.sqlite'), (_, cursor) =>
    snapshot(join(readerDir, 'awards.sqlite'), (db, saved) => {
      db.prepare('SELECT fingerprint FROM awards LIMIT 0').all();
      const reader = tagCursor(key, request.nonce, cursor);
      const ledger = tagCursor(key, request.nonce, saved);
      return { version: 1, reader, ledger, auth: responseTag(key, request, reader, ledger) };
    }));
}

export function compare(sourceDir, request, response, now = clock()) {
  const key = routingKey(sourceDir);
  validateRequest(key, request, now, 0);
  requireFields(response, ['version', 'reader', 'ledger', 'auth'], 'Response');
  if (response.version !== 1) throw new Error('Invalid response version.');
  const { reader, ledger } = response;
  for (const cursor of [reader, ledger]) {
    requireFields(cursor, ['position', 'digest'], 'Checkpoint');
    if (!isNat(cursor.position) || !isTag(cursor.digest)) throw new Error('Invalid checkpoint.');
  }
  authenticate(response.auth, responseTag(key, request, reader, ledger));
  const source = tagCursor(key, request.nonce, sourceHead(sourceDir));
  return {
    status: classifyProgress(source, reader, ledger),
    queuedThrough: source.position, readThrough: reader.position, ledgerThrough: ledger.position,
    sampleWindowSeconds: now - request.issuedAt,
  };
}

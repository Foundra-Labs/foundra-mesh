import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { FRAME_BYTES } from '../lib/frame.mjs';
import { admitFrame, canRecordProgress } from '../lib/policy.mjs';
import { append, checkpoint, initialize, mirror, receive } from '../lib/stream.mjs';
import { createTestIssuer, event } from '../support/synthetic-issuer.mjs';

const now = event.issuedAt;
const repo = new URL('../', import.meta.url);
const fixed = { now: () => now };

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'poe-stream-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'private');
  const { trustPath, sign } = await createTestIssuer(dir);
  await initialize(root, trustPath);
  const source = join(root, 'source');
  const reader = join(root, 'reader');
  const a = join(dir, 'a');
  const b = join(dir, 'b');
  function publish() {
    mirror(source, 'a', a);
    mirror(source, 'b', b);
  }
  function awards() {
    const db = new DatabaseSync(join(reader, 'awards.sqlite'), { readOnly: true });
    try {
      return db.prepare('SELECT * FROM awards').all();
    } finally {
      db.close();
    }
  }
  return { source, reader, a, b, publish, awards, body: await sign(), sign };
}

test('executable admission requires both signatures, successor and predecessor digest', () => {
  const cursor = { position: 7, digest: 'head' };
  const valid = { position: 8, previous: 'head', digest: 'next', ed25519: true, mlDsa: true };
  assert.deepEqual(admitFrame(cursor, valid), { position: 8, digest: 'next' });
  for (const change of [{ ed25519: false }, { mlDsa: false }, { position: 7 },
    { position: 9 }, { previous: 'divergent' }]) {
    assert.equal(admitFrame(cursor, { ...valid, ...change }), null);
  }
});

test('ledger progress requires the reader checkpoint or its exact committed successor', () => {
  const cursor = { position: 7, digest: 'head' };
  const next = { position: 8, digest: 'next' };
  assert.equal(canRecordProgress(cursor, next, cursor), true);
  assert.equal(canRecordProgress(cursor, next, next), true);
  for (const ledger of [
    { ...cursor, digest: 'divergent' },
    { ...next, digest: 'divergent' },
    { ...cursor, position: 6 },
    { ...next, position: 9 },
  ]) {
    assert.equal(canRecordProgress(cursor, next, ledger), false);
  }
  assert.equal(canRecordProgress(cursor, cursor, cursor), false);
  assert.equal(canRecordProgress(cursor, { ...next, position: 9 }, cursor), false);
});

test('invalid input and classic recipients fail before enqueue, retries reuse encrypted bytes', async t => {
  const { source, reader, a, publish, body } = await setup(t);
  const receipt = JSON.parse(body);
  const original = checkpoint(reader);
  const invalid = JSON.stringify({ ...receipt, payload: { ...receipt.payload, subject: 'changed' } });
  await assert.rejects(append(source, Buffer.from(invalid), now));
  const path = join(source, 'recipient.txt');
  const recipient = readFileSync(path);
  writeFileSync(path, 'age1classic');
  await assert.rejects(append(source, body, now), /hybrid/);
  assert.deepEqual(checkpoint(source), original);
  writeFileSync(path, recipient);
  assert.deepEqual(await append(source, body, now), { position: 1, status: 'queued' });
  assert.throws(() => mirror(source, 'a', reader), /dedicated mirror/);
  publish();
  const object = join(a, readdirSync(a)[0]);
  const first = readFileSync(object);
  const duplicate = Buffer.from(JSON.stringify(receipt, null, 2));
  assert.deepEqual(await append(source, duplicate, now + 5000), { position: 1, status: 'already_queued' });
  publish();
  assert.equal(readdirSync(a).length, 1);
  assert.deepEqual(readFileSync(object), first);
  assert.equal(first.length, FRAME_BYTES);
  for (const bytes of [first, readFileSync(join(source, 'stream.sqlite'))]) {
    assert.ok(!bytes.includes(receipt.payload.subject));
    assert.ok(!bytes.includes(receipt.payload.eventId));
  }
});

test('tampered copies hold the cursor, then an intact alternate recovers', async t => {
  const { source, reader, a, b, publish, awards, body } = await setup(t);
  await append(source, body, now);
  publish();
  const original = checkpoint(reader);
  const file = join(a, readdirSync(a)[0]);
  const bytes = readFileSync(file);
  for (const index of [0, 64, bytes.length - 1]) {
    const altered = Buffer.from(bytes);
    altered[index] ^= 1;
    writeFileSync(file, altered);
    await assert.rejects(receive(reader, a, '-', fixed), /Cursor held/);
    assert.deepEqual(checkpoint(reader), original);
  }
  assert.throws(publish, /conflict/);
  assert.equal(awards().length, 0);
  assert.deepEqual(await receive(reader, a, b, fixed), { position: 1, route: 'b', status: 'awarded' });
  assert.deepEqual(checkpoint(reader), checkpoint(source));
  assert.equal(awards().length, 1);
});

test('a gap, stale copy or swapped route cannot stand in for the next heartbeat', async t => {
  const { source, reader, a, b, publish, awards, body } = await setup(t);
  await append(source, body, now);
  publish();
  const first = readdirSync(a)[0];
  await append(source, null, now);
  publish();
  const second = readdirSync(a).find(name => name !== first);
  const good = readFileSync(join(a, first));
  const heartbeat = readFileSync(join(a, second));
  assert.equal(heartbeat.length, good.length);
  writeFileSync(join(a, first), heartbeat);
  await assert.rejects(receive(reader, a, '-', fixed), /Cursor held/);
  assert.equal((await receive(reader, a, b, fixed)).route, 'b');
  writeFileSync(join(a, second), good);
  await assert.rejects(receive(reader, a, a, fixed), /Cursor held/);
  assert.equal((await receive(reader, a, b, fixed)).status, 'heartbeat');
  assert.deepEqual(checkpoint(reader), checkpoint(source));
  assert.equal(awards().length, 1);
});

test('SIGKILL after award commit retries on B after expiry with one unchanged ledger row', async t => {
  const { source, reader, a, b, publish, awards, body } = await setup(t);
  await append(source, body, now);
  publish();
  const start = checkpoint(reader);
  const killed = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { receive } from './lib/stream.mjs';
    await receive(process.argv[1], process.argv[2], '-', {
      now: () => ${now},
      afterRedemption: () => process.kill(process.pid, 'SIGKILL'),
    });
  `, reader, a], { cwd: repo, timeout: 10000 });
  assert.equal(killed.signal, 'SIGKILL');
  const saved = awards();
  assert.equal(saved.length, 1);
  assert.deepEqual(checkpoint(reader), start);
  const resumed = await receive(reader, '-', b, { now: () => event.expiresAt + 1 });
  assert.deepEqual(resumed, { position: 1, route: 'b', status: 'retry' });
  assert.deepEqual(awards(), saved);
  assert.deepEqual(checkpoint(reader), checkpoint(source));
});

test('early clocks hold the cursor, fresh expiry and conflicts consume slots without new awards', async t => {
  const { source, reader, a, b, publish, awards, body, sign } = await setup(t);
  await append(source, body, now);
  await append(source, await sign({ eventId: 'another-event' }), now);
  await append(source, await sign({ eventId: 'late', subject: 'late-subject' }), now);
  publish();
  const start = checkpoint(reader);
  await assert.rejects(receive(reader, a, b, { now: () => now - 1 }));
  assert.deepEqual(checkpoint(reader), start);
  assert.equal((await receive(reader, a, b, fixed)).status, 'awarded');
  assert.equal((await receive(reader, a, b, fixed)).status, 'subject_already_awarded');
  assert.equal((await receive(reader, a, b, { now: () => now + 4000 })).status, 'expired');
  assert.deepEqual(checkpoint(reader), checkpoint(source));
  assert.equal(awards().length, 1);
});

test('event conflicts take precedence when two different ledger rows match', async t => {
  const { source, reader, a, b, publish, awards, body, sign } = await setup(t);
  await append(source, body, now);
  await append(source, await sign({ eventId: 'second', subject: 'other' }), now);
  await append(source, await sign({ subject: 'other' }), now);
  publish();
  assert.equal((await receive(reader, a, b, fixed)).status, 'awarded');
  assert.equal((await receive(reader, a, b, fixed)).status, 'awarded');
  const previous = awards();
  assert.equal(previous.length, 2);
  assert.equal((await receive(reader, a, b, fixed)).status, 'event_already_awarded');
  assert.deepEqual(awards(), previous);
  assert.deepEqual(checkpoint(reader), checkpoint(source));
});

test('an empty or stale replacement award ledger halts progress, including heartbeats', async t => {
  const { source, reader, a, b, publish, body } = await setup(t);
  const path = join(reader, 'awards.sqlite');
  const stale = readFileSync(path);
  await append(source, body, now);
  await append(source, null, now);
  publish();
  await receive(reader, a, b, fixed);
  const saved = checkpoint(reader);
  for (const replacement of [stale, Buffer.alloc(0)]) {
    writeFileSync(path, replacement);
    await assert.rejects(receive(reader, a, b, fixed));
    assert.deepEqual(checkpoint(reader), saved);
  }
});

test('a silent primary times out and the secondary serves the same slot', async t => {
  const { source, reader, b, publish, body } = await setup(t);
  await append(source, body, now);
  publish();
  let requests = 0;
  const server = createServer(() => { requests++; });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const result = await receive(reader, url, b, fixed);
  assert.equal(requests, 1);
  assert.equal(result.route, 'b');
  assert.deepEqual(checkpoint(reader), checkpoint(source));
});

test('a delayed concurrent copy cannot overwrite a later cursor', async t => {
  const { source, reader, a, b, publish, awards, body } = await setup(t);
  await append(source, body, now);
  publish();
  const bytes = readFileSync(join(a, readdirSync(a)[0]));
  await append(source, null, now);
  publish();
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const request = once(server, 'request');
  const url = `http://127.0.0.1:${server.address().port}`;
  const delayed = receive(reader, url, '-', fixed);
  const [, response] = await request;
  await receive(reader, '-', b, fixed);
  await receive(reader, '-', b, fixed);
  response.end(bytes);
  await assert.rejects(delayed, /advanced concurrently/);
  assert.deepEqual(checkpoint(reader), checkpoint(source));
  assert.equal(awards().length, 1);
});

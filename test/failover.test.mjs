import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { append, checkpoint, initialize, mirror } from '../lib/stream.mjs';
import { followContinuously } from '../lib/workers.mjs';
import { createTestIssuer } from '../support/synthetic-issuer.mjs';

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'mesh-worker-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { trustPath } = await createTestIssuer(root);
  const state = join(root, 'roles');
  await initialize(state, trustPath);
  return {
    source: join(state, 'source'), reader: join(state, 'reader'),
    a: join(root, 'a'), b: join(root, 'b'),
  };
}

test('follower drains B after A fails, then tries A immediately when B runs out', async t => {
  const { source, reader, a, b } = await setup(t);
  for (let i = 0; i < 3; i++) await append(source, null);
  mirror(source, 'a', a);
  mirror(source, 'b', b, { limit: 2 });
  let calls = 0;
  const primary = createServer((request, response) => {
    if (++calls === 1) return response.writeHead(503).end();
    const name = request.url.slice(1);
    assert.match(name, /^[0-9a-f]{64}$/);
    response.end(readFileSync(join(a, name)));
  });
  primary.listen(0, '127.0.0.1');
  await once(primary, 'listening');
  t.after(() => primary.close());
  const url = 'http://127.0.0.1:' + primary.address().port;
  const stop = new AbortController();
  const events = [];
  await followContinuously(reader, () => [url, b], {
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10000)]),
    report(event) {
      events.push(event);
      if (event.position === 3) stop.abort();
    },
  });
  assert.deepEqual(events, [
    { status: 'route_degraded', route: 'a', reason: 'unavailable' },
    { position: 1, route: 'b', status: 'heartbeat' },
    { position: 2, route: 'b', status: 'heartbeat' },
    { status: 'route_responsive', route: 'a' },
    { position: 3, route: 'a', status: 'heartbeat' },
  ]);
  assert.equal(calls, 2);
  assert.deepEqual(checkpoint(source), checkpoint(reader));
});

test('CLI refuses a completely disabled follower or invalid transport configuration', () => {
  for (const routes of [['-', '-'], ['http://relay.example', '-'], ['-', 'https://b.example/?q=private']]) {
    const result = spawnSync(process.execPath, ['stream.mjs', 'follow', 'unused', ...routes], {
      cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 3000,
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /private|example/);
  }
});

test('a missing tail or damaged frame blocks publication even when no export exists yet', async t => {
  const { source, a, b } = await setup(t);
  await append(source, null);
  const db = new DatabaseSync(join(source, 'stream.sqlite'));
  try {
    db.exec("UPDATE outbox SET a = X''");
    assert.throws(() => mirror(source, 'a', a), /Invalid outbox/);
    assert.equal(mirror(source, 'b', b).count, 1);
    db.exec('DELETE FROM outbox');
    assert.throws(() => mirror(source, 'b', b), /Outbox gap/);
    assert.throws(() => mirror(source, 'a', a, { after: 2, limit: 16 }), /backwards/);
  } finally {
    db.close();
  }
});

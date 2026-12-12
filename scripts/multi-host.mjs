import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createIssuer, signEvent } from '../issuer.mjs';
import { checkRoutes } from '../lib/mirror.mjs';
import { readTrust } from '../lib/receipt.mjs';
import { readCursor, snapshot } from '../lib/state.mjs';
import { append, initialize, mirror, NoFrame, receive } from '../lib/stream.mjs';

process.umask(0o077);
const context = {
  issuerId: 'mesh-drill', keyId: 'drill-v1', audience: 'synthetic-only',
  campaign: 'https-failover', policyDigest: hash('sha256', 'Mesh synthetic HTTPS drill v1'),
};
const phases = {
  baseline:    { after: 0, through: 2 },
  'a-down':    { after: 2, through: 3 },
  'b-down':    { after: 3, through: 4 },
  'both-down': { after: 4, through: 12 },
  recover:     { after: 4, through: 12 },
  restored:    { after: 12, through: 13 },
};
const stages = Object.keys(phases);
let check = 'creating fresh roles';

async function init(root) {
  mkdirSync(root, { mode: 0o700 });
  await createIssuer(join(root, 'issuer'), context);
  await initialize(join(root, 'stream'), join(root, 'issuer/trust.json'));
  writeFileSync(join(root, 'stream/reader/drill.json'), JSON.stringify({ next: 'baseline' }), { flag: 'wx' });
  return { status: 'initialized' };
}

async function requireDrill(dir) {
  check = 'checking the synthetic trust configuration';
  const trust = await readTrust(join(dir, 'trust.json'));
  const { keys, ...fields } = trust;
  assert.equal(keys.length, 1);
  assert.equal(keys[0].issuerId, context.issuerId);
  assert.deepEqual({ ...fields, keyId: keys[0].keyId }, context);
  return trust;
}

// Logical bytes in the SQLite files and any remaining sidecars at sampling time.
function databaseBytes(dir, names) {
  let total = 0;
  for (const name of names) {
    for (const suffix of ['', '-wal', '-shm']) {
      total += statSync(join(dir, name + '.sqlite' + suffix), { throwIfNoEntry: false })?.size ?? 0;
    }
  }
  return total;
}

async function queue(root, stage) {
  const { after, through } = phases[stage];
  const issuer = join(root, 'issuer');
  const source = join(root, 'stream/source');
  assert.deepEqual(await requireDrill(source), await readTrust(join(issuer, 'trust.json')));
  check = 'checking the source position';
  assert.equal(readCursor(source).position, after);
  check = 'queuing synthetic frames and checking retries';
  const start = performance.now();
  let deduplicated = 0;
  for (let position = after + 1; position <= through; position++) {
    let bytes = null;
    if (stage !== 'restored') {
      const issuedAt = Math.floor(Date.now() / 1000);
      const event = {
        eventId: 'trial-' + position, subject: 'member-' + position,
        evidenceDigest: hash('sha256', 'synthetic-' + position), issuedAt, expiresAt: issuedAt + 3600,
      };
      const signed = await signEvent(issuer, Buffer.from(JSON.stringify(event)));
      bytes = Buffer.from(JSON.stringify(signed));
    }
    assert.deepEqual(await append(source, bytes), { position, status: 'queued' });
    if (bytes) {
      assert.deepEqual(await append(source, bytes), { position, status: 'already_queued' });
      deduplicated++;
    }
  }
  check = 'exporting both routes';
  for (const route of ['a', 'b']) {
    assert.equal(mirror(source, route, join(root, 'exports', route)).count, through);
  }
  return {
    stage, queuedThrough: through, deduplicated, elapsedMs: Math.round(performance.now() - start),
    sourceBytes: databaseBytes(source, ['stream']),
  };
}

function checkReader(dir, position, awards) {
  const cursor = readCursor(dir);
  assert.equal(cursor.position, position);
  snapshot(join(dir, 'awards.sqlite'), (db, ledger) => {
    assert.deepEqual(ledger, cursor);
    const rows = db.prepare('SELECT eventId, subject FROM awards').all();
    assert.equal(rows.length, awards);
    const subjects = new Map(rows.map(row => [row.eventId, row.subject]));
    for (let i = 1; i <= awards; i++) assert.equal(subjects.get('trial-' + i), 'member-' + i);
  });
  return cursor;
}

async function read(dir, stage, a, b) {
  await requireDrill(dir);
  check = 'checking the HTTPS origins and stage order';
  checkRoutes(a, b);
  assert.notEqual(process.env.NODE_TLS_REJECT_UNAUTHORIZED, '0');
  const origins = [a, b].map(base => {
    const url = new URL(base);
    assert.equal(url.protocol, 'https:');
    assert.equal(url.pathname, '/');
    return url.origin;
  });
  assert.notEqual(origins[0], origins[1]);
  const routes = hash('sha256', JSON.stringify(origins));
  const marker = join(dir, 'drill.json');
  const state = JSON.parse(readFileSync(marker, 'utf8'));
  assert.equal(state.next, stage);
  if (stage !== 'baseline') assert.equal(state.routes, routes);
  check = 'checking the starting ledger and reader position';
  const { after, through } = phases[stage];
  const before = checkReader(dir, after, after);
  let position = after;
  let awards = after;
  const deliveries = { a: 0, b: 0 };

  // Expect the listed routes in order, checking each before receive commits.
  // A 404, bad frame or disabled route cannot stand in for an unavailable relay.
  async function poll(outcomes, status) {
    const expected = Object.entries(outcomes);
    check = 'checking the expected route responses';
    let index = 0;
    const result = receive(dir, a, b, {
      preferSecondary: expected[0][0] === 'b',
      onRoute(route, outcome) {
        assert.deepEqual([route, outcome], expected[index++]);
      },
    });
    if (status) {
      const [route] = expected.at(-1);
      const delivery = await result;
      check = 'checking the delivery position and decision';
      assert.deepEqual(delivery, { position: position + 1, route, status });
      position++;
      deliveries[route]++;
      if (status === 'awarded') awards++;
    } else {
      await assert.rejects(result, NoFrame);
    }
    assert.equal(index, expected.length);
  }

  const start = performance.now();
  if (stage === 'baseline') {
    await poll({ a: 'verified' }, 'awarded');
    await poll({ b: 'verified' }, 'awarded');
  } else if (stage === 'a-down' || stage === 'recover') {
    while (position < through) await poll({ a: 'unavailable', b: 'verified' }, 'awarded');
  } else if (stage === 'b-down') {
    await poll({ b: 'unavailable', a: 'verified' }, 'awarded');
  } else if (stage === 'both-down') {
    await poll({ a: 'unavailable', b: 'unavailable' });
    assert.deepEqual(readCursor(dir), before);
  } else {
    await poll({ a: 'verified' }, 'heartbeat');
    await poll({ a: 'missing', b: 'missing' });
  }
  const elapsedMs = Math.round(performance.now() - start);
  check = 'reconciling the reader, ledger and expected awards';
  assert.equal(position, stage === 'both-down' ? after : through);
  checkReader(dir, position, awards);
  const next = stages[stages.indexOf(stage) + 1] ?? 'complete';
  writeFileSync(marker, JSON.stringify({ next, routes }));
  return {
    stage, readThrough: position, ledgerThrough: position, awards, viaA: deliveries.a, viaB: deliveries.b,
    elapsedMs, readerBytes: databaseBytes(dir, ['stream', 'awards']),
  };
}

const [action, dir, stage, ...urls] = process.argv.slice(2);
const valid = (action === 'init' && stage === undefined) ||
  (action === 'queue' && stages.includes(stage) && stage !== 'recover' && !urls.length) ||
  (action === 'read' && stages.includes(stage) && urls.length === 2);
if (!dir || !valid) {
  console.error(`Usage:
  node scripts/multi-host.mjs init NEW_ROOT
  node scripts/multi-host.mjs queue ROOT STAGE
  node scripts/multi-host.mjs read READER STAGE HTTPS_A HTTPS_B
Stages in order: ${stages.join(', ')}. Skip queue for recover.`);
  process.exitCode = 2;
} else {
  try {
    const run = { init, queue, read }[action];
    console.log(JSON.stringify(await run(dir, stage, ...urls)));
  } catch {
    // Assertion diagnostics can include private paths, trust data or identifiers.
    console.error('Drill failed while ' + check + '.');
    process.exitCode = 1;
  }
}

import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configure, policyStatus } from '../lib/lifecycle.mjs';
import { paths } from '../lib/pilot.mjs';
import { append, initialize, mirror, NoFrame, receive, streamStatus } from '../lib/stream.mjs';
import { createTestIssuer, event } from '../support/synthetic-issuer.mjs';

// Stop updating the real directories during an outage. The reader keeps
// polling the stale copies, including A while B catches up.
const stages = ['ab', 'b', 'b', '', '', 'b', 'ab', 'ab'];
const round = value => Number(value.toFixed(2));

async function interruptFirstDelivery({ source, reader, a }, queued, now) {
  const stop = new Error('Simulated interruption');
  await assert.rejects(receive(reader, a, '-', {
    now, afterRedemption() { throw stop; },
  }), error => error === stop);
  assert.deepEqual(streamStatus(source, reader), {
    queuedThrough: queued, readThrough: 0, ledgerThrough: 1, awards: 1, checkpointsMatch: false,
  });
}

async function exercise(root, count) {
  const dirs = paths(root);
  const { source, reader, a, b } = dirs;
  const { trustPath, sign } = await createTestIssuer(root);
  await initialize(join(root, 'stream'), trustPath);
  const rotateEvery = Math.floor(count / 4);
  configure(source, { rotateEvery });

  const started = [];
  const latency = [];
  const published = { a: 0, b: 0 };
  const deliveries = { a: 0, b: 0 };
  let rotations = 0;
  let maxHeldBacklog = 0;
  let read = 0;
  let queued = 0;
  let timestamp = event.issuedAt;
  const now = () => timestamp;
  const start = performance.now();
  for (const [index, available] of stages.entries()) {
    const through = Math.floor((index + 1) * count / stages.length);
    while (queued < through) {
      const position = queued + 1;
      started.push(performance.now());
      const bytes = await sign({
        eventId: `trial-${position}`,
        subject: hash('sha256', `synthetic-subject-${position}`),
        evidenceDigest: hash('sha256', `synthetic-evidence-${position}`),
        expiresAt: position === 1 ? event.expiresAt : event.expiresAt + 3600,
      });
      assert.deepEqual(await append(source, bytes, now(), reader), { position, status: 'queued' });
      assert.deepEqual(await append(source, bytes, now(), reader), { position, status: 'already_queued' });
      if (queued > 0 && queued % rotateEvery === 0) {
        const policy = policyStatus(source);
        assert.equal(policy.keyActiveFrom, position);
        assert.equal(policy.rotationPending, false);
        rotations++;
      }
      queued = position;
    }
    for (const route of available) {
      const result = mirror(source, route, dirs[route], { after: published[route], limit: count });
      assert.equal(result.through, queued);
      published[route] = result.through;
    }

    if (!available) {
      await assert.rejects(receive(reader, a, b, { now }), NoFrame);
      maxHeldBacklog = Math.max(maxHeldBacklog, queued - read);
    } else {
      while (read < queued) {
        const position = read + 1;
        // Interrupt the first delivery after its durable award on A and
        // replay it on B after only that receipt has expired.
        let result;
        if (position === 1) {
          await interruptFirstDelivery(dirs, queued, now);
          timestamp = event.expiresAt + 1;
          result = await receive(reader, '-', b, { now });
          assert.deepEqual(result, { position, route: 'b', status: 'retry' });
        } else {
          result = await receive(reader, a, b, { now });
          assert.deepEqual(result, { position, route: available[0], status: 'awarded' });
        }
        deliveries[result.route]++;
        latency.push(performance.now() - started[read]);
        read = position;
      }
    }
    assert.deepEqual(streamStatus(source, reader), {
      queuedThrough: queued, readThrough: read, ledgerThrough: read, awards: read,
      checkpointsMatch: read === queued,
    });
  }
  const elapsed = performance.now() - start;
  assert.equal(read, count);
  assert.equal(rotations, Math.floor((count - 1) / rotateEvery));
  assert.deepEqual(published, { a: count, b: count });
  await assert.rejects(receive(reader, a, b, { now }), NoFrame);
  latency.sort((x, y) => x - y);
  const percentile = fraction => round(latency[Math.ceil(count * fraction) - 1]);
  return {
    environment: {
      node: process.version, sqlite: process.versions.sqlite,
      platform: process.platform, arch: process.arch,
      transport: 'two local directories', execution: 'sequential batches',
    },
    ...streamStatus(source, reader),
    deliveries, deduplicatedSubmissions: count, recoveredRetries: 1, rotations, maxHeldBacklog,
    elapsedMs: round(elapsed), awardsPerSecond: round(count * 1000 / elapsed),
    deliveryMs: { p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) },
  };
}

async function run(count) {
  const root = mkdtempSync(join(tmpdir(), 'foundra-mesh-soak-'));
  try {
    return await exercise(root, count);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const value = process.argv[2] ?? '100';
const count = Number(value);
if (process.argv.length > 3 || !/^[1-9]\d{0,3}$/.test(value) || count < 8 || count > 1000) {
  console.error('Usage: node scripts/soak.mjs [event count from 8 to 1000]');
  process.exitCode = 2;
} else {
  try {
    console.log(JSON.stringify(await run(count), null, 2));
  } catch {
    // Never echo command errors or assertion values containing private state.
    console.error('Local soak failed. Check the build, prerequisites and available temporary space.');
    process.exitCode = 1;
  }
}

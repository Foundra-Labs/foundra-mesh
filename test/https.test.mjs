import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { connect } from 'node:tls';
import { answer, challenge, compare } from '../lib/progress.mjs';
import { append, checkpoint, initialize, mirror, streamStatus } from '../lib/stream.mjs';
import { createTestIssuer, event } from '../support/synthetic-issuer.mjs';

const repo = new URL('../', import.meta.url);
const host = '127.0.0.1';

function prepareTls(root) {
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=' + host, '-addext', 'subjectAltName=IP:' + host,
    '-keyout', 'key.pem', '-out', 'cert.pem',
  ], { cwd: root, timeout: 10_000, stdio: 'pipe' });
  const template = readFileSync(new URL('deploy/Caddyfile', repo), 'utf8');
  const site = '{$RELAY_HOST} {';
  assert.ok(template.includes(site));
  // Supply an explicit test certificate so Caddy never requests one from an authority.
  writeFileSync(join(root, 'Caddyfile'), template.replace(site, site + '\n\ttls cert.pem key.pem'));
}

async function startRelay(root, route, stops, port) {
  if (port === undefined) {
    const probe = createServer().listen(0, host);
    await once(probe, 'listening');
    port = probe.address().port;
    probe.close();
    await once(probe, 'close');
  }
  const url = `https://${host}:${port}`;
  const child = spawn('caddy', ['run', '--config', 'Caddyfile', '--adapter', 'caddyfile'], {
    cwd: root, stdio: 'ignore',
    env: {
      ...process.env, RELAY_HOST: url, RELAY_BIND: host, RELAY_ROOT: route,
      XDG_DATA_HOME: join(root, 'data-' + port), XDG_CONFIG_HOME: join(root, 'config-' + port),
    },
  });
  await once(child, 'spawn');
  const closed = once(child, 'close');
  function kill() {
    if (!child.killed && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  process.once('exit', kill);
  child.once('exit', () => process.off('exit', kill));
  async function stop() {
    kill();
    await closed;
  }
  stops.push(stop);
  const ca = readFileSync(join(root, 'cert.pem'));
  for (let attempt = 0; attempt < 80 && child.exitCode === null; attempt++) {
    const socket = connect({ host, port, ca, rejectUnauthorized: true, signal: AbortSignal.timeout(1000) });
    try {
      await once(socket, 'secureConnect');
      return { url, port, stop };
    } catch (error) {
      if (error.code !== 'ECONNREFUSED') throw error;
    } finally {
      socket.destroy();
    }
    await delay(50);
  }
  throw new Error('Loopback HTTPS relay failed to start.');
}

function setupHttps(t) {
  const root = mkdtempSync(join(tmpdir(), 'mesh-tls-'));
  const stops = [];
  t.after(async () => {
    await Promise.all(stops.map(stop => stop()));
    rmSync(root, { recursive: true, force: true });
  });
  prepareTls(root);
  const env = { ...process.env };
  delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  delete env.NODE_EXTRA_CA_CERTS;
  const cli = { cwd: repo, timeout: 15_000, env: { ...env, NODE_EXTRA_CA_CERTS: join(root, 'cert.pem') } };
  return { root, stops, env, cli };
}

test('HTTPS rejects an untrusted relay, then delivers via A and fails over to B', async t => {
  const { root, stops, env, cli } = setupHttps(t);
  const { trustPath } = await createTestIssuer(root);
  const state = join(root, 'stream');
  await initialize(state, trustPath);
  const source = join(state, 'source');
  const reader = join(state, 'reader');
  async function queue(position) {
    const issuedAt = Math.floor(Date.now() / 1000);
    const input = JSON.stringify({
      ...event, eventId: 'trial-' + position, subject: 'member-' + position,
      issuedAt, expiresAt: issuedAt + 3600,
    });
    const receipt = execFileSync(process.execPath, ['issuer.mjs', 'sign', join(root, 'issuer')], {
      ...cli, input,
    });
    await append(source, receipt);
    for (const route of ['a', 'b']) mirror(source, route, join(root, route));
  }

  await queue(1);
  const a = await startRelay(root, 'a', stops);
  const b = await startRelay(root, 'b', stops);
  const pull = ['stream.mjs', 'receive', reader, a.url, b.url];
  const genesis = checkpoint(reader);
  const rejected = spawnSync(process.execPath, pull, { ...cli, env, encoding: 'utf8' });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Cursor held/);
  assert.deepEqual(checkpoint(reader), genesis);

  const receive = () => JSON.parse(execFileSync(process.execPath, pull, cli));
  assert.deepEqual(receive(), { position: 1, route: 'a', status: 'awarded' });
  assert.deepEqual(checkpoint(reader), checkpoint(source));
  await a.stop();
  await queue(2);
  assert.deepEqual(receive(), { position: 2, route: 'b', status: 'awarded' });
  assert.deepEqual(streamStatus(source, reader), {
    queuedThrough: 2, readThrough: 2, ledgerThrough: 2, awards: 2, checkpointsMatch: true,
  });
});

test('loopback rehearsal of the multi-host drill holds during a double outage and catches up over B', async t => {
  const { root, stops, cli } = setupHttps(t);
  const drill = join(root, 'drill');
  const reader = join(root, 'reader');
  const source = join(drill, 'stream', 'source');
  const script = 'scripts/multi-host.mjs';
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [script, ...args], cli));
  function reject(...args) {
    const result = spawnSync(process.execPath, [script, ...args], { ...cli, encoding: 'utf8' });
    assert.ok(result.status > 0);
    assert.equal(result.stdout, '');
    assert.ok(!result.stderr.includes(root) && !result.stderr.includes(host));
  }
  function queue(stage, expected, deduplicated) {
    const result = run('queue', drill, stage);
    assert.equal(result.stage, stage);
    assert.equal(result.queuedThrough, expected);
    assert.equal(result.deduplicated, deduplicated);
    assert.ok(result.sourceBytes > 0);
  }
  function read(stage, position, awards, viaA, viaB) {
    const result = run('read', reader, stage, a.url, b.url);
    assert.equal(result.stage, stage);
    assert.equal(result.readThrough, position);
    assert.equal(result.ledgerThrough, position);
    assert.ok(result.readerBytes > 0);
    assert.equal(result.awards, awards);
    assert.equal(result.viaA, viaA);
    assert.equal(result.viaB, viaB);
    const request = challenge(source);
    const progress = compare(source, request, answer(reader, request));
    assert.equal(progress.status, stage === 'both-down' ? 'behind' : 'caught_up');
    assert.equal(progress.queuedThrough, stage === 'both-down' ? 12 : position);
    assert.equal(progress.readThrough, position);
    assert.equal(progress.ledgerThrough, position);
  }

  assert.equal(run('init', drill).status, 'initialized');
  reject('init', drill);
  renameSync(join(drill, 'stream', 'reader'), reader);
  reject('queue', drill, 'b-down');
  queue('baseline', 2, 2);
  const relay = (route, port) => startRelay(root, join('drill', 'exports', route), stops, port);
  let a = await relay('a');
  let b = await relay('b');
  reject('read', reader, 'baseline', a.url, a.url);
  read('baseline', 2, 2, 1, 1);

  await a.stop();
  queue('a-down', 3, 1);
  reject('read', reader, 'a-down', b.url, a.url);
  read('a-down', 3, 3, 0, 1);
  a = await relay('a', a.port);
  await b.stop();
  queue('b-down', 4, 1);
  read('b-down', 4, 4, 1, 0);

  // A still responds with 404 for the next position. An empty tail isn't a double outage.
  reject('read', reader, 'both-down', a.url, b.url);
  await a.stop();
  queue('both-down', 12, 8);
  read('both-down', 4, 4, 0, 0);
  reject('read', reader, 'both-down', a.url, b.url);
  b = await relay('b', b.port);
  read('recover', 12, 12, 0, 8);
  a = await relay('a', a.port);
  queue('restored', 13, 0);
  read('restored', 13, 12, 1, 0);
  assert.deepEqual(streamStatus(source, reader), {
    queuedThrough: 13, readThrough: 13, ledgerThrough: 13, awards: 12, checkpointsMatch: true,
  });
});

test('multi-host queue refuses an unrelated stream before writing anything', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mesh-other-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { trustPath } = await createTestIssuer(root);
  await initialize(join(root, 'stream'), trustPath);
  const source = join(root, 'stream', 'source');
  const before = checkpoint(source);
  const result = spawnSync(process.execPath, ['scripts/multi-host.mjs', 'queue', root, 'baseline'], {
    cwd: repo, encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /synthetic trust configuration/);
  assert.deepEqual(checkpoint(source), before);
});

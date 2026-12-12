import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { connect } from 'node:tls';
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

async function startRelay(root, route, stops) {
  const probe = createServer().listen(0, host);
  await once(probe, 'listening');
  const port = probe.address().port;
  probe.close();
  await once(probe, 'close');
  const url = `https://${host}:${port}`;
  const child = spawn('caddy', ['run', '--config', 'Caddyfile', '--adapter', 'caddyfile'], {
    cwd: root, stdio: 'ignore',
    env: {
      ...process.env, RELAY_HOST: url, RELAY_BIND: host, RELAY_ROOT: route,
      XDG_DATA_HOME: join(root, route + '-data'), XDG_CONFIG_HOME: join(root, route + '-config'),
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
      return { url, stop };
    } catch (error) {
      if (error.code !== 'ECONNREFUSED') throw error;
    } finally {
      socket.destroy();
    }
    await delay(50);
  }
  throw new Error('Loopback HTTPS relay failed to start.');
}

test('HTTPS rejects an untrusted relay, then delivers via A and fails over to B', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mesh-tls-'));
  const stops = [];
  t.after(async () => {
    await Promise.all(stops.map(stop => stop()));
    rmSync(root, { recursive: true, force: true });
  });
  prepareTls(root);
  const { trustPath } = await createTestIssuer(root);
  const state = join(root, 'stream');
  await initialize(state, trustPath);
  const source = join(state, 'source');
  const reader = join(state, 'reader');
  const env = { ...process.env };
  delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  delete env.NODE_EXTRA_CA_CERTS;
  const cli = { cwd: repo, timeout: 15_000, env: { ...env, NODE_EXTRA_CA_CERTS: join(root, 'cert.pem') } };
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

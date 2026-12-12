import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function loopbackAddress(port) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid relay port.');
  const probe = createServer().listen(port, '127.0.0.1');
  await once(probe, 'listening');
  const address = `127.0.0.1:${probe.address().port}`;
  probe.close();
  await once(probe, 'close');
  return address;
}

function config(address) {
  const relay = {
    listen: [address],
    automatic_https: { disable: true },
    routes: [
      {
        match: [{ method: ['GET', 'HEAD'], path_regexp: { pattern: '^/[0-9a-f]{64}$' } }],
        handle: [{ handler: 'file_server', root: '.' }],
      },
      { handle: [{ handler: 'static_response', status_code: 404 }] },
    ],
  };
  return {
    admin: { disabled: true, config: { persist: false } },
    apps: { http: { servers: { relay } } },
  };
}

// Caddy follows symlinks. Only the trusted mirror exporter may write here after startup.
export async function startRelay(directory, port = 0) {
  const root = resolve(directory);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory() || readdirSync(root, { withFileTypes: true })
    .some(entry => !entry.isFile())) {
    throw new Error('The relay requires a dedicated directory of regular files.');
  }
  const address = await loopbackAddress(port);
  const url = `http://${address}`;
  const temporary = mkdtempSync(join(tmpdir(), 'poe-relay-'));
  try {
    const path = resolve(temporary, 'caddy.json');
    writeFileSync(path, JSON.stringify(config(address)), { mode: 0o600 });
    const child = spawn('caddy', ['run', '--config', path], { cwd: root, stdio: 'ignore' });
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
    for (let attempt = 0; attempt < 50 && child.exitCode === null && child.signalCode === null; attempt++) {
      const response = await fetch(url, {
        method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(300),
      }).catch(() => null);
      if (response?.status === 404) return { url, child, stop };
      await delay(50);
    }
    await stop();
    throw new Error('Caddy failed to start the loopback relay.');
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

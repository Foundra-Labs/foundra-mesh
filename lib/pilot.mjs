import { once } from 'node:events';
import { lstatSync, unlinkSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { startRelay } from './relay.mjs';
import { policyStatus, retention } from './lifecycle.mjs';
import { streamStatus } from './stream.mjs';
import { followContinuously, publishContinuously } from './workers.mjs';

export function paths(root) {
  return {
    issuer: join(root, 'issuer'),
    source: join(root, 'stream', 'source'),
    reader: join(root, 'stream', 'reader'),
    a: join(root, 'export-a'),
    b: join(root, 'export-b'),
    socket: join(root, 'pilot.sock'),
    lock: join(root, 'pilot.sqlite'),
  };
}

// Only the owner of the private state directory can reach this socket.
// All receipt input goes through the local issuer and encrypted outbox.
export async function control(dirs, command) {
  const socket = createConnection(dirs.socket);
  socket.setTimeout(5000, () => socket.destroy(new Error('Control request timed out.')));
  try {
    await once(socket, 'connect');
    socket.write(command === 'stop' ? 'Q' : 'S');
    let response = '';
    for await (const chunk of socket) response += chunk;
    return JSON.parse(response);
  } finally {
    socket.destroy();
  }
}

function controlServer(snapshot, shutdown) {
  return createServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(2000, () => socket.destroy());
    socket.once('data', bytes => {
      if (bytes.toString() === 'Q') {
        socket.end(JSON.stringify({ status: 'stopping' }));
        shutdown();
      } else if (bytes.toString() === 'S') {
        try {
          socket.end(JSON.stringify(snapshot()));
        } catch {
          socket.end(JSON.stringify({ status: 'ledger_unavailable' }));
        }
      } else {
        socket.destroy();
      }
    });
  });
}

async function superviseRelay(directory, state, signal) {
  while (!signal.aborted) {
    let relay;
    try {
      relay = await startRelay(directory);
      state.url = relay.url;
      state.pid = relay.child.pid;
      if (!signal.aborted && relay.child.exitCode === null && relay.child.signalCode === null) {
        await once(relay.child, 'exit', { signal });
      }
    } catch {
      // Retry one failed host independently. The reader keeps the other route.
    } finally {
      state.url = '-';
      state.pid = null;
      await relay?.stop();
    }
    if (!signal.aborted) await delay(2500, undefined, { signal }).catch(() => {});
  }
}

export async function runPilot(dirs, report) {
  const controller = new AbortController();
  const { signal } = controller;
  const shutdown = () => controller.abort();
  const routes = {};
  for (const route of ['a', 'b']) {
    routes[route] = { url: '-', pid: null, publishedThrough: 0, blocked: false, readProblem: null };
  }
  let lastDelivery = null;
  let readerBlocked = false;
  let retentionBlocked = false;
  function maintain() {
    try {
      const policy = policyStatus(dirs.source);
      if (policy.retention === 'apply') {
        const result = retention(dirs, { apply: true });
        if (result.removed) report({ status: 'retired', through: result.retiredThrough });
      }
      retentionBlocked = false;
    } catch {
      if (!retentionBlocked) report({ status: 'retention_blocked' });
      retentionBlocked = true;
    }
  }
  function snapshot() {
    return {
      status: 'running', routes, lastDelivery, readerBlocked,
      policy: policyStatus(dirs.source), retentionBlocked,
      ...streamStatus(dirs.source, dirs.reader),
    };
  }

  const server = controlServer(snapshot, shutdown);
  const lock = new DatabaseSync(dirs.lock);
  const jobs = [];
  let maintenance;
  try {
    // The OS releases the exclusive writer lock even after an unclean exit.
    lock.exec('BEGIN IMMEDIATE');
    const stale = lstatSync(dirs.socket, { throwIfNoEntry: false });
    if (stale?.isSocket()) unlinkSync(dirs.socket);
    if (stale && !stale.isSocket()) throw new Error('Control path already in use.');
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    server.listen(dirs.socket);
    await once(server, 'listening');
    report(snapshot());
    maintenance = setInterval(maintain, 5000);

    for (const route of ['a', 'b']) {
      const state = routes[route];
      jobs.push(superviseRelay(dirs[route], state, signal));
      jobs.push(publishContinuously(dirs.source, route, dirs[route], {
        signal,
        report(event) {
          state.blocked = event.status === 'publication_blocked';
          if (event.position !== undefined) state.publishedThrough = event.position;
          report(event);
        },
      }));
    }
    jobs.push(followContinuously(dirs.reader, () => [routes.a.url, routes.b.url], {
      signal,
      report(event) {
        if (event.status === 'route_degraded' || event.status === 'route_responsive') {
          routes[event.route].readProblem = event.reason ?? null;
        } else {
          readerBlocked = event.status === 'reader_blocked';
          if (!readerBlocked) lastDelivery = event;
        }
        report(event);
      },
    }));
    await Promise.all(jobs);
  } finally {
    clearInterval(maintenance);
    shutdown();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await Promise.allSettled(jobs);
    lock.close();
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
  }
  return { status: 'stopped' };
}

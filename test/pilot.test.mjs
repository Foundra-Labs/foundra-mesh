import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { control, paths } from '../lib/pilot.mjs';

const cwd = new URL('../', import.meta.url);

function command(root, action, input) {
  const child = spawnSync(process.execPath, ['pilot.mjs', action, root], {
    cwd, input, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

async function waitFor(check) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(50);
  }
  assert.fail('Timed out waiting for pilot progress');
}

async function launch(t, root) {
  const child = spawn(process.execPath, ['pilot.mjs', 'start', root], { cwd });
  const exited = once(child, 'exit');
  let output = '';
  child.stdout.on('data', bytes => { output += bytes; });
  child.stderr.on('data', bytes => { output += bytes; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exited;
  });
  const dirs = paths(root);
  async function until(condition) {
    return waitFor(async () => {
      assert.equal(child.exitCode, null, output);
      if (!output.includes('"running"')) return false;
      const state = await control(dirs, 'status');
      return condition(state) && state;
    });
  }
  await until(state => state.routes.a.pid && state.routes.b.pid);
  return {
    until,
    async stop() {
      assert.equal(command(root, 'stop').status, 'stopping');
      assert.deepEqual(await exited, [0, null]);
      return output;
    },
  };
}

test('private pilot catches up after an outage and resumes with the same keys and ledger', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'poe-pilot-'));
  const root = join(dir, 'state');
  const dirs = paths(root);
  const service = await launch(t, root);
  const now = Math.floor(Date.now() / 1000);
  const event = {
    eventId: 'only-at-the-issuer', subject: 'only-at-the-reader', evidenceDigest: 'b'.repeat(64),
    issuedAt: now, expiresAt: now + 3600,
  };
  const input = JSON.stringify(event);
  assert.equal(command(root, 'submit', input).status, 'queued');
  const first = await service.until(state => state.checkpointsMatch && state.awards === 1
    && state.routes.b.publishedThrough === 1);
  const duplicate = spawnSync(process.execPath, ['pilot.mjs', 'start', root], { cwd, timeout: 4000 });
  assert.equal(duplicate.status, 1);
  const object = join(dirs.b, (await readdir(dirs.b))[0]);
  const bytes = await readFile(object);
  await unlink(object);
  await waitFor(async () => (await readdir(dirs.b)).length === 1);
  assert.deepEqual(await readFile(object), bytes);

  process.kill(first.routes.a.pid, 'SIGKILL');
  command(root, 'sample');
  const second = await service.until(state => state.checkpointsMatch && state.awards === 2);
  assert.equal(second.lastDelivery.route, 'b');
  await service.until(state => state.routes.a.pid && state.routes.a.pid !== first.routes.a.pid);
  const logs = await service.stop();
  for (const value of [event.eventId, event.subject, event.evidenceDigest]) {
    assert.ok(!bytes.includes(value) && !logs.includes(value));
  }
  assert.equal(command(root, 'status').status, 'stopped');
  assert.equal(command(root, 'submit', input).status, 'already_queued');
  assert.equal(command(root, 'sample').position, 3);
  assert.equal(command(root, 'status').checkpointsMatch, false);

  const restarted = await launch(t, root);
  const final = await restarted.until(state => state.checkpointsMatch && state.awards === 3);
  assert.equal(final.ledgerThrough, 3);
  assert.equal(final.readThrough, 3);
  await restarted.stop();
  await rm(dir, { recursive: true, force: true });
});

test('the supervisor rotates on schedule and enforces an explicitly enabled replay window', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'poe-window-'));
  const root = join(dir, 'state');
  const dirs = paths(root);
  const service = await launch(t, root);
  const settings = spawnSync(process.execPath, [
    'pilot.mjs', 'configure', root, '--rotate-every', '2', '--keep', '1', '--retention', 'apply',
  ], { cwd, encoding: 'utf8' });
  assert.equal(settings.status, 0, settings.stderr);
  assert.equal(JSON.parse(settings.stdout).retention, 'apply');
  for (let i = 1; i <= 3; i++) assert.equal(command(root, 'sample').position, i);
  const final = await service.until(state => state.policy.retiredThrough === 2);
  assert.equal(final.policy.keyActiveFrom, 3);
  assert.equal(final.awards, 3);
  assert.equal(final.checkpointsMatch, true);
  assert.equal(command(root, 'retention').eligible, 0);
  await service.stop();

  const restarted = await launch(t, root);
  await restarted.until(state => state.routes.a.publishedThrough === 3 && state.routes.b.publishedThrough === 3);
  for (const directory of [dirs.a, dirs.b]) assert.equal((await readdir(directory)).length, 1);
  command(root, 'sample');
  await restarted.until(state => state.awards === 4 && state.checkpointsMatch);
  await restarted.stop();
  await rm(dir, { recursive: true, force: true });
});

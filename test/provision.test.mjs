import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, {
  existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createIssuer, signEvent } from '../issuer.mjs';
import { provisionDirectory } from '../lib/provision.mjs';
import { readReceipt, readTrust } from '../lib/receipt.mjs';
import { initialize } from '../lib/stream.mjs';
import { context, createTestIssuer, event } from '../support/synthetic-issuer.mjs';

function setup(t) {
  const parent = mkdtempSync(join(tmpdir(), 'mesh-provision-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  return { parent, target: join(parent, 'state') };
}

const mode = path => lstatSync(path).mode & 0o777;

function intercept(t, name, callback) {
  const method = t.mock.method(fs, name, callback);
  syncBuiltinESMExports();
  t.after(() => {
    method.mock.restore();
    syncBuiltinESMExports();
  });
}

test('provisioning publishes a complete, private tree on the destination filesystem', t => {
  const { parent, target } = setup(t);
  const result = provisionDirectory(target, staging => {
    assert.equal(dirname(staging), parent);
    assert.equal(mode(staging), 0o700);
    mkdirSync(join(staging, 'reader'));
    writeFileSync(join(staging, 'reader', 'record'), 'complete');
    assert.equal(existsSync(target), false);
    return 'done';
  });
  assert.equal(result, 'done');
  assert.deepEqual(readdirSync(parent), ['state']);
  assert.equal(mode(target), 0o700);
  assert.equal(mode(join(target, 'reader')), 0o700);
  const record = join(target, 'reader', 'record');
  assert.equal(mode(record), 0o600);
  assert.equal(readFileSync(record, 'utf8'), 'complete');
});

test('failed setup removes only its private staging tree and permits a clean retry', t => {
  const { parent, target } = setup(t);
  const other = join(parent, '.mesh-stage-other');
  mkdirSync(other);
  assert.throws(() => provisionDirectory(target, staging => {
    mkdirSync(join(staging, 'source'));
    writeFileSync(join(staging, 'source', 'record'), 'incomplete');
    throw new Error('Initialization failed.');
  }), /Initialization failed/);
  assert.throws(() => provisionDirectory(target, () => {}), /empty/);
  assert.throws(() => provisionDirectory(target, () => Promise.resolve()), /synchronous/);
  assert.throws(() => provisionDirectory(target, staging => {
    symlinkSync(other, join(staging, 'link'));
  }), /regular files/);
  assert.deepEqual(readdirSync(parent), ['.mesh-stage-other']);
  provisionDirectory(target, staging => writeFileSync(join(staging, 'record'), 'complete'));
  assert.equal(readFileSync(join(target, 'record'), 'utf8'), 'complete');
});

test('duplicate setup leaves empty directories, dangling links and completed roles alone', async t => {
  const { parent, target } = setup(t);
  const empty = join(parent, 'empty');
  const link = join(parent, 'link');
  mkdirSync(empty);
  symlinkSync(join(parent, 'missing'), link);
  await createIssuer(target, context);
  const before = await readTrust(join(target, 'trust.json'));
  for (const path of [empty, link, target]) {
    assert.throws(() => provisionDirectory(path, () => assert.fail('Unexpected setup')), { code: 'EEXIST' });
    await assert.rejects(createIssuer(path, context), { code: 'EEXIST' });
  }
  assert.deepEqual(readdirSync(empty), []);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.deepEqual(await readTrust(join(target, 'trust.json')), before);
});

test('a missing age-keygen leaves neither stream role behind and setup can resume', async t => {
  const { parent, target } = setup(t);
  const { trustPath } = await createTestIssuer(parent);
  const script = fileURLToPath(new URL('../stream.mjs', import.meta.url));
  const failed = spawnSync(process.execPath, [script, 'init', target, trustPath], {
    env: { ...process.env, PATH: parent }, timeout: 10000,
  });
  assert.equal(failed.status, 1);
  assert.deepEqual(readdirSync(parent), ['issuer']);
  assert.deepEqual(await initialize(target, trustPath), { status: 'initialized' });
  const key = readFileSync(join(target, 'source', 'routing.key'));
  await assert.rejects(initialize(target, trustPath), { code: 'EEXIST' });
  for (const role of ['source', 'reader']) {
    assert.deepEqual(readFileSync(join(target, role, 'routing.key')), key);
  }
});

test('the losing setup preserves a competing issuer published just before rename', async t => {
  const { parent, target } = setup(t);
  const input = join(parent, 'context.json');
  writeFileSync(input, JSON.stringify(context));
  const script = fileURLToPath(new URL('../issuer.mjs', import.meta.url));
  const rename = fs.renameSync;
  // Let another process win after both absence checks have already passed.
  intercept(t, 'renameSync', (staging, destination) => {
    const winner = spawnSync(process.execPath, [script, 'init', target, input], {
      encoding: 'utf8', timeout: 10000,
    });
    assert.equal(winner.status, 0, winner.stderr);
    assert.deepEqual(JSON.parse(winner.stdout), { status: 'initialized' });
    rename(staging, destination);
  });
  assert.throws(() => provisionDirectory(target, staging => {
    writeFileSync(join(staging, 'record'), 'loser');
  }), { code: 'EEXIST' });
  assert.deepEqual(readdirSync(parent).sort(), ['context.json', 'state']);
  assert.deepEqual(readdirSync(target).sort(), ['issuer.pem', 'trust.json']);
  const trust = await readTrust(join(target, 'trust.json'));
  const receipt = await signEvent(target, Buffer.from(JSON.stringify(event)));
  assert.equal(readReceipt(JSON.stringify(receipt), trust).signatureValid, true);
});

test('syncs children before their directories and preserves publication on parent sync failure', t => {
  const { parent, target } = setup(t);
  const expected = [];
  const actual = [];
  const sync = fs.fsyncSync;
  const inode = path => lstatSync(path, { bigint: true }).ino;
  const parentInode = inode(parent);
  intercept(t, 'fsyncSync', fd => {
    const { ino } = fstatSync(fd, { bigint: true });
    actual.push(ino);
    if (ino === parentInode) throw new Error('Parent sync failed.');
    assert.equal(existsSync(target), false);
    sync(fd);
  });
  assert.throws(() => provisionDirectory(target, staging => {
    const dir = join(staging, 'reader');
    const record = join(dir, 'record');
    mkdirSync(dir);
    writeFileSync(record, 'complete');
    for (const path of [record, dir, staging, parent]) expected.push(inode(path));
  }), /Parent sync failed/);
  assert.deepEqual(actual, expected);
  assert.deepEqual(readdirSync(parent), ['state']);
  assert.equal(readFileSync(join(target, 'reader', 'record'), 'utf8'), 'complete');
});

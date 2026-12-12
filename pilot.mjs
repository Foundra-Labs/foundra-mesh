import { execFileSync } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createIssuer, readInput, signEvent } from './issuer.mjs';
import { configure, policyStatus, retention, rotate } from './lib/lifecycle.mjs';
import { control, paths, runPilot } from './lib/pilot.mjs';
import { append, initialize, streamStatus } from './lib/stream.mjs';

process.umask(0o077);

function checkRuntime() {
  accessSync(join(import.meta.dirname, '.lake', 'build', 'bin', 'meshPolicy'), constants.X_OK);
  for (const [command, option] of [['caddy', 'version'], ['age', '--version'], ['age-keygen', '--version']]) {
    execFileSync(command, [option], { timeout: 5000, stdio: 'ignore' });
  }
}

async function provision(root, dirs) {
  await createIssuer(dirs.issuer, {
    issuerId: 'local-' + randomUUID(),
    keyId: 'issuer-v1',
    campaign: 'sdk-trial',
    audience: 'local-award-writer',
    policyDigest: hash('sha256', 'Foundra local SDK trial pilot v1'),
  });
  await initialize(join(root, 'stream'), join(dirs.issuer, 'trust.json'));
}

function sample() {
  const now = Math.floor(Date.now() / 1000);
  const eventId = randomUUID();
  return Buffer.from(JSON.stringify({
    eventId,
    subject: randomUUID(),
    evidenceDigest: hash('sha256', 'synthetic-sdk-completion/' + eventId),
    issuedAt: now,
    expiresAt: now + 3600,
  }));
}

function policyOptions(args) {
  const { values } = parseArgs({ args, options: {
    'rotate-every': { type: 'string' },
    keep: { type: 'string' },
    retention: { type: 'string' },
  } });
  const settings = {};
  if (values.retention !== undefined) {
    if (!['preview', 'apply'].includes(values.retention)) throw new Error('Invalid lifecycle policy.');
    settings.prune = Number(values.retention === 'apply');
  }
  for (const [flag, field] of [['rotate-every', 'rotateEvery'], ['keep', 'keep']]) {
    if (values[flag] === undefined) continue;
    if (!/^\d+$/.test(values[flag])) throw new Error('Invalid lifecycle policy.');
    settings[field] = Number(values[flag]);
  }
  return settings;
}

async function run(action, root, args) {
  const dirs = paths(root);
  if (Buffer.byteLength(dirs.socket) > 103) throw new Error('Choose a shorter private path.');
  const existing = lstatSync(root, { throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() || existing.uid !== process.getuid() || (existing.mode & 0o077))) {
    throw new Error('Expected a private owner-only directory.');
  }
  if (action === 'start') {
    checkRuntime();
    if (!existing) mkdirSync(root, { mode: 0o700 });
    if (readdirSync(root).length === 0) await provision(root, dirs);
    accessSync(join(dirs.issuer, 'trust.json'));
    accessSync(join(dirs.source, 'stream.sqlite'));
    accessSync(join(dirs.reader, 'awards.sqlite'));
    configure(dirs.source);
    return runPilot(dirs, report);
  }
  if (action === 'configure') return configure(dirs.source, policyOptions(args));
  if (action === 'retention') return retention(dirs);
  if (action === 'rotate') {
    configure(dirs.source);
    return rotate(dirs.source, dirs.reader, true);
  }
  if (action === 'submit' || action === 'sample') {
    const event = action === 'sample' ? sample() : await readInput(process.stdin);
    const receipt = await signEvent(dirs.issuer, event);
    return append(dirs.source, Buffer.from(JSON.stringify(receipt)), undefined, dirs.reader);
  }
  try {
    return await control(dirs, action);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED') throw error;
    return { status: 'stopped', policy: policyStatus(dirs.source), ...streamStatus(dirs.source, dirs.reader) };
  }
}

function report(result) {
  console.log(JSON.stringify(result));
}

const [action, directory, ...extra] = process.argv.slice(2);
const actions = ['start', 'status', 'submit', 'sample', 'stop', 'rotate', 'retention', 'configure'];
if (!actions.includes(action) || !directory || (action !== 'configure' && extra.length)) {
  console.error('Usage: node pilot.mjs start|status|submit|sample|stop|rotate|retention PRIVATE_ROOT');
  console.error('       node pilot.mjs configure PRIVATE_ROOT [--rotate-every N] [--keep N] [--retention preview|apply]');
  process.exitCode = 2;
} else {
  try {
    report(await run(action, resolve(directory), extra));
  } catch (error) {
    const messages = [
      'Expected a private owner-only directory.', 'Choose a shorter private path.',
      'Source receipt rejected.', 'Input too large.',
      'Source free space below configured minimum.', 'Invalid MESH_MIN_FREE_BYTES.',
      'Invalid lifecycle policy.',
    ];
    if (messages.includes(error.message)) console.error(error.message);
    else if (error.errcode === 5) console.error('Pilot state is already in use.');
    else if (action === 'start') console.error('Pilot start failed. Check the private directory, Lean build, age and Caddy.');
    else console.error('Pilot operation failed.');
    process.exitCode = 1;
  }
}

import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FRAME_BYTES } from '../lib/frame.mjs';

function manifest(directory) {
  if (!lstatSync(directory).isDirectory()) throw new Error('Expected an export directory.');
  const names = [];
  for (const name of readdirSync(directory)) {
    // publish() stages each object under a hidden temporary name.
    if (name.startsWith('.')) continue;
    const entry = lstatSync(join(directory, name));
    if (!/^[a-f0-9]{64}$/.test(name) || !entry.isFile() || entry.size !== FRAME_BYTES) {
      throw new Error('Unexpected entry in ciphertext export.');
    }
    names.push(name);
  }
  return names;
}

function push(directory, host, pins) {
  const labels = host.split('.');
  if (host.length > 253 || labels.length < 2 ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    throw new Error('Expected a DNS hostname.');
  }
  if (!/^\/[A-Za-z0-9._/-]+$/.test(pins) || !lstatSync(pins).isFile()) {
    throw new Error('Expected a regular known_hosts file at a simple absolute path.');
  }
  const names = manifest(directory);
  if (names.length === 0) return 0;
  const input = names.join('\0') + '\0';
  const ssh = [
    'ssh -F /dev/null -o BatchMode=yes -o ConnectTimeout=10 -o ForwardAgent=no',
    '-o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o GlobalKnownHostsFile=/dev/null',
    '-o UserKnownHostsFile=' + pins,
  ].join(' ');
  function transfer(options) {
    const result = spawnSync('rsync', [
      '--rsh', ssh, '--timeout=60', '--files-from=-', '--from0', '--no-links',
      '--perms', '--chmod=F640', ...options, '--', directory + '/', 'poe@' + host + ':/srv/poe/objects/',
    ], { input, timeout: 300_000 });
    if (result.status !== 0) throw new Error('Transfer failed. Check rsync, SSH access and host pins.');
    return result.stdout;
  }
  transfer(['--ignore-existing']);
  const changes = transfer(['--dry-run', '--checksum', '--out-format=%i']);
  if (changes.length) throw new Error('Remote objects differ. Review the relay before retrying.');
  return names.length;
}

const args = process.argv.slice(2);
if (args.length !== 3) {
  console.error('Usage: node deploy/push.mjs EXPORT_DIRECTORY RELAY_HOST KNOWN_HOSTS');
  process.exitCode = 2;
} else {
  try {
    const verified = push(resolve(args[0]), args[1], resolve(args[2]));
    console.log(JSON.stringify({ verified }));
  } catch (error) {
    console.error(error.code ? 'Unable to read local export or pinned hosts.' : error.message);
    process.exitCode = 1;
  }
}

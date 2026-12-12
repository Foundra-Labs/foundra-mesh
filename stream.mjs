import { append, checkpoint, initialize, mirror, receive } from './lib/stream.mjs';
import { MAX_RECEIPT } from './lib/frame.mjs';
import { checkRoutes } from './lib/mirror.mjs';
import { followContinuously, publishContinuously } from './lib/workers.mjs';

process.umask(0o077);

const usage = `Usage:
  node stream.mjs init NEW_ROOT TRUST_FILE
  node stream.mjs send SOURCE < signed-receipt.json
  node stream.mjs pulse SOURCE
  node stream.mjs mirror SOURCE a|b EXPORT_DIRECTORY
  node stream.mjs publish SOURCE a|b EXPORT_DIRECTORY
  node stream.mjs receive READER A_URL_OR_DIR B_URL_OR_DIR
  node stream.mjs follow READER A_URL_OR_DIR B_URL_OR_DIR
  node stream.mjs checkpoint SOURCE_OR_READER > checkpoint.bin`;

async function input() {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > MAX_RECEIPT) throw new Error('Oversize input.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function runWorker(start) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    await start({ signal: controller.signal, report: event => console.log(JSON.stringify(event)) });
    return { status: 'stopped' };
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}

const commands = {
  init: (root, trust) => initialize(root, trust),
  send: async source => append(source, await input()),
  pulse: source => append(source, null),
  mirror,
  publish(source, route, directory) {
    if (route !== 'a' && route !== 'b') throw new Error('Invalid route.');
    return runWorker(options => publishContinuously(source, route, directory, options));
  },
  receive,
  follow(reader, primary, secondary) {
    return runWorker(options => followContinuously(reader, () => [primary, secondary], options));
  },
  checkpoint,
};

const safeErrors = new Set([
  'No verified next frame. Cursor held.',
  'Enable at least one route.',
  'Invalid route configuration.',
  'Use a plain HTTPS base URL or loopback HTTP.',
  'Use a dedicated mirror directory.',
  'Mirror object conflict.',
  'Award ledger and reader checkpoints diverge.',
  'Receipt did not pass redemption policy.',
  'Source receipt rejected.',
  'Source free space below configured minimum.',
  'Invalid MESH_MIN_FREE_BYTES.',
  'Key rotation required.',
  'age operation failed.',
  'Lean policy executable is missing. Run `lake build`.',
]);

const [action, ...args] = process.argv.slice(2);
if (!Object.hasOwn(commands, action) || args.length !== commands[action].length) {
  console.error(usage);
  process.exitCode = 2;
} else {
  try {
    if (action === 'follow' || action === 'receive') checkRoutes(args[1], args[2]);
    const result = await commands[action](...args);
    process.stdout.write(Buffer.isBuffer(result) ? result : JSON.stringify(result) + '\n');
  } catch (error) {
    // Parser errors may contain raw input. Never echo untrusted values or filenames.
    const reason = safeErrors.has(error.message) ? error.message : `Stream ${action} failed.`;
    console.error(reason);
    process.exitCode = 1;
  }
}

import { createReadStream } from 'node:fs';
import { readInput } from './issuer.mjs';
import { answer, challenge, compare } from './lib/progress.mjs';
import { parseJson } from './lib/receipt.mjs';

process.umask(0o077);
const [action, dir, ...args] = process.argv.slice(2);
const arity = { challenge: 0, answer: 0, compare: 1 };

async function read(stream) {
  return parseJson(await readInput(stream));
}

if (!Object.hasOwn(arity, action) || !dir || args.length !== arity[action]) {
  console.error('Usage: node progress.mjs challenge SOURCE | answer READER | compare SOURCE CHALLENGE_FILE');
  process.exitCode = 2;
} else {
  try {
    let result;
    if (action === 'challenge') result = challenge(dir);
    if (action === 'answer') result = answer(dir, await read(process.stdin));
    if (action === 'compare') {
      const request = await read(createReadStream(args[0]));
      result = compare(dir, request, await read(process.stdin));
      process.exitCode = { caught_up: 0, behind: 3, retry_required: 3, diverged: 4 }[result.status];
    }
    console.log(JSON.stringify(result));
  } catch {
    console.error('Progress check failed. Check the roles, clocks, challenge and reply.');
    process.exitCode = 1;
  }
}

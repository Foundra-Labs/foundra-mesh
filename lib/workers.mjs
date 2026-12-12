import { setTimeout as delay } from 'node:timers/promises';
import { mirror, NoFrame, receive } from './stream.mjs';

async function pause(ms, signal) {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (error.name !== 'AbortError') throw error;
  }
}

// Scan the backlog once on startup. Check one older object on each idle pass
// so losing a mirror directory does not require a source restart.
export async function publishContinuously(source, route, directory, { signal, report }) {
  const batch = 16;
  let published = 0;
  let audit = 0;
  let blocked = false;
  while (!signal.aborted) {
    try {
      const { count, through, retired } = mirror(source, route, directory, { after: published, limit: batch });
      published = through;
      if (!count && published > retired) {
        audit = Math.max(retired, audit);
        mirror(source, route, directory, { after: audit, limit: 1 });
        audit = audit + 1 === published ? retired : audit + 1;
      }
      if (count || blocked) report({ status: 'published', route, position: published });
      blocked = false;
      await pause(count === batch ? 0 : 500, signal);
    } catch {
      if (!blocked) report({ status: 'publication_blocked', route });
      blocked = true;
      await pause(2000, signal);
    }
  }
}

export async function followContinuously(reader, endpoints, { signal, report }) {
  let blocked = false;
  while (!signal.aborted) {
    try {
      const [a, b] = endpoints();
      const result = await receive(reader, a, b, { signal });
      report(result);
      blocked = false;
      await pause(0, signal);
    } catch (error) {
      if (error instanceof NoFrame) {
        await pause(500, signal);
        continue;
      }
      if (!blocked) report({ status: 'reader_blocked' });
      blocked = true;
      await pause(2000, signal);
    }
  }
}

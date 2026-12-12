const [role, ...args] = process.argv.slice(2);
const valid = role === 'runtime' ? args.length === 0
  : ['source', 'reader'].includes(role) && args.length === 1 && args[0];

if (!valid) {
  console.log(JSON.stringify({ status: 'usage', commands: ['runtime', 'source DIR', 'reader DIR'] }));
  process.exitCode = 2;
} else {
  try {
    const { inspect } = await import('./lib/doctor.mjs');
    const result = inspect(role, args[0]);
    console.log(JSON.stringify(result));
    process.exitCode = { ready: 0, blocked: 1, retry_required: 3 }[result.status];
  } catch {
    // Startup errors may include paths or native diagnostics.
    console.log(JSON.stringify({ role, status: 'blocked', checks: { runtime: 'failed' } }));
    process.exitCode = 1;
  }
}

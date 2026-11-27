#!/usr/bin/env node
// Entry point for every usage-saver command hook: `node run.mjs <handler>` with the hook input on
// stdin. It always exits 0 and prints JSON; on any failure it prints {} so the call passes unchanged.
// Exception: the `compact` handler (PreCompact) prints no JSON, because Claude Code adds any PreCompact
// stdout, `{}` included, to the compaction summary's instructions: it prints the plain instructions text
// the handler returned (B7, `compactInstructions`), or nothing.
const name = process.argv[2];
const silent = name === 'compact';
let out = silent ? '' : '{}';
try {
  const { main } = await import('../lib/handlers.mjs');
  // B8 review F12: the duration it logs counts from this process's start (startMs 0 on performance.now()).
  const res = await main(name, { startMs: 0 });
  if (!silent) out = JSON.stringify(res || {});
  else out = res && typeof res.compactInstructions === 'string' && res.compactInstructions.length <= 10000 ? res.compactInstructions : '';
} catch (e) {
  out = silent ? '' : '{}';
}
process.stdout.write(out);

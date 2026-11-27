// usage-saver foreground rewrites (0.4.0 items 3 and 4; the probe runs of this project, 2.1.331 + 2.1.332). Pure functions
// only: no imports, no I/O, no clock. hooks/mod.mjs watches the response stream (turn.step tool chunks), asks
// these functions, and hands the rewritten call to `next`.
//
// Item 3, fan-out: on 2.1.331 / 2.1.332 an Agent call without `run_in_background` runs in the background: every
// child's result comes back as a task notification that wakes the parent (P5: every child's notice is one more parent request,
// each re-reading the cache). Asked `run_in_background: false`, the children run at once and their results
// come back in the same turn (far fewer parent requests, every result delivered). Rewritten only when ONE
// response holds two or more Agent calls, only for a call that starts an unnamed subagent (no `name`, no
// `team_name`, no `resume`, no remote isolation) and only when the model left `run_in_background` out: a value
// the model chose, either way, is never changed.
//
// Item 4, a subagent's background Bash: inside a subagent (never the main loop, never a teammate) a Bash call
// with `run_in_background: true` wakes its parent twice (an early report, then the re-report when the shell
// ends); in the foreground once (P5: 2 -> 1). Only when the subagent's cache TTL is 1h: with 5m the engine moves
// a command over 180 s to the background anyway (P5). Never a command that looks like a server, a watcher, a
// follow or a sleep (it would hold the agent until the timeout; the Bash tool also refuses a foreground sleep),
// and the timeout is raised to the foreground maximum (600 s) so a long build is not cut at the 2-minute default.
// Review O-F2 / R-F7: 600 s is a cap: a command that runs longer reaches the Bash tool's timeout there and Claude
// Code moves it to the background (its record says `timedOutAfterMs`): it wakes the parent as it would have.

// The Agent tool only (on 2.1.33x `Task*` names are the task-list tools, never a spawn).
export const AGENT_TOOLS = Object.freeze(['Agent']);
// How long the first Agent call of a response waits to learn whether a second candidate follows (the engine starts a
// call as soon as its own block ends, before the response is whole: measured, 2.1.332). Review R-F2 / O-F4: the
// wait ends when the stream stalls (no chunk for FANOUT_WAIT_MS) or after FANOUT_WAIT_ROUNDS such periods while
// chunks still arrive (a long second prompt streams for a while); then the call goes on as the model asked.
export const FANOUT_WAIT_MS = 15000;
export const FANOUT_WAIT_ROUNDS = 4;
// Final fix 4 (Fable F4): while the response holds no other Agent block, the wait stops after 2 periods (30 s).
export const FANOUT_WAIT_ROUNDS_ONE = 2;
// Review O-F3 / R-F6: the arguments of an Agent block are read from the stream's input chunks to count candidates
// only; a block whose arguments grow past this is left to its own call.
export const MAX_ARGS_CHARS = 200000;
// The Bash tool's foreground maximum (its schema: "max 600000 for a foreground command").
export const BASH_FOREGROUND_MAX_MS = 600000;
// Steps (responses) remembered for the rewrite decision; older ones are dropped.
export const MAX_STEPS = 200;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => isObj(o) && Object.prototype.hasOwnProperty.call(o, k);
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';

// Whether an Agent call may be made a foreground call (item 3), as far as its own arguments tell: an unnamed
// subagent, the model said nothing about the background. Returns { ok, reason }.
export function fanOutCandidate(e) {
  if (!isObj(e) || !AGENT_TOOLS.includes(e.tool)) return { ok: false, reason: 'not-agent' };
  if (has(e, 'run_in_background')) return { ok: false, reason: 'model-chose' };
  if (nonEmpty(e.name)) return { ok: false, reason: 'named' };
  if (nonEmpty(e.team_name)) return { ok: false, reason: 'teammate' };
  if (e.resume !== undefined && e.resume !== null && e.resume !== '') return { ok: false, reason: 'resume' };
  if (e.isolation === 'remote') return { ok: false, reason: 'remote' };
  return { ok: true, reason: null };
}

// The decision for one candidate call once the response's Agent count is known (or the wait ended).
//   agents   Agent tool chunks of the same response seen so far
//   done     the response is whole (its stop chunk passed, or the stream ended)
//   timedOut the wait ended before either
export function fanOutDecision({ agents, done, timedOut }) {
  if (Number.isInteger(agents) && agents >= 2) return { rewrite: true, reason: 'fan-out' };
  if (timedOut) return { rewrite: false, reason: 'wait-timeout' };
  if (done) return { rewrite: false, reason: 'single-agent' };
  return { rewrite: false, reason: 'unknown' };
}

// Shell words that keep a command running until it is stopped: never moved to the foreground.
const LONG_RUNNER = new RegExp(
  [
    '\\bsleep\\b',
    '\\btail\\s+(?:-[A-Za-z]*[fF]|--follow)',
    '\\bwatch\\b',
    '--watch\\b',
    '\\bnohup\\b',
    '\\bdisown\\b',
    '&\\s*$',
    '\\bserve\\b',
    '\\bhttp\\.server\\b',
    '\\b(?:uvicorn|gunicorn|nodemon|webpack-dev-server|vite|next\\s+dev|rails\\s+s(?:erver)?|flask\\s+run|jupyter|ngrok|socat|nc\\s+-l)\\b',
    '\\b(?:npm|yarn|pnpm|bun)\\s+(?:run\\s+)?(?:start|dev|serve|watch)\\b',
    '\\bdocker(?:-compose|\\s+compose)?\\s+(?:up|run|logs\\s+-f)\\b',
    '\\bkubectl\\s+(?:logs\\s+-f|port-forward)\\b',
    '\\bjournalctl\\b[^\\n]*\\s-f\\b',
    '\\bwhile\\s+(?:true|:)\\b',
    '\\binotifywait\\b',
    // review O-F2: dev servers and programs that serve until stopped
    '\\bserver\\b',
    '\\bmanage\\.py\\s+runserver\\b',
    '\\b(?:cargo|go|dotnet)\\s+run\\b',
    '\\bjava\\s+-jar\\b',
    '\\bphp\\s+-S\\b',
    // final fix 8: a generic entry script (main / index / app) counts only with a server-ish word on the command
    // (`python3 main.py`, `node index.js` run and end); a `server.*` script is caught by `server` above
    '\\b(?:node|deno|bun|python3?|ruby)\\b[^\\n|;&]*?\\b(?:app|main|index)\\.(?:[cm]?js|ts|py|rb)\\b[^\\n|;&]*?(?:--port\\b|--host\\b|\\blisten\\b|\\bserve\\b|\\brunserver\\b)',
    '(?:^|[\\s;&|])PORT=\\S+\\s+(?:node|deno|bun|python3?|ruby)\\b',
    '\\bnpx\\s+expo\\s+start\\b',
    '\\bstreamlit\\s+run\\b',
    '\\b\\w+-server\\b',
  ].join('|'),
  'i',
);

// Whether a subagent's Bash call may run in the foreground (item 4). `kind`: the loop's kind; `ttl`: its cache TTL
// as the ledger knows it ('1h', '5m' or null). Returns { ok, reason }.
export function agentBashCandidate(e, { kind, ttl } = {}) {
  if (!isObj(e) || e.tool !== 'Bash') return { ok: false, reason: 'not-bash' };
  if (e.run_in_background !== true) return { ok: false, reason: 'not-background' };
  if (!nonEmpty(e.agentId)) return { ok: false, reason: 'main' };
  if (kind === 'teammate') return { ok: false, reason: 'teammate' };
  if (kind !== 'subagent-oneshot' && kind !== 'subagent-resumed' && kind !== 'subagent-background') return { ok: false, reason: 'kind-unknown' };
  if (ttl !== '1h') return { ok: false, reason: ttl === '5m' ? 'ttl-5m' : 'ttl-unknown' };
  if (typeof e.command !== 'string' || e.command.trim() === '') return { ok: false, reason: 'no-command' };
  if (e.command.length > 20000) return { ok: false, reason: 'long-command' };
  if (LONG_RUNNER.test(e.command)) return { ok: false, reason: 'long-runner' };
  return { ok: true, reason: null };
}

// The rewritten calls. Agent: `run_in_background: false` added, nothing else. Bash: `run_in_background: false` and
// the timeout raised to the foreground maximum (a larger value the model gave cannot run in the foreground; a
// smaller one would cut a command it meant to run long). Every other key by identity.
export function foregroundAgent(e) {
  return { ...e, run_in_background: false };
}
export function foregroundBash(e) {
  return { ...e, run_in_background: false, timeout: BASH_FOREGROUND_MAX_MS };
}

// Review R-F4 / O-F6: whether a rewritten call still went to the background, read from the tool's own result record
// (the envelope core hands back as `result`), never from free output: 'yes' (the rewrite was not honoured), 'no', or
// null (cannot tell). Agent: the record of a background launch (`status: async_launched`); a type with a definition
// of its own may force the background, so only the built-in types count.
export const BUILTIN_AGENT_TYPES = Object.freeze(['general-purpose', 'Explore', 'Plan']);
export function agentWentBackground(e, r) {
  const res = isObj(r) && isObj(r.result) ? r.result : null;
  if (!res || typeof res.status !== 'string') return null;
  if (res.status !== 'async_launched' && res.status !== 'remote_launched') return 'no';
  const type = isObj(e) && nonEmpty(e.subagent_type) ? e.subagent_type.trim() : 'general-purpose';
  return BUILTIN_AGENT_TYPES.includes(type) ? 'yes' : null;
}
// Bash: a background task id on the record. Moved there for a reason of its own (the person's Ctrl+B, a turn abort,
// a message to deliver, an agent's report, the 600 s timeout reached): cannot tell. The async-subagent cap applied
// (a 5m-tier rule: the TTL was not the 1h the rewrite counted on): 'yes'.
export function bashWentBackground(r) {
  const res = isObj(r) && isObj(r.result) ? r.result : null;
  if (!res || typeof res.stdout !== 'string') return null;
  if (res.subagentCapApplied === true) return 'yes';
  if (!nonEmpty(res.backgroundTaskId)) return 'no';
  if (res.backgroundedByUser === true || res.backgroundedByTurnAbort === true || res.backgroundedToDeliverMessage === true || res.backgroundedForAgentReport === true || Number.isFinite(res.timedOutAfterMs)) return null;
  return 'yes';
}

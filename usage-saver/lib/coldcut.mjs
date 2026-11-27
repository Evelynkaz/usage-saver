// usage-saver cold-time cut (B9c; PLAN K3b / K9c, §4 STRONG rules S5 / S5-r, a probe run). Pure
// functions only: hooks/mod.mjs arms the window, answers the compaction (with B7's stub machinery) and restores.
//
// Idea: when a loop's cache has lapsed, its whole context is written again by its next request anyway; cutting
// old tool results right then costs nothing extra (no tail re-write penalty, no summary call). Route: lower the
// live compaction window (CLAUDE_CODE_AUTO_COMPACT_WINDOW, the plugin's own switch) to COLD_WINDOW just before
// the loop's first request, so the engine's pre-request check asks the plugin's session.compact hook for that
// loop; the hook answers with B7's stub answer (every B7 invariant, the tool allowlist, safety stops, the
// API-form and transcript checks) when B7 accepts it, else `{ skip }` (never a summary the person did not ask
// for), and the window goes back to the plugin's value at once.
//   main session (STRONG `compaction.onCold: results`, ctx >= 100k): armed at `prompt.submit` of a person who
//     returns to an interactive session whose cache lapsed; restored in the hook, at the main loop's next
//     request, by a timer, at session end;
//   a resumed subagent (opt-in only: the cut does not survive its NEXT resume, a probe run): armed at its
//     `agent.spawn` with `resume`; restored in the hook or on that agent's own request only (a probe run);
//   teammates: never (no route: a probe run).
// What is cut: tool results only (`results`). `results+bodies+thinking` (rebuilding assistant messages) is not
// built: B7 forbids rebuilt assistant messages, so that value cuts tool results only.
import { TTL_MS, TTL_SLACK_MS } from './telemetry.mjs';

// The lowered window and its firing point (window - 33k): only a loop above COLD_MIN_CTX is asked.
export const COLD_WINDOW = 100000;
export const COLD_FIRING = COLD_WINDOW - 33000;
export const COLD_MIN_CTX = COLD_FIRING + 5000;
// The window is lowered for at most this long (a safety timer restores it).
export const RESTORE_MS = 30000;
// A pending cut older than this is stale (the hook no longer acts on it; the restore runs).
export const PENDING_MS = 60000;
export const CUT_VALUES = Object.freeze(['results', 'results+bodies+thinking']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Whether a loop's cache is known to be cold now: past its TTL + the uncertain slack since the latest of its last
// request's start, that request's end (B9b review F6: a long response or tool round keeps the entry alive past
// its start) and any later touch of its cache (a keep-alive ping that got an answer, a fork of it). Inside the
// slack, or with no TTL known: not cold (a wrong "cold" on a warm cache turns a free cut into a full re-write of
// the tail).
export function coldState(rec, now, touch) {
  if (!isObj(rec)) return { cold: false, state: 'unknown', idleMs: null };
  if (rec.inFlight || rec.status === 'running') return { cold: false, state: 'in-use', idleMs: 0 };
  const ttl = rec.ttl === '1h' || rec.ttl === '5m' ? rec.ttl : null;
  const at = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : -Infinity);
  const last = Math.max(at(rec.lastAt), at(rec.lastEndAt), at(touch));
  if (!ttl || !Number.isFinite(last)) return { cold: false, state: 'unknown', idleMs: null };
  const idle = now - last;
  if (idle > TTL_MS[ttl] + TTL_SLACK_MS) return { cold: true, state: 'lapsed', idleMs: idle, ttl };
  if (idle >= TTL_MS[ttl] - TTL_SLACK_MS) return { cold: false, state: 'uncertain', idleMs: idle, ttl };
  return { cold: false, state: 'warm', idleMs: idle, ttl };
}

// The decision to arm a cut. Returns { arm, reason, facts }. Inputs:
//   on          the plugin on with its data folder, config and policy clean, the loop's cell active
//   onCold      the loop's `compaction.onCold` (off | results | results+bodies+thinking)
//   componentOn the cold-cut component on (class B: safe mode, breaker, version trip)
//   loop        'main' or an agent id; kind its cell kind
//   interactive the main session is interactive (main loop only: never `claude -p`)
//   rec         the loop's ledger record; touch the keep-alive's last renewing ping (or null)
//   midTurn     a turn of the loop is running (a prompt typed over a turn, a running agent)
//   command     the submission runs a slash command (no model turn of its own, or a /compact)
//   floorIsOwn  the window in force is this plugin's own value (never a user value; no percent override)
//   modelOk     the loop's model is one the stub answer was probed on (B7; Mythos 5.2 and Opus 4.8 in 0.4.2)
//   pending     a cut is already armed
export function coldDecision(x) {
  const no = (reason, facts) => ({ arm: false, reason, facts });
  if (!x.on) return no('plugin-off');
  if (!CUT_VALUES.includes(x.onCold)) return no('knob-off');
  if (x.loop === 'main' && x.kind !== 'main-interactive') return no('not-interactive');
  if (x.loop === 'main' && x.interactive !== true) return no('not-interactive');
  if (x.loop !== 'main' && x.kind !== 'subagent-resumed') return no(x.kind === 'teammate' ? 'teammate' : 'not-resumed');
  if (!x.componentOn) return no('component-off');
  if (x.command) return no('command');
  if (x.midTurn) return no('mid-turn');
  if (x.pending) return no('pending');
  const cs = coldState(x.rec, x.now, x.touch);
  if (!cs.cold) return no(cs.state, { idleMs: cs.idleMs });
  const ctx = isObj(x.rec) && typeof x.rec.ctx === 'number' ? x.rec.ctx : 0;
  if (ctx < COLD_MIN_CTX) return no('below-window', { ctx });
  if (!x.floorIsOwn) return no('floor-not-own');
  if (!x.modelOk) return no('model-not-probed');
  return { arm: true, reason: null, facts: { ctx, idleMs: cs.idleMs, ttl: cs.ttl, cut: 'results' } };
}

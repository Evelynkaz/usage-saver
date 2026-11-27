// usage-saver keep-alive (B9b; PLAN K9b, §4 STANDARD rules 8 / 8s / 8a / 8b / 8c, §6.5, project decision).
// Pure functions only: hooks/mod.mjs keeps the timers, makes the one ping
// call and does every read and write.
//
// What a ping is: one fork of the idle loop that re-sends that loop's own last request (its model, system
// prompt, tools and messages, at its own effort) with one short user message after it, so the API reads the
// loop's whole context from the cache and renews the cache entry. The fork carries the loop's own tool list (that
// is what lets it read the cache) but cannot use it. The loop itself takes no turn and nothing is written to its
// conversation. Main session: `$.model.fork({ prompt })` (the argument is the prompt ALONE: no model, no effort,
// no thinking setting); Claude Code refuses every tool call of such a fork, and the mod refuses it too (rule P:
// a tool call from an agent id the plugin does not know while that fork is in flight; measured on 2.1.332: 124
// pings, no tool attempt, nothing ran). A subagent: `$.agent.spawn` fork with `parentAgentId`, its report
// consumed; Claude Code would let it run tools (it copies its parent's tools and permission mode), so the mod
// refuses each tool call before anything runs (the prompt alone is no guard). Which loops (STANDARD): the interactive
// main loop from 50k, and subagents the lead has resumed at least once (kind `subagent-resumed`, rule
// `keepalive-resumed`) from 200k; one-shot and background subagents off; teammates never (the engine refuses a
// fork of one).
//
// When (all must hold; `pingDecision` is the one gate, asked again when the timer fires):
//   the plugin on, an interactive main session (never `claude -p`), the loop's cell asks for it
//   (keepalive.enabled), the component on (class B: safe mode, breaker, version trip), the loop idle (its last
//   turn ended, no request in flight, no turn open), the person not back (no typing, no prompt since the turn
//   ended), the session not ended, a known 1h cache (a 5m cache only with keepalive.allow5m, for tests), the
//   context at least keepalive.minContext, fewer than keepalive.maxPings pings in this idle period, fewer
//   than keepalive.maxPingsPerSession in the session and fewer than keepalive.maxPingsPerDay in the data
//   folder today (every session and process together; an unreadable count stops it), rate-limit figures that
//   are readable, not empty and fresh enough (usageBand: under keepalive.usageFreshMinutes old, every window
//   below keepalive.stopAtUsagePercent; up to USAGE_MAX_AGE_MS old, every window at or below that minus
//   keepalive.usageStaleMarginPct; older: unknown), the same model as the loop's last request, the ping's
//   estimated cost at most keepalive.maxPingShare of the re-write it prevents, no earlier ping of this idle
//   period that failed or only partly read the cache, and the data folder's measured keep-alive net of the
//   loop's class (main / agent) not negative (netGuard).
// Each ping goes LEAD_MS before the cache entry would end (it runs from the start of the loop's last request,
// or from the last ping that renewed it), and never in the last LATE_MS of it. 0.5.0 WP7 W2: the FIRST ping of a
// main idle where Claude Code's idle compaction may act (`icMayAct`) goes after that compaction's last possible
// moment instead (Claude Code compacts at 0.9 x the cache lifetime after the start of the last main request; a ping
// before it renews a cache the compaction makes useless), and a compaction seen during the idle ends its pings
// (`icSeenAt`; the idle settles `compacted`, never a cache miss).
import { priceFor, costOf, TTL_MS, TTL_SLACK_MS, SCHEMA_VERSION } from './telemetry.mjs';
import { normalizeModelId } from './policy.mjs';
import { goneNow } from './ledger.mjs';

export const KA_SCHEMA = 1;
// The one user message of a ping. It asks for no effort level and changes no setting: the request carries the
// loop's own model, effort and thinking exactly as its last request did (the d.ts route to a cheap fork that
// keeps the cache on every model: "name no effort and ask for haste in prompt").
export const PING_PROMPT_MAIN = 'usage-saver cache keep-alive (not a task, nothing to do): reply with the single word OK straight away, without thinking it over. You have no tools here.';
export const PING_PROMPT_AGENT = 'usage-saver cache keep-alive (not a task, nothing to do): do not call any tool; reply with the single word OK straight away, without thinking it over.';
export const FORK_DESCRIPTION = 'usage-saver keep-alive';
// 0.5.0 D8: the description 0.4.6's ping forks carried; a resumed session's ledger mirror or agent list may still hold them.
export const LEGACY_FORK_DESCRIPTION = 'mythos-saver keep-alive'; // legacy-0.4.6: old ping forks are still hidden
export const isKaDescription = (d) => d === FORK_DESCRIPTION || d === LEGACY_FORK_DESCRIPTION;
export const LEAD_MS = Object.freeze({ '1h': 6 * 60000, '5m': 75000 });
export const LATE_MS = 20000;
// 0.5.0 WP7 W2 (measured, R7-IDLE): Claude Code's idle compaction fires IC_SHARE x the cache lifetime after the START of the
// last main request (54:00 on 1h); the first ping then waits IC_LATE_MS + IC_WAIT_MS more (the compaction took 18-19 s
// from its hook to its end). It acts from IC_MIN_TOKENS_DEFAULT tokens (env CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS, floor
// IC_MIN_TOKENS_FLOOR); a context of IC_CTX_MARGIN x that counts (the ledger's figure is an estimate of the request's).
export const IC_SHARE = 0.9;
export const IC_LATE_MS = 60000;
export const IC_WAIT_MS = 120000;
export const IC_MIN_TOKENS_DEFAULT = 200000;
export const IC_MIN_TOKENS_FLOOR = 100000;
export const IC_CTX_MARGIN = 0.9;
// 0.5.0 (WP3 D5, review m2): the upper context guard. A ping forks the whole context plus its prompt; with no
// compaction window of the plugin's own an idle loop can sit near the model's limit, and a ping there can pass it.
// No ping when the context plus one more round and the largest reply (as compact.AFTER_ROUND_HEADROOM) would not
// fit the model's window. (keepalive.mjs imports no compaction code, so the number is repeated here.)
export const KA_LIMIT_HEADROOM = 124000;
// The ping's own tail (its prompt and framing): never cached, paid at the input price.
export const PING_TAIL_TOKENS = 80;
// Output tokens assumed for a ping before one was measured in the session: a main-loop fork (its tool calls refused,
// asked to answer straight away) measured 4-20 at Fable 5.2 max (a probe run) and 4 on Haiku 5.5 (B9b probe): 3x the top;
// a subagent fork (it has its tools; WAKE-CACHE's bracket for a thinking agent's end of turn is 230-800): 400.
export const DEFAULT_PING_OUT_MAIN = 60;
export const DEFAULT_PING_OUT = 400;
// A ping that read at least HIT_SHARE of the context renewed it; under MISS_SHARE it paid a full write.
export const HIT_SHARE = 0.9;
export const MISS_SHARE = 0.1;
// A returning request that read at least BRIDGE_SHARE of the idle context hit the renewed cache.
export const BRIDGE_SHARE = 0.5;
// The measured-net guard: at least this many settled idle periods with pings in the data folder over the
// window before it can pause keep-alive (pings cost more than the re-writes they avoided).
// Judged per class (main / agent: B9b review F2). Project decision: agent pings also pause after
// AGENT_ZERO_BRIDGE_PERIODS settled agent periods none of which bridged a lapse.
export const NET_MIN_PERIODS = 8;
export const AGENT_ZERO_BRIDGE_PERIODS = 4;
export const NET_WINDOW_MS = 30 * 24 * 3600000;
export const NET_MAX_FILES = 200;
export const CLASSES = Object.freeze(['main', 'agent']);
export const classOf = (loop) => (loop === 'main' ? 'main' : 'agent');
// Rate-limit figures carry no time of their own (the last API response's): their age is the time since the
// process's latest response. Older than this: unknown (no ping).
export const USAGE_MAX_AGE_MS = 65 * 60000;
export const CONFIG_DEFAULTS = Object.freeze({ stopAtUsagePercent: 90, maxPingsPerSession: 12, maxPingsPerDay: 24, maxPingShare: 0.1, allow5m: false, netGuard: true, usageFreshMinutes: 15, usageStaleMarginPct: 20 });

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
const round = (x, d = 6) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null);
const str = (v, max = 80) => (typeof v === 'string' && v !== '' ? v.slice(0, max) : null);
const normModel = (m) => (typeof m === 'string' && m !== '' ? normalizeModelId(m) || m.trim().toLowerCase() : null);

// The config section as the mod uses it (bad or missing values: the defaults).
export function kaConfig(cfg) {
  const k = isObj(cfg) && isObj(cfg.keepalive) ? cfg.keepalive : {};
  const pick = (name, ok) => (ok(k[name]) ? k[name] : CONFIG_DEFAULTS[name]);
  return {
    stopAtUsagePercent: pick('stopAtUsagePercent', (v) => typeof v === 'number' && v >= 1 && v <= 100),
    maxPingsPerSession: pick('maxPingsPerSession', (v) => Number.isInteger(v) && v >= 0 && v <= 200),
    maxPingsPerDay: pick('maxPingsPerDay', (v) => Number.isInteger(v) && v >= 0 && v <= 1000),
    maxPingShare: pick('maxPingShare', (v) => typeof v === 'number' && v > 0 && v <= 1),
    allow5m: pick('allow5m', (v) => typeof v === 'boolean'),
    netGuard: pick('netGuard', (v) => typeof v === 'boolean'),
    usageFreshMinutes: pick('usageFreshMinutes', (v) => typeof v === 'number' && v >= 1 && v <= 65),
    usageStaleMarginPct: pick('usageStaleMarginPct', (v) => typeof v === 'number' && v >= 0 && v <= 100),
  };
}

// A new idle period of a loop, from its ledger record after its turn ended. Null when the record says nothing
// usable (no request seen, no context).
export function newIdle(rec, { now, kind }) {
  if (!isObj(rec) || typeof rec.lastAt !== 'number' || !(num(rec.ctx) > 0)) return null;
  return {
    v: KA_SCHEMA,
    loop: rec.id === 'main' || rec.id === undefined ? 'main' : String(rec.id).slice(0, 128),
    kind: kind || rec.kind || null,
    key: rec.lastAt,
    at: rec.lastAt,
    endAt: typeof now === 'number' ? now : rec.lastEndAt || rec.lastAt,
    ctx: num(rec.ctx),
    ttl: rec.ttl === '1h' || rec.ttl === '5m' ? rec.ttl : null,
    model: str(rec.model),
    effort: typeof rec.effort === 'string' || typeof rec.effort === 'number' ? rec.effort : null,
    // 0.4.5 FR4: the cache read of the loop's last request (null: unknown)
    lastCr: typeof rec.lastCr === 'number' && Number.isFinite(rec.lastCr) && rec.lastCr >= 0 ? rec.lastCr : null,
    pings: [],
    stopped: null,
  };
}

// When the cache entry was last renewed: the start of the loop's last request, or a later ping that read it.
export function touchAt(idle) {
  if (!isObj(idle)) return null;
  let t = typeof idle.at === 'number' ? idle.at : null;
  for (const p of Array.isArray(idle.pings) ? idle.pings : []) if (p && p.renewed === true && typeof p.at === 'number' && (t === null || p.at > t)) t = p.at;
  return t;
}

// Whether Claude Code's idle compaction may act on this idle: a 1h main loop, the setting not known off, the context at
// or above (a margin of) its threshold, and no ping has renewed the cache yet (its timer runs from main-loop requests
// only, so after the first ping it can only find the cache lapsed). `ic` = { known: 'on' | 'unknown' | 'off', minTokens }.
export function icMayAct(idle, ic) {
  return !!idle && idle.loop === 'main' && idle.ttl === '1h' && isObj(ic) && ic.known !== 'off' && typeof ic.minTokens === 'number' && idle.ctx >= IC_CTX_MARGIN * ic.minTokens && touchAt(idle) === idle.at;
}

// When the next ping is due (null: no known TTL). `ic` (optional): see icMayAct; absent = the due time of 0.4.6.
export function dueAt(idle, ic) {
  const t = touchAt(idle);
  if (t === null || !idle || !TTL_MS[idle.ttl]) return null;
  if (icMayAct(idle, ic)) return Math.min(t + IC_SHARE * TTL_MS[idle.ttl] + IC_LATE_MS + IC_WAIT_MS, t + TTL_MS[idle.ttl] - LATE_MS - 60000);
  return t + TTL_MS[idle.ttl] - LEAD_MS[idle.ttl];
}

// The highest rate-limit percentage, or null when the figures cannot be read (`rate` not an array).
export function usagePeak(rate) {
  if (!Array.isArray(rate)) return null;
  let peak = 0;
  for (const x of rate) {
    const p = isObj(x) ? (typeof x.percentUsed === 'number' ? x.percentUsed : x.pct) : null;
    if (typeof p === 'number' && Number.isFinite(p) && p > peak) peak = p;
  }
  return peak;
}

// The usage verdict of the rate-limit figures: `rate` as read (null: unreadable),
// `ageMs` the time since the process's latest API response (null: none known). Figures under
// usageFreshMinutes old: every window below stopAtUsagePercent; up to USAGE_MAX_AGE_MS: every window at or
// below stopAtUsagePercent - usageStaleMarginPct; older, unreadable or no figures at all: unknown.
// Returns { ok, reason: null | 'usage-unknown' | 'usage-high', peak, ageMs, limit, band }.
export function usageBand({ rate, ageMs, conf }) {
  const c = isObj(conf) ? conf : CONFIG_DEFAULTS;
  const peak = usagePeak(rate);
  const windows = Array.isArray(rate) ? rate.filter((x) => isObj(x) && typeof (typeof x.percentUsed === 'number' ? x.percentUsed : x.pct) === 'number').length : 0;
  const age = typeof ageMs === 'number' && Number.isFinite(ageMs) ? Math.max(0, ageMs) : null;
  const base = { peak, ageMs: age, limit: null, band: null };
  if (peak === null || windows === 0) return { ...base, ok: false, reason: 'usage-unknown', band: peak === null ? 'unreadable' : 'none' };
  if (age === null || age > USAGE_MAX_AGE_MS) return { ...base, ok: false, reason: 'usage-unknown', band: 'stale' };
  const stopAt = num(c.stopAtUsagePercent);
  if (age <= num(c.usageFreshMinutes) * 60000) {
    return peak >= stopAt ? { ...base, ok: false, reason: 'usage-high', band: 'fresh', limit: stopAt } : { ...base, ok: true, reason: null, band: 'fresh', limit: stopAt };
  }
  const limit = stopAt - num(c.usageStaleMarginPct);
  return peak <= limit && peak < stopAt ? { ...base, ok: true, reason: null, band: 'aged', limit } : { ...base, ok: false, reason: 'usage-high', band: 'aged', limit };
}

// The UTC day a ping counts against (keepalive.maxPingsPerDay) and the name of one claim in that day's folder
// (one file per ping, every session and process together: a create of a new name is the atomic increment).
export function dayKey(now) {
  return typeof now === 'number' && Number.isFinite(now) ? new Date(now).toISOString().slice(0, 10) : null;
}
export function claimName({ now, pid, load, seq }) {
  const safe = (v) => String(v === undefined || v === null ? 'x' : v).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'x';
  return `${Math.round(now)}-${safe(pid)}-${safe(load)}-${safe(seq)}.claim`;
}
export const isClaim = (name) => typeof name === 'string' && /^\d+-[A-Za-z0-9_-]+-[A-Za-z0-9_-]+-[A-Za-z0-9_-]+\.claim$/.test(name);

// What one ping costs against the re-write it prevents, at list prices (null fields: the model is not priced).
// pingUsd = the context read from the cache + the ping's own tail at the input price + its output;
// rewriteUsd = the context written again at the TTL's write price (what a wake after the lapse pays);
// avoidUsd = rewriteUsd minus the read the wake pays anyway on a hit.
//
// 0.5.0 WP5 (round 5): with no price and `bound` true (the caller saw Claude Code price the model: card facts) the share
// comes from the price page's worst read share, BOUND_PRICES, and the three dollar fields stay null: a share is a ratio of
// prices, never a dollar figure. `priceSource` says where the figures come from: 'bound', 'learned' (a card's fit) or
// 'table'. A price always wins over the bound.
export const BOUND_PRICES = Object.freeze({ input: 1, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, output: 5 }); // = modelcard.mjs BOUND_CARD (a test pins them equal; this module may not import it)
export function pingCosts({ ctx, model, ttl, outTokens, prices, bound }) {
  // WP5 round 6a: the ping is priced at the card of its own prompt (ctx + its tail); the re-write it prevents, and the
  // read it replaces, at the card of the context (a model with a prompt-size step changes card between the two).
  const c = num(ctx);
  const known = priceFor(model, prices, c);
  const knownPing = priceFor(model, prices, c + PING_TAIL_TOKENS);
  const p = known || (bound === true ? BOUND_PRICES : null);
  if (!p) return { pingUsd: null, rewriteUsd: null, avoidUsd: null, share: null };
  const pp = known && knownPing ? knownPing : p;
  const write = ttl === '5m' ? p.cacheWrite5m : p.cacheWrite1h;
  const out = Number.isFinite(outTokens) && outTokens >= 0 ? outTokens : DEFAULT_PING_OUT;
  const pingUsd = (c * pp.cacheRead + PING_TAIL_TOKENS * pp.input + out * pp.output) / 1e6;
  const rewriteUsd = (c * write) / 1e6;
  const avoidUsd = (c * (write - p.cacheRead)) / 1e6;
  const share = avoidUsd > 0 ? round(pingUsd / avoidUsd, 4) : null;
  if (!known) return { pingUsd: null, rewriteUsd: null, avoidUsd: null, share, priceSource: 'bound' };
  return { pingUsd: round(pingUsd), rewriteUsd: round(rewriteUsd), avoidUsd: round(avoidUsd), share, priceSource: known.source === 'learned' ? 'learned' : 'table' };
}

// The output tokens to expect of a ping: the mean of this session's measured pings, else the default.
export function expectedOut(measured, fallback = DEFAULT_PING_OUT) {
  const xs = (Array.isArray(measured) ? measured : []).filter((x) => Number.isFinite(x) && x >= 0);
  return xs.length ? Math.ceil(xs.reduce((s, x) => s + x, 0) / xs.length) : fallback;
}

// The gate. Returns { ok, reason, final, facts }: `final` false only for `not-due` (ask again at `dueAt`).
// Inputs: see the header; `rec` is the loop's ledger record now, `idle` the idle period being kept warm.
export function pingDecision(x) {
  const r = (reason, final = true, facts = undefined) => ({ ok: false, reason, final, facts });
  const { now, idle, rec, knobs, conf } = x;
  if (!x.on) return r('plugin-off');
  if (x.ended) return r('session-ended');
  if (x.interactive !== true) return r('not-interactive');
  if (!isObj(idle)) return r('no-idle');
  // 0.4.6 fix 1 (RR F2, RL F3): `gone` is a teammate's (the flag, or GONE_MS since the first miss: goneNow); a subagent
  // the engine dropped from its list can still be resumed by a message, so it keeps its 0.4.5 keep-alive.
  if (idle.kind === 'teammate' || (isObj(rec) && rec.kind === 'teammate')) return r(isObj(rec) && goneNow(rec, now) ? 'gone' : 'teammate');
  if (!isObj(knobs)) return r('cell-inactive');
  if (knobs.enabled !== true) return r('knob-off');
  if (!x.componentOn) return r('component-off');
  if (x.netPaused) return r('net-negative');
  if (!isObj(rec) || rec.lastAt !== idle.key) return r('superseded');
  if (x.turnOpen || rec.inFlight || rec.status === 'running') return r('mid-turn');
  if (idle.loop === 'main' && typeof x.personAt === 'number' && x.personAt >= idle.endAt) return r('person-back');
  if (!TTL_MS[idle.ttl]) return r('ttl-unknown');
  if (idle.ttl === '5m' && !(conf && conf.allow5m)) return r('ttl-5m');
  // 0.5.0 WP7 W2: a main compaction (auto / precompute) was seen during this idle: the cache the pings kept warm is the
  // old conversation's; no ping reads it for the person (a fork of the compacted conversation would look like a miss).
  if (typeof idle.icSeenAt === 'number' && idle.icSeenAt >= idle.endAt) return r('idle-compaction');
  if (!(idle.ctx >= num(knobs.minContext))) return r('below-floor');
  // The model's window: unknown means 1M (it can only be smaller, and a context cannot exceed its real window).
  const mw = Number.isFinite(x.modelWindow) && x.modelWindow > 0 ? x.modelWindow : 1000000;
  if (idle.ctx + KA_LIMIT_HEADROOM > mw) return r('near-limit');
  const pings = Array.isArray(idle.pings) ? idle.pings : [];
  if (pings.length >= num(knobs.maxPings)) return r('budget-idle');
  if (num(x.sessionPings) >= num(conf && conf.maxPingsPerSession)) return r('budget-session');
  // The data folder's pings today (every session and process; `dayPings` undefined: not read, as when arming;
  // null: unreadable, which stops it).
  if (x.dayPings === null) return r('day-count-unknown');
  if (typeof x.dayPings === 'number' && x.dayPings >= num(conf && conf.maxPingsPerDay)) return r('budget-day');
  const last = pings[pings.length - 1];
  if (last && last.outcome !== 'answered' && last.outcome !== 'empty-reply') return r('ping-failed');
  if (last && last.renewed !== true) return r('partial-hit');
  const due = dueAt(idle, x.ic);
  const end = touchAt(idle) + TTL_MS[idle.ttl];
  if (now < due) return r('not-due', false, { dueAt: due });
  if (now > end - LATE_MS) return r('too-late');
  const u = usageBand({ rate: x.rate, ageMs: x.rateAgeMs, conf });
  if (!u.ok) return r(u.reason, true, { peak: u.peak, ageMs: u.ageMs, limit: u.limit, band: u.band });
  const peak = u.peak;
  if (normModel(x.sessionModel) === null || normModel(x.sessionModel) !== normModel(idle.model)) return r('model-changed');
  let c = pingCosts({ ctx: idle.ctx, model: idle.model, ttl: idle.ttl, outTokens: x.expectedOut, prices: x.prices });
  // 0.5.0 WP5: the bound is asked only where the answer would be `price-unknown` (a price always wins), and only when the
  // caller saw Claude Code price the model (`x.bound`: card facts). It never gives a dollar.
  if (c.share === null && x.bound === true) c = pingCosts({ ctx: idle.ctx, model: idle.model, ttl: idle.ttl, outTokens: x.expectedOut, prices: x.prices, bound: true });
  if (c.share === null) return r('price-unknown');
  // Fix round 5b (N2): the never-bridged pause fed by unpriced periods holds only for a model priced by the bound.
  if (x.netPausedUnpriced === true && c.priceSource === 'bound') return r('net-negative');
  if (c.share >num(conf && conf.maxPingShare)) return r('gate-cost', true, c);
  return { ok: true, reason: null, final: false, facts: { ...c, peak, usageAgeMs: u.ageMs, usageBand: u.band, n: pings.length + 1, idleMs: now - idle.endAt, leftMs: end - now, ...(icMayAct(idle, x.ic) ? { ic: true } : {}) } };
}

// One ping's outcome from the engine's answer. `answer`: $.model.fork's result (or a subagent fork's summed
// usage as { isAnswered, usage }); TIMED_OUT and errors are given as { outcome }.
export function pingOutcome({ answer, ctx, ttl, model, prices, at, ms }) {
  const a = isObj(answer) ? answer : {};
  const outcome = a.isAnswered === true ? 'answered' : typeof a.reason === 'string' ? a.reason.slice(0, 40) : typeof a.outcome === 'string' ? a.outcome.slice(0, 40) : 'unknown';
  const u = isObj(a.usage) ? a.usage : null;
  const cr = u ? num(u.cache_read_input_tokens) : 0;
  const cw = u ? num(u.cache_creation_input_tokens) : 0;
  const inp = u ? num(u.input_tokens) : 0;
  const out = u ? num(u.output_tokens) : 0;
  const share = num(ctx) > 0 && u ? round(cr / num(ctx), 4) : null;
  // WP5 round 6a: priced at the card of the ping's own prompt (input + read + write), as `/cost` does
  const p = priceFor(model, prices, inp + cr + cw);
  const usd = p && u ? round(costOf({ in: inp, out, cr, cw, cw5: ttl === '5m' ? cw : 0, cw1: ttl === '1h' ? cw : 0 }, p)) : null;
  return {
    at,
    ms: Number.isFinite(ms) ? Math.round(ms) : null,
    outcome,
    status: typeof a.status === 'number' ? a.status : null,
    error: typeof a.error === 'string' ? a.error.slice(0, 40) : null,
    effort: typeof a.effort === 'string' ? a.effort : null,
    in: inp,
    cr,
    cw,
    out,
    usd,
    share,
    // Only a response that came back says what the cache served (an error's zero counts tell nothing).
    usage: !!u && (outcome === 'answered' || outcome === 'empty-reply'),
    renewed: !!u && (outcome === 'answered' || outcome === 'empty-reply') && share !== null && share >= HIT_SHARE,
  };
}

// The verify-on-first-use verdict of a ping: 'pass' (read at least HIT_SHARE of the context), 'fail' (under
// MISS_SHARE: it paid a full write and renewed nothing), null (partial, failed, no usage: cannot tell).
// 0.4.5 FR4: whether the loop's cache was warm at its last request (it read at least WARM_SHARE of its context): a
// ping that misses after that is the mechanism failing, not the server evicting a cold entry.
export const WARM_SHARE = 0.9;
export function warmBefore(idle) {
  return isObj(idle) && typeof idle.lastCr === 'number' && num(idle.ctx) > 0 && idle.lastCr >= WARM_SHARE * num(idle.ctx);
}
export function pingVerdict(p) {
  if (!isObj(p) || !p.usage || p.share === null) return null;
  if (p.share >= HIT_SHARE) return 'pass';
  if (p.share < MISS_SHARE) return 'fail';
  return null;
}

// How an idle period with pings ended. `returnAt` is the start of the loop's next request (null: the session
// ended first), `cr` what that request read from the cache.
//   early    the loop came back before its cache would have lapsed without pings (the pings were not needed)
//   bridged  it came back after that point and read the renewed cache: the re-write was avoided
//   lapsed   it came back after the pings ran out and the cache had lapsed anyway
//   ended    the session ended (or was cleared) before it came back
//   compacted  a main compaction (idle compaction) came during the idle: the old cache is no use to the return, whatever
//              it read; nothing was avoided, and it is no cache-miss evidence (0.5.0 WP7 W2)
export function settleIdle({ idle, returnAt, cr, prices }) {
  if (!isObj(idle) || !Array.isArray(idle.pings) || !idle.pings.length) return null;
  const pingUsd = round(idle.pings.reduce((s, p) => s + (p && typeof p.usd === 'number' ? p.usd : 0), 0));
  const priced = idle.pings.every((p) => p && (typeof p.usd === 'number' || !p.usage));
  let outcome;
  if (typeof idle.icSeenAt === 'number') outcome = 'compacted';
  else if (typeof returnAt !== 'number') outcome = 'ended';
  else if (TTL_MS[idle.ttl] && returnAt <= idle.at + TTL_MS[idle.ttl]) outcome = 'early';
  else outcome = num(cr) >= BRIDGE_SHARE * num(idle.ctx) ? 'bridged' : 'lapsed';
  const c = pingCosts({ ctx: idle.ctx, model: idle.model, ttl: idle.ttl, outTokens: 0, prices });
  // 0.5.0 WP5: a model with no price now (pings on the bound) has no dollar at all: every dollar field is null, never 0.
  const avoidUsd = c.avoidUsd === null ? null : outcome === 'bridged' ? c.avoidUsd : 0;
  const whole = priced && c.pingUsd !== null;
  return {
    outcome,
    pings: idle.pings.length,
    answered: idle.pings.filter((p) => p && p.outcome === 'answered').length,
    pingUsd: whole ? pingUsd : null,
    avoidUsd,
    netUsd: whole && avoidUsd !== null ? round(avoidUsd - pingUsd) : null,
    // the dollars the pings of this period already added to the totals (addPing), to take back if the period is unpriced
    pingUsdSeen: pingUsd,
    idleMs: typeof returnAt === 'number' ? returnAt - idle.endAt : null,
    ctx: idle.ctx,
    ttl: idle.ttl,
    model: idle.model,
  };
}

// Session totals (kept in the state file and the data folder's summary file for the net guard), in all and by
// class (B9b review F2: main and agent pings are judged apart).
// `unpriced` (0.5.0 WP5): settled periods without dollar figures (pings on the bound). They are counted here and nowhere
// else: `periods`, the outcome counters and both dollar sums hold priced periods only, so the net guard never mixes them.
// `unpricedBridged` (fix round 5, F2/F3): how many of those bridged a lapse (the outcome needs no dollar); the
// never-bridged rule of the net guard counts them.
const ZERO = () => ({ pings: 0, pingUsd: 0, periods: 0, bridged: 0, early: 0, lapsed: 0, ended: 0, avoidUsd: 0, unpriced: 0, unpricedBridged: 0 });
export function emptyTotals() {
  return { ...ZERO(), byClass: { main: ZERO(), agent: ZERO() } };
}
const classTotals = (t, cls) => {
  if (!isObj(t.byClass)) t.byClass = { main: ZERO(), agent: ZERO() };
  const k = cls === 'agent' ? 'agent' : 'main';
  if (!isObj(t.byClass[k])) t.byClass[k] = ZERO();
  return t.byClass[k];
};
// One ping counted (before it is sent: no cost yet) and its cost added once it is known (`usd` only).
export function addPing(t, p, cls = 'main') {
  const c = classTotals(t, cls);
  if (!(p && p.costOnly)) {
    t.pings++;
    c.pings++;
  }
  if (p && typeof p.usd === 'number') {
    t.pingUsd = round(t.pingUsd + p.usd);
    c.pingUsd = round(c.pingUsd + p.usd);
  }
  return t;
}
export function addSettle(t, s, cls = 'main') {
  if (!s) return t;
  const c = classTotals(t, cls);
  // A period counts toward the judged totals only when both its dollar figures are numbers; otherwise it is `unpriced`
  // and the ping dollars it already added (a price that arrived or left mid-period) are taken back.
  if (typeof s.pingUsd !== 'number' || typeof s.avoidUsd !== 'number') {
    const seen = typeof s.pingUsdSeen === 'number' && s.pingUsdSeen > 0 ? s.pingUsdSeen : 0;
    for (const x of [t, c]) {
      x.unpriced = num(x.unpriced) + 1;
      if (s.outcome === 'bridged') x.unpricedBridged = num(x.unpricedBridged) + 1;
      if (seen) x.pingUsd = round(Math.max(0, x.pingUsd - seen));
    }
    return t;
  }
  for (const x of [t, c]) {
    x.periods++;
    if (s.outcome in x && typeof x[s.outcome] === 'number') x[s.outcome]++;
    if (typeof s.avoidUsd === 'number') x.avoidUsd = round(x.avoidUsd + s.avoidUsd);
  }
  return t;
}

// The per-session state file (state/<session>/keepalive.json): this session's totals and the open idle
// periods with their pings, so a reload of the mod neither forgets the budget nor pings twice.
export function toState({ session, totals, idles, now }) {
  const t = { ...emptyTotals(), ...(isObj(totals) ? totals : {}) };
  return { v: KA_SCHEMA, session: str(session), updatedAt: now, totals: { ...t, byClass: { main: { ...ZERO(), ...(isObj(t.byClass) && isObj(t.byClass.main) ? t.byClass.main : {}) }, agent: { ...ZERO(), ...(isObj(t.byClass) && isObj(t.byClass.agent) ? t.byClass.agent : {}) } } }, idles: (Array.isArray(idles) ? idles : []).filter(isObj).slice(0, 50) };
}
export function parseState(text) {
  let v = null;
  try {
    v = typeof text === 'string' ? JSON.parse(text) : null;
  } catch (err) {
    return null;
  }
  if (!isObj(v) || v.v !== KA_SCHEMA) return null;
  const totals = emptyTotals();
  const fill = (into, from) => {
    if (isObj(from)) for (const k of Object.keys(into)) if (typeof into[k] === 'number' && typeof from[k] === 'number' && Number.isFinite(from[k]) && from[k] >= 0) into[k] = from[k];
  };
  fill(totals, v.totals);
  // A summary without classes (written before B9b review F2) counts as main: its totals are the main class's.
  const by = isObj(v.totals) && isObj(v.totals.byClass) ? v.totals.byClass : null;
  if (by) for (const c of CLASSES) fill(totals.byClass[c], by[c]);
  else {
    const { byClass, ...flat } = totals;
    totals.byClass.main = { ...ZERO(), ...flat };
  }
  const idles = (Array.isArray(v.idles) ? v.idles : []).filter((i) => isObj(i) && typeof i.loop === 'string' && typeof i.key === 'number' && Array.isArray(i.pings)).slice(0, 50);
  return { session: str(v.session), updatedAt: typeof v.updatedAt === 'number' ? v.updatedAt : null, totals, idles };
}

// The data folder's measured keep-alive net (one summary file per session, `keepalive/<session>.json`, written
// after every ping and at each settled idle period: pings of a session killed before its idle period settled
// count with their cost), judged per class: a class is paused when at least NET_MIN_PERIODS of
// its idle periods with pings were settled in the window and the re-writes they avoided cost less than its
// pings; the agent class also when AGENT_ZERO_BRIDGE_PERIODS of its periods settled and none bridged a lapse
//. `paused` (any class) is for the doctor's warning.
export function netGuard(summaries, now) {
  const acc = { main: ZERO(), agent: ZERO() };
  let sessions = 0;
  for (const s of Array.isArray(summaries) ? summaries : []) {
    const p = parseState(typeof s === 'string' ? s : JSON.stringify(s));
    if (!p || typeof p.updatedAt !== 'number' || now - p.updatedAt > NET_WINDOW_MS) continue;
    sessions++;
    for (const c of CLASSES) for (const k of Object.keys(acc[c])) acc[c][k] += num(p.totals.byClass[c][k]);
  }
  const judge = (c) => {
    const a = acc[c];
    const lossy = a.periods >= NET_MIN_PERIODS && a.avoidUsd < a.pingUsd;
    // The never-bridged rule of the priced periods (agent class only), as before.
    const neverBridged = c === 'agent' && a.periods >= AGENT_ZERO_BRIDGE_PERIODS && a.bridged === 0;
    // Fix round 5b (N2): the same rule fed by UNPRICED periods needs no dollar and is reported apart (`pausedUnpriced`): the
    // gate applies it only to a model without a price, never to a priced model of the same class. Agents: priced and
    // unpriced periods together; main: unpriced periods only.
    const neverBridgedUnpriced = a.unpriced > 0 && (c === 'agent' ? a.periods + a.unpriced >= AGENT_ZERO_BRIDGE_PERIODS && a.bridged + a.unpricedBridged === 0 : a.unpriced >= AGENT_ZERO_BRIDGE_PERIODS && a.unpricedBridged === 0);
    const paused = lossy || neverBridged;
    return { paused, pausedUnpriced: !paused && neverBridgedUnpriced, why: lossy ? 'net-negative' : neverBridged || neverBridgedUnpriced ? 'never-bridged' : null, periods: a.periods, bridged: a.bridged, pings: a.pings, pingUsd: round(a.pingUsd), avoidUsd: round(a.avoidUsd), netUsd: round(a.avoidUsd - a.pingUsd), unpriced: a.unpriced };
  };
  const main = judge('main');
  const agent = judge('agent');
  const periods = main.periods + agent.periods;
  const pingUsd = acc.main.pingUsd + acc.agent.pingUsd;
  const avoidUsd = acc.main.avoidUsd + acc.agent.avoidUsd;
  return { paused: main.paused || agent.paused, pausedUnpriced: main.pausedUnpriced || agent.pausedUnpriced, main, agent, sessions, periods, unpriced: main.unpriced + agent.unpriced, pingUsd: round(pingUsd), avoidUsd: round(avoidUsd), netUsd: round(avoidUsd - pingUsd) };
}

// ---------------------------------------------------------------- telemetry records (ids, counts, codes only)

const iso = (ms) => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const id80 = (v) => (typeof v === 'string' && /^[A-Za-z0-9_.:@/+ -]{1,80}$/.test(v) ? v : null);
const lvl = (v) => (typeof v === 'string' && /^[a-z]{2,8}$/.test(v) ? v : typeof v === 'number' && Number.isFinite(v) ? v : null);

// One `ping` record per ping (PLAN §6.5: per ping its cost, the share of the context it read, its output tokens,
// the effort it carried next to the loop's own).
export function pingRecord({ ts, session, load, loop, kind, idle, p, facts }) {
  const f = isObj(facts) ? facts : {};
  return {
    t: 'ping',
    v: SCHEMA_VERSION,
    ts: iso(ts),
    session: id80(session),
    load: id80(load),
    agent: loop === 'main' ? null : id80(loop),
    kind: id80(kind),
    model: id80(idle && idle.model),
    ttl: idle && (idle.ttl === '1h' || idle.ttl === '5m') ? idle.ttl : null,
    ctx: idle ? num(idle.ctx) : null,
    n: idle && Array.isArray(idle.pings) ? idle.pings.length : null,
    idleMs: idle && typeof p.at === 'number' ? p.at - idle.endAt : null,
    outcome: id80(p.outcome),
    status: typeof p.status === 'number' ? p.status : null,
    error: id80(p.error),
    effortLoop: lvl(idle && idle.effort),
    effortSent: lvl(p.effort),
    in: p.in,
    cr: p.cr,
    cw: p.cw,
    out: p.out,
    usd: p.usd,
    share: p.share,
    renewed: !!p.renewed,
    estUsd: typeof f.pingUsd === 'number' ? f.pingUsd : null,
    avoidUsd: typeof f.avoidUsd === 'number' ? f.avoidUsd : null,
    estShare: typeof f.share === 'number' ? f.share : null,
    peak: typeof f.peak === 'number' ? f.peak : null,
    ms: p.ms,
  };
}

// One `keepalive` record per idle period that had pings, when it ends.
export function settleRecord({ ts, session, load, loop, kind, s }) {
  return {
    t: 'keepalive',
    v: SCHEMA_VERSION,
    ts: iso(ts),
    session: id80(session),
    load: id80(load),
    agent: loop === 'main' ? null : id80(loop),
    kind: id80(kind),
    model: id80(s.model),
    ttl: s.ttl === '1h' || s.ttl === '5m' ? s.ttl : null,
    ctx: num(s.ctx),
    outcome: id80(s.outcome),
    pings: s.pings,
    answered: s.answered,
    pingUsd: s.pingUsd,
    avoidUsd: s.avoidUsd,
    netUsd: s.netUsd,
    idleMs: s.idleMs,
  };
}

export { TTL_MS, TTL_SLACK_MS };

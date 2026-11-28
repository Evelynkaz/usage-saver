// usage-saver hints (0.5.0): the framework of the short lines the plugin may put on the status line when a concrete figure says
// the user is about to pay more. Pure: no file, no clock, no `$`; the mod (hooks/mod.mjs) reads and writes the state file, calls
// `$.ui.status` and logs the events. A hint is never sent to a model: no message, no system reminder, no request, no token.
//
// The rules (WP7 rulings, "Hints"): the status line only; never in `claude -p`, never under the `safe` switch, never with the plugin
// off; at most once per session per hint; three ignores in a row put a hint to sleep for 30 days; no weekly cap; off for all with
// `hints.enabled: false`, or for one with `hints.off`. Every figure is an ESTIMATE from this session's own requests and the model's
// price step (the learned card first, the seed table second); with no known step or no price there is no figure and no line. A
// hint's figure is advice (I6): it is never added to any saving. The state holds ids, counts and times only (I7).
//
// Two hints exist: `price-step` (built here) and `cold-return` (a later round adds its text and trigger the same way: a figure, the
// same `mayShow`, the same state and events).
import { priceFor, costOf, ctxOf, TTL_MS } from './telemetry.mjs';
import { SUMMARY_IN, summaryOutRange } from './summary.mjs';
import { HINT_IDS as KNOWN_IDS } from './core.mjs';

export const HINT_IDS = [...KNOWN_IDS];
export const HINT_DEFAULTS = { enabled: true, minUsd: 0.5, minShare: 0.05, ignoreLimit: 3, sleepDays: 30, off: [] };
const DAY_MS = 86400000;
const MAX_STATE_BYTES = 8192;
const MAX_STATE_READ = 65536;

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const fin = (v) => typeof v === 'number' && Number.isFinite(v);

// The `hints` section of a resolved config; a bad value takes its default (core's checks say so with an error; this is the
// belt for a config that never went through them), an unknown id in `off` is dropped.
export function hintConfig(cfg) {
  const h = isObj(cfg) && isObj(cfg.hints) ? cfg.hints : {};
  const D = HINT_DEFAULTS;
  return {
    enabled: typeof h.enabled === 'boolean' ? h.enabled : D.enabled,
    minUsd: fin(h.minUsd) && h.minUsd >= 0 && h.minUsd <= 100 ? h.minUsd : D.minUsd,
    minShare: fin(h.minShare) && h.minShare >= 0 && h.minShare <= 1 ? h.minShare : D.minShare,
    ignoreLimit: Number.isInteger(h.ignoreLimit) && h.ignoreLimit >= 1 && h.ignoreLimit <= 20 ? h.ignoreLimit : D.ignoreLimit,
    sleepDays: Number.isInteger(h.sleepDays) && h.sleepDays >= 1 && h.sleepDays <= 365 ? h.sleepDays : D.sleepDays,
    off: Array.isArray(h.off) ? h.off.filter((x, i, a) => HINT_IDS.includes(x) && a.indexOf(x) === i) : [],
  };
}

// ---------------------------------------------------------------- the state (<data>/hints/state.json)

const emptyRec = () => ({ shown: 0, followed: 0, ignored: 0, streak: 0, sleepUntil: null, lastShownAt: null, lastSession: null });
export const emptyHintState = () => ({ v: 1, hints: Object.fromEntries(HINT_IDS.map((id) => [id, emptyRec()])) });

const count = (v) => (Number.isInteger(v) && v >= 0 && v <= 1e9 ? v : 0);
const stamp = (v) => (fin(v) && v >= 0 ? v : null);
const sessionKey = (v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(v) ? v : null);
const cleanRec = (r) => {
  const x = isObj(r) ? r : {};
  return { shown: count(x.shown), followed: count(x.followed), ignored: count(x.ignored), streak: count(x.streak), sleepUntil: stamp(x.sleepUntil), lastShownAt: stamp(x.lastShownAt), lastSession: sessionKey(x.lastSession) };
};
// Only the known ids and fields survive; whatever else a file holds is dropped.
const cleanState = (s) => {
  const hints = isObj(s) && isObj(s.hints) ? s.hints : {};
  return { v: 1, hints: Object.fromEntries(HINT_IDS.map((id) => [id, cleanRec(Object.prototype.hasOwnProperty.call(hints, id) ? hints[id] : null)])) };
};

// Never throws: a missing, corrupt, wrong-version or oversized text is the empty state.
export function parseHintState(text) {
  try {
    if (typeof text !== 'string' || text.length > MAX_STATE_READ) return emptyHintState();
    const o = JSON.parse(text);
    if (!isObj(o) || o.v !== 1 || !isObj(o.hints)) return emptyHintState();
    return cleanState(o);
  } catch (err) {
    return emptyHintState();
  }
}

export function serializeHintState(state) {
  const text = JSON.stringify(cleanState(state));
  return text.length <= MAX_STATE_BYTES ? text : JSON.stringify(emptyHintState());
}

// Another process may have written meanwhile: per id the larger counters and the later sleep; the newer show decides the streak
// and the session (a tie goes to `mem`, the state of this process).
export function mergeHintStates(disk, mem) {
  if (!isObj(disk)) return isObj(mem) ? cleanState(mem) : emptyHintState();
  if (!isObj(mem)) return cleanState(disk);
  const a = cleanState(disk);
  const b = cleanState(mem);
  const out = emptyHintState();
  for (const id of HINT_IDS) {
    const x = a.hints[id];
    const y = b.hints[id];
    const base = (y.lastShownAt === null ? -1 : y.lastShownAt) >= (x.lastShownAt === null ? -1 : x.lastShownAt) ? y : x;
    out.hints[id] = {
      shown: Math.max(x.shown, y.shown),
      followed: Math.max(x.followed, y.followed),
      ignored: Math.max(x.ignored, y.ignored),
      streak: base.streak,
      sleepUntil: x.sleepUntil === null ? y.sleepUntil : y.sleepUntil === null ? x.sleepUntil : Math.max(x.sleepUntil, y.sleepUntil),
      lastShownAt: x.lastShownAt === null ? y.lastShownAt : y.lastShownAt === null ? x.lastShownAt : Math.max(x.lastShownAt, y.lastShownAt),
      lastSession: base.lastSession,
    };
  }
  return out;
}

// ---------------------------------------------------------------- the decision

// What the figure has to reach: the larger of `minUsd` and `minShare` of the session's cost (a bad session figure counts as 0).
export function budgetUsd(sessionUsd, conf) {
  const c = isObj(conf) ? conf : HINT_DEFAULTS;
  const s = fin(sessionUsd) && sessionUsd >= 0 ? sessionUsd : 0;
  return Math.max(c.minUsd, c.minShare * s);
}

// May the hint `id` be shown now? `{ ok, reason, budget }`; the reasons, in the order they are looked at: `disabled`, `off-for-id`,
// `not-interactive` (`claude -p`), `safe`, `no-figure` (no finite figure: no price or no step is known), `sleeping`,
// `shown-this-session`, `below-budget`. `ctx` is `{ interactive, safe }`.
export function mayShow({ id, figureUsd, sessionUsd, state, sessionId, now, conf, ctx }) {
  const c = isObj(conf) ? conf : HINT_DEFAULTS;
  const budget = budgetUsd(sessionUsd, c);
  const no = (reason) => ({ ok: false, reason, budget });
  if (c.enabled === false) return no('disabled');
  if (Array.isArray(c.off) && c.off.includes(id)) return no('off-for-id');
  if (!(isObj(ctx) && ctx.interactive === true)) return no('not-interactive');
  if (isObj(ctx) && ctx.safe === true) return no('safe');
  if (!fin(figureUsd)) return no('no-figure');
  const rec = cleanState(state).hints[id] || emptyRec();
  if (fin(now) && rec.sleepUntil !== null && now < rec.sleepUntil) return no('sleeping');
  if (sessionKey(sessionId) && rec.lastSession === sessionId) return no('shown-this-session');
  // a rounding step of a product (0.05 x 12 is 0.6000000000000001) does not make an equal figure fall short
  if (figureUsd + 1e-9 < budget) return no('below-budget');
  return { ok: true, reason: null, budget };
}

// The state after the hint was shown in `sessionId` (a new object; the given one is not changed).
export function noteShown(state, id, sessionId, now) {
  const s = cleanState(state);
  if (!HINT_IDS.includes(id)) return s;
  const r = s.hints[id];
  r.shown += 1;
  r.lastShownAt = stamp(now);
  r.lastSession = sessionKey(sessionId);
  return s;
}

// What the person did: `followed` (counts, and the streak starts over) or `ignored` (the streak grows; at `ignoreLimit` the hint
// sleeps `sleepDays` days and the streak starts over). `{ state, slept }`.
export function noteOutcome(state, id, outcome, now, conf) {
  const s = cleanState(state);
  if (!HINT_IDS.includes(id)) return { state: s, slept: false };
  const c = isObj(conf) ? conf : HINT_DEFAULTS;
  const r = s.hints[id];
  let slept = false;
  if (outcome === 'followed') {
    r.followed += 1;
    r.streak = 0;
  } else if (outcome === 'ignored') {
    r.ignored += 1;
    r.streak += 1;
    if (r.streak >= c.ignoreLimit && fin(now)) {
      r.sleepUntil = now + c.sleepDays * DAY_MS;
      r.streak = 0;
      slept = true;
    }
  }
  return { state: s, slept };
}

// ---------------------------------------------------------------- the `price-step` figure and text

const stepOfEntry = (p) => {
  const lp = isObj(p) ? p.longPrompt : null;
  if (!isObj(lp) || !Number.isInteger(lp.abovePromptTokens) || lp.abovePromptTokens <= 0) return null;
  if (!fin(lp.input) || !fin(p.input) || p.input <= 0) return null;
  const factor = Math.round((lp.input / p.input) * 1e4) / 1e4;
  return fin(factor) && factor > 1 ? { lo: lp.abovePromptTokens, factor } : null;
};

// The price step of a model: `{ lo, factor, source: 'card' | 'seed' }` (a request whose prompt is above `lo` costs `factor` times
// the price below it), or null. `cfg` is the EFFECTIVE config (the learned cards laid over the shipped tables: lib/modelcard.mjs
// `withCards`): a learned step is the entry's `longPrompt` (from `card.step`: the middle of its [lo, hi] interval and its factor)
// and wins; a learned card without a step leaves the seed's, kept under the entry's `seed`. No step, no price, an unknown model
// or no table: null. Never a test of a model name (I4): the table and the card say.
export function stepOf(cfg, model) {
  const r = resolveStep(cfg, model);
  return r ? r.step : null;
}

// The step with what prices it: `{ step, entry, base }`: the effective table entry's own price card (`base`, what a request below
// the step costs) and the entry that carries the step (`entry`: the learned entry itself, or the seed under a learned card that has
// no step yet).
function resolveStep(cfg, model) {
  try {
    const table = isObj(cfg) && isObj(cfg.stats) && isObj(cfg.stats.pricesPerMTok) ? cfg.stats.pricesPerMTok : null;
    if (!table || typeof model !== 'string') return null;
    const p = priceFor(model, table, undefined);
    if (!isObj(p)) return null;
    const base = cardOf(p);
    if (!base) return null;
    const own = stepOfEntry(p);
    if (own) return { step: { ...own, source: p.source === 'learned' ? 'card' : 'seed' }, entry: p, base };
    const seed = p.source === 'learned' && isObj(p.seed) ? stepOfEntry(p.seed) : null;
    return seed ? { step: { ...seed, source: 'seed' }, entry: p.seed, base } : null;
  } catch (err) {
    return null;
  }
}

const PRICE_KEYS = ['input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead'];
// The five per-million prices of an entry or of its long card, or null when one is missing or not a finite non-negative number.
const cardOf = (p) => (isObj(p) && PRICE_KEYS.every((k) => fin(p[k]) && p[k] >= 0) ? Object.fromEntries(PRICE_KEYS.map((k) => [k, p[k]])) : null);

// The prices a figure needs: `{ step, base, long }` (`base`: the effective card's prices, below the step; `long`: the long prices of
// the step's own source, the learned card's where it has a step, else the seed table's; null where that source gives only a
// factor), or null with no known step or no price. Never a test of a model name (I4).
export function stepPricing(cfg, model) {
  const r = resolveStep(cfg, model);
  return r ? { step: r.step, base: r.base, long: cardOf(r.entry.longPrompt) } : null;
}

const validStep = (step) => isObj(step) && fin(step.lo) && step.lo > 0 && fin(step.factor) && step.factor > 1;
const validPricing = (x) => isObj(x) && validStep(x.step) && isObj(x.base);
const aboveStep = (u, x) => validPricing(x) && isObj(u) && fin(ctxOf(u)) && ctxOf(u) > x.step.lo;

// What one request above the step costs at the step's long prices, each token kind at its own rate; where the source gave only a
// factor, the base cost times the factor. Null for a request at or under the step, or with no usable figure.
export function requestUsd(u, x) {
  if (!validPricing(x) || !isObj(u)) return null;
  const base = costOf(u, x.base);
  if (!aboveStep(u, x)) return fin(base) ? base : null;
  const usd = x.long ? costOf(u, x.long) : fin(base) ? base * x.step.factor : null;
  return fin(usd) ? usd : null;
}

// What one request above the step cost over the price below it: its cost at the long prices minus its cost at the base prices,
// per token kind (the base-times-(factor - 1) where only a factor is known). 0 for a request at or under the step or with nothing
// usable (never NaN or Infinity).
export function requestExtra(u, x) {
  if (!aboveStep(u, x)) return 0;
  const base = costOf(u, x.base);
  const extra = x.long ? costOf(u, x.long) - base : fin(base) ? base * (x.step.factor - 1) : null;
  return fin(extra) && extra > 0 ? extra : 0;
}

// The figure of a list of usages against one pricing; null without a valid pricing.
export function priceStepFigure(usages, x) {
  if (!validPricing(x) || !Array.isArray(usages)) return null;
  let sum = 0;
  for (const u of usages) sum += requestExtra(u, x);
  return sum;
}

// The status line of a crossed step: plain words, the model's id as the rest of the plugin names it, the step in thousands of
// tokens, the factor, the estimate to the cent, the way out. No path and no user text (I7). Null with no figure of at least a
// cent (no `$0.00` line) or no valid step.
export function priceStepText({ modelId, step, figureUsd, inputRatio }) {
  if (!validStep(step) || !fin(figureUsd)) return null;
  const usd = Number(figureUsd.toFixed(2));
  if (!(usd >= 0.01)) return null;
  const id = String(typeof modelId === 'string' ? modelId : '').replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 60);
  if (id === '') return null;
  const factor = Number((fin(inputRatio) && inputRatio > 1 ? inputRatio : step.factor).toFixed(1));
  // the ratio is of the INPUT price (the long input price over the base input price): other token kinds may rise by another ratio
  // the figure and the action come first (the status line is cut at the terminal's width), the explanation after; Claude Code
  // prefixes the line itself, so no name of the plugin's own
  return `About $${usd.toFixed(2)} extra so far (an estimate): /compact usually brings prompts under the ${Math.round(step.lo / 1000)}k-token price step of ${id}, where input costs ${factor}x.`;
}

// The ratio the text names: the step's own long INPUT price over the effective card's base input price, where both are known
// (a learned card's base against a seed step's long prices, or a user's own entry, can differ from the step's `factor`); else
// the step's factor, which is itself the input ratio of the entry that carries the step.
export function inputRatio(x) {
  if (!validPricing(x)) return null;
  if (x.long && fin(x.long.input) && fin(x.base.input) && x.base.input > 0) {
    const r = x.long.input / x.base.input;
    if (fin(r) && r > 1) return r;
  }
  return x.step.factor;
}

// ---------------------------------------------------------------- the `cold-return` figure and text

// How long a cache entry of this lifetime ('5m' | '1h') lives, in ms; null for an unknown lifetime.
export const cacheLifeMs = (ttl) => (ttl === '5m' || ttl === '1h' ? TTL_MS[ttl] : null);

// The ends of the range of a compaction at a cold return (the cold-return cost model): the summary written is the cheap, central or dear one, and
// POST tokens of the new conversation are written after it (40k central, 20k at the cheap end, 80k at the dear end). The advice
// rows (lib/advice.mjs `coldReturnFacts`) and the status line use this one table and `compactFirstUsd`.
export const COLD_ENDS = Object.freeze({ central: { s: 'central', post: 40000 }, hi: { s: 'cheap', post: 20000 }, lo: { s: 'dear', post: 80000 } });

const writePrice = (p, ttl) => (ttl === '1h' ? p.cacheWrite1h : p.cacheWrite5m);

// What compacting FIRST costs when the cache has lapsed (the cold-return cost model): the whole context N sent as plain input and 7,300 more
// tokens (priced at the card of N + 7,300), the summary written as output, then POST tokens written at the lifetime `ttl`
// (priced at the card of POST). `{ central, hi, lo }` in USD (`hi` = the cheap end, `lo` = the dear end), or null where any of
// the prices is missing.
export function compactFirstUsd({ model, ctx, ttl, prices }) {
  if (!(fin(ctx) && ctx > 0)) return null;
  const p1 = priceFor(model, prices, ctx + SUMMARY_IN);
  if (!p1) return null;
  const range = summaryOutRange(ctx);
  const out = {};
  for (const [k, e] of Object.entries(COLD_ENDS)) {
    const pp = priceFor(model, prices, e.post);
    if (!pp) return null;
    out[k] = (ctx * p1.input + SUMMARY_IN * p1.input + range[e.s] * p1.output + e.post * writePrice(pp, ttl)) / 1e6;
  }
  return fin(out.central) && fin(out.hi) && fin(out.lo) ? out : null;
}

// What starting over costs: the start prefix (`startCtx` tokens) written at the write price of the lifetime `ttl`, at the price card
// of that size. Null where the model has no price or the size is unknown. The one place of this figure (the status line and the
// advice rows both use it).
export function clearUsdOf({ model, startCtx, ttl, prices }) {
  if (!(fin(startCtx) && startCtx > 0)) return null;
  const ps = priceFor(model, prices, startCtx);
  const c = ps ? (startCtx * writePrice(ps, ttl)) / 1e6 : null;
  return fin(c) ? c : null;
}

// What the next message costs when it must write the context again, against the alternatives (all estimates, list prices, the
// card of each size, the cache write at the lifetime in force): `continueUsd` = ctx at the write price; `compactUsd` = compacting
// first (the central figure), only where it is cheaper than continuing at the central AND the dear end of its range is priced,
// else null; `clearUsd` = a fresh start of `startCtx` tokens (null when unknown; a new task, not a way to go on). `figureUsd` =
// continuing minus compacting first (null where compacting first is not offered: starting over is no way to go on with the same
// task, so it never makes a figure). Null with no usable price at all (never $0).
export function coldReturnCost({ model, ctx, ttl, prices, startCtx }) {
  if (cacheLifeMs(ttl) === null || !(fin(ctx) && ctx > 0)) return null;
  const px = priceFor(model, prices, ctx);
  if (!px) return null;
  const continueUsd = (ctx * writePrice(px, ttl)) / 1e6;
  if (!fin(continueUsd) || !(continueUsd > 0)) return null;
  const cf = compactFirstUsd({ model, ctx, ttl, prices });
  const compactUsd = cf && cf.central < continueUsd ? cf.central : null;
  const c = clearUsdOf({ model, startCtx, ttl, prices });
  const clearUsd = c !== null && c < continueUsd ? c : null;
  return { continueUsd, compactUsd, clearUsd, figureUsd: compactUsd !== null ? continueUsd - compactUsd : null };
}

const money = (v) => (v < 0.005 ? 'under $0.01' : `about $${v.toFixed(2)}`);

// The status line of a lapsed cache: plain words, the model's id as the rest of the plugin names it, what the next message
// writes, then the way to go on with the same task (compacting first: a summary replaces the conversation) and, where its figure is
// known, a new task (/clear drops the conversation), each worded as an estimate and never as a promise. No path and no user text
// (I7). Null with no compact-first figure to name, or no figure of at least a cent (no `$0.00` line).
export function coldReturnText({ modelId, ctx, continueUsd, compactUsd, clearUsd }) {
  if (!(fin(ctx) && ctx > 0) || !fin(continueUsd) || !(continueUsd >= 0.005) || !fin(compactUsd)) return null;
  const id = String(typeof modelId === 'string' ? modelId : '').replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 60);
  if (id === '') return null;
  const same = 'Same task: /compact first (a summary replaces the conversation).';
  const fresh = fin(clearUsd) ? ` New task: /clear, ${money(clearUsd)}.` : '';
  // both figures and the action come first (the line is cut at the terminal's width); no name of the plugin's own
  return `Cache expired: next message ${money(continueUsd)}, /compact first ${money(compactUsd)} (estimates). ${same}${fresh} Your next message writes about ${Math.round(ctx / 1000)}k tokens again (${id}).`;
}

// The `profile show` line: what the hints do now, in plain words.
export function hintsLine(cfg, { safe = false } = {}) {
  if (safe) return 'hints: off (safe)';
  const c = hintConfig(cfg);
  if (!c.enabled) return 'hints: off (hints.enabled false)';
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  const n = c.ignoreLimit <= 10 ? words[c.ignoreLimit] : String(c.ignoreLimit);
  const usd = `$${c.minUsd.toFixed(2)}`;
  const share = `${Number((c.minShare * 100).toFixed(1))}%`;
  return `hints: on (status line only, interactive sessions; shown when the figure is at least max(${usd}, ${share} of the session); once per session; ${n} ${c.ignoreLimit === 1 ? 'ignore' : 'ignores'} -> ${c.sleepDays} ${c.sleepDays === 1 ? 'day' : 'days'})`;
}

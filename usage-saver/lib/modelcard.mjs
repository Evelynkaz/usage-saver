// 0.5.0 WP5 round 2: the learned model card library (WP5-PLAN sections 2 and 3), pure.
//
// A card is what the plugin has learned about one model id from Claude Code itself: the window and firing point it
// reported at start, whether it has a name and a price for the model, the TTL split and effort it saw, the stub
// verdict per Claude Code version, and the price card fitted from Claude Code's own session cost figure and the
// per-request token counts. The class (price-page read share) is derived from the fitted prices, never from a name.
//
// Pure: no file system, no clock (every time comes in as `ctx.now`, milliseconds), no environment, nothing thrown
// on bad input. A card holds numbers, enum words, version strings and the clipped id only (invariant I7): no path,
// no text of the user. Nothing here writes a model, an effort or a thinking setting; it only reads what it is given.
//
// The mod drives it (rounds 4a, 4b), the hooks and scripts read it through `withCards` (round 3). Nothing wires it
// yet. Sources are named, never quoted: R5X (price-fit, intervals), R4H section 7 (the Haiku 5.5 step), DTS
// (the engine's type file, what the mod can read), P1 (the start observation).
import { hashKey } from './core.mjs';
import { PRICE_CLASSES, familyOf, normalizeModelId, resolveModelId } from './policy.mjs';
import { modelStr, priceFor } from './telemetry.mjs';

export const CARD_SCHEMA = 1;
export const CARDS_DIR = 'models';
export const MAX_CARDS = 64;
export const KEEP_INTERVALS = 12;
export const MAX_ROWS = 64;
export const STALE_MS = 30 * 86400000;
export const TOL_REL = 1e-6;
export const TOL_ABS = 1e-9;
// What every price-page model obeys (R3 section 1a, F8): a 5m write costs 1.25x input, a 1h write 2x, output 5x.
export const TIE = Object.freeze({ w5: 1.25, w1: 2, out: 5 });
// The worst read share on the price page (R5X Q2d): the keep-alive guard's card where Claude Code is seen to price a
// model nobody has a price for. It gives a share, never a dollar figure.
export const BOUND_CARD = Object.freeze({ input: 1, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, output: 5 });
// One interval per request, closed on Claude Code's own figure after the step (P3); false = one per measure.
export const PER_STEP_COST = true;

export const MAX_CARD_BYTES = 16384;
const MAX_SPELLINGS = 8;
const MAX_ANSWERED = 4;
const MAX_VERSIONS = 8;
const MAX_MISSES = 4;
const MAX_STEP_CAND = 16;
const CONTEST_REL = 1e-4;
const COLS = ['in', 'w5', 'w1', 'cr', 'out'];
// The bound of a price in a card file ($ per MTok): the bound of the config's price entries (core.mjs ENTRY_CHECKS).
const MAX_PRICE = 10000;
// The ids the stub answer was probed on (hooks/mod.mjs STUB_MODELS and lib/compact.mjs STUB_PROBED_MODELS: a test
// keeps the three lists equal). Seeds of the stub gate: stub quality loss is behaviour no first-use check can see.
export const STUB_SEED_IDS = Object.freeze(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-mythos-5-2', 'claude-opus-4-8']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const nn = (v) => (fin(v) && v >= 0 ? v : null);
const KEY_RE = /^[a-z0-9][a-z0-9_.:+-]{0,79}$/;
const VER_RE = /^[A-Za-z0-9._+-]{1,24}$/;
const WORD_RE = /^[a-z0-9-]{1,24}$/;
const verOf = (v) => (typeof v === 'string' && VER_RE.test(v) ? v : null);
const wordOf = (v) => (typeof v === 'string' && WORD_RE.test(v) ? v : null);
const nowOf = (ctx) => (isObj(ctx) && fin(ctx.now) && ctx.now >= 0 ? ctx.now : 0);
const cloneC = (c) => JSON.parse(JSON.stringify(c));
const verKey = (ctx) => (isObj(ctx) && verOf(ctx.ccVersion)) || 'unknown';

// ---------------------------------------------------------------- key, file name, empty card

// The key of every per-model table of the plugin: the syntactic normaliser of policy.mjs, nothing looked up (T5).
// Null when the raw value is not a model id the plugin would keep (a string of letters, digits and . _ : + -, 80 at most).
export function cardKey(raw) {
  if (typeof raw !== 'string') return null;
  const k = normalizeModelId(raw);
  return k && KEY_RE.test(k) ? k : null;
}

// A raw spelling of a model id as it may be kept (I7): the clipped id (an ARN reduced to its last segment), no white
// space, and it reduces to a key. Null for anything else.
const spelling = (raw) => {
  const m = modelStr(raw, 80);
  return m && !/\s/.test(m) && cardKey(m) ? m : null;
};

// `<hash>.json` inside CARDS_DIR of a data folder; the hash is unsalted, so hooks and scripts find the file without
// the telemetry salt (L5).
export function cardFileName(key) {
  const k = cardKey(key);
  return k ? `${hashKey(k)}.json` : null;
}

const emptyKnows = () => ({ window: null, price: null, label: null });

export function emptyCard(raw, ctx) {
  const key = cardKey(raw);
  if (!key) return null;
  const now = nowOf(ctx);
  const sp = spelling(raw);
  return {
    v: CARD_SCHEMA,
    key,
    id: sp || key,
    spellings: sp ? [sp] : [],
    answeredAs: [],
    firstSeen: now,
    lastSeen: now,
    ccVersion: isObj(ctx) ? verOf(ctx.ccVersion) : null,
    window: null,
    threshold: null,
    ccKnows: emptyKnows(),
    ttlSeen: { '5m': 0, '1h': 0, none: 0 },
    effortSeen: false,
    exceededAt: null,
    card: null,
    step: null,
    seedOk: {},
    pending: [],
    class: null,
    stub: {},
    contaminated: 0,
    misses: [],
    missRun: 0,
    stepCand: [],
  };
}

// ---------------------------------------------------------------- parse, serialize

const bad = Symbol('bad');
const optObj = (v) => (v === undefined || v === null ? null : isObj(v) ? v : bad);
const optArr = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : bad);

function parseIv(x, withRel) {
  if (!isObj(x)) return null;
  const o = {};
  for (const k of ['in', 'cw5', 'cw1', 'cr', 'out', 'usd', 'minPrompt', 'maxPrompt', 'at']) {
    const v = nn(x[k]);
    if (v === null) return null;
    o[k] = v;
  }
  o.ccVersion = verOf(x.ccVersion);
  if (withRel) {
    if (!fin(x.rel)) return null;
    o.rel = x.rel;
  }
  return o;
}

function parseLearned(x) {
  if (!isObj(x)) return null;
  const o = {};
  for (const k of COLS) {
    const v = nn(x[k]);
    if (v === null || v > MAX_PRICE) return null;
    o[k] = v;
  }
  if (!(o.in > 0)) return null;
  if (x.fit === 'tied' && !(o.cr < o.in)) return null;
  if (!['tied', 'free'].includes(x.fit) || !['provisional', 'validated', 'contested'].includes(x.status) || !['cc-cost', 'cc-default'].includes(x.source)) return null;
  o.fit = x.fit;
  o.status = x.status;
  o.source = x.source;
  o.n = Number.isInteger(x.n) && x.n >= 0 ? x.n : 0;
  o.maxResidual = nn(x.maxResidual) || 0;
  o.inferred = Array.isArray(x.inferred) ? COLS.filter((c) => x.inferred.includes(c)) : [];
  o.validatedAt = nn(x.validatedAt);
  o.ccVersion = verOf(x.ccVersion);
  o.fitMaxPrompt = nn(x.fitMaxPrompt) || 0;
  return o;
}

const newest = (obj, max) => Object.fromEntries(Object.entries(obj).sort((a, b) => a[1].at === undefined ? a[1] - b[1] : a[1].at - b[1].at).slice(-max));

// A parsed, clipped card from text or an object, or null (wrong shape, wrong schema, bad key). Never throws.
function norm(o) {
  if (!isObj(o) || o.v !== CARD_SCHEMA) return null;
  const key = cardKey(o.key);
  if (!key || key !== o.key) return null;
  const containers = [o.window, o.threshold, o.ccKnows, o.ttlSeen, o.card, o.step, o.seedOk, o.class, o.stub].map(optObj);
  const lists = [o.spellings, o.answeredAs, o.pending, o.misses, o.stepCand, o.card && o.card.inferred].map(optArr);
  if (containers.includes(bad) || lists.slice(0, 5).includes(bad)) return null;
  const [w, th, ck, ttl, lc, st, so, cl, sb] = containers;
  const out = emptyCard(key, { now: nn(o.firstSeen) || 0 });
  // an id or spelling is kept only when it spells THIS key (I7: nothing else rides in a card)
  const spells = (s) => {
    const m = spelling(s);
    return m && cardKey(m) === key ? m : null;
  };
  out.id = spells(o.id) || key;
  const sp = [];
  for (const s of lists[0]) {
    const m = spells(s);
    if (m && !sp.includes(m)) sp.push(m);
  }
  out.spellings = sp.slice(0, MAX_SPELLINGS);
  const an = [];
  for (const s of lists[1]) {
    const k = cardKey(s);
    if (k && !an.includes(k)) an.push(k);
  }
  out.answeredAs = an.slice(0, MAX_ANSWERED);
  out.firstSeen = nn(o.firstSeen) || 0;
  out.lastSeen = nn(o.lastSeen) || 0;
  out.ccVersion = verOf(o.ccVersion);
  if (w && fin(w.tokens) && w.tokens >= 1 && nn(w.at) !== null && ['session', 'agent'].includes(w.from)) out.window = { tokens: Math.round(w.tokens), at: w.at, from: w.from };
  if (th && nn(th.at) !== null) {
    out.threshold = {
      tokens: nn(th.tokens),
      raw: nn(th.raw),
      offset: nn(th.offset),
      source: wordOf(th.source),
      autoOn: typeof th.autoOn === 'boolean' ? th.autoOn : null,
      at: th.at,
      ccVersion: verOf(th.ccVersion),
    };
  }
  if (ck) for (const k of ['window', 'price', 'label']) out.ccKnows[k] = typeof ck[k] === 'boolean' ? ck[k] : null;
  if (ttl) for (const k of ['5m', '1h', 'none']) out.ttlSeen[k] = Number.isInteger(ttl[k]) && ttl[k] >= 0 ? ttl[k] : 0;
  out.effortSeen = o.effortSeen === true;
  out.exceededAt = nn(o.exceededAt);
  out.card = parseLearned(lc);
  if (st && nn(st.lo) !== null && nn(st.hi) !== null && st.hi > st.lo && fin(st.factor) && st.factor > 1) out.step = { lo: st.lo, hi: st.hi, factor: st.factor, n: Number.isInteger(st.n) && st.n >= 1 ? st.n : 1 };
  if (so) {
    const m = {};
    for (const [v, at] of Object.entries(so)) if (verOf(v) && nn(at) !== null) m[v] = at;
    out.seedOk = newest(m, MAX_VERSIONS);
  }
  out.pending = lists[2].map((x) => parseIv(x, false)).filter(Boolean).sort((a, b) => a.at - b.at).slice(-KEEP_INTERVALS);
  if (cl && nn(cl.at) !== null) out.class = { value: PRICE_CLASSES.includes(cl.value) ? cl.value : null, readShare: nn(cl.readShare), at: cl.at };
  if (sb) {
    const m = {};
    for (const [v, e] of Object.entries(sb)) if (verOf(v) && isObj(e) && ['verified', 'failed'].includes(e.verdict) && nn(e.at) !== null) m[v] = { verdict: e.verdict, at: e.at, check: wordOf(e.check) || 'unknown' };
    out.stub = newest(m, MAX_VERSIONS);
  }
  out.contaminated = Number.isInteger(o.contaminated) && o.contaminated >= 0 ? o.contaminated : 0;
  out.misses = lists[3].map((x) => parseIv(x, true)).filter(Boolean).slice(-MAX_MISSES);
  out.missRun = Number.isInteger(o.missRun) && o.missRun >= 0 ? Math.min(o.missRun, 999) : 0;
  out.stepCand = lists[4].filter((x) => isObj(x) && nn(x.lo) !== null && nn(x.hi) !== null && fin(x.f) && x.f > 1).map((x) => ({ lo: x.lo, hi: x.hi, f: x.f })).slice(0, MAX_STEP_CAND);
  return out;
}

export function parseCard(input) {
  try {
    let o = input;
    if (typeof input === 'string') {
      if (input.length > 4 * MAX_CARD_BYTES) return null;
      o = JSON.parse(input);
    }
    return norm(o);
  } catch {
    return null;
  }
}

// The file text of a card, at most MAX_CARD_BYTES: when a card is too big the oldest parts go first (step
// candidates, misses, half the intervals, spellings, all intervals); null when it cannot fit or is not a card.
export function serializeCard(card) {
  try {
    const c = norm(card);
    if (!c) return null;
    const fits = () => new TextEncoder().encode(JSON.stringify(c)).length <= MAX_CARD_BYTES;
    const steps = [() => { c.stepCand = []; }, () => { c.misses = []; }, () => { c.pending = c.pending.slice(-6); }, () => { c.spellings = c.spellings.slice(0, 4); c.stub = newest(c.stub, 4); }, () => { c.pending = []; }];
    for (const s of [() => {}, ...steps]) {
      s();
      if (fits()) return JSON.stringify(c);
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- merge

const newerBy = (a, b) => (a && b ? (b.at >= a.at ? b : a) : b || a || null);

function rankOf(c) {
  const s = c.card && c.card.status;
  return s === 'validated' ? 3 : s === 'provisional' ? 2 : s === 'contested' ? 1 : 0;
}

// Read-merge-write (section 2.4): `disk` is the file as read, `mem` the process's card. Two processes racing lose at
// most one update; nothing a card drives is irreversible. A contested or provisional card never replaces a validated one.
export function mergeCards(disk, mem) {
  try {
    const a = norm(disk);
    const b = norm(mem);
    if (!a) return b;
    if (!b) return a;
    if (a.key !== b.key) return b;
    const newer = b.lastSeen >= a.lastSeen ? b : a;
    const older = newer === b ? a : b;
    const ra = rankOf(a);
    const rb = rankOf(b);
    let win;
    // a contested and a provisional card of one key: the newer one wins (a process's own contest is not undone by the
    // provisional card it wrote earlier); a validated card beats both
    if (ra !== rb) win = Math.min(ra, rb) === 1 && Math.max(ra, rb) === 2 ? newer : ra > rb ? a : b;
    else if (ra === 3) win = a.card.validatedAt > b.card.validatedAt ? a : b;
    else if (ra === 2) win = a.card.n > b.card.n ? a : b;
    else win = b;
    const out = cloneC(newer);
    out.id = newer.id;
    out.spellings = [...new Set([...older.spellings, ...newer.spellings])].slice(0, MAX_SPELLINGS);
    out.answeredAs = [...new Set([...older.answeredAs, ...newer.answeredAs])].slice(0, MAX_ANSWERED);
    out.firstSeen = Math.min(a.firstSeen, b.firstSeen);
    out.lastSeen = Math.max(a.lastSeen, b.lastSeen);
    out.window = newerBy(a.window, b.window);
    out.threshold = newerBy(a.threshold, b.threshold);
    for (const k of ['window', 'label']) out.ccKnows[k] = newer.ccKnows[k] !== null ? newer.ccKnows[k] : older.ccKnows[k];
    out.ccKnows.price = a.ccKnows.price === true || b.ccKnows.price === true ? true : newer.ccKnows.price !== null ? newer.ccKnows.price : older.ccKnows.price;
    for (const k of ['5m', '1h', 'none']) out.ttlSeen[k] = Math.max(a.ttlSeen[k], b.ttlSeen[k]);
    out.effortSeen = a.effortSeen || b.effortSeen;
    out.exceededAt = a.exceededAt === null ? b.exceededAt : b.exceededAt === null ? a.exceededAt : Math.min(a.exceededAt, b.exceededAt);
    out.card = win.card;
    out.step = win.step;
    out.class = win.class;
    out.misses = win.misses;
    out.missRun = win.missRun;
    out.stepCand = win.stepCand;
    out.contaminated = Math.max(a.contaminated, b.contaminated);
    const byAt = new Map();
    for (const p of [...a.pending, ...b.pending]) byAt.set(p.at, p);
    out.pending = [...byAt.values()].sort((x, y) => x.at - y.at).slice(-KEEP_INTERVALS);
    // a contested winner restarts learning: it keeps its own (reset) history, not the older card's intervals
    if (win.card && win.card.status === 'contested') out.pending = win.pending.slice(-KEEP_INTERVALS);
    out.seedOk = { ...a.seedOk };
    for (const [v, at] of Object.entries(b.seedOk)) out.seedOk[v] = Math.max(at, out.seedOk[v] || 0);
    out.stub = {};
    for (const v of new Set([...Object.keys(a.stub), ...Object.keys(b.stub)])) {
      const x = a.stub[v];
      const y = b.stub[v];
      if (x && y) out.stub[v] = x.verdict !== y.verdict ? (x.verdict === 'failed' ? x : y) : y.at >= x.at ? y : x;
      else out.stub[v] = x || y;
    }
    out.stub = newest(out.stub, MAX_VERSIONS);
    out.seedOk = newest(out.seedOk, MAX_VERSIONS);
    return norm(out);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- class, standing, facts

// The price class of a read share (cache-read price / input price): the class whose geometric neighbourhood holds it.
// r025 for 0.025/sqrt2 <= s < sqrt(0.025 x 0.05), r05 up to sqrt(0.05 x 0.1), r10 up to 0.1 x sqrt2 (excluded), else
// null (a ratio nobody's price page has: no class).
const CUTS = [0.025 / Math.SQRT2, Math.sqrt(0.025 * 0.05), Math.sqrt(0.05 * 0.1), 0.1 * Math.SQRT2];
export function classOf(share) {
  if (!fin(share) || share < CUTS[0] || share >= CUTS[3]) return null;
  return share < CUTS[1] ? 'r025' : share < CUTS[2] ? 'r05' : 'r10';
}

const isCard = (c) => isObj(c) && typeof c.key === 'string' && cardKey(c.key) === c.key;
const learnedOf = (c) => (isObj(c) && isObj(c.card) && fin(c.card.in) && c.card.in > 0 ? c.card : null);

// What a decision may do with a card's fitted prices: 'fresh' (validated, this Claude Code version, under 30 days),
// 'stale' (validated but older or from another version: a prior, below the seed), 'provisional', 'contested' (ignored),
// 'cc-default' (Claude Code priced it at another model's rates: never a class, never a price), 'none'.
export function effective(card, ctx) {
  const lc = learnedOf(card);
  if (!lc) return 'none';
  if (lc.source === 'cc-default') return 'cc-default';
  if (lc.status === 'contested') return 'contested';
  if (lc.status !== 'validated') return 'provisional';
  const c = isObj(ctx) ? ctx : {};
  const ver = verOf(c.ccVersion);
  if (ver && lc.ccVersion && lc.ccVersion !== ver) return 'stale';
  if (fin(c.now) && fin(lc.validatedAt) && c.now - lc.validatedAt >= STALE_MS) return 'stale';
  return 'fresh';
}

// The facts a decision reads besides prices (window, firing point, offset, what Claude Code knows, TTL split, ...).
// `ctx` ({ now, ccVersion }, optional) is passed to `effective`: with it a stale card (another Claude Code version, over
// 30 days) gives no class, as `withCards` ranks it below the seed; without it staleness is not judged (the scripts).
export function cardFacts(card, ctx) {
  const c = isObj(card) ? card : {};
  const w = isObj(c.window) ? c.window : null;
  const th = isObj(c.threshold) ? c.threshold : null;
  const k = isObj(c.ccKnows) ? c.ccKnows : {};
  const b = (v) => (typeof v === 'boolean' ? v : null);
  return {
    key: typeof c.key === 'string' ? c.key : null,
    window: w && fin(w.tokens) ? w.tokens : null,
    windowFrom: w && ['session', 'agent'].includes(w.from) ? w.from : null,
    threshold: th && fin(th.tokens) ? th.tokens : null,
    thresholdRaw: th && fin(th.raw) ? th.raw : null,
    offset: th && fin(th.offset) ? th.offset : null,
    source: th && typeof th.source === 'string' ? th.source : null,
    autoOn: th && typeof th.autoOn === 'boolean' ? th.autoOn : null,
    ccKnows: { window: b(k.window), price: b(k.price), label: b(k.label) },
    ttlSeen: { '5m': 0, '1h': 0, none: 0, ...(isObj(c.ttlSeen) ? c.ttlSeen : {}) },
    effortSeen: c.effortSeen === true,
    exceededAt: fin(c.exceededAt) ? c.exceededAt : null,
    ccVersion: typeof c.ccVersion === 'string' ? c.ccVersion : null,
    // only a card that speaks (validated, not contested, not cc-default) gives a class, whatever a file carries
    class: isObj(c.class) && PRICE_CLASSES.includes(c.class.value) && (isObj(ctx) ? ['fresh'] : ['fresh', 'stale']).includes(effective(c, ctx)) ? c.class.value : null,
    stub: isObj(c.stub) ? c.stub : {},
  };
}

// The keep-alive guard may use the price-page bound only where Claude Code was seen to price the model (a measure
// without hasUnknownPrice) and knows it (a window and a label).
export function boundAllowed(facts) {
  return isObj(facts) && isObj(facts.ccKnows) && facts.ccKnows.price === true && facts.ccKnows.window !== false && facts.ccKnows.label !== false;
}

// One line for the doctor and `profile cell`: words and numbers only.
export function describeCard(card, ctx) {
  if (!isCard(card)) return 'no card';
  const lc = learnedOf(card);
  const lead = `${card.key}:`;
  const extra = [];
  const w = cardFacts(card);
  if (w.window !== null) extra.push(`window ${w.window}`);
  if (w.threshold !== null) extra.push(`threshold ${w.threshold}`);
  const tail = extra.length ? `, ${extra.join(', ')}` : '';
  if (!lc) return `${lead} price not learned yet${tail}`;
  const share = lc.cr / lc.in;
  const st = effective(card, ctx);
  if (st === 'cc-default') return `${lead} priced by Claude Code at another model's rates (not used)${tail}`;
  if (st === 'contested') return `${lead} contested (not used), n ${lc.n}${tail}`;
  if (st === 'provisional') return `${lead} learning: ${Math.min(lc.n, 3)} of 3 intervals (not used yet)${tail}`;
  const cls = classOf(share);
  const note = lc.inferred.length ? `, ${lc.inferred.join(' ')} inferred` : '';
  return `${lead} class ${cls || 'none'} (learned, ${lc.status}${st === 'stale' ? ', stale' : ''}, n ${lc.n}, ${lc.fit} fit), read share ${Number(share.toPrecision(4))}${note}${tail}`;
}

// ---------------------------------------------------------------- effective config

// The user wrote exactly `path` (`models.<key>` / `stats.pricesPerMTok.<key>`: whole entries of a keyed map, marked per
// key by core's merge). Never a prefix test: the user key `claude-x.1` is not the user's entry for `claude-x` (review F5).
const hasExplicit = (explicit, path) => isObj(explicit) && has(explicit, path);

// Did the user write `<base>.<key>` (or under it)? Also under the table key the id resolves to: a user entry for
// `claude-opus-4-8` is the user's price for `my-claude-opus-4-8-deploy` too (I5; review F6).
const userSet = (explicit, base, key, table) => {
  if (hasExplicit(explicit, `${base}.${key}`)) return true;
  const rk = isObj(table) ? resolveModelId(key, table) : null;
  return !!rk && rk !== key && hasExplicit(explicit, `${base}.${rk}`);
};

const stepAbove = (step) => Math.floor((step.lo + step.hi) / 2);
const stepFactor = (step, prompt) => (isObj(step) && fin(prompt) && prompt > stepAbove(step) ? step.factor : 1);

const tableEntryOf = (card) => {
  const lc = card.card;
  const e = { input: lc.in, output: lc.out, cacheWrite5m: lc.w5, cacheWrite1h: lc.w1, cacheRead: lc.cr };
  if (isObj(card.step) && card.step.factor > 1 && fin(card.step.lo) && fin(card.step.hi)) {
    const f = card.step.factor;
    e.longPrompt = { abovePromptTokens: stepAbove(card.step), input: lc.in * f, output: lc.out * f, cacheWrite5m: lc.w5 * f, cacheWrite1h: lc.w1 * f, cacheRead: lc.cr * f };
  }
  e.source = 'learned';
  e.status = lc.status;
  return e;
};

// The config with its `models` and `stats.pricesPerMTok` tables overlaid by the cards (section 2.5). A copy: the input
// (the parsed config, the shipped defaults, a cached policy) is never changed. Per key, class:
//   a user entry (`explicit['models.<key>']`)  >  a fresh learned card  >  the seed entry  >  a stale learned card
// and the price likewise with `stats.pricesPerMTok.<key>`. A cc-default, contested or provisional card gives neither.
export function withCards(cfg, explicit, cards, ctx) {
  try {
    if (!isObj(cfg)) return cfg;
    const models = { ...(isObj(cfg.models) ? cfg.models : {}) };
    const prices = { ...(isObj(cfg.stats) && isObj(cfg.stats.pricesPerMTok) ? cfg.stats.pricesPerMTok : {}) };
    const out = { ...cfg, models, stats: { ...(isObj(cfg.stats) ? cfg.stats : {}), pricesPerMTok: prices } };
    // The user's own `models` entries say so (`source: 'user'`, read by policy.modelInfo as classSource): they win over a
    // card and a seed (I5) and describe themselves as "your models entry".
    for (const [k, e] of Object.entries(models)) if (isObj(e) && hasExplicit(explicit, `models.${k}`)) models[k] = { ...e, source: 'user' };
    const list = cards instanceof Map ? [...cards.values()] : cards && typeof cards[Symbol.iterator] === 'function' && typeof cards !== 'string' ? [...cards] : [];
    for (const card of list) {
      if (!isCard(card)) continue;
      const st = effective(card, ctx);
      // a two-interval fit is always exact, so a provisional card absorbs any contamination: only validated cards speak
      if (!['fresh', 'stale'].includes(st)) continue;
      const key = card.key;
      const lc = learnedOf(card);
      const fresh = st === 'fresh';
      if (!userSet(explicit, 'models', key, cfg.models)) {
        const cls = classOf(lc.cr / lc.in);
        const rk = resolveModelId(key, cfg.models);
        const seed = cls && rk && isObj(cfg.models) && has(cfg.models, rk) && isObj(cfg.models[rk]) && PRICE_CLASSES.includes(cfg.models[rk].class);
        if (cls && (fresh || !seed)) {
          const fam = (has(models, key) && isObj(models[key]) && models[key].family) || familyOf(key);
          const was = seed ? cfg.models[rk] : null;
          models[key] = { ...(fam ? { family: fam } : {}), class: cls, source: 'learned', ...(fresh ? {} : { status: 'stale' }), ...(was ? { seed: { family: was.family, class: was.class } } : {}) };
        }
      }
      if (!userSet(explicit, 'stats.pricesPerMTok', key, isObj(cfg.stats) ? cfg.stats.pricesPerMTok : null)) {
        const seed = priceFor(key, isObj(cfg.stats) ? cfg.stats.pricesPerMTok : null) !== null;
        if (fresh || !seed) {
          const was = priceFor(key, isObj(cfg.stats) ? cfg.stats.pricesPerMTok : null);
          prices[key] = { ...tableEntryOf(card), ...(was ? { seed: was } : {}) };
        }
      }
    }
    return out;
  } catch {
    return cfg;
  }
}

// Where the price of a key comes from in an effective config (the one `withCards` returned): 'user' (the user's own
// `stats.pricesPerMTok` entry, I5), 'learned' (a card), 'seed' (the shipped table), or 'none'. A word, for the heartbeat.
export function priceSourceOf(cfg, explicit, key) {
  try {
    const table = isObj(cfg) && isObj(cfg.stats) && isObj(cfg.stats.pricesPerMTok) ? cfg.stats.pricesPerMTok : null;
    const k = cardKey(key);
    if (!table || !k) return 'none';
    if (userSet(explicit, 'stats.pricesPerMTok', k, table)) return priceFor(k, table) ? 'user' : 'none';
    const p = priceFor(k, table);
    if (!p) return 'none';
    return p.source === 'learned' ? 'learned' : 'seed';
  } catch {
    return 'none';
  }
}

// ---------------------------------------------------------------- reading the card files (hooks and scripts)

// The path of a card file inside a data folder: `<dataDir>/models/<hash>.json` (the library imports no path module: the
// separator is the one the folder already ends with, else '/', which every platform's file calls accept).
const cardPath = (dataDir, file) => {
  const sep = /[\\/]/.test(dataDir) && dataDir.lastIndexOf('\\') > dataDir.lastIndexOf('/') ? '\\' : '/';
  return `${dataDir.replace(/[\\/]+$/, '')}${sep}${CARDS_DIR}${sep}${file}`;
};

// The one card of `key` stored in a data folder, or null: no folder, no file, an unreadable or corrupt or oversized file,
// or a card whose own key is another model's (a misplaced or hostile file). `readText(path)` is injected (it may throw);
// nothing is thrown, nothing of the file text goes anywhere (I7). Sync: the hooks and the scripts read with it.
export function readCard(dataDir, key, readText) {
  try {
    const k = cardKey(key);
    const file = k ? cardFileName(k) : null;
    if (!file || typeof dataDir !== 'string' || dataDir === '' || typeof readText !== 'function') return null;
    const text = readText(cardPath(dataDir, file));
    const c = typeof text === 'string' ? parseCard(text) : null;
    return isCard(c) && c.key === k ? c : null;
  } catch {
    return null;
  }
}

// Every valid card of a data folder, in file-name order, at most MAX_CARDS (the scripts: profile, doctor). `readText` and
// `listDir(dir)` are injected (`listDir` returns the names or null; either may throw). A file counts only under the name
// its own key gives (one file per model); anything else is skipped. Never throws.
export function scriptCards(dataDir, { readText, listDir } = {}) {
  try {
    if (typeof dataDir !== 'string' || dataDir === '' || typeof readText !== 'function' || typeof listDir !== 'function') return [];
    const names = listDir(cardPath(dataDir, '').replace(/[\\/]$/, ''));
    if (!Array.isArray(names)) return [];
    const out = [];
    for (const name of names.filter((n) => typeof n === 'string' && /^[0-9a-f]{16}\.json$/.test(n)).sort()) {
      if (out.length >= MAX_CARDS) break;
      let text;
      try {
        text = readText(cardPath(dataDir, name));
      } catch {
        continue;
      }
      const c = typeof text === 'string' ? parseCard(text) : null;
      if (isCard(c) && cardFileName(c.key) === name) out.push(c);
    }
    return out;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- stub gate

const REFUSED = Object.freeze({ ok: false, reason: 'model-not-probed' });

// May the stub answer (cold cut, onAuto stub, re-stub) run on this model? A failed verdict for (key, this Claude Code
// version) refuses it; a probed id is ok; an id the user listed in `compaction.stubModelsExtra` is ok; anything else
// is not probed (spec R5.4; ruling L3). Returns { ok, reason }.
export function stubGate(key, cfg, card, ccVersion) {
  const k = cardKey(key);
  if (!k) return { ...REFUSED };
  const v = verOf(ccVersion);
  const e = v && isCard(card) && card.key === k && isObj(card.stub) && isObj(card.stub[v]) ? card.stub[v] : null;
  if (e && e.verdict === 'failed') return { ok: false, reason: 'model-failed-here' };
  if (STUB_SEED_IDS.includes(k)) return { ok: true, reason: 'seed' };
  const extra = isObj(cfg) && isObj(cfg.compaction) && Array.isArray(cfg.compaction.stubModelsExtra) ? cfg.compaction.stubModelsExtra : [];
  if (extra.some((x) => cardKey(x) === k)) return { ok: true, reason: 'extra' };
  return { ...REFUSED };
}

// The card with its stub verdict for one Claude Code version (newest 8 versions kept). A failed verdict stays failed.
// A bad card, version or verdict gives the card back unchanged.
export function setStubVerdict(card, ccVersion, verdict, ctx, check) {
  try {
    const v = verOf(ccVersion);
    if (!isCard(card) || !v || !['verified', 'failed'].includes(verdict)) return card;
    const c = cloneC(card);
    c.stub = isObj(c.stub) ? c.stub : {};
    if (c.stub[v] && c.stub[v].verdict === 'failed') return card;
    c.stub[v] = { verdict, at: nowOf(ctx), check: wordOf(check) || 'unknown' };
    c.stub = newest(c.stub, MAX_VERSIONS);
    return c;
  } catch {
    return card;
  }
}

// ---------------------------------------------------------------- observations (what Claude Code reports)

const NONE = (skipped) => ({ changed: false, dirty: false, events: [], ...(skipped ? { skipped } : {}) });

// Everything a decision or a file can read from a card, without the clock-like fields: two cards with an equal
// signature are not worth another write.
const signature = (c) => {
  if (!c) return 'null';
  const { lastSeen, ccVersion, firstSeen, ...rest } = c;
  const strip = (o) => (o ? { ...o, at: undefined, ccVersion: undefined } : o);
  return JSON.stringify({ ...rest, window: strip(rest.window), threshold: strip(rest.threshold) });
};

// Claude Code does not know the model when it said so in any one way (no price, no window, no label): it then prices
// the model at another model's rates (section 3.5), whatever a measure without hasUnknownPrice seemed to say.
const isCcDefault = (k) => k.price === false || k.window === false || k.label === false;
const ccWhy = (k) => (k.price === false ? 'hasUnknownPrice' : 'unknown-model');

// A learned card is cc-default when Claude Code is not seen to price the model (section 3.5): derived from ccKnows.
function syncSource(c, events) {
  const lc = c.card;
  if (!lc) return;
  const want = isCcDefault(c.ccKnows) ? 'cc-default' : 'cc-cost';
  if (lc.source === want) return;
  lc.source = want;
  if (want === 'cc-default') events.push({ kind: 'cc-default', key: c.key, why: ccWhy(c.ccKnows) });
}

function touch(c, raw, ctx) {
  c.lastSeen = Math.max(c.lastSeen, nowOf(ctx));
  const v = isObj(ctx) ? verOf(ctx.ccVersion) : null;
  if (v) c.ccVersion = v;
  const sp = spelling(raw);
  if (sp && !c.spellings.includes(sp) && c.spellings.length < MAX_SPELLINGS) c.spellings.push(sp);
}

function getOrNew(cards, raw, ctx) {
  const key = cardKey(raw);
  if (!key) return null;
  const prev = cards.get(key);
  const c = prev ? cloneC(prev) : emptyCard(raw, ctx);
  return c ? { key, prev, c } : null;
}

function commitObs(cards, o, events) {
  const before = signature(o.prev);
  syncSource(o.c, events);
  cards.set(o.key, o.c);
  const changed = before !== signature(o.c);
  return { changed, dirty: changed, events };
}

// The start observation of a session (P1; DTS usage summary): { model, window (context.window), raw (rawMaxTokens),
// threshold (autoCompactThreshold), source (autocompactSource), autoOn (isAutoCompactEnabled), label (modelLabel text,
// only whether it is there is kept) }. A field that is absent leaves the card's value alone.
export function observeStart(cards, obs, ctx) {
  try {
    if (!(cards instanceof Map) || !isObj(obs)) return NONE('bad');
    const o = getOrNew(cards, obs.model, ctx);
    if (!o) return NONE('key');
    const { c } = o;
    touch(c, obs.model, ctx);
    const now = nowOf(ctx);
    if (fin(obs.window) && obs.window >= 1) c.window = { tokens: Math.round(obs.window), at: now, from: 'session' };
    if (fin(obs.raw) || fin(obs.threshold)) {
      const tokens = fin(obs.threshold) && obs.threshold > 0 ? obs.threshold : null;
      const raw = fin(obs.raw) && obs.raw >= 0 ? obs.raw : null;
      c.threshold = {
        tokens,
        raw,
        offset: tokens !== null && raw !== null && raw >= tokens ? raw - tokens : null,
        source: wordOf(obs.source),
        autoOn: typeof obs.autoOn === 'boolean' ? obs.autoOn : null,
        at: now,
        ccVersion: isObj(ctx) ? verOf(ctx.ccVersion) : null,
      };
    }
    if (typeof obs.source === 'string') c.ccKnows.window = obs.source !== 'unknown-model';
    if (obs.label !== undefined) c.ccKnows.label = typeof obs.label === 'string' && obs.label !== '';
    return commitObs(cards, o, []);
  } catch {
    return NONE('error');
  }
}

// One request's side facts: { model (asked), answered (the id the response names), cw5, cw1, cw (unsplit), effort,
// stopReason, prompt }. TTL split counts, effort seen, an answered id of another key, the window exceeded.
export function observeRow(cards, row, ctx) {
  try {
    if (!(cards instanceof Map) || !isObj(row)) return NONE('bad');
    const o = getOrNew(cards, row.model, ctx);
    if (!o) return NONE('key');
    const { c } = o;
    touch(c, row.model, ctx);
    const n = (v) => (nn(v) === null ? 0 : v);
    if (n(row.cw5) > 0) c.ttlSeen['5m'] += 1;
    if (n(row.cw1) > 0) c.ttlSeen['1h'] += 1;
    if (n(row.cw5) + n(row.cw1) === 0 && n(row.cw) > 0) c.ttlSeen.none += 1;
    if (typeof row.effort === 'string' && row.effort !== '') c.effortSeen = true;
    const ak = cardKey(row.answered);
    if (ak && ak !== c.key && !c.answeredAs.includes(ak) && c.answeredAs.length < MAX_ANSWERED) c.answeredAs.push(ak);
    if (row.stopReason === 'model_context_window_exceeded' && fin(row.prompt) && row.prompt > 0) c.exceededAt = c.exceededAt === null ? row.prompt : Math.min(c.exceededAt, row.prompt);
    return commitObs(cards, o, []);
  } catch {
    return NONE('error');
  }
}

// An agent's `contextWindowSize` copied into its model's card; a session observation of the same model is kept.
export function observeAgentWindow(cards, model, tokens, ctx) {
  try {
    if (!(cards instanceof Map) || !fin(tokens) || tokens < 1) return NONE('bad');
    const o = getOrNew(cards, model, ctx);
    if (!o) return NONE('key');
    touch(o.c, model, ctx);
    if (!o.c.window || o.c.window.from === 'agent') o.c.window = { tokens: Math.round(tokens), at: nowOf(ctx), from: 'agent' };
    return commitObs(cards, o, []);
  } catch {
    return NONE('error');
  }
}

// After a measure: did Claude Code have a price for each key with a request in the interval? `hasUnknownPrice` is
// sticky per session, so it is attributed only at the measure where it first appears (T14): to every key of the
// interval that is not already known to be priced. Absent -> every key of the interval is priced (true).
export function markPriced(cards, keys, unknownNow, unknownBefore, ctx) {
  try {
    if (!(cards instanceof Map) || !Array.isArray(keys)) return NONE('bad');
    const ks = [...new Set(keys.map(cardKey).filter(Boolean))];
    const events = [];
    let changed = false;
    let todo = [];
    let value = true;
    if (!unknownNow) todo = ks.filter((k) => !(cards.get(k) && cards.get(k).ccKnows.price === true));
    else if (!unknownBefore) {
      todo = ks.filter((k) => !(cards.get(k) && cards.get(k).ccKnows.price === true));
      value = false;
    }
    for (const k of todo) {
      const o = getOrNew(cards, k, ctx);
      if (!o || o.c.ccKnows.price === value) continue;
      o.c.ccKnows.price = value;
      touch(o.c, k, ctx);
      const r = commitObs(cards, o, events);
      changed = changed || r.changed;
    }
    return { changed, dirty: changed, events };
  } catch {
    return NONE('error');
  }
}

// ---------------------------------------------------------------- the fits

// Least squares by the normal equations (small systems), Gaussian elimination with partial pivoting; columns are
// scaled for conditioning. Null when singular.
function solve(A, b) {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}
function lsq(X, y) {
  const k = X[0].length;
  const sc = Array(k).fill(0);
  for (const r of X) r.forEach((v, j) => { sc[j] = Math.max(sc[j], Math.abs(v)); });
  if (sc.some((s) => !(s > 0))) return null;
  const A = Array.from({ length: k }, () => Array(k).fill(0));
  const b = Array(k).fill(0);
  for (let i = 0; i < X.length; i++) {
    const r = X[i].map((v, j) => v / sc[j]);
    for (let a = 0; a < k; a++) {
      b[a] += r[a] * y[i];
      for (let c = 0; c < k; c++) A[a][c] += r[a] * r[c];
    }
  }
  const s = solve(A, b);
  return s && s.every(fin) ? s.map((v, j) => v / sc[j]) : null;
}

const ivOk = (iv) => isObj(iv) && ['in', 'cw5', 'cw1', 'cr', 'out', 'usd'].every((k) => fin(iv[k]) && iv[k] >= 0);
const colsOf = (iv) => [iv.in, iv.cw5, iv.cw1, iv.cr, iv.out];

// The agreement test of section 3.4, in USD.
const agree = (y, pred) => Math.abs(y - pred) <= Math.max(TOL_ABS, TOL_REL * pred);

// Residual check of a price vector over intervals: { agrees, maxResidual (relative) }.
function residuals(prices, ivs) {
  let max = 0;
  let agrees = true;
  for (const iv of ivs) {
    const pred = (iv.in * prices.in + iv.cw5 * prices.w5 + iv.cw1 * prices.w1 + iv.cr * prices.cr + iv.out * prices.out) / 1e6;
    if (!agree(iv.usd, pred)) agrees = false;
    max = Math.max(max, Math.abs(iv.usd - pred) / Math.max(pred, 1e-12));
  }
  return { agrees, maxResidual: max };
}

// Two intervals tell the read share from the rest when their (A, B) pairs are not proportional.
function hasPair(X) {
  for (let i = 0; i < X.length; i++) {
    for (let j = i + 1; j < X.length; j++) {
      const p = X[i][0] * X[j][1];
      const q = X[j][0] * X[i][1];
      if (Math.abs(p - q) > 1e-9 * (Math.abs(p) + Math.abs(q))) return true;
    }
  }
  return false;
}

const unobserved = (ivs) => COLS.filter((c, j) => !ivs.some((iv) => colsOf(iv)[j] > 0));

// The tied fit (the structure every price-page model obeys): w5 = 1.25 in, w1 = 2 in, out = 5 in, two unknowns (in,
// cr), solved by least squares over the intervals. Null when under two intervals, no pair tells reads from the rest, or
// the solution is not a price page's (in > 0 and 0 <= cr < in). `agrees`: every interval within the tolerance.
export function fitTied(ivs) {
  try {
    const L = (Array.isArray(ivs) ? ivs : []).filter(ivOk);
    if (L.length < 2) return null;
    const X = L.map((iv) => [iv.in + TIE.w5 * iv.cw5 + TIE.w1 * iv.cw1 + TIE.out * iv.out, iv.cr]);
    if (!hasPair(X)) return null;
    const s = lsq(X, L.map((iv) => iv.usd * 1e6));
    if (!s || !(s[0] > 0 && s[1] >= 0 && s[1] < s[0])) return null;
    const prices = { in: s[0], w5: TIE.w5 * s[0], w1: TIE.w1 * s[0], cr: s[1], out: TIE.out * s[0] };
    return { fit: 'tied', prices, inferred: unobserved(L).filter((c) => ['w5', 'w1', 'out'].includes(c)), n: L.length, ...residuals(prices, L) };
  } catch {
    return null;
  }
}

// The free fit (no ties: a managed price whose one cache-write price covers both TTLs breaks them): unknowns are the
// columns with a non-zero sum; needs columns + 1 intervals; every price >= 0. A column never observed is filled from the
// tie to input and listed in `inferred`; without a cache-read column there is nothing to class by (null).
export function fitFree(ivs) {
  try {
    const L = (Array.isArray(ivs) ? ivs : []).filter(ivOk);
    const idx = COLS.map((c, j) => j).filter((j) => L.some((iv) => colsOf(iv)[j] > 0));
    if (!idx.length || L.length < idx.length + 1 || !idx.includes(3)) return null;
    const s = lsq(L.map((iv) => idx.map((j) => colsOf(iv)[j])), L.map((iv) => iv.usd * 1e6));
    if (!s) return null;
    const top = Math.max(...s.map(Math.abs));
    if (s.some((v) => v < -1e-9 * top)) return null;
    const p = [0, 0, 0, 0, 0];
    idx.forEach((j, i) => { p[j] = Math.max(0, s[i]); });
    const inferred = COLS.filter((c, j) => !idx.includes(j));
    let base = p[0];
    if (!idx.includes(0)) base = idx.includes(1) ? p[1] / TIE.w5 : idx.includes(2) ? p[2] / TIE.w1 : idx.includes(4) ? p[4] / TIE.out : 0;
    if (!(base > 0)) return null;
    const prices = { in: idx.includes(0) ? p[0] : base, w5: idx.includes(1) ? p[1] : TIE.w5 * base, w1: idx.includes(2) ? p[2] : TIE.w1 * base, cr: p[3], out: idx.includes(4) ? p[4] : TIE.out * base };
    return { fit: 'free', prices, inferred, n: L.length, ...residuals(prices, L) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- row cost, prediction

// USD of one request at a price card { in, w5, w1, cr, out } ($ per MTok): 0 for a missing card.
export function rowCost(p, r) {
  if (!isObj(p) || !isObj(r)) return 0;
  const n = (v) => (nn(v) === null ? 0 : v);
  return (n(r.in) * p.in + n(r.cw5) * p.w5 + n(r.cw1) * p.w1 + n(r.cr) * p.cr + n(r.out) * p.out) / 1e6;
}

// USD the card predicts for the rows of an interval, each on its own prompt (a known step multiplies the rows above it).
// Null when the card has no fitted prices.
export function predict(card, rows) {
  const lc = learnedOf(card);
  if (!lc || !Array.isArray(rows)) return null;
  let sum = 0;
  for (const r of rows) sum += rowCost(lc, r) * stepFactor(card.step, isObj(r) ? r.prompt : undefined);
  return sum;
}

const fromTable = (p) => ({ in: p.input, w5: p.cacheWrite5m, w1: p.cacheWrite1h, cr: p.cacheRead, out: p.output });

// ---------------------------------------------------------------- the learner

function cleanRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > MAX_ROWS) return null;
  const out = [];
  for (const r of rows) {
    if (!isObj(r)) return null;
    const key = cardKey(r.key);
    const t = ['in', 'cw5', 'cw1', 'cr', 'out'].map((k) => (r[k] === undefined ? 0 : nn(r[k])));
    if (!key || t.includes(null)) return null;
    let [inn, cw5, cw1, cr, outp] = t;
    const cw = nn(r.cw);
    if (cw5 + cw1 === 0 && cw !== null && cw > 0) cw5 = cw;
    const prompt = nn(r.prompt) !== null ? r.prompt : inn + cr + cw5 + cw1;
    out.push({ key, in: inn, cw5, cw1, cr, out: outp, prompt });
  }
  return out;
}

const sumsOf = (rows, step) => {
  const s = { in: 0, cw5: 0, cw1: 0, cr: 0, out: 0, minPrompt: Infinity, maxPrompt: 0 };
  for (const r of rows) {
    const f = stepFactor(step, r.prompt);
    s.in += r.in * f; s.cw5 += r.cw5 * f; s.cw1 += r.cw1 * f; s.cr += r.cr * f; s.out += r.out * f;
    s.minPrompt = Math.min(s.minPrompt, r.prompt);
    s.maxPrompt = Math.max(s.maxPrompt, r.prompt);
  }
  return s;
};

const pushPending = (w, I) => {
  const { rel, ...iv } = I;
  w.pending.push(iv);
  if (w.pending.length > KEEP_INTERVALS) w.pending = w.pending.slice(-KEEP_INTERVALS);
};

// The newest `columns + 1` intervals of the history, when there are that many for the columns they hold.
function freeWindow(P) {
  for (let w = Math.min(6, P.length); w >= 3; w--) {
    const tail = P.slice(-w);
    if (COLS.filter((c, j) => tail.some((iv) => colsOf(iv)[j] > 0)).length + 1 === w) return tail;
  }
  return null;
}

// A fit becomes the card. `learn`: no card (or a contested one) before; otherwise a refit of a learned card.
function install(w, fit, used, env, learn) {
  const prev = w.card;
  const oldShare = prev && prev.in > 0 ? prev.cr / prev.in : null;
  const n = used.length;
  const share = fit.prices.cr / fit.prices.in;
  w.card = {
    ...fit.prices,
    fit: fit.fit,
    status: n >= 3 ? 'validated' : 'provisional',
    source: isCcDefault(w.ccKnows) ? 'cc-default' : 'cc-cost',
    n,
    maxResidual: fit.maxResidual,
    inferred: fit.inferred,
    validatedAt: n >= 3 ? env.now : null,
    ccVersion: env.ccv || (prev && prev.ccVersion) || null,
    fitMaxPrompt: Math.max(...used.map((u) => u.maxPrompt)),
  };
  w.misses = [];
  w.missRun = 0;
  if (learn) {
    // a provisional card gives no class: it is reported only once validated
    env.events.push({ kind: 'learned', key: w.key, readShare: share, class: n >= 3 ? classOf(share) : null, n });
    if (n >= 3) env.events.push({ kind: 'validated', key: w.key, n });
  } else {
    // the misses' sums are step-normalised, so the refitted base stays consistent with a learned step
    w.stepCand = [];
    env.events.push({ kind: 'refit', key: w.key, from: oldShare, to: share });
    // a card that was not validated and becomes so by the refit says so too
    if (n >= 3 && (!prev || prev.status !== 'validated')) env.events.push({ kind: 'validated', key: w.key, n });
  }
  if (w.card.source === 'cc-default') env.events.push({ kind: 'cc-default', key: w.key, why: ccWhy(w.ccKnows) });
}

// No learned card (or a contested one): collect the interval and try to fit.
function tryFit(w, env) {
  const P = w.pending;
  if (P.length < 2) return;
  let fit = null;
  let used = null;
  const t = fitTied(P);
  if (t && t.agrees) { fit = t; used = P; }
  else if (P.length >= 3) {
    for (let i = P.length - 1; i >= 0 && !fit; i--) {
      const sub = P.filter((x, j) => j !== i);
      const t2 = fitTied(sub);
      if (t2 && t2.agrees) { fit = t2; used = sub; w.pending = sub; w.contaminated += 1; }
    }
  }
  if (!fit) {
    const tail = freeWindow(P);
    const f = tail ? fitFree(tail) : null;
    if (f && f.agrees) { fit = f; used = tail; }
  }
  if (fit) install(w, fit, used, env, true);
}

// A miss on a rows-above-the-fit interval might be a prompt-size step: for each cut between its rows sorted by prompt,
// the factor that explains the interval (rows below at the card, rows above at f x the card).
function stepCandidates(w, rows, y) {
  const R = rows.slice().sort((a, b) => a.prompt - b.prompt);
  const fm = w.card.fitMaxPrompt;
  const base = R.map((r) => rowCost(w.card, r));
  const total = base.reduce((s, v) => s + v, 0);
  const out = [];
  let below = 0;
  for (let i = 0; i < R.length; i++) {
    const ok = R[i].prompt > fm && (i === 0 || R[i - 1].prompt !== R[i].prompt) && R.slice(0, i).every((r) => r.prompt <= R[i].prompt);
    const above = total - below;
    if (ok && above > 0) {
      const f = (y - below) / above;
      if (f > 1) out.push({ lo: i > 0 ? Math.max(R[i - 1].prompt, fm) : fm, hi: R[i].prompt, f });
    }
    below += base[i];
  }
  return out.slice(0, MAX_STEP_CAND);
}

// A learned card meets an interval it can predict.
function checkCard(w, I, rows, env) {
  const pred = predict(w, rows);
  // an interval the card agrees with (the step, if any, included)
  const agreed = (iv, p) => {
    const lc = w.card;
    lc.n += 1;
    lc.maxResidual = Math.max(lc.maxResidual, Math.abs(iv.usd - p) / Math.max(p, 1e-12));
    lc.fitMaxPrompt = Math.max(lc.fitMaxPrompt, iv.maxPrompt);
    if (env.ccv) lc.ccVersion = env.ccv;
    if (lc.status === 'provisional' && lc.n >= 3) {
      lc.status = 'validated';
      env.events.push({ kind: 'validated', key: w.key, n: lc.n });
    }
    if (lc.status === 'validated') lc.validatedAt = env.now;
    w.misses = [];
    w.missRun = 0;
    w.stepCand = [];
    pushPending(w, iv);
  };
  if (agree(I.usd, pred)) {
    agreed(I, pred);
    return;
  }
  // a learned step that the flat card explains better is the wrong thing: the interval says the step is not where
  // it was put (a true step is above this interval's prompts), or there is none (a uniform price change looked like one)
  if (w.step) {
    const flat = predict({ ...w, step: null }, rows);
    if (flat !== null && agree(I.usd, flat)) {
      if (I.maxPrompt <= w.step.hi) {
        w.step.lo = Math.max(w.step.lo, I.maxPrompt);
        if (w.step.lo >= w.step.hi) w.step = null;
      } else w.step = null;
      const s = sumsOf(rows, null);
      agreed({ ...I, in: s.in, cw5: s.cw5, cw1: s.cw1, cr: s.cr, out: s.out, minPrompt: s.minPrompt, maxPrompt: s.maxPrompt }, flat);
      return;
    }
    // the mirror: every row above the LOW end costs the factor (the middle of the bracket was a guess); then the true
    // threshold is below the smallest such prompt, so the high end comes down to it
    const lo = w.step.lo;
    let hiPred = 0;
    let smallest = Infinity;
    for (const r of rows) {
      const above = r.prompt > lo;
      if (above) smallest = Math.min(smallest, r.prompt);
      hiPred += rowCost(w.card, r) * (above ? w.step.factor : 1);
    }
    if (smallest < Infinity && agree(I.usd, hiPred)) {
      w.step.hi = Math.min(w.step.hi, smallest);
      // (smallest > lo, so the bracket never empties; every row above lo is now above the middle too)
      const s = sumsOf(rows, w.step);
      agreed({ ...I, in: s.in, cw5: s.cw5, cw1: s.cw1, cr: s.cr, out: s.out, minPrompt: s.minPrompt, maxPrompt: s.maxPrompt }, hiPred);
      return;
    }
  }
  const positive = I.usd > pred;
  if (positive) w.contaminated += 1;
  // the prompt-size step (section 3.3): only for a learned card without one, on a dearer interval with rows above the fit
  if (positive && !w.step && I.maxPrompt > w.card.fitMaxPrompt) {
    const cands = stepCandidates(w, rows, I.usd);
    for (const n of cands) {
      const o = w.stepCand.find((x) => Math.abs(n.f - x.f) <= TOL_REL * n.f && Math.max(n.lo, x.lo) < Math.min(n.hi, x.hi));
      if (!o) continue;
      w.step = { lo: Math.max(n.lo, o.lo), hi: Math.min(n.hi, o.hi), factor: (n.f + o.f) / 2, n: 2 };
      w.stepCand = [];
      w.misses = [];
      w.missRun = 0;
      w.pending = w.pending.filter((p) => p.maxPrompt <= w.card.fitMaxPrompt);
      env.events.push({ kind: 'step', key: w.key, lo: w.step.lo, hi: w.step.hi, factor: w.step.factor, n: 2 });
      return;
    }
    w.stepCand = cands;
  }
  // The miss rules (review F3). Contamination (side requests whose cost is in the interval but not in its rows) can
  // only make an interval DEARER than predicted, so: three misses in a row that agree with each other are a uniform
  // price change (tied refit); four in a row contest the card only when one of them is CHEAPER than predicted;
  // dearer misses that differ are contaminated intervals (they neither refit nor contest at four, and do not clear a
  // run), but KEEP_INTERVALS of them in a row with no agreeing interval between still contest (a real price rise
  // under noise must be noticed); an agreeing interval clears every run.
  w.misses.push({ ...I, rel: pred > 0 ? (I.usd - pred) / pred : 1 });
  if (w.misses.length > MAX_MISSES) w.misses = w.misses.slice(-MAX_MISSES);
  w.missRun += 1;
  pushPending(w, I);
  const m = w.misses;
  if (m.length >= 3) {
    const last = m.slice(-3);
    const rels = last.map((x) => x.rel);
    if (Math.max(...rels) - Math.min(...rels) <= CONTEST_REL) {
      const f = fitTied(last);
      if (f && f.agrees) { install(w, f, last, env, false); return; }
    }
  }
  if ((m.length >= MAX_MISSES && m.some((x) => x.rel < 0)) || w.missRun >= KEEP_INTERVALS) {
    const tail = freeWindow(w.pending);
    const f = tail ? fitFree(tail) : null;
    if (f && f.agrees) { install(w, f, tail, env, false); return; }
    env.events.push({ kind: 'contested', key: w.key, misses: Math.min(w.missRun, 999) });
    w.card.status = 'contested';
    w.pending = [];
    w.misses = [];
    w.missRun = 0;
    w.step = null;
    w.stepCand = [];
  }
}

function refreshClass(w, env) {
  const lc = learnedOf(w);
  const prev = w.class ? w.class.value : null;
  if (!lc || lc.status !== 'validated') {
    w.class = null;
  } else {
    const share = lc.cr / lc.in;
    const value = classOf(share);
    w.class = { value, readShare: share, at: w.class && w.class.value === value ? w.class.at : env.now };
    if (prev !== null && prev !== value) env.events.push({ kind: 'class', key: w.key, from: prev, to: value || 'none', source: lc.source });
  }
}

// What a decision reads from a card, to tell whether an interval moved it.
const fingerprint = (c, ctx) => {
  if (!c) return 'null';
  const lc = c.card;
  return JSON.stringify([lc && [lc.in, lc.w5, lc.w1, lc.cr, lc.out, lc.status, lc.source], c.step && [c.step.lo, c.step.hi, c.step.factor], c.class && c.class.value, c.seedOk[verKey(ctx)] !== undefined, effective(c, ctx)]);
};

// One interval: Claude Code's own cost figure for a run of requests whose token counts the plugin has. `iv` =
// { usd (the figure's rise, USD), rows: [{ key, in, cw5, cw1, cr, out, prompt }], at }; `ctx` = { now, ccVersion,
// table (the seed + user price table `stats.pricesPerMTok`), explicit (the user's explicit config paths) }. The
// caller owns the cleanliness of the interval (section 3.1: nothing in flight, no compaction, no ping, no server
// tool): this decides what the interval can teach. `cards` is a Map<key, card>; a card is replaced, never edited in
// place. Returns { changed (an effective class, price or standing moved), dirty (a card changed), events, skipped? }.
export function addInterval(cards, iv, ctx) {
  try {
    if (!(cards instanceof Map) || !isObj(iv)) return NONE('bad');
    const c = isObj(ctx) ? ctx : {};
    const now = nowOf(c);
    const ccv = verOf(c.ccVersion);
    const ccvKey = ccv || 'unknown';
    if (!fin(iv.usd) || iv.usd <= TOL_ABS) return NONE('usd');
    const rows = cleanRows(iv.rows);
    if (!rows) return NONE('rows');
    const table = isObj(c.table) ? c.table : {};
    const explicit = isObj(c.explicit) ? c.explicit : {};
    const byKey = new Map();
    for (const r of rows) byKey.set(r.key, [...(byKey.get(r.key) || []), r]);
    // who is priced already, who is the one unknown
    const kinds = new Map();
    for (const key of byKey.keys()) {
      const card = cards.get(key);
      const seed = priceFor(key, table) !== null;
      let kind = 'unknown';
      if (seed && userSet(explicit, 'stats.pricesPerMTok', key, table)) kind = 'fixed';
      else if (seed && card && card.seedOk && card.seedOk[ccvKey] !== undefined) kind = 'fixed';
      else if (card && effective(card, { now, ccVersion: ccv }) === 'fresh') kind = 'learned';
      kinds.set(key, kind);
    }
    const unknown = [...kinds].filter(([, k]) => k === 'unknown').map(([k]) => k);
    const learnedKeys = [...kinds].filter(([, k]) => k === 'learned').map(([k]) => k);
    let skey = null;
    if (unknown.length === 1) skey = unknown[0];
    else if (unknown.length === 0 && learnedKeys.length === 1) skey = learnedKeys[0];
    else return NONE(unknown.length > 1 ? 'unknown-keys' : 'all-priced');
    let others = 0;
    for (const [key, rs] of byKey) {
      if (key === skey) continue;
      if (kinds.get(key) === 'fixed') for (const r of rs) others += rowCost(fromTable(priceFor(key, table, r.prompt)), r);
      else others += predict(cards.get(key), rs) || 0;
    }
    const y = iv.usd - others;
    if (!(y > TOL_ABS)) return NONE('residual');
    const srows = byKey.get(skey);
    const prev = cards.get(skey);
    const w = prev ? cloneC(prev) : emptyCard(skey, { now, ccVersion: ccv });
    w.lastSeen = Math.max(w.lastSeen, now);
    if (ccv) w.ccVersion = ccv;
    const env = { now, ccv, events: [] };
    const before = fingerprint(prev, { now, ccVersion: ccv });
    // seed first: a known price card that predicts Claude Code's figure is confirmed for this version (section 3.2)
    let learn = true;
    if (kinds.get(skey) === 'unknown' && priceFor(skey, table) !== null && w.seedOk[ccvKey] === undefined) {
      let pred = 0;
      for (const r of srows) pred += rowCost(fromTable(priceFor(skey, table, r.prompt)), r);
      if (agree(y, pred)) {
        w.seedOk[ccvKey] = now;
        w.seedOk = newest(w.seedOk, MAX_VERSIONS);
        env.events.push({ kind: 'seed-confirmed', key: skey, ccVersion: ccvKey });
        learn = false;
        w.pending = []; // the intervals a missed seed left are no history of a card
      } else env.events.push({ kind: 'seed-miss', key: skey, rel: pred > 0 ? (y - pred) / pred : 1 });
    }
    if (learn) {
      const s = sumsOf(srows, w.step);
      const I = { in: s.in, cw5: s.cw5, cw1: s.cw1, cr: s.cr, out: s.out, usd: y, minPrompt: s.minPrompt, maxPrompt: s.maxPrompt, at: nn(iv.at) !== null ? iv.at : now, ccVersion: ccv };
      const lc = learnedOf(w);
      if (!lc || lc.status === 'contested') {
        pushPending(w, I);
        tryFit(w, env);
      } else checkCard(w, I, srows, env);
      syncSource(w, env.events);
      refreshClass(w, env);
    }
    cards.set(skey, w);
    const changed = before !== fingerprint(w, { now, ccVersion: ccv });
    return { changed, dirty: true, events: env.events };
  } catch {
    return NONE('error');
  }
}

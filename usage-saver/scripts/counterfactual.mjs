#!/usr/bin/env node
// 0.4.6 item 4b(4): what a session would have cost without the plugin, and what each lever did: an ESTIMATE.
// A port of the simulator used on long sessions (calibrated
// there to 0.2% of the engine's cost counter). It reads usage numbers only (the requests stats.mjs builds from
// the transcripts: token counts, times, models; the plugin's event fields: sizes, kinds, times), never a text.
//
// The replay: every agent's own request series again, with the same outputs, thinking and context growth per
// request; only the compaction point and mode, the tokens the plugin kept out, the tool-pool diet, the
// keep-alive and the cache TTL change. Compaction fires at (window - 33k) x the agent's measured ratio of the API
// context to Claude Code's own estimate; a stub keeps the protected prefix P + f(ctx - P) and falls back to the
// native summary when P > theta x the firing point; a native summary leaves K tokens and costs a summary request
// (ctx x cache read + the summary's output) times the requests per compaction (precomputes included); a gap over
// the TTL rewrites the context. "Plugin on" is the replay with the plugin's settings (its calibration against the
// real bill is printed; over CALIBRATION_MAX off, no estimate); "no plugin" is the default window (or the user's,
// where the plugin respected it), native summaries, the kept-out tokens back in the context and no read-back (its
// tokens and round trip), the diet's tokens back in every request, no keep-alive, no rules text.
// The range is the spread over a grid of the parameters that could not be pinned down.
//
// Usage: node counterfactual.mjs [stats.mjs selection flags] [--json] [--off-window <tokens>]
// (the same as `node stats.mjs --vs-off`).
import { fileURLToPath } from 'node:url';
import { priceFor } from '../lib/telemetry.mjs';
import { normalizeModelId, seedWindow } from '../lib/policy.mjs';
import { cardFacts } from '../lib/modelcard.mjs';
import { clip } from '../lib/core.mjs';
import * as batch from '../lib/batch.mjs';
import { SUMMARY_IN, SUMMARY_DEAR, SUMMARY_FIT_REAL, SUMMARY_FIT_MIXED, SUMMARY_CENTRAL, SUMMARY_CHEAP, SUMMARY_DEAR_END, REAL_BOUNDARIES, summaryOutAt } from '../lib/summary.mjs';

export const ENGINE_MARGIN = 33000; // the engine compacts at window - 33k (lib/compact.mjs STUB.firingOffset)
// The last fallback of a loop's window, only where nothing was observed (a card) or stated (the shipped table): the window
// Claude Code assumes for an id it has no window for. Named "assumed" wherever it is printed.
export const DEFAULT_WINDOW = 1000000;
// A native summary request sends the context (read from the cache) plus about 7,300 uncached input tokens and writes the
// summary. The size model (the central fit, the two ends of the range) lives in lib/summary.mjs, so the advice rows and this
// replay use the one function; it is re-exported here under its old names.
export { SUMMARY_IN, SUMMARY_FIT_REAL, SUMMARY_FIT_MIXED, summaryOutAt };
// a number with at least one decimal ("3.0", "2.64"): every chars-per-token the text prints
const dec = (x) => (Number.isInteger(x) ? x.toFixed(1) : String(x));
export const STUB_REREAD_USD = 0.23; // extra growth in the requests after a stub (the long-session replay; inference)
export const NOTE_WINDOW = 8; // requests after a handoff note looked at
export const RATIO_DEFAULT = 0.96; // API context / Claude Code's estimate when no boundary measured it (the long-session replay: 0.92-1.0)
// 0.4.6 fix 1 (review RS F2): a replay with the plugin further than this off the actual bill does not fit the session
// (a window it cannot see, a mode it does not model): the no-plugin estimate is then not given.
export const CALIBRATION_MAX = 3;

// The central parameters and the grid (CENTRAL, variants()).
export const CENTRAL = Object.freeze({ f: 0.25, theta: 0.45, K: Object.freeze({ teammate: 50000, main: 52000, subagent: 27000 }), ...SUMMARY_CENTRAL, multOn: 1.67, multOff: 1.2, cpt: 2.24, cptConn: 3.0, rho: 0.75, psi: 0.5 });
export function grid() {
  const out = [];
  for (const f of [0.2, 0.33]) for (const K of [30000, 80000]) for (const so of [SUMMARY_CHEAP, SUMMARY_DEAR_END]) for (const multOff of [1.0, 1.4]) for (const cpt of [2.24, 3.5]) for (const rho of [0.5, 1.0]) for (const psi of [0, 1]) out.push({ ...CENTRAL, f, K: { ...CENTRAL.K, teammate: K }, ...so, multOff, cpt, rho, psi });
  return out;
}

const kindClass = (kind) => (kind === 'teammate' ? 'teammate' : typeof kind === 'string' && kind.startsWith('main') ? 'main' : 'subagent');
const tsOf = (v) => (typeof v === 'number' ? v : Date.parse(v) || 0);
const median = (xs) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
// A loop the plugin stubbed, or whose stub passed every check (a precompute skipped for a planned stub, a cut put
// after the reply); a stub refused for its size (below-share) is the native summary it became (the long-session replay: the main
// session, every time).
const STUB_INTENT = new Set(['stub', 'restub', 'cold-stub', 'precompute-skip', 'cut-after-reply']);

// The replay's input from stats.mjs's normalised data. `requests`: { session, agent, ts, model, in, cr, cw, cw5,
// cw1, out, think, compact }; `events`: the session's event lines; `kinds`: Map session|agent -> kind;
// `compactions`: accounting.compactionBlock().list; `leverRows`: accounting.leverRows(); `pings`: the keep-alive
// ping records { session, agent, ts, usd }; `hiddenUsd`: the engine counter minus the transcripts, or null.
// WP5 round 6b: `prices` and `models` are the EFFECTIVE tables (user > learned card > shipped seed: `withCards`), `shipped`
// the shipped `models` table (a user entry replaces the seed entry whole and would lose its window), `cards` the data
// folder's cards (their observed window comes first). A request whose model has no price is in no figure: it is counted by
// key (`unpricedKeys`), never priced at a guess. `offWindow`: the user's `--off-window` (null: each loop's own window).
export function inputsFrom({ requests, events = [], prices, models = null, shipped = null, cards = [], kinds = new Map(), compactions = [], leverRows = [], pings = [], hiddenUsd = null, offWindow = null, limits = [], runs = [], sidOf = null, projects = null }) {
  const by = new Map();
  let unpriced = 0;
  const unpricedBy = new Map();
  for (const r of requests) {
    if (!priceFor(r.model, prices)) {
      unpriced++;
      const key = typeof r.model === 'string' && r.model !== '' ? clip(normalizeModelId(r.model) || r.model, 80) : '(no model id)';
      unpricedBy.set(key, (unpricedBy.get(key) || 0) + 1);
      continue;
    }
    const k = `${r.session || '-'}|${r.agent || 'main'}`;
    if (!by.has(k)) by.set(k, []);
    by.get(k).push({ r });
  }
  const unpricedKeys = [...unpricedBy.entries()].map(([key, n]) => ({ key, requests: n })).sort((a, b) => b.requests - a.requests || (a.key < b.key ? -1 : 1));
  const flag = Number.isFinite(offWindow) && offWindow > 0 ? offWindow : null;
  const nominal = flag !== null ? flag : DEFAULT_WINDOW;
  const modelTable = models && typeof models === 'object' ? models : {};
  const cardByKey = new Map((Array.isArray(cards) ? cards : []).filter((c) => c && typeof c.key === 'string').map((c) => [c.key, c]));
  // The window in force per session: the switch the plugin applied (lifecycle/applied), else not the plugin's.
  // 0.4.6 fix 1 (review RS F2): a window the plugin respected (lifecycle/respected-user-value: the user's own) is the
  // window of both worlds; one inherited from a process this plugin set is the plugin's.
  const windowOn = new Map();
  const stepGuarded = new Set(); // 0.5.0: sessions whose window the step guard chose (inside the `window` row, not a row of its own)
  const windowUser = new Map();
  // 0.5.0 (WP3 D7): the window Claude Code itself had at the start, logged when the plugin set none (`windowSeen`,
  // lifecycle applied / skip): a number from 100000 to 1000000 only.
  const windowSeen = new Map();
  let waits = 0;
  // 0.5.0 `ttl.main`: the main-conversation lifetime the plugin put in force per session (lifecycle/applied: set, re-set
  // or kept by the plugin; a user's own value is not an applied one), and the sessions whose limits records show a
  // subscription window (the account default there is 1 hour, else 5 minutes).
  const mainTtlOn = new Map();
  for (const e of events) {
    if (e.component !== 'lifecycle' || e.action !== 'applied' || !e.switches) continue;
    const v = e.switches.CLAUDE_CODE_PROMPT_CACHE_TTL;
    const ours = ['set', 'reSet', 'kept'].some((k) => Array.isArray(e[k]) && e[k].includes('CLAUDE_CODE_PROMPT_CACHE_TTL'));
    if (ours && (v === '5m' || v === '1h')) mainTtlOn.set(e.session || '-', v);
  }
  // 0.5.0 `prefix.skillChars` (I6): the skill listing of request 1 (`prefix/listing`, `attachments.skill_listing`, tokens) of the
  // sessions that ran with the cap this plugin set, against the median of the user's own sessions without it; none of those
  // sessions: not measured (the lever is 0). The difference is added back to the prefix of the capped sessions' main loops in
  // the no-plugin replay.
  // The baseline leaves out the sessions where the variable was the user's own (the plugin respected it: its listing is not a
  // listing without a budget). The difference keeps its sign: a value above Claude Code's default makes the listing LONGER, and
  // that shows as a cost (a negative saving), not as 0.
  const capOn = new Set();
  const capUser = new Set();
  const listingBy = new Map();
  for (const e of events) {
    if (e.component === 'lifecycle' && e.action === 'respected-user-value' && e.name === 'SLASH_COMMAND_TOOL_CHAR_BUDGET') capUser.add(e.session || '-');
    if (e.component === 'prefix' && e.action === 'listing' && e.attachments && Number.isFinite(e.attachments.skill_listing) && !listingBy.has(e.session || '-')) listingBy.set(e.session || '-', e.attachments.skill_listing);
    if (e.component === 'lifecycle' && e.action === 'applied' && e.switches && e.switches.SLASH_COMMAND_TOOL_CHAR_BUDGET !== undefined && ['set', 'reSet', 'kept'].some((k) => Array.isArray(e[k]) && e[k].includes('SLASH_COMMAND_TOOL_CHAR_BUDGET'))) capOn.add(e.session || '-');
  }
  const listingBase = [...listingBy].filter(([s]) => !capOn.has(s) && !capUser.has(s)).map(([, n]) => n);
  const listingMedian = listingBase.length ? median(listingBase) : null;
  const listingDelta = new Map();
  for (const s of capOn) if (listingMedian !== null && listingBy.has(s)) listingDelta.set(s, Math.round(listingMedian - listingBy.get(s)));
  const subscription = new Set((Array.isArray(limits) ? limits : []).filter((r) => r && Array.isArray(r.rate) && r.rate.length).map((r) => r.session || '-'));
  for (const e of events) {
    if (e.component === 'compaction' && (e.action === 'skip-after-tool-round' || e.action === 'cut-after-reply')) waits++;
    if (e.component !== 'lifecycle') continue;
    if ((e.action === 'applied' || e.action === 'skip') && e.windowSeen && typeof e.windowSeen === 'object') {
      const t = e.windowSeen.tokens;
      if (Number.isInteger(t) && t >= 100000 && t <= 1000000) windowSeen.set(e.session || '-', t);
    }
    if (e.action === 'applied' && e.switches) {
      const w = Number(e.switches.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
      if (Number.isInteger(w) && w >= 100000) {
        windowOn.set(e.session || '-', w);
        if (e.stepGuard === true) stepGuarded.add(e.session || '-');
      }
    } else if ((e.action === 'respected-user-value' || e.action === 'inherited') && e.name === 'CLAUDE_CODE_AUTO_COMPACT_WINDOW') {
      const w = Number(e.value);
      if (!(Number.isInteger(w) && w >= 100000)) continue;
      if (e.action === 'inherited') windowOn.set(e.session || '-', w);
      else windowUser.set(e.session || '-', w);
    }
  }
  for (const k of windowOn.keys()) windowUser.delete(k);
  // 0.4.6 fix 1 (review RS F1): each read-back (time, characters) per loop, from the lever rows.
  const readBacksOf = new Map();
  for (const r of leverRows) {
    if (!Array.isArray(r.readBackAt)) continue;
    const k = `${r.session || '-'}|${r.agent || 'main'}`;
    if (!readBacksOf.has(k)) readBacksOf.set(k, []);
    for (const [ts, chars] of r.readBackAt) if (Number(chars) > 0) readBacksOf.get(k).push({ t: tsOf(ts) / 1000, chars: Number(chars) });
  }
  const evOf = (comp, actions) => events.filter((e) => e.component === comp && actions.includes(e.action));
  const kept = evOf('spill', ['spill', 'fold', 'enrich-persisted']).concat(evOf('outline', ['outline']));
  const diet = evOf('prefix', ['diet']);
  const conn = evOf('prefix', ['connectors-block']);
  const notes = evOf('advice', ['note']);
  const comps = events.filter((e) => e.component === 'compaction' && typeof e.action === 'string');
  const loops = [];
  const allRatios = [];
  for (const [k, list] of by) {
    list.sort((a, b) => (a.r.ts || 0) - (b.r.ts || 0));
    const [session, agent] = k.split('|');
    const kind = kinds.get(k) || (agent === 'main' ? 'main-interactive' : 'subagent-oneshot');
    const rows = [];
    let prev = null;
    for (const { r } of list) {
      const t = (r.ts || 0) / 1000;
      const c = (r.in || 0) + (r.cr || 0) + (r.cw || 0);
      const post = !!r.compact && prev !== null;
      rows.push({ t, ctx: c, cr: r.cr || 0, cw: r.cw || 0, w5: r.cw5 || 0, w1: r.cw1 || 0, out: r.out || 0, think: typeof r.think === 'number' ? r.think : 0, post, gap: prev ? t - prev.t : null, delta: prev === null || post ? null : Math.max(0, c - prev.ctx), ttl: (r.cw5 || 0) > (r.cw1 || 0) ? 300 : 3600, pre: r.compact && Number.isFinite(r.compact.preTokens) ? r.compact.preTokens : null, prevCtx: prev ? prev.ctx : null });
      prev = rows[rows.length - 1];
    }
    const ds = rows.filter((x) => x.delta !== null).map((x) => x.delta);
    const med = median(ds);
    for (const x of rows) if (x.delta === null) x.delta = med;
    const ratios = rows.filter((x) => x.pre && x.prevCtx).map((x) => x.prevCtx / x.pre);
    allRatios.push(...ratios);
    const mine = (e) => (e.session || '-') === session && (e.agent || 'main') === agent;
    const myComp = compactions.filter((x) => (x.session || '-') === session && (x.agent || 'main') === agent);
    const stubs = myComp.filter((x) => x.type === 'stub' || x.type === 're-stub').length;
    const intent = comps.filter(mine).some((e) => STUB_INTENT.has(e.action));
    // 0.5.0 (W6, B1): the plugin's one-round wait acted in this loop (it held a compaction back one round)
    const waited = comps.filter(mine).some((e) => e.action === 'skip-after-tool-round' || e.action === 'cut-after-reply');
    const firstAfter = rows.find((x) => x.post);
    const sysPrefix = firstAfter && firstAfter.cr > 0 ? firstAfter.cr : rows[0].cr > 0 ? rows[0].cr : 5500;
    // The keep-alive bridged a gap over the TTL that then read its cache (a ping of this loop inside the gap).
    const myPings = pings.filter((x) => (x.session || '-') === session && (x.agent || 'main') === agent).map((x) => tsOf(x.ts) / 1000);
    const bridged = new Set();
    rows.forEach((x, n) => {
      if (n === 0 || x.post || !(x.gap > x.ttl)) return;
      const pv = rows[n - 1];
      if (x.cr >= 0.8 * pv.ctx && myPings.some((pt) => pt > pv.t && pt < x.t)) bridged.add(n);
    });
    const keptEv = kept.filter(mine).map((e) => ({ t: tsOf(e.ts) / 1000, chars: Math.max(0, Number(e.savedChars) || 0) })).filter((x) => x.chars > 0).sort((a, b) => a.t - b.t);
    const dietTokens = diet.filter(mine).reduce((m, e) => Math.max(m, Number(e.estSavedTokens) || 0), 0);
    const connChars = conn.filter(mine).reduce((m, e) => Math.max(m, Math.max(0, (Number(e.beforeChars) || 0) - (Number(e.afterChars) || 0))), 0);
    const noteTs = notes.filter(mine).map((e) => tsOf(e.ts) / 1000);
    const readBack = (readBacksOf.get(k) || []).sort((a, b) => a.t - b.t);
    // WP5 D8: the loop's price cards (base, and the long one above the model's prompt-size step) from the effective table,
    // and its window: the key's card (observed), else the shipped table (seed), else the named fallback.
    const model = list[0].r.model;
    const key = normalizeModelId(model) || String(model);
    const win = windowOf(key, rows.reduce((m, x) => Math.max(m, x.ctx), 0), modelTable, shipped, cardByKey.get(key));
    loops.push({ key: k, session, agent, kind, klass: kindClass(kind), model: key, cards: cardsFor(model, prices), window: win.window, windowFrom: win.from, windowWhy: win.why || null, rows, ratio: ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : null, sysPrefix, stubAllowed: stubs > 0 || intent, waited, stubs, bridged, kept: keptEv, readBack, dietTokens, connChars, noteTs, mainTtl: agent === 'main' && mainTtlOn.has(session) ? mainTtlOn.get(session) : null, defaultTtl: subscription.has(session) ? '1h' : '5m', listingTokens: agent === 'main' && listingDelta.has(session) ? listingDelta.get(session) : 0, listingCapped: agent === 'main' && capOn.has(session), listingBaselined: agent === 'main' && capOn.has(session) && listingDelta.has(session) });
  }
  // 0.5.0 `ttl.main` (I6): the first request of a run that applied the lifetime. Each session is replayed on its own and
  // its first request is a fresh write in both worlds, so a run that would have READ the previous run's cache at the
  // account's default lifetime is not priced unless the record of earlier headless runs links the two (same folder hash and
  // model, the earlier one ended within the default lifetime before this one started). Then the smaller of the two runs'
  // first prompts, less what the real first request already read, is priced as a cache read in the no-plugin world
  // (`firstRead`, tokens); `mainTtlLinked`: the run has an earlier run in the record; without one (or without the record,
  // or the id hash) the figure is "at most".
  {
    const entries = (Array.isArray(runs) ? runs : []).map(batch.cleanEntry).filter(Boolean);
    const firstCtx = new Map();
    for (const L of loops) if (L.agent === 'main' && !firstCtx.has(L.session)) firstCtx.set(L.session, L.rows[0].ctx);
    const bySid = new Map();
    if (typeof sidOf === 'function') for (const s of firstCtx.keys()) bySid.set(sidOf(s), s);
    // Last notes round F-a: the record keeps entries for about an hour, so a later report links first from the sessions it
    // selected itself (`projects`: session -> the project's salted hash; main-headless, same model, same project hash; the
    // earlier session's last request before this one's first), and uses the record only where those do not link.
    const mainOf = new Map();
    for (const L of loops) if (L.agent === 'main' && !mainOf.has(L.session)) mainOf.set(L.session, L);
    for (const L of loops) {
      if (!L.mainTtl || L.agent !== 'main') continue;
      L.firstRead = 0;
      L.linked = false;
      const lifeMs = L.defaultTtl === '1h' ? 3600000 : 300000;
      const sharedWith = (firstOfPrev) => {
        const shared = Math.min(L.rows[0].ctx, firstOfPrev === undefined ? L.rows[0].ctx : firstOfPrev);
        L.firstRead = Math.max(0, shared - L.rows[0].cr);
      };
      const proj = projects instanceof Map ? projects.get(L.session) : undefined;
      const startMs = Math.round(L.rows[0].t * 1000);
      let sel = null;
      if (typeof proj === 'string' && L.kind === 'main-headless') {
        for (const [s, M] of mainOf) {
          if (s === L.session || M.kind !== 'main-headless' || M.model !== L.model || projects.get(s) !== proj) continue;
          const lastMs = Math.round(M.rows[M.rows.length - 1].t * 1000);
          if (lastMs <= startMs && (sel === null || lastMs > sel.lastMs)) sel = { session: s, lastMs };
        }
      }
      if (sel) {
        L.linked = true;
        if (startMs - sel.lastMs <= lifeMs) sharedWith(firstCtx.get(sel.session));
        continue;
      }
      if (typeof sidOf !== 'function') continue;
      const e = entries.find((x) => x.sid === sidOf(L.session));
      if (!e) continue;
      const end = (x) => (x.endAt === null ? x.lastAt : x.endAt);
      const prev = entries.filter((x) => x.sid !== e.sid && x.p === e.p && x.m === e.m && end(x) <= e.start).sort((a, b) => end(b) - end(a))[0];
      if (!prev) continue;
      L.linked = true;
      if (e.start - end(prev) > lifeMs) continue;
      const ps = bySid.get(prev.sid);
      sharedWith(ps !== undefined && firstCtx.has(ps) ? firstCtx.get(ps) : undefined);
    }
  }
  const ratioDefault = allRatios.length ? allRatios.reduce((a, b) => a + b, 0) / allRatios.length : RATIO_DEFAULT;
  for (const L of loops) if (L.ratio === null) L.ratio = ratioDefault;
  const sum = (xs, f) => xs.reduce((n, x) => n + (Number(f(x)) || 0), 0);
  const measuredOf = (keep) => ({
    trips: sum(leverRows.filter((r) => keep(r.session || '-') && ['spill', 'fold', 'outline', 'enrich-persisted'].includes(r.lever)), (r) => r.usdTrips),
    rules: sum(leverRows.filter((r) => keep(r.session || '-') && r.lever === 'rules'), (r) => r.usdAdded),
    pings: sum(pings.filter((x) => keep(x.session || '-')), (x) => x.usd),
    stubs: sum(loops.filter((L) => keep(L.session)), (L) => L.stubs),
  });
  const measured = measuredOf(() => true);
  // 0.4.6 fix 2 (CO N3): the same per session (they add up to `measured`), for the calibration per session.
  const measuredBy = new Map([...new Set(loops.map((L) => L.session))].map((s) => [s, measuredOf((x) => x === s)]));
  // The window per session, in this order: the plugin's applied window, the user's respected one, the window Claude
  // Code had at the start (windowSeen: the same in both worlds), then --off-window. A 0.4.6 session keeps the window
  // of its own `applied` event (m11).
  // WP5 D8: `windows.on` / `offBy` stay the per-session values (the nominal one where the session has none); each loop's
  // own window in both worlds is `min(the session's value, else --off-window, else the loop's window; the loop's window)`:
  // Claude Code caps whatever is asked at the model's own window, so a 200K subagent inside a 1M session replays at 200K.
  const windows = { on: new Map(), off: nominal, offBy: new Map(), user: new Map(), seen: new Map(), flag };
  for (const L of loops) {
    const user = windowUser.has(L.session) ? windowUser.get(L.session) : null;
    const seen = windowOn.has(L.session) || user !== null || !windowSeen.has(L.session) ? null : windowSeen.get(L.session);
    windows.on.set(L.session, windowOn.has(L.session) ? windowOn.get(L.session) : user !== null ? user : seen !== null ? seen : nominal);
    windows.offBy.set(L.session, user !== null ? user : seen !== null ? seen : nominal);
    if (user !== null) windows.user.set(L.session, user);
    if (seen !== null) windows.seen.set(L.session, seen);
    const sOn = windowOn.has(L.session) ? windowOn.get(L.session) : user !== null ? user : seen;
    const sOff = user !== null ? user : seen;
    L.winOn = Math.min(sOn ?? flag ?? L.window, L.window);
    L.winOff = Math.min(sOff ?? flag ?? L.window, L.window);
  }
  const windowsByModel = [];
  // each distinct (model, window, source) once: two sessions of one model with different windows print both, and an assumed
  // window is not hidden behind an observed one
  for (const L of loops) {
    const from = L.windowFrom === 'card' ? 'observed' : L.windowFrom;
    if (!windowsByModel.some((x) => x.model === L.model && x.window === L.window && x.from === from)) windowsByModel.push({ model: L.model, window: L.window, from, ...(L.windowWhy ? { why: L.windowWhy } : {}) });
  }
  const windowsAssumed = [...new Set(windowsByModel.filter((x) => x.from === 'assumed').map((x) => x.model))];
  return { loops, measured, measuredBy, windows, waits, unpriced, unpricedKeys, windowsByModel, windowsAssumed, hiddenUsd, ratioDefault, pluginWindow: loops.some((L) => windowOn.has(L.session)), stepGuarded, listingCapped: new Set(loops.filter((L) => L.listingCapped).map((L) => L.session)).size, listingMeasured: new Set(loops.filter((L) => L.listingTokens !== 0).map((L) => L.session)).size, listingBaselined: new Set(loops.filter((L) => L.listingBaselined).map((L) => L.session)).size };
}

// The price cards of a loop's model from the effective table: the base card (no prompt size), and the long card with the
// step it applies above (`priceFor` answers the long card for a prompt strictly above `abovePromptTokens`).
function cardsFor(model, prices) {
  const base = priceFor(model, prices);
  const lp = base && base.longPrompt;
  const above = lp && Number.isFinite(lp.abovePromptTokens) ? lp.abovePromptTokens : null;
  const long = above !== null ? priceFor(model, prices, above + 1) : null;
  return { base, long: long && long.long ? long : null, above: long && long.long ? above : null };
}
// The card of a request whose prompt (input + cache read + cache write) is `t` tokens.
export const cardAt = (L, t) => (L.cards.long && t > L.cards.above ? L.cards.long : L.cards.base);

// A loop's window (D8): the key's card (observed by Claude Code at the session start), else the shipped table's window
// (the user's own entry that lacks one keeps the shipped value: `shipped` is the fourth argument), raised to the table's
// `maxWindow` when a prompt above the window shows the session ran at 1M; no usable window (or one below the loop's own
// prompts) is DEFAULT_WINDOW, named "assumed".
function windowOf(key, maxCtx, table, shipped, card) {
  const observed = card ? cardFacts(card).window : null;
  let window = observed;
  let from = observed !== null ? 'card' : null;
  if (window === null) {
    window = seedWindow({ id: key, oneM: false }, table, null, shipped);
    from = window !== null ? 'seed' : null;
  }
  if (window !== null && maxCtx > window) {
    const raised = seedWindow({ id: key, oneM: true }, table, null, shipped);
    if (raised !== null && raised > window) {
      window = raised;
      from = 'seed';
    }
  }
  // why the fallback: no window known at all, or the known one is below the loop's own prompts (it cannot have run in it)
  if (window === null) return { window: DEFAULT_WINDOW, from: 'assumed', why: 'none known' };
  if (maxCtx > window) return { window: DEFAULT_WINDOW, from: 'assumed', why: `the known ${window.toLocaleString('en-US')} is below its prompts` };
  return { window, from };
}

// One loop replayed (simulate): costs by part.
export function simulate(L, F, mode, P, o = {}) {
  const rows = L.rows;
  const add = o.addPrefix || 0;
  const sysA = L.sysPrefix + add;
  const K = P.K[L.klass];
  const mult = o.mult;
  const kept = o.kept || [];
  let ki = 0;
  const C = { cr: 0, fresh: 0, out: 0, think: 0, summary: 0, cmp: 0, growth: 0, lapse: 0, nStub: 0, nNative: 0, nLapse: 0, maxCtx: 0 };
  const ttlForce = o.ttlForce || null;
  const wp = (x, p) => ((ttlForce || (x.w5 > x.w1 ? '5m' : '1h')) === '5m' ? p.cacheWrite5m : p.cacheWrite1h);
  // WP5 D8: every request is priced at the card of its own SIMULATED prompt (`cardAt`: the long card strictly above the
  // model's step, for every component of that request).
  let ctx = rows[0].ctx + add;
  const p0 = cardAt(L, ctx);
  // 0.5.0 `ttl.main`: a prompt this run would have read from the previous run's cache (`o.firstRead`, never more than it wrote)
  const shareRead = Math.min(Math.max(0, o.firstRead || 0), rows[0].cw);
  C.cr += ((rows[0].cr + (rows[0].cr ? add : 0) + shareRead) * p0.cacheRead) / 1e6;
  C.fresh += ((rows[0].cw - shareRead + (rows[0].cr ? 0 : add)) * wp(rows[0], p0)) / 1e6;
  C.out += ((rows[0].out - rows[0].think) * p0.output) / 1e6;
  C.think += (rows[0].think * p0.output) / 1e6;
  let Pprev = sysA;
  let pending = null;
  for (let n = 1; n < rows.length; n++) {
    const x = rows[n];
    let delta = x.delta;
    while (ki < kept.length && kept[ki].t < x.t) delta += kept[ki++].tokens;
    // (a read-back's tokens come out, RS F1: never below nothing)
    if (delta < 0) delta = 0;
    let ttl = ttlForce ? (ttlForce === '5m' ? 300 : 3600) : x.ttl;
    if (o.bridged && o.bridged.has(n)) ttl = Infinity;
    // this request's prompt: the context it reads and writes (after a compaction: what the compaction leaves) plus its growth
    const post = pending === 'native' ? K : pending ? Pprev + P.f * (ctx - Pprev) : null;
    const p = cardAt(L, (post !== null ? post : ctx) + delta);
    const w = wp(x, p);
    C.out += ((x.out - x.think) * p.output) / 1e6;
    C.think += (x.think * p.output) / 1e6;
    if (pending) {
      if (pending === 'native') {
        // the summary request: the context read from the cache, SUMMARY_IN uncached input, the fitted output; priced at
        // the card of (context + SUMMARY_IN)
        const ps = cardAt(L, ctx + SUMMARY_IN);
        C.summary += (mult * (ctx * ps.cacheRead + SUMMARY_IN * ps.input + summaryOutAt(ctx, P) * ps.output)) / 1e6;
        C.nNative++;
      } else C.nStub++;
      ctx = post;
      Pprev = post;
      C.cr += (sysA * p.cacheRead) / 1e6;
      C.cmp += ((ctx - sysA) * w) / 1e6;
      C.growth += (delta * w) / 1e6;
      ctx += delta;
      pending = null;
    } else if (x.gap !== null && x.gap > ttl) {
      C.cr += (sysA * p.cacheRead) / 1e6;
      C.lapse += ((ctx - sysA) * w) / 1e6;
      C.growth += (delta * w) / 1e6;
      C.nLapse++;
      ctx += delta;
    } else {
      C.cr += (ctx * p.cacheRead) / 1e6;
      C.growth += (delta * w) / 1e6;
      ctx += delta;
    }
    C.maxCtx = Math.max(C.maxCtx, ctx);
    if (ctx >= F) pending = mode === 'stub' && L.stubAllowed && Pprev <= P.theta * F ? 'stub' : 'native';
  }
  C.usd = C.cr + C.fresh + C.out + C.think + C.summary + C.cmp + C.growth + C.lapse;
  return C;
}

// A scenario over every loop (scen): `window` 'on' | 'off'; mode 'stub' (where the plugin stubbed) |
// 'native'; switches for the levers; with the measured adjustments the replay cannot see.
export function scenario(input, P, { window = 'on', mode = 'stub', spill = true, diet = true, keepalive = true, rules = true, mult = null, ttlForce = null, mainTtl = 'on', listing = true, share = true } = {}) {
  let usd = 0;
  const parts = { nStub: 0, nNative: 0, nLapse: 0, summary: 0, cmp: 0, lapse: 0 };
  for (const L of input.loops) {
    // each loop's own window in both worlds (D8: capped at the loop's model window; `inputsFrom` computed it)
    const W = window === 'on' ? L.winOn : L.winOff;
    const F = (W - ENGINE_MARGIN) * L.ratio;
    // A loop whose window is the same in both worlds (a 200K model under a larger session window: capped) has no window lever:
    // it compacts the same way in both, so the with-plugin world is not charged the larger summary multiplier either, unless the
    // plugin's one-round wait acted in that loop (0.5.0 W6: the wait is the plugin's own doing, in the with-plugin world only).
    // 0.5.0 `ttl.main` 'off': the main requests of a session that ran at the lifetime the plugin set are priced at the
    // account's default (1h where the session's limits show a subscription window, else 5m), their lapses judged again
    // (and the prompt it shares with the previous run's cache, `L.firstRead`, priced as a read: `share` false leaves it out, the "nothing shared" end of the range)
    const o = { mult: mult === null ? (L.winOn === L.winOff && !L.waited ? P.multOff : P.multOn) : mult, ttlForce: mainTtl === 'off' && L.mainTtl ? L.defaultTtl : ttlForce };
    if (mainTtl === 'off' && share && L.mainTtl && L.firstRead > 0) o.firstRead = L.firstRead;
    // Without spill / outline the kept-out tokens are back in the context, and the read-backs (which the plugin's
    // saved files caused) are not there (0.4.6 fix 1, RS F1: they were counted in the deltas as well).
    if (!spill) o.kept = [...L.kept.map((x) => ({ t: x.t, tokens: x.chars / P.cpt })), ...(L.readBack || []).map((x) => ({ t: x.t, tokens: -x.chars / P.cpt }))].sort((a, b) => a.t - b.t);
    if (!diet) o.addPrefix = L.dietTokens + Math.round(L.connChars / P.cptConn);
    if (!listing && L.listingTokens) o.addPrefix = (o.addPrefix || 0) + L.listingTokens;
    if (keepalive) o.bridged = L.bridged;
    const C = simulate(L, F, mode, P, o);
    usd += C.usd;
    for (const k of Object.keys(parts)) parts[k] += C[k];
  }
  let adj = 0;
  if (!spill) adj -= P.rho * input.measured.trips;
  if (keepalive) adj += input.measured.pings;
  if (rules) adj += input.measured.rules;
  if (mode === 'native') adj -= P.psi * STUB_REREAD_USD * input.measured.stubs;
  return { usd: usd + adj, parts };
}

// The handoff notes: the output of the NOTE_WINDOW requests after each note over the agent's own mean output
// per request (inference: confounded with the phase before a compaction): central half of it, range 0 to all.
export function notesEstimate(input) {
  let extra = 0;
  let n = 0;
  for (const L of input.loops) {
    if (!L.noteTs.length) continue;
    const outs = L.rows.map((x) => x.out);
    const mean = outs.reduce((a, b) => a + b, 0) / Math.max(1, outs.length);
    for (const t of L.noteTs) {
      n++;
      const after = L.rows.filter((x) => x.t > t).slice(0, NOTE_WINDOW);
      const e = after.reduce((s, x) => s + ((x.out - mean) * cardAt(L, x.ctx).output) / 1e6, 0);
      if (e > 0) extra += e;
    }
  }
  return { notes: n, central: -extra / 2, lo: -extra, hi: 0 };
}

// One parameter set: plugin on, no plugin, the saving, and each lever left out alone from plugin on
// (positive: the lever saved that much; negative: it cost that much).
export function evaluate(input, P) {
  const on = scenario(input, P);
  const off = scenario(input, P, { window: 'off', mode: 'native', spill: false, diet: false, keepalive: false, rules: false, mult: P.multOff, mainTtl: 'off', listing: false });
  const drop = (o) => scenario(input, P, o).usd - on.usd;
  return {
    on: on.usd,
    off: off.usd,
    saving: off.usd - on.usd,
    levers: {
      window: drop({ window: 'off' }),
      compactionMode: drop({ mode: 'native' }),
      ttlSplit: drop({ ttlForce: '1h' }),
      diet: drop({ diet: false }),
      spillOutline: drop({ spill: false }),
      keepalive: drop({ keepalive: false }),
      rules: drop({ rules: false }),
      mainTtl: drop({ mainTtl: 'off' }),
      listing: drop({ listing: false }),
      // the "nothing shared" end of the main TTL range (not a lever of its own; folded into `mainTtl`'s range, then removed)
      mainTtlBare: input.loops.some((L) => L.firstRead > 0) ? drop({ mainTtl: 'off', share: false }) : drop({ mainTtl: 'off' }),
    },
    parts: { on: on.parts, off: off.parts },
  };
}

const r2 = (v) => Math.round(v * 100) / 100;
const range = (central, vals) => ({ central: r2(central), lo: r2(Math.min(central, ...vals)), hi: r2(Math.max(central, ...vals)) });

// 0.4.6 fix 2 (CO N3): each session's replay with the plugin against its own bill (`bySession`: Map session ->
// { actualUsd, hiddenUsd }, stats.mjs sessionBills), like with like as for the whole: a session without the engine
// counter leaves its summary requests out. [{ session, calibration }] (null: no bill for it).
export function sessionCalibrations(input, bySession) {
  if (!(bySession instanceof Map) || !input.measuredBy) return [];
  const out = [];
  for (const s of [...new Set(input.loops.map((L) => L.session))]) {
    const b = bySession.get(s);
    const sub = { ...input, loops: input.loops.filter((L) => L.session === s), measured: input.measuredBy.get(s) };
    const sc = scenario(sub, CENTRAL);
    const billed = b && b.hiddenUsd === null ? sc.usd - sc.parts.summary - sub.measured.pings : sc.usd;
    const actual = b && Number.isFinite(b.actualUsd) ? b.actualUsd : null;
    out.push({ session: s, calibration: actual !== null && actual > 0 ? Math.round(((billed - actual) / actual) * 1000) / 10 : null });
  }
  return out;
}

// The whole estimate: central, the grid's range, the per-lever estimates, the calibration against the bill.
// 0.4.6 fix 2 (CO N3): with `bySession` the calibration is also per session; one session over CALIBRATION_MAX gives
// "not estimated" (the whole selection can be within it while a session does not fit).
// Q1: which way the part of the main TTL figure the record cannot see can move it, by the pair (the lifetime the knob applied,
// the account's default), over the runs that cannot be linked to an earlier run: applied SHORTER than the default (5 minutes
// against 1 hour): the unseen part can only be a loss (a saving is "at most", a cost "at least"); applied LONGER (1 hour against
// 5 minutes): a possible unseen gain (a saving is "at least", a cost "at most"); a mix of both, or none: no direction.
export function mainTtlDirOf(loops) {
  const dirs = new Set();
  for (const L of loops) if (L.mainTtl && !L.linked) dirs.add(L.mainTtl === '5m' && L.defaultTtl === '1h' ? 'shorter' : L.mainTtl === '1h' && L.defaultTtl === '5m' ? 'longer' : 'same');
  dirs.delete('same');
  return dirs.size === 1 ? [...dirs][0] : null;
}
// 'at most' / 'at least' / '' for a figure `central` by the direction; zero: neither word.
export function mainTtlWord(central, dir) {
  if (!(central > 0 || central < 0) || (dir !== 'shorter' && dir !== 'longer')) return '';
  return (central > 0) === (dir === 'shorter') ? 'at most' : 'at least';
}
export function counterfactual(input, { actualUsd, transcriptUsd, pingsUsd, bySession } = {}) {
  if (!input.loops.length) return { estimate: true, error: 'no priced requests to replay', unpricedKeys: input.unpricedKeys || [] };
  const c = evaluate(input, CENTRAL);
  const g = grid().map((P) => evaluate(input, P));
  const levers = {};
  for (const k of Object.keys(c.levers)) {
    if (k === 'mainTtlBare') continue;
    // the main TTL's range runs from "nothing shared with the previous run" to the central that prices the shared prompt as a read
    if (k === 'mainTtl') levers[k] = range(c.levers[k], [c.levers.mainTtlBare, ...g.map((x) => x.levers[k]), ...g.map((x) => x.levers.mainTtlBare)]);
    else levers[k] = range(c.levers[k], g.map((x) => x.levers[k]));
  }
  levers.notes = (() => {
    const n = notesEstimate(input);
    return { central: r2(n.central), lo: r2(n.lo), hi: r2(n.hi), notes: n.notes };
  })();
  // 0.5.0 (WP3 D8, I6): the one-round wait (skip-after-tool-round, cut-after-reply) is not a lever the replay can
  // separate: it is in the bill with the plugin. Inert (no such event in the selection): 0, not a value measured
  // under another window.
  levers.oneRoundWait = { central: 0, lo: 0, hi: 0, waits: input.waits || 0 };
  const sessions = [...new Set(input.loops.map((L) => L.session))];
  const won = [...new Set(sessions.map((s) => input.windows.on.get(s)))];
  // 0.4.6 fix 1 (review RS F4 / FF6): the bill is the engine's counter = transcripts + hidden requests + the pings.
  const pings = input.hiddenUsd !== null && Number.isFinite(pingsUsd) ? r2(pingsUsd) : null;
  const actual = { usd: r2(actualUsd ?? transcriptUsd ?? 0), transcriptUsd: transcriptUsd === undefined ? null : r2(transcriptUsd), hiddenUsd: input.hiddenUsd === null ? null : r2(input.hiddenUsd), ...(pings !== null ? { pingsUsd: pings } : {}), source: input.hiddenUsd === null ? 'transcripts' : pings !== null ? 'transcripts + hidden requests + keep-alive pings' : 'transcripts + hidden requests' };
  // Like with like: without the engine's counter the bill is the transcripts alone, which hold no summary request.
  // (nor its keep-alive pings: no ping is in a transcript, while the replay with the plugin holds the measured ones)
  const onBilled = input.hiddenUsd === null ? c.on - c.parts.on.summary - input.measured.pings : c.on;
  const calibration = actual.usd > 0 ? Math.round(((onBilled - actual.usd) / actual.usd) * 1000) / 10 : null;
  const pc = (x) => `${x > 0 ? '+' : ''}${x}%`;
  // 0.4.6 fix 1 (review RS F2): a replay that does not fit the bill gives no no-plugin estimate; fix 2 (CO N3): nor
  // one that does not fit one of the sessions.
  const calibrationBySession = sessionCalibrations(input, bySession);
  const misfit = calibrationBySession.find((x) => x.calibration !== null && Math.abs(x.calibration) > CALIBRATION_MAX);
  const notEstimated =
    calibration !== null && Math.abs(calibration) > CALIBRATION_MAX
      ? `the replay misses the actual bill by ${pc(calibration)}, over ${CALIBRATION_MAX}%: it does not fit this session, so a saving from it would not be one`
      : misfit
        ? `the replay misses the actual bill of session ${String(misfit.session).slice(0, 8)} by ${pc(misfit.calibration)}, over ${CALIBRATION_MAX}%: it does not fit that session, so a saving from it would not be one`
        : null;
  // 0.5.0 WP6: the printed figures subtract. The saving's central is the difference of the two printed centrals (each
  // rounded to the cent first); its range stays each parameter set's own difference, which lies within no plugin low -
  // replay high to no plugin high - replay low (`savingBounds`, printed beside the replay's own range).
  const onR = range(c.on, g.map((x) => x.on));
  const offR = notEstimated ? null : range(c.off, g.map((x) => x.off));
  const savingC = notEstimated ? null : r2(offR.central - onR.central);
  const savingR = notEstimated ? null : (({ lo, hi }) => ({ central: savingC, lo: Math.min(lo, savingC), hi: Math.max(hi, savingC) }))(range(c.saving, g.map((x) => x.saving)));
  // The share of the printed figures (the raw ones when the printed no-plugin figure rounds to zero), and the range of
  // the per-set shares widened to hold it (the same clamp the dollar range gets).
  const pct = (x) => Math.round(x * 1000) / 10;
  // A saving under half a cent has no share (a percentage of dollars that print as $0.00 reads as a result): null, and its range too.
  const tiny = !notEstimated && Math.abs(savingC) < 0.005;
  const share = notEstimated || tiny ? null : offR.central > 0 ? pct(savingC / offR.central) : c.off > 0 ? pct(c.saving / c.off) : null;
  const shares = notEstimated || tiny ? [] : [...g.map((x) => x.saving / x.off), c.saving / c.off].filter(Number.isFinite).map(pct);
  if (share !== null) shares.push(share);
  const shareRange = notEstimated || tiny ? null : shares.length ? [Math.min(...shares), Math.max(...shares)] : [0, 0];
  const winList = (m) => [...new Set([...m.values()])].sort((a, b) => a - b);
  const pluginSessions = new Map(sessions.filter((x) => !input.windows.user || !input.windows.user.has(x)).map((x) => [x, input.windows.on.get(x)]));
  return {
    estimate: true,
    method: 'replay of the usage numbers (port of a replay of long sessions); every figure an estimate',
    windowOn: won.length === 1 ? won[0] : won,
    windowOff: input.windows.off,
    // WP5 D8: the no-plugin window of each loop (its own, or --off-window capped at it), and where each model's window came from
    windowsOff: [...new Set(input.loops.map((L) => L.winOff))].sort((a, b) => a - b),
    windowOffFlag: input.windows.flag !== null && input.windows.flag !== undefined,
    windowsByModel: input.windowsByModel || [],
    windowsAssumed: input.windowsAssumed || [],
    unpricedKeys: input.unpricedKeys || [],
    pluginWindow: input.pluginWindow,
    listingCapped: input.listingCapped || 0,
    listingMeasured: input.listingMeasured || 0,
    // sessions with the cap that have a baseline (your own sessions without it): measured even where the difference is exactly 0
    listingBaselined: input.listingBaselined || 0,
    stepGuardSessions: input.stepGuarded ? sessions.filter((x) => input.stepGuarded.has(x) && !(input.windows.user && input.windows.user.has(x))).length : 0,
    // 0.4.6 fix 1 (RS F2, RS F5): the windows by where they came from (the plugin's; the user's, in both worlds).
    windowsPlugin: input.pluginWindow ? winList(pluginSessions) : [],
    windowsUser: input.windows.user ? winList(input.windows.user) : [],
    windowUser: !!(input.windows.user && input.windows.user.size),
    // 0.5.0: the windows Claude Code had at the start where the plugin set none (the same in both worlds).
    windowsSeen: input.windows.seen ? winList(input.windows.seen) : [],
    actual,
    on: onR,
    // 0.4.6 fix 2 (c46-fable N1): the replay the calibration compares with the bill (without the engine counter, its
    // summary requests left out); the printed figure.
    onBilled: r2(onBilled),
    calibration,
    calibrationBySession,
    notEstimated,
    off: offR,
    saving: savingR,
    savingBounds: notEstimated ? null : [r2(offR.lo - onR.hi), r2(offR.hi - onR.lo)],
    savingShare: share,
    savingShareRange: shareRange,
    levers: notEstimated ? null : levers,
    counts: { mainTtl: new Set(input.loops.filter((L) => L.mainTtl).map((L) => L.session)).size, loops: input.loops.length, requests: input.loops.reduce((n, L) => n + L.rows.length, 0), stubsOn: Math.round(c.parts.on.nStub), nativesOn: Math.round(c.parts.on.nNative), nativesOff: Math.round(c.parts.off.nNative), waits: input.waits || 0, unpriced: input.unpriced, gridPoints: g.length, ...(input.loops.some((L) => L.mainTtl) ? { mainTtlUnlinked: new Set(input.loops.filter((L) => L.mainTtl && !L.linked).map((L) => L.session)).size, mainTtlShared: new Set(input.loops.filter((L) => L.mainTtl && L.firstRead > 0).map((L) => L.session)).size, mainTtlDir: mainTtlDirOf(input.loops) } : {}) },
    measured: { trips: r2(input.measured.trips), rules: r2(input.measured.rules), pings: r2(input.measured.pings), stubs: input.measured.stubs },
    assumptions: [
      `no plugin: the window Claude Code had (seen at the session start), else ${input.windows.flag !== null && input.windows.flag !== undefined ? `your --off-window ${input.windows.flag.toLocaleString('en-US')}` : "each model's own window"} (a loop is capped at its own model's window; fires at ${ENGINE_MARGIN.toLocaleString('en-US')} below it), native summaries, the kept-out tokens back (${dec(CENTRAL.cpt)} chars/token; 3.5 in the range) and no read-back (neither its tokens nor its round trip), the diet's tokens in every request, no keep-alive, no rules text, the same cache TTL per request`,
      `a native summary leaves ${CENTRAL.K.teammate / 1000}k (teammates; 30-80k in the range), ${CENTRAL.K.main / 1000}k (main), ${CENTRAL.K.subagent / 1000}k (subagents) and costs one summary request (the context read from the cache + ${SUMMARY_IN.toLocaleString('en-US')} uncached input tokens + the summary's output) x ${CENTRAL.multOn} with the plugin, x ${CENTRAL.multOff} without, and x ${CENTRAL.multOff} with it too for a loop whose window is the same in both worlds and where the plugin's one-round wait never acted (the extra requests are discarded precomputes, counted on one long session)`,
      `the summary's output, central: ${CENTRAL.sumFit.a} x context^${CENTRAL.sumFit.b} characters (fitted on ${REAL_BOUNDARIES} real compaction boundaries) at ${dec(CENTRAL.sumCpt)} chars per token, times ${CENTRAL.sumThink} for thinking tokens; the cheap end of the range is ${SUMMARY_FIT_MIXED.a} x context^${SUMMARY_FIT_MIXED.b} characters at 3.0 chars per token with no thinking, the dear end ${SUMMARY_DEAR.toLocaleString('en-US')} output tokens at any size (the central itself where that is larger, above about 920,000 tokens of context); how large a summary is billed on a thinking-heavy model is the least certain part of this estimate`,
      `the engine fires at ${ENGINE_MARGIN.toLocaleString('en-US')} below the window: that margin was not measured on 200K models; a loop is priced and windowed at its first request's model (a session that switched model is replayed at that one)`,
      `windows per model (replay window of each loop: Claude Code's own value seen at the session start = observed, else the shipped table = seed, else assumed): ${(input.windowsByModel || []).map((x) => `${x.model} ${x.window.toLocaleString('en-US')} (${x.from === 'assumed' ? `assumed: ${x.why || 'none known'}` : x.from})`).join(', ')}`,
      ...(input.loops.some((L) => L.cards.long) ? ["a request above a model's prompt-size price step (Haiku 5.5: 100,000 prompt tokens) is priced on its long card, every component, at the prompt of that request"] : []),
      ...(input.loops.some((L) => L.mainTtl && !L.linked) ? [(() => { const c = (levers.mainTtl || {}).central; const w = mainTtlWord(c, mainTtlDirOf(input.loops)); return w ? (c < 0 ? `the saving includes main TTL as a cost of ${w} its row's figure (see its row)` : `the saving includes main TTL ${w} (see its row)`) : 'the saving includes main TTL, which the unseen part can move either way (see its row)'; })()] : []),
      `a stub keeps the prefix + ${CENTRAL.f} of the rest (0.20-0.33), native when the prefix is over ${CENTRAL.theta} of the firing point; the levers are left out one at a time, so they do not add up to the saving`,
    ],
  };
}

// Two decimals. Every dollar figure that reaches this text is rounded to the cent upstream, so a saving under half a cent
// prints "$0.00" and its share "n/a (under a cent)" (the honest output: the replay cannot tell that from nothing).
const usd = (n) => {
  if (n === null || n === undefined) return 'n/a';
  const s = Math.abs(n).toFixed(2);
  return `${n < 0 && s !== '0.00' ? '-' : ''}$${s}`;
};
const sgn = (n) => (n > 0 ? `+${usd(n)}` : usd(n));

export function formatCounterfactual(v) {
  const L = ['', 'Estimate vs no plugin (counterfactual replay of the usage numbers; estimates, not measurements)'];
  if (!v || v.error) {
    L.push(`  not estimated: ${v ? v.error : 'no data'}`);
    // WP5 D8: a loop whose model has no price is not replayed (never $0, never a guess): the keys are named
    if (v && Array.isArray(v.unpricedKeys) && v.unpricedKeys.length) L.push(`  no price: ${v.unpricedKeys.map((x) => `${x.key} (${x.requests} request(s))`).join(', ')}: not estimated (set stats.pricesPerMTok.<model>)`);
    return L;
  }
  const a = v.actual;
  const pings = typeof a.pingsUsd === 'number' && a.hiddenUsd !== null ? a.pingsUsd : null;
  L.push(`  actual bill: ${usd(a.usd)} (${pings !== null ? 'transcripts + hidden requests + keep-alive pings' : a.source}${a.hiddenUsd === null ? '' : `: ${usd(a.transcriptUsd)} + ${usd(a.hiddenUsd)}${pings !== null ? ` + ${usd(pings)}` : ''}`})`);
  L.push(`  replay with the plugin (calibration): ${usd(typeof v.onBilled === 'number' ? v.onBilled : v.on.central)}${v.calibration === null ? '' : ` (${v.calibration > 0 ? '+' : ''}${v.calibration}% vs the actual bill${a.hiddenUsd === null ? ', its summary requests left out: the transcripts hold none' : ''})`}`);
  // (CO N3: more than one session: each one's own calibration)
  const per = (v.calibrationBySession || []).filter((x) => x.calibration !== null);
  if (per.length > 1) L.push(`    per session: ${per.map((x) => `${String(x.session).slice(0, 8)} ${x.calibration > 0 ? '+' : ''}${x.calibration}%`).join(', ')}`);
  if (v.notEstimated) {
    L.push(`  no plugin: not estimated (${v.notEstimated})`);
    return L;
  }
  // 0.5.0 WP6: the replay the saving uses (summary requests in), with its own range, so the figures below subtract.
  L.push(`  replay with the plugin (estimate, summary requests in): ${usd(v.on.central)} (range ${usd(v.on.lo)}-${usd(v.on.hi)})`);
  L.push(`  no plugin (estimate): ${usd(v.off.central)} (range ${usd(v.off.lo)}-${usd(v.off.hi)})`);
  L.push(`  saving (estimate) = no plugin - replay with the plugin: ${usd(v.saving.central)} = ${v.savingShare === null || !v.savingShareRange ? 'n/a (under a cent)' : `${v.savingShare}%`} (range ${usd(v.saving.lo)} to ${usd(v.saving.hi)}${v.savingShare === null || !v.savingShareRange ? '' : `, ${v.savingShareRange[0]}% to ${v.savingShareRange[1]}%`})`);
  const loc = (x) => Number(x).toLocaleString('en-US');
  L.push(`  per lever, each left out alone (+ saved, - cost; estimates; ranges over ${v.counts.gridPoints} parameter sets):`);
  const lv = v.levers;
  const row = (name, x, note = '') => L.push(`    ${name.padEnd(28)} ${sgn(x.central).padStart(10)}  (${sgn(x.lo)} to ${sgn(x.hi)})${note ? `  ${note}` : ''}`);
  // 0.4.6 fix 1 (RS F5): every window of the sessions, never one number over a list; (RS F2) the user's in both worlds.
  const user = (v.windowsUser || []).length ? `the user's ${v.windowsUser.map(loc).join('/')} in both (respected)` : '';
  const seenNote = (v.windowsSeen || []).length ? `no window set by the plugin: the same window in both worlds (${v.windowsSeen.map(loc).join('/')})` : '';
  const winNote = v.pluginWindow ? `${(v.windowsPlugin && v.windowsPlugin.length ? v.windowsPlugin : [].concat(v.windowOn)).map(loc).join('/')} vs the default ${(v.windowsOff && v.windowsOff.length ? v.windowsOff : [v.windowOff]).map(loc).join('/')}${user ? `; ${user}` : ''}${seenNote ? `; ${seenNote}` : ''}` : user || seenNote ? `${[user, seenNote].filter(Boolean).join('; ')}: 0` : 'not the plugin\'s (no switch applied): 0';
  row('window', lv.window, v.stepGuardSessions > 0 ? `${winNote}; ${v.stepGuardSessions} of these set by the step guard (earlier compaction to stay under the price step)` : winNote);
  row('compaction mode', lv.compactionMode, `stubs where the plugin made them vs native summaries (${v.measured.stubs} stubs)`);
  // I6 (0.5.0): the wait after a tool round is in the bill with the plugin and cannot be separated by the replay; with
  // none in the selection (no window of the plugin's: it is inert) it shows 0.
  row('one-round wait', lv.oneRoundWait, v.counts.waits ? `in the bill with the plugin, not separated (${v.counts.waits} waits)` : 'inert: no wait in these sessions');
  row('handoff notes', lv.notes, `${lv.notes.notes} notes; inference: output after each note over the agent's mean; not in the saving (inference)`);
  // 0.4.6 fix 1 (RS F3): the no-plugin replay keeps each request's TTL, so this lever is not part of the saving.
  row('TTL split', lv.ttlSplit, '0 vs no plugin (the no-plugin replay keeps each request\'s TTL); this figure is vs every request at 1h');
  row('tool diet', lv.diet, 'deferral; connectors opt-in');
  row('spill / outline', lv.spillOutline, `net of the read-back trips (${usd(v.measured.trips)})`);
  row('keep-alive', lv.keepalive, `pings ${usd(v.measured.pings)}`);
  row('rules text', lv.rules, 'tokens only');
  // 0.5.0 `ttl.main` (I6): 0 where no session applied it; else main requests only, at the account's default lifetime vs the one set
  row('main TTL', lv.mainTtl || { central: 0, lo: 0, hi: 0 }, v.counts.mainTtl ? `${v.counts.mainTtlUnlinked > 0 ? (() => { const w = mainTtlWord((lv.mainTtl || {}).central, v.counts.mainTtlDir); return w ? ((lv.mainTtl || {}).central < 0 ? `a cost of ${w}, ` : `${w}, `) : ''; })() : ''}estimate: ${v.counts.mainTtl} session(s) ran at the lifetime this plugin set; their main requests re-priced at the account's default (1h where the limits show a subscription, else 5m); a run that paused longer than 5 minutes is where it costs more${v.counts.mainTtlUnlinked > 0 ? `; ${v.counts.mainTtlUnlinked} of them cannot be linked to an earlier run in your record of headless runs, so the first request of each run is priced as a new write in both worlds: a run that would have read the previous run's 1-hour cache is not in this figure` : ''}${v.counts.mainTtlShared > 0 ? `; ${v.counts.mainTtlShared} session(s) share a first prompt with an earlier run that ended within the default lifetime: priced as a read without the plugin (the range starts at nothing shared)` : ''}` : '0: not set');
  // 0.5.0 `prefix.skillChars` (I6): the skill listing the cap shortened, in the first prompt of each main loop, against the
  // listing of your own earlier sessions without the cap; "not measured here" without such sessions
  row('listing caps', lv.listing || { central: 0, lo: 0, hi: 0 }, !v.listingCapped ? 'not set in any session: 0' : v.listingMeasured || v.listingBaselined ? `estimate: ${v.listingBaselined || v.listingMeasured} session(s) with the cap, the skill listing against your own sessions without it (prefix.skillChars is a budget for the skill listing; a value above Claude Code's default makes the listing longer, and that shows as a cost here; with a lower budget skills keep their names and lose their descriptions)` : `${v.listingCapped} session(s) with the cap, not measured here (no session of yours without it to compare with): 0`);
  for (const s of v.assumptions) L.push(`  assumes: ${s}`);
  if (Array.isArray(v.savingBounds)) L.push(`  assumes: the saving range is each parameter set's no-plugin minus its own replay; it lies within no plugin low - replay high to no plugin high - replay low (${usd(v.savingBounds[0])} to ${usd(v.savingBounds[1])})`);
  if (v.counts.unpriced) L.push(`  left out: ${v.counts.unpriced} request(s) on models without a price${v.unpricedKeys && v.unpricedKeys.length ? ` (${v.unpricedKeys.map((x) => x.key).join(', ')}: not estimated; set stats.pricesPerMTok.<model>)` : ''}`);
  return L;
}

async function main() {
  const stats = await import('./stats.mjs');
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const args = stats.parseArgs([...argv.filter((x) => x !== '--json'), '--vs-off']);
  if (args.help) {
    process.stdout.write(`usage: node counterfactual.mjs [--session <id> | --since <span>] [--transcript <file>] [--project <dir>] [--data <dir>] [--off-window <tokens>] [--json]\n  the estimate of \`stats.mjs --vs-off\` alone\n`);
    return 0;
  }
  const rep = await stats.buildReport(args, process.env);
  if (rep.error) {
    process.stderr.write(`usage-saver: ${rep.error}\n`);
    return 1;
  }
  process.stdout.write(json ? JSON.stringify(rep.vsOff, null, 1) + '\n' : formatCounterfactual(rep.vsOff).slice(1).join('\n') + '\n');
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    (c) => process.exit(c),
    (e) => {
      process.stderr.write(`usage-saver: counterfactual failed: ${e && e.message}\n`);
      process.exit(1);
    },
  );
}

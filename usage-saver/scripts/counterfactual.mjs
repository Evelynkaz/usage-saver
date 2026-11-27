#!/usr/bin/env node
// 0.4.6 item 4b(4): what a session would have cost without the plugin, and what each lever did: an ESTIMATE.
// A port of the replay simulator of the long-session replay recheck (a replay of long sessions, calibrated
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
// The range is the spread over a grid of the parameters the recheck could not pin down.
//
// Usage: node counterfactual.mjs [stats.mjs selection flags] [--json] [--off-window <tokens>]
// (the same as `node stats.mjs --vs-off`).
import { fileURLToPath } from 'node:url';
import { priceFor } from '../lib/telemetry.mjs';

export const ENGINE_MARGIN = 33000; // the engine compacts at window - 33k (lib/compact.mjs STUB.firingOffset)
export const DEFAULT_WINDOW = 1000000; // Claude Code's window without the switch on the 1M models (the project notes)
export const SUMMARY_AT = 400000;
// The long-session replay (recheck-opus): a Mythos 5.2 summary request at 400k: 400k read plus
// about 19k tokens of output at the model's price.
export const SUMMARY_OUT = 19250;
export const STUB_REREAD_USD = 0.23; // extra growth in the requests after a stub (the long-session replay; inference)
export const NOTE_WINDOW = 8; // requests after a handoff note looked at
export const RATIO_DEFAULT = 0.96; // API context / Claude Code's estimate when no boundary measured it (the long-session replay: 0.92-1.0)
// 0.4.6 fix 1 (review RS F2): a replay with the plugin further than this off the actual bill does not fit the session
// (a window it cannot see, a mode it does not model): the no-plugin estimate is then not given.
export const CALIBRATION_MAX = 3;

// The recheck's central parameters and its grid (CENTRAL, variants()).
export const CENTRAL = Object.freeze({ f: 0.25, theta: 0.45, K: Object.freeze({ teammate: 50000, main: 52000, subagent: 27000 }), summaryOut: SUMMARY_OUT, multOn: 1.67, multOff: 1.2, cpt: 2.24, cptConn: 3.0, rho: 0.75, psi: 0.5 });
export function grid() {
  const out = [];
  for (const f of [0.2, 0.33]) for (const K of [30000, 80000]) for (const so of [13000, 25500]) for (const multOff of [1.0, 1.4]) for (const cpt of [2.24, 3.5]) for (const rho of [0.5, 1.0]) for (const psi of [0, 1]) out.push({ ...CENTRAL, f, K: { ...CENTRAL.K, teammate: K }, summaryOut: so, multOff, cpt, rho, psi });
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
export function inputsFrom({ requests, events = [], prices, kinds = new Map(), compactions = [], leverRows = [], pings = [], hiddenUsd = null, offWindow = DEFAULT_WINDOW }) {
  const by = new Map();
  let unpriced = 0;
  for (const r of requests) {
    const p = priceFor(r.model, prices);
    if (!p) {
      unpriced++;
      continue;
    }
    const k = `${r.session || '-'}|${r.agent || 'main'}`;
    if (!by.has(k)) by.set(k, []);
    by.get(k).push({ r, p });
  }
  // The window in force per session: the switch the plugin applied (lifecycle/applied), else not the plugin's.
  // 0.4.6 fix 1 (review RS F2): a window the plugin respected (lifecycle/respected-user-value: the user's own) is the
  // window of both worlds; one inherited from a process this plugin set is the plugin's.
  const windowOn = new Map();
  const windowUser = new Map();
  // 0.5.0 (WP3 D7): the window Claude Code itself had at the start, logged when the plugin set none (`windowSeen`,
  // lifecycle applied / skip): a number from 100000 to 1000000 only.
  const windowSeen = new Map();
  let waits = 0;
  for (const e of events) {
    if (e.component === 'compaction' && (e.action === 'skip-after-tool-round' || e.action === 'cut-after-reply')) waits++;
    if (e.component !== 'lifecycle') continue;
    if ((e.action === 'applied' || e.action === 'skip') && e.windowSeen && typeof e.windowSeen === 'object') {
      const t = e.windowSeen.tokens;
      if (Number.isInteger(t) && t >= 100000 && t <= 1000000) windowSeen.set(e.session || '-', t);
    }
    if (e.action === 'applied' && e.switches) {
      const w = Number(e.switches.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
      if (Number.isInteger(w) && w >= 100000) windowOn.set(e.session || '-', w);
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
    loops.push({ key: k, session, agent, kind, klass: kindClass(kind), price: list[0].p, rows, ratio: ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : null, sysPrefix, stubAllowed: stubs > 0 || intent, stubs, bridged, kept: keptEv, readBack, dietTokens, connChars, noteTs });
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
  const windows = { on: new Map(), off: offWindow, offBy: new Map(), user: new Map(), seen: new Map() };
  for (const L of loops) {
    const user = windowUser.has(L.session) ? windowUser.get(L.session) : null;
    const seen = windowOn.has(L.session) || user !== null || !windowSeen.has(L.session) ? null : windowSeen.get(L.session);
    windows.on.set(L.session, windowOn.has(L.session) ? windowOn.get(L.session) : user !== null ? user : seen !== null ? seen : offWindow);
    windows.offBy.set(L.session, user !== null ? user : seen !== null ? seen : offWindow);
    if (user !== null) windows.user.set(L.session, user);
    if (seen !== null) windows.seen.set(L.session, seen);
  }
  return { loops, measured, measuredBy, windows, waits, unpriced, hiddenUsd, ratioDefault, pluginWindow: loops.some((L) => windowOn.has(L.session)) };
}

// One loop replayed (simulate): costs by part.
export function simulate(L, F, mode, P, o = {}) {
  const rows = L.rows;
  const p = L.price;
  const add = o.addPrefix || 0;
  const sysA = L.sysPrefix + add;
  const K = P.K[L.klass];
  const S400 = (SUMMARY_AT * p.cacheRead + P.summaryOut * p.output) / 1e6;
  const mult = o.mult;
  const kept = o.kept || [];
  let ki = 0;
  const C = { cr: 0, fresh: 0, out: 0, think: 0, summary: 0, cmp: 0, growth: 0, lapse: 0, nStub: 0, nNative: 0, nLapse: 0, maxCtx: 0 };
  const ttlForce = o.ttlForce || null;
  const wp = (x) => ((ttlForce || (x.w5 > x.w1 ? '5m' : '1h')) === '5m' ? p.cacheWrite5m : p.cacheWrite1h);
  let ctx = rows[0].ctx + add;
  C.cr += ((rows[0].cr + (rows[0].cr ? add : 0)) * p.cacheRead) / 1e6;
  C.fresh += ((rows[0].cw + (rows[0].cr ? 0 : add)) * wp(rows[0])) / 1e6;
  let Pprev = sysA;
  let pending = null;
  for (let n = 0; n < rows.length; n++) {
    const x = rows[n];
    C.out += ((x.out - x.think) * p.output) / 1e6;
    C.think += (x.think * p.output) / 1e6;
    if (n === 0) continue;
    let delta = x.delta;
    while (ki < kept.length && kept[ki].t < x.t) delta += kept[ki++].tokens;
    // (a read-back's tokens come out, RS F1: never below nothing)
    if (delta < 0) delta = 0;
    const w = wp(x);
    let ttl = ttlForce ? (ttlForce === '5m' ? 300 : 3600) : x.ttl;
    if (o.bridged && o.bridged.has(n)) ttl = Infinity;
    if (pending) {
      if (pending === 'native') {
        C.summary += mult * (S400 + ((ctx - SUMMARY_AT) * p.cacheRead) / 1e6);
        C.nNative++;
        ctx = K;
        Pprev = K;
      } else {
        const post = Pprev + P.f * (ctx - Pprev);
        C.nStub++;
        ctx = post;
        Pprev = post;
      }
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
export function scenario(input, P, { window = 'on', mode = 'stub', spill = true, diet = true, keepalive = true, rules = true, mult = null, ttlForce = null } = {}) {
  let usd = 0;
  const parts = { nStub: 0, nNative: 0, nLapse: 0, summary: 0, cmp: 0, lapse: 0 };
  for (const L of input.loops) {
    const W = window === 'on' ? input.windows.on.get(L.session) : input.windows.offBy && input.windows.offBy.has(L.session) ? input.windows.offBy.get(L.session) : input.windows.off;
    const F = (W - ENGINE_MARGIN) * L.ratio;
    const o = { mult: mult === null ? P.multOn : mult, ttlForce };
    // Without spill / outline the kept-out tokens are back in the context, and the read-backs (which the plugin's
    // saved files caused) are not there (0.4.6 fix 1, RS F1: they were counted in the deltas as well).
    if (!spill) o.kept = [...L.kept.map((x) => ({ t: x.t, tokens: x.chars / P.cpt })), ...(L.readBack || []).map((x) => ({ t: x.t, tokens: -x.chars / P.cpt }))].sort((a, b) => a.t - b.t);
    if (!diet) o.addPrefix = L.dietTokens + Math.round(L.connChars / P.cptConn);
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
      const e = after.reduce((s, x) => s + (x.out - mean), 0);
      if (e > 0) extra += (e * L.price.output) / 1e6;
    }
  }
  return { notes: n, central: -extra / 2, lo: -extra, hi: 0 };
}

// One parameter set: plugin on, no plugin, the saving, and each lever left out alone from plugin on
// (positive: the lever saved that much; negative: it cost that much).
export function evaluate(input, P) {
  const on = scenario(input, P);
  const off = scenario(input, P, { window: 'off', mode: 'native', spill: false, diet: false, keepalive: false, rules: false, mult: P.multOff });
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
    const billed = b && b.hiddenUsd === null ? sc.usd - sc.parts.summary : sc.usd;
    const actual = b && Number.isFinite(b.actualUsd) ? b.actualUsd : null;
    out.push({ session: s, calibration: actual !== null && actual > 0 ? Math.round(((billed - actual) / actual) * 1000) / 10 : null });
  }
  return out;
}

// The whole estimate: central, the grid's range, the per-lever estimates, the calibration against the bill.
// 0.4.6 fix 2 (CO N3): with `bySession` the calibration is also per session; one session over CALIBRATION_MAX gives
// "not estimated" (the whole selection can be within it while a session does not fit).
export function counterfactual(input, { actualUsd, transcriptUsd, pingsUsd, bySession } = {}) {
  if (!input.loops.length) return { estimate: true, error: 'no priced requests to replay' };
  const c = evaluate(input, CENTRAL);
  const g = grid().map((P) => evaluate(input, P));
  const levers = {};
  for (const k of Object.keys(c.levers)) levers[k] = range(c.levers[k], g.map((x) => x.levers[k]));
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
  const onBilled = input.hiddenUsd === null ? c.on - c.parts.on.summary : c.on;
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
  const share = notEstimated ? null : offR.central > 0 ? pct(savingC / offR.central) : c.off > 0 ? pct(c.saving / c.off) : null;
  const shares = notEstimated ? [] : [...g.map((x) => x.saving / x.off), c.saving / c.off].filter(Number.isFinite).map(pct);
  if (share !== null) shares.push(share);
  const shareRange = notEstimated ? null : shares.length ? [Math.min(...shares), Math.max(...shares)] : [0, 0];
  const winList = (m) => [...new Set([...m.values()])].sort((a, b) => a - b);
  const pluginSessions = new Map(sessions.filter((x) => !input.windows.user || !input.windows.user.has(x)).map((x) => [x, input.windows.on.get(x)]));
  return {
    estimate: true,
    method: 'replay of the usage numbers (port of a replay of long sessions); every figure an estimate',
    windowOn: won.length === 1 ? won[0] : won,
    windowOff: input.windows.off,
    pluginWindow: input.pluginWindow,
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
    counts: { loops: input.loops.length, requests: input.loops.reduce((n, L) => n + L.rows.length, 0), stubsOn: Math.round(c.parts.on.nStub), nativesOn: Math.round(c.parts.on.nNative), nativesOff: Math.round(c.parts.off.nNative), waits: input.waits || 0, unpriced: input.unpriced, gridPoints: g.length },
    measured: { trips: r2(input.measured.trips), rules: r2(input.measured.rules), pings: r2(input.measured.pings), stubs: input.measured.stubs },
    assumptions: [
      `no plugin: the window Claude Code had (seen at the session start), else ${input.windows.off.toLocaleString('en-US')} (fires at ${(input.windows.off - ENGINE_MARGIN).toLocaleString('en-US')}), native summaries, the kept-out tokens back (${CENTRAL.cpt} chars/token; 3.5 in the range) and no read-back (neither its tokens nor its round trip), the diet's tokens in every request, no keep-alive, no rules text, the same cache TTL per request`,
      `a native summary leaves ${CENTRAL.K.teammate / 1000}k (teammates; 30-80k in the range), ${CENTRAL.K.main / 1000}k (main), ${CENTRAL.K.subagent / 1000}k (subagents) and costs one summary request (400k read + ${SUMMARY_OUT.toLocaleString('en-US')} output tokens at 400k) x ${CENTRAL.multOn} with the plugin, x ${CENTRAL.multOff} without (precomputes; the long-session replay)`,
      `a stub keeps the prefix + ${CENTRAL.f} of the rest (0.20-0.33), native when the prefix is over ${CENTRAL.theta} of the firing point; the levers are left out one at a time, so they do not add up to the saving`,
    ],
  };
}

const usd = (n) => (n === null || n === undefined ? 'n/a' : `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`);
const sgn = (n) => (n > 0 ? `+${usd(n)}` : usd(n));

export function formatCounterfactual(v) {
  const L = ['', 'Estimate vs no plugin (counterfactual replay of the usage numbers; estimates, not measurements)'];
  if (!v || v.error) {
    L.push(`  not estimated: ${v ? v.error : 'no data'}`);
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
  L.push(`  saving (estimate) = no plugin - replay with the plugin: ${usd(v.saving.central)} = ${v.savingShare}% (range ${usd(v.saving.lo)} to ${usd(v.saving.hi)}, ${v.savingShareRange[0]}% to ${v.savingShareRange[1]}%)`);
  const loc = (x) => Number(x).toLocaleString('en-US');
  L.push(`  per lever, each left out alone (+ saved, - cost; estimates; ranges over ${v.counts.gridPoints} parameter sets):`);
  const lv = v.levers;
  const row = (name, x, note = '') => L.push(`    ${name.padEnd(28)} ${sgn(x.central).padStart(10)}  (${sgn(x.lo)} to ${sgn(x.hi)})${note ? `  ${note}` : ''}`);
  // 0.4.6 fix 1 (RS F5): every window of the sessions, never one number over a list; (RS F2) the user's in both worlds.
  const user = (v.windowsUser || []).length ? `the user's ${v.windowsUser.map(loc).join('/')} in both (respected)` : '';
  const seenNote = (v.windowsSeen || []).length ? `no window set by the plugin: the same window in both worlds (${v.windowsSeen.map(loc).join('/')})` : '';
  const winNote = v.pluginWindow ? `${(v.windowsPlugin && v.windowsPlugin.length ? v.windowsPlugin : [].concat(v.windowOn)).map(loc).join('/')} vs the default ${loc(v.windowOff)}${user ? `; ${user}` : ''}${seenNote ? `; ${seenNote}` : ''}` : user || seenNote ? `${[user, seenNote].filter(Boolean).join('; ')}: 0` : 'not the plugin\'s (no switch applied): 0';
  row('window', lv.window, winNote);
  row('compaction mode', lv.compactionMode, `stubs where the plugin made them vs native summaries (${v.measured.stubs} stubs)`);
  // I6 (0.5.0): the wait after a tool round is in the bill with the plugin and cannot be separated by the replay; with
  // none in the selection (no window of the plugin's: it is inert) it shows 0.
  row('one-round wait', lv.oneRoundWait, v.counts.waits ? `in the bill with the plugin, not separated (${v.counts.waits} waits)` : 'inert: no wait in these sessions');
  row('handoff notes', lv.notes, `${lv.notes.notes} notes; inference: output after each note over the agent's mean`);
  // 0.4.6 fix 1 (RS F3): the no-plugin replay keeps each request's TTL, so this lever is not part of the saving.
  row('TTL split', lv.ttlSplit, '0 vs no plugin (the no-plugin replay keeps each request\'s TTL); this figure is vs every request at 1h');
  row('tool diet', lv.diet, 'deferral; connectors opt-in');
  row('spill / outline', lv.spillOutline, `net of the read-back trips (${usd(v.measured.trips)})`);
  row('keep-alive', lv.keepalive, `pings ${usd(v.measured.pings)}`);
  row('rules text', lv.rules, 'tokens only');
  for (const s of v.assumptions) L.push(`  assumes: ${s}`);
  if (Array.isArray(v.savingBounds)) L.push(`  assumes: the saving range is each parameter set's no-plugin minus its own replay; it lies within no plugin low - replay high to no plugin high - replay low (${usd(v.savingBounds[0])} to ${usd(v.savingBounds[1])})`);
  if (v.counts.unpriced) L.push(`  left out: ${v.counts.unpriced} request(s) on models without a price`);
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

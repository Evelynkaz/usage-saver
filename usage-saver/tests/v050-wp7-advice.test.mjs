// 0.5.0 WP7 round W6: advice rows. From the user's own token records and settings the plugin works out what could still be
// recovered (an idle compaction that did not run on long breaks, a cache lifetime that lapsed on returns, settings that cost
// money, the start prefix, cold returns, headless runs spaced apart) and shows it on request: rows in the doctor, sections in
// the audit, a block "opportunity" in the stats. Advice is never counted as a saving; every dollar figure prices each request at
// its own prompt size, is an estimate with its range, is n/a (never $0) where the model has no price. Pull only: nothing here
// reaches a conversation. The mod's one new thing is the `prefix/listing` event (one `summary` breakdown per session, never `full`).
// Fixtures are synthetic rows built here. Round numbers: input 10, output 50, 5m write 12.5, 1h write 20, read 1 USD per MTok.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as adv from '../lib/advice.mjs';
import * as sum from '../lib/summary.mjs';
import * as cf from '../scripts/counterfactual.mjs';
import * as doctor from '../scripts/doctor.mjs';
import * as stats from '../scripts/stats.mjs';
import * as audit from '../scripts/audit.mjs';
import * as core from '../lib/core.mjs';
import { ROOT, tmpDir, rm, write, isolatedEnv, DEFAULTS } from './helpers.mjs';
import { modLines } from './mod-fake.mjs';
import { HAIKU, setup, start, request as hreq, settle } from './wp7-hints-kit.mjs';

const T0 = Date.UTC(2026, 10, 20, 8, 0, 0);
const M = 60000;
const MODEL = 'claude-testmodel-1';
const STEPM = 'claude-stepmodel-1';
const PLAIN = { input: 10, output: 50, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1 };
const STEPPED = { ...PLAIN, longPrompt: { abovePromptTokens: 100000, input: 50, output: 250, cacheWrite5m: 62.5, cacheWrite1h: 100, cacheRead: 5 } };
const PRICES = { [MODEL]: PLAIN, [STEPM]: STEPPED };
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg || ''} ${a} vs ${b}`);

// One main-loop request `min` minutes after T0 (the numbers are plain: the prompt is in + cr + cw).
function R(min, { cr = 0, cw1 = 0, cw5 = 0, inp = 0, out = 100, stop = 'end_turn', session = 's1', agent = 'main', kind = 'main-interactive', model = MODEL, resultChars = null } = {}) {
  return { session, agent, ts: T0 + min * M, model, in: inp, cr, cw: cw1 + cw5, cw5, cw1, out, think: 0, stop, kind, ...(resultChars ? { resultChars } : {}) };
}
// Three long breaks of 56 minutes at about 250k tokens on a 1h cache, each a return that re-writes 247,000 tokens.
function breaks(n = 3, o = {}) {
  const rows = [R(0, { cw1: 250000, ...o })];
  let t = 0;
  for (let i = 0; i < n; i++) {
    t += 2;
    rows.push(R(t, { cr: 250000 + i * 1000, cw1: 1000, ...o }));
    t += 56;
    rows.push(R(t, { cr: 5000, cw1: 247000 + i * 1000 + 1000, ...o }));
  }
  return rows;
}
// The same breaks after a 5,500-token first request (round B, F1: the start prefix is the first request's whole prompt, and these
// derivations use 5,500 for it), then the 250,000 context.
function breaksAfterSmallStart(n = 3, o = {}) {
  return [R(0, { cw1: 5500, ...o }), R(1, { cr: 5500, cw1: 244500, ...o }), ...breaks(n, o).slice(1)];
}
const S = (pre) => sum.summaryOutRange(pre);

// ---------------------------------------------------------------- the summary model lives in one place

test('FF A: the summary model is one function: scripts/counterfactual.mjs exports the very function and constants of lib/summary.mjs, its figures unchanged', () => {
  assert.equal(cf.summaryOutAt, sum.summaryOutAt);
  assert.equal(cf.SUMMARY_IN, sum.SUMMARY_IN);
  assert.equal(cf.SUMMARY_FIT_REAL, sum.SUMMARY_FIT_REAL);
  assert.equal(cf.SUMMARY_FIT_MIXED, sum.SUMMARY_FIT_MIXED);
  const r = sum.summaryOutRange(400000);
  assert.deepEqual(r, { cheap: 5177, central: 14174, dear: 19250 });
  assert.equal(r.central, cf.summaryOutAt(400000, cf.CENTRAL));
  assert.equal(r.cheap, cf.summaryOutAt(400000, { ...cf.CENTRAL, sumFit: cf.SUMMARY_FIT_MIXED, sumCpt: 3.0, sumThink: 1 }));
  assert.equal(r.dear, cf.summaryOutAt(400000, { ...cf.CENTRAL, summaryFixed: 19250 }));
  // the grid's two ends are the same objects' figures
  const g = cf.grid();
  assert.ok(g.some((P) => cf.summaryOutAt(250000, P) === sum.summaryOutRange(250000).cheap));
  assert.ok(g.some((P) => cf.summaryOutAt(250000, P) === sum.summaryOutRange(250000).dear));
});

// ---------------------------------------------------------------- B (two low notes of an earlier review on the counterfactual)

test('FF B2: the dear end of the summary range is never below the central at that size: above about 920,000 tokens of context it is the central', () => {
  const central = (pre) => cf.summaryOutAt(pre, cf.CENTRAL);
  assert.ok(central(1000000) > 19250, `the central at 1,000,000 is ${central(1000000)}`);
  assert.equal(cf.summaryOutAt(1000000, { ...cf.CENTRAL, summaryFixed: 19250 }), central(1000000));
  assert.equal(sum.summaryOutRange(1000000).dear, central(1000000));
  assert.equal(cf.summaryOutAt(400000, { ...cf.CENTRAL, summaryFixed: 19250 }), 19250, 'where the central is smaller the figure stays');
  for (const pre of [1000, 100000, 400000, 900000, 1000000, 1200000]) {
    assert.ok(sum.summaryOutRange(pre).dear >= central(pre), `at ${pre}`);
    for (const P of cf.grid().filter((x) => x.summaryFixed !== null)) assert.ok(cf.summaryOutAt(pre, P) >= central(pre), `every dear grid point at ${pre}`);
  }
  const input = cf.inputsFrom({ requests: [{ session: 's1', agent: null, ts: T0, model: MODEL, in: 0, cr: 0, cw: 9000, cw5: 0, cw1: 9000, out: 10, think: 0, compact: null }], prices: PRICES });
  const text = cf.counterfactual(input, { actualUsd: 0.2, transcriptUsd: 0.2 }).assumptions.join('\n');
  assert.match(text, /dear end[^\n]*19,250 output tokens at any size/);
  assert.match(text, /the central itself where that is larger/);
});

// two requests of a 200K-window model under a plugin window of 433,000 (capped: the same window in both worlds)
function sameWindow(extraEvents = []) {
  const models = { [MODEL]: { family: 'opus', class: 'r10', window: 200000 } };
  const ev = [{ ts: new Date(T0 - 1000).toISOString(), session: 's1', component: 'lifecycle', action: 'applied', switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '433000' } }, ...extraEvents];
  const reqs = [];
  let ctx = 100000;
  for (let i = 0; i < 6; i++) {
    if (i) ctx += 20000;
    reqs.push({ session: 's1', agent: null, ts: T0 + i * M, model: MODEL, in: 0, cr: i ? ctx - 20000 : 0, cw: i ? 20000 : ctx, cw5: 0, cw1: i ? 20000 : ctx, out: 1000, think: 0, compact: null });
  }
  return cf.inputsFrom({ requests: reqs, events: ev, prices: PRICES, models, shipped: models });
}
const wait = (session, action = 'skip-after-tool-round', agent = null) => ({ ts: new Date(T0 + 1000).toISOString(), session, ...(agent ? { agent } : {}), component: 'compaction', action });

test('FF B1: a loop whose window is the same in both worlds gets the larger with-plugin summary multiplier when the plugin\'s one-round wait acted in it (skip-after-tool-round or cut-after-reply), else the no-plugin one', () => {
  const none = sameWindow();
  const L0 = none.loops[0];
  assert.deepEqual([L0.winOn, L0.winOff], [200000, 200000]);
  const mult = (input, m) => cf.simulate(input.loops[0], (200000 - cf.ENGINE_MARGIN) * input.loops[0].ratio, 'native', cf.CENTRAL, { mult: m }).summary;
  const own = mult(none, cf.CENTRAL.multOff);
  assert.ok(own > 0, 'the loop compacts');
  near(cf.scenario(none, cf.CENTRAL).parts.summary, own, 'no wait: x1.2');
  const w = sameWindow([wait('s1', 'skip-after-tool-round')]);
  near(cf.scenario(w, cf.CENTRAL).parts.summary, mult(w, cf.CENTRAL.multOn), 'skip-after-tool-round: x1.67');
  // cut-after-reply also marks the loop as waited, but it is a stub-intent action (STUB_INTENT: the with-plugin world is a stub there,
  // no native summary at all), so the multiplier has nothing to act on: the flag is the observable (changed from a summary comparison:
  // the first run gave 0 for the stub world, which is the model's own answer for a stub-intent loop)
  assert.equal(sameWindow([wait('s1', 'cut-after-reply')]).loops[0].waited, true, 'cut-after-reply: the wait acted');
  assert.equal(none.loops[0].waited, false);
  near(cf.scenario(sameWindow([wait('s2')]), cf.CENTRAL).parts.summary, own, 'another session\'s wait is not this loop\'s');
  near(cf.scenario(sameWindow([wait('s1', 'skip-after-tool-round', 'a7')]), cf.CENTRAL).parts.summary, own, 'an agent\'s wait is not the main loop\'s');
  // changed from action 'stub' (a stub-intent action: the loop becomes a stub world with no native summary, so the figure is 0
  // whatever the multiplier): any other compaction action is not a wait, and a stub action is not one either
  near(cf.scenario(sameWindow([{ ...wait('s1'), action: 'native' }]), cf.CENTRAL).parts.summary, own, 'another compaction action is not a wait');
  assert.equal(sameWindow([{ ...wait('s1'), action: 'stub' }]).loops[0].waited, false, 'a stub is not a wait');
  const v = cf.counterfactual(sameWindow([wait('s1')]), { actualUsd: 1, transcriptUsd: 1 });
  assert.match(v.assumptions.join('\n'), /with it too for a loop whose window is the same in both worlds and where the plugin's one-round wait never acted/);
});

// F18 (fix round): the multiplier of a `cut-after-reply` loop was no longer pinned (it is a stub-intent action: where the previous
// prompt is under the stub share of the firing point the with-plugin world is a stub and no native summary happens). A loop whose
// first request reads a start prefix of 90,000 tokens (above 0.45 of the firing point of a 200,000 window) summarizes natively even
// in the with-plugin world: that summary must carry the with-plugin multiplier when the wait acted, the no-plugin one when not.
function sameWindowBigPrefix(extraEvents = []) {
  const models = { [MODEL]: { family: 'opus', class: 'r10', window: 200000 } };
  const ev = [{ ts: new Date(T0 - 1000).toISOString(), session: 's1', component: 'lifecycle', action: 'applied', switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '433000' } }, ...extraEvents];
  const reqs = [];
  let ctx = 100000;
  for (let i = 0; i < 6; i++) {
    if (i) ctx += 20000;
    reqs.push({ session: 's1', agent: null, ts: T0 + i * M, model: MODEL, in: 0, cr: i ? ctx - 20000 : 90000, cw: i ? 20000 : ctx - 90000, cw5: 0, cw1: i ? 20000 : ctx - 90000, out: 1000, think: 0, compact: null });
  }
  return cf.inputsFrom({ requests: reqs, events: ev, prices: PRICES, models, shipped: models });
}

test('FF B1: cut-after-reply with a start prefix above the stub share: a native summary happens and carries the with-plugin multiplier; without the wait, the no-plugin one', () => {
  const none = sameWindowBigPrefix();
  const w = sameWindowBigPrefix([wait('s1', 'cut-after-reply')]);
  assert.deepEqual([none.loops[0].winOn, none.loops[0].winOff], [200000, 200000]);
  assert.equal(w.loops[0].waited, true);
  const mult = (input, m) => cf.simulate(input.loops[0], (200000 - cf.ENGINE_MARGIN) * input.loops[0].ratio, 'native', cf.CENTRAL, { mult: m }).summary;
  const own = cf.scenario(none, cf.CENTRAL).parts.summary;
  assert.ok(own > 0, 'a native summary happens');
  near(own, mult(none, cf.CENTRAL.multOff), 'no wait: the no-plugin multiplier');
  const on = cf.scenario(w, cf.CENTRAL).parts.summary;
  near(on, mult(w, cf.CENTRAL.multOn), 'cut-after-reply: the with-plugin multiplier');
  assert.ok(on > own, 'x1.67 against x1.2 on the same summary');
});

// ---------------------------------------------------------------- lib/advice.mjs: loops

test('loopsOf: start to start gap, the previous stop reason, the cache lifetime of each request (a request that writes nothing keeps the earlier one)', () => {
  const rows = [R(0, { cw5: 1000, stop: 'tool_use' }), R(7, { cr: 1000, stop: 'end_turn' }), R(8, { cr: 1000, cw1: 5 })];
  const [L] = adv.loopsOf(rows);
  assert.deepEqual(L.rows.map((x) => [x.gapMs, x.prevStop, x.ttl]), [[null, null, '5m'], [7 * M, 'tool_use', '5m'], [M, 'end_turn', '1h']]);
  assert.equal(L.rows[1].ctx, 1000);
  // a request written 1h and 5m at once lapses at the shorter lifetime (as everywhere else in the plugin)
  assert.equal(adv.loopsOf([R(0, { cw1: 10, cw5: 10 })])[0].rows[0].ttl, '5m');
  // failed requests (no usage) are not rows
  assert.equal(adv.loopsOf([{ ...R(0), in: null, cr: null, cw: null }])[0], undefined);
});

// ---------------------------------------------------------------- idle compaction

test('idleCompactionFacts: a break of 56 minutes on a 1h cache at 251,000 tokens with no compaction is qualifying and unfired; the replay is the re-write minus the summary request and what follows it (by hand), range cheap to dear', () => {
  const f = adv.idleCompactionFacts({ rows: breaksAfterSmallStart(1), prices: PRICES });
  assert.deepEqual([f.qualifying, f.fired, f.unfired, f.unpriced], [1, 0, 1, 0]);
  const rewrite = (247000 + 1000) * 20 / 1e6; // the return wrote 248,000 at 1h: 4.96
  near(f.lapsedRewriteUsd, rewrite, 'what the return paid');
  const pre = 251000; // the request before the break
  const cost = (v, A, Rr) => {
    const s = S(pre)[v];
    const summary = (pre * 1 + 7300 * 10 + s * 50) / 1e6; // the context read from the cache, 7,300 uncached, the summary written
    const post = (5500 * 1 + (s + A) * 20 + Rr * 20) / 1e6; // the start prefix read, the summary and 15k written, the re-read
    return summary + post;
  };
  near(f.replayUsd.central, rewrite - cost('central', 15000, 20000), 'central');
  near(f.replayUsd.hi, rewrite - cost('cheap', 5000, 0), 'cheap end of the summary, 5k after it, no re-read');
  near(f.replayUsd.lo, rewrite - cost('dear', 40000, 50000), 'dear end of the summary, 40k after it, 50k re-read');
  assert.ok(f.replayUsd.lo < f.replayUsd.central && f.replayUsd.central < f.replayUsd.hi);
  assert.ok(f.replayUsd.central > 0);
});

test('idleCompactionFacts: the summary is the counterfactual\'s model (its function and range ends), so the advice and --vs-off cannot disagree', () => {
  const pre = 251000;
  const s = sum.summaryOutRange(pre);
  assert.equal(s.central, cf.summaryOutAt(pre, cf.CENTRAL));
  const f = adv.idleCompactionFacts({ rows: breaks(1), prices: PRICES });
  // moving the model changes the figure: the cheap end is lower than the central by (central - cheap) output tokens x 50 (+ the same tokens written at 20)
  const dCentral = f.replayUsd.hi - f.replayUsd.central;
  const expect = ((s.central - s.cheap) * (50 + 20) + (15000 - 5000) * 20 + 20000 * 20) / 1e6;
  near(dCentral, expect, 'the gap between the central and the cheap end is the model\'s');
});

test('idleCompactionFacts: fired = a main auto or precompute compaction (a record, or the plugin\'s ic-seen event) inside the gap; a manual one, an agent\'s and one outside the gap do not count', () => {
  const rows = breaks(3);
  const at = (min) => T0 + min * M;
  // the three gaps are (2, 58), (60, 116), (118, 174) minutes: an auto one in the first, a manual one and an agent's auto one in the
  // second, a precompute in the third, and an auto one between two gaps (59: outside every gap)
  const comp = [{ session: 's1', agent: 'main', ts: at(30), trigger: 'auto' }, { session: 's1', agent: 'main', ts: at(90), trigger: 'manual' }, { session: 's1', agent: 'a1', ts: at(91), trigger: 'auto' }, { session: 's1', agent: 'main', ts: at(130), trigger: 'precompute' }, { session: 's1', agent: 'main', ts: at(59), trigger: 'auto' }];
  const f = adv.idleCompactionFacts({ rows, compactions: comp, prices: PRICES });
  assert.deepEqual([f.qualifying, f.fired, f.unfired], [3, 2, 1]);
  near(f.lapsedRewriteUsd, 249000 * 20 / 1e6, 'only the unfired break\'s re-write (the second return wrote 249,000) is the figure');
});

test('idleCompactionFacts: ic-seen events count as fired; below the minimum, under 55 minutes, a 5m cache, a tool-use end or a headless run do not qualify', () => {
  const rows = breaks(3);
  const seen = [{ component: 'keepalive', action: 'ic-seen', session: 's1', ts: new Date(T0 + 30 * M).toISOString() }];
  const f = adv.idleCompactionFacts({ rows, icSeen: seen, prices: PRICES });
  assert.deepEqual([f.qualifying, f.fired], [3, 1]);
  assert.equal(adv.idleCompactionFacts({ rows, minTokens: 300000, prices: PRICES }).qualifying, 0, 'the context 251,000 is below a minimum of 300,000');
  assert.equal(adv.idleCompactionFacts({ rows: breaks(3, { kind: 'main-headless' }), prices: PRICES }).qualifying, 0, 'headless');
  const short = [R(0, { cw1: 250000 }), R(54, { cr: 5000, cw1: 245000 })];
  assert.equal(adv.idleCompactionFacts({ rows: short, prices: PRICES }).qualifying, 0, '54 minutes is under 0.9 x 1h + 1 minute');
  const tool = [R(0, { cw1: 250000, stop: 'tool_use' }), R(56, { cr: 5000, cw1: 245000 })];
  assert.equal(adv.idleCompactionFacts({ rows: tool, prices: PRICES }).qualifying, 0, 'a break after a tool call is not an idle');
  const five = [R(0, { cw5: 250000 }), R(56, { cr: 5000, cw5: 245000 })];
  assert.equal(adv.idleCompactionFacts({ rows: five, prices: PRICES }).qualifying, 0, 'a 5m cache');
  assert.equal(adv.idleCompactionFacts({ rows: breaks(3, { agent: 'a9' }), prices: PRICES }).qualifying, 0, 'an agent loop');
});

test('idleCompactionFacts: a model with no price gives no dollar figure (null, never 0) and says how many breaks were left out', () => {
  const f = adv.idleCompactionFacts({ rows: breaks(2, { model: 'claude-noprice-9' }), prices: PRICES });
  assert.deepEqual([f.qualifying, f.unpriced], [2, 2]);
  assert.equal(f.replayUsd, null);
  assert.equal(f.lapsedRewriteUsd, null);
});

test('idleCompactionFacts: a stepped model prices the summary request and the request after it each at its own prompt size', () => {
  const f = adv.idleCompactionFacts({ rows: breaksAfterSmallStart(1, { model: STEPM }), prices: PRICES });
  const pre = 251000;
  const s = S(pre).central;
  // the return (prompt 253,000 > 100,000) paid its write at the long card: 248,000 x 100
  const rewrite = (248000 * 100) / 1e6;
  // the summary request (251,000 + 7,300 above the step): long card; what follows: 5,500 + summary + 15k + 20k = about 51k, under the step: the base card
  const summary = (pre * 5 + 7300 * 50 + s * 250) / 1e6;
  const post = (5500 * 1 + (s + 15000) * 20 + 20000 * 20) / 1e6;
  near(f.replayUsd.central, rewrite - summary - post);
});

// ---------------------------------------------------------------- cache lifetime and long tool calls

test('ttlMismatchFacts: main-loop requests on a 5m cache that came back after more than 5 minutes; the re-write, and the replay at 1h (the held part read, every 5m write at the 1h price)', () => {
  const rows = [R(0, { cw5: 100000 }), R(2, { cr: 100000, cw5: 1000 }), R(10, { cr: 5000, cw5: 97000, stop: 'tool_use' }), R(11, { cr: 102000, cw5: 500 })];
  const f = adv.ttlMismatchFacts({ rows, prices: PRICES });
  assert.deepEqual([f.requests5m, f.count], [4, 1]);
  near(f.rewriteUsd, (97000 * 12.5) / 1e6, 'the lapsed request wrote 97,000 at 5m');
  // the held part: min(cw5, previous prompt - cr) = min(97000, 101000 - 5000) = 96,000 read instead of written: 96,000 x (12.5 - 1);
  // the premium of the 1h write on every other 5m write: (100,000 + 1,000 + 1,000 of the lapsed one + 500) x (20 - 12.5)
  const savings = (96000 * (12.5 - 1)) / 1e6;
  const premium = ((100000 + 1000 + (97000 - 96000) + 500) * (20 - 12.5)) / 1e6;
  near(f.netUsd.central, savings - premium, 'central');
  near(f.netUsd.lo, savings / 2 - premium, 'half of the lapsed part held');
  assert.equal(f.netUsd.hi, f.netUsd.central);
});

test('ttlMismatchFacts: a gap of exactly 5 minutes is not a lapse; a 1h cache is never counted; long tool calls: a request after a tool call over its cache lifetime that missed', () => {
  const rows = [R(0, { cw5: 100000, stop: 'tool_use' }), R(5, { cr: 100000, cw5: 10 }), R(6, { cr: 100010, cw1: 10, stop: 'tool_use' }), R(80, { cr: 5000, cw1: 95000 })];
  const f = adv.ttlMismatchFacts({ rows, prices: PRICES });
  assert.equal(f.count, 0, 'the gap of 5 minutes is not over the lifetime; the later requests are on 1h');
  assert.equal(f.longToolCalls.count, 1, 'the 74-minute wait after the tool call lapsed the 1h cache');
  near(f.longToolCalls.rewriteUsd, (95000 * 20) / 1e6);
  const g = adv.ttlMismatchFacts({ rows: [R(0, { cw5: 100000, stop: 'tool_use' }), R(6, { cr: 4000, cw5: 98000 })], prices: PRICES });
  assert.deepEqual([g.count, g.longToolCalls.count], [1, 1]);
});

test('ttlMismatchFacts: no price -> null figures, never $0', () => {
  const f = adv.ttlMismatchFacts({ rows: [R(0, { cw5: 100000, model: 'claude-noprice-9' }), R(10, { cr: 5000, cw5: 97000, model: 'claude-noprice-9' })], prices: PRICES });
  assert.equal(f.count, 1);
  assert.equal(f.rewriteUsd, null);
  assert.equal(f.netUsd, null);
});

// ---------------------------------------------------------------- settings that cost money

const lookupOf = (vars) => (name) => (Object.prototype.hasOwnProperty.call(vars, name) ? { value: vars[name], source: 'env' } : null);
const settingRows = (vars, extra = {}) => adv.costlySettings({ lookup: lookupOf(vars), rows: breaks(1), prices: PRICES, ...extra });

test('costlySettings: silent when nothing is set (or set to the harmless value)', () => {
  assert.deepEqual(settingRows({}), []);
  assert.deepEqual(settingRows({ ENABLE_TOOL_SEARCH: 'true', FORCE_PROMPT_CACHING_5M: '0', DISABLE_AUTO_COMPACT: 'false', DISABLE_PROMPT_CACHING: '' }), []);
});

test('costlySettings: each setting that costs money has its own row, named, with what the user\'s records show and no value text', () => {
  const rows = settingRows({ ENABLE_TOOL_SEARCH: 'false', FORCE_PROMPT_CACHING_5M: '1', DISABLE_AUTO_COMPACT: '1', BASH_MAX_OUTPUT_LENGTH: '150000', MAX_MCP_OUTPUT_TOKENS: 'ZZSECRET-token-99' });
  assert.deepEqual(rows.map((r) => r.check), ['tool search', 'prompt caching', 'auto-compaction', 'output caps']);
  for (const r of rows) assert.deepEqual([r.level, r.tier], ['note', 'opportunity'], r.check);
  const by = Object.fromEntries(rows.map((r) => [r.check, r]));
  assert.match(by['tool search'].detail, /ENABLE_TOOL_SEARCH/);
  assert.match(by['tool search'].detail, /250,000 tokens/, 'the first request of the main session: measured');
  assert.match(by['prompt caching'].detail, /FORCE_PROMPT_CACHING_5M/);
  assert.match(by['prompt caching'].detail, /cheaper when requests follow each other within 5 minutes/, 'says that 5m can pay');
  assert.match(by['auto-compaction'].detail, /DISABLE_AUTO_COMPACT/);
  assert.match(by['output caps'].detail, /BASH_MAX_OUTPUT_LENGTH=150000/);
  assert.match(by['output caps'].detail, /MAX_MCP_OUTPUT_TOKENS=<set>/, 'a value that is not a number or a flag word is never printed');
  assert.doesNotMatch(JSON.stringify(rows), /ZZSECRET/);
  for (const r of rows) assert.match(r.fix, /\S/);
});

test('costlySettings: the settings flags (autoCompactEnabled false) and the caching-off variables; results over 8,000 characters are counted from the records that carry them', () => {
  const flagged = adv.costlySettings({ lookup: lookupOf({}), flags: { autoCompactEnabled: false }, rows: breaks(1), prices: PRICES });
  assert.deepEqual(flagged.map((r) => r.check), ['auto-compaction']);
  assert.match(flagged[0].detail, /autoCompactEnabled/);
  const off = settingRows({ DISABLE_PROMPT_CACHING_HAIKU: '1' });
  assert.deepEqual(off.map((r) => r.check), ['prompt caching']);
  assert.match(off[0].detail, /DISABLE_PROMPT_CACHING_HAIKU/);
  const rows = [R(0, { cw1: 9000, resultChars: { a: 20000, b: 100, c: 8001 } })];
  const caps = adv.costlySettings({ lookup: lookupOf({ MAX_MCP_OUTPUT_TOKENS: '50000' }), rows, prices: PRICES });
  assert.match(caps[0].detail, /2 tool results over 8,000 characters/);
  assert.match(caps[0].detail, /about 12,5\d\d tokens/, '28,001 characters at 2.24 per token');
});

// ---------------------------------------------------------------- start prefix, cold returns, session length, headless gaps

test('startPrefixFacts: per main session the first request\'s size and its write in dollars at its own size; the listing parts come from the prefix/listing events (the latest)', () => {
  const rows = [R(0, { cw1: 20000 }), R(1, { cr: 20000, cw1: 100 }), R(0, { session: 's2', cw1: 30000, cr: 0 }), R(0, { session: 's3', agent: 'a1', kind: 'subagent-oneshot', cw1: 999 })];
  const listings = [{ component: 'prefix', action: 'listing', session: 's1', ts: new Date(T0).toISOString(), skills: { n: 2, tokens: 100 } }, { component: 'prefix', action: 'listing', session: 's1', ts: new Date(T0 + M).toISOString(), skills: { n: 33, tokens: 5266 }, agents: { n: 14, tokens: 3124 } }];
  const f = adv.startPrefixFacts({ rows, prices: PRICES, listings });
  assert.equal(f.sessions, 2, 'main sessions only');
  assert.deepEqual([f.medianTokens, f.maxTokens], [25000, 30000]);
  near(f.writeUsd.total, (20000 * 20 + 30000 * 20) / 1e6);
  near(f.writeUsd.median, (25000 * 20) / 1e6);
  assert.deepEqual(f.listing.skills, { n: 33, tokens: 5266 });
  assert.deepEqual(f.listing.agents, { n: 14, tokens: 3124 });
  assert.equal(adv.startPrefixFacts({ rows, prices: PRICES, listings: [] }).listing, null);
  assert.equal(adv.startPrefixFacts({ rows: [R(0, { cw1: 20000, model: 'claude-noprice-9' })], prices: PRICES }).writeUsd, null);
});

test('coldReturnFacts: the return after a lapse is compared with compacting first (the cold-return cost model): a 400k return gains, a 59k one does not; by hand', () => {
  const big = [R(0, { cw1: 400000 }), R(70, { cr: 5000, cw1: 396000 })]; // ctx 401,000 after a 70-minute break (the 1h cache lapsed), prompt before 400,000
  const f = adv.coldReturnFacts({ rows: big, prices: PRICES });
  assert.deepEqual([f.returns, f.cheaperAtOnce], [1, 1]);
  const N = 401000;
  const cont = (396000 * 20) / 1e6;
  const first = (v, post) => (N * 10 + 7300 * 10 + S(N)[v] * 50 + post * 20) / 1e6;
  near(f.savesUsd.central, cont - first('central', 40000), 'central: summary central, 40k after it');
  near(f.savesUsd.hi, cont - first('cheap', 20000));
  near(f.savesUsd.lo, cont - first('dear', 80000));
  const small = [R(0, { cw1: 59000 }), R(70, { cr: 5000, cw1: 54000 })];
  const g = adv.coldReturnFacts({ rows: small, prices: PRICES });
  assert.deepEqual([g.returns, g.cheaperAtOnce], [1, 0]);
  near(g.savesUsd.central, 0, 'nothing to gain where compacting first costs more at once');
});

test('coldReturnFacts: only a return after the person\'s turn (end_turn) past the lifetime that missed the cache counts; a hit, a wait after a tool call and a gap inside the lifetime do not', () => {
  // minute 3: inside the lifetime. minute 20: past it but the cache was read (a ping kept it): a hit. minute 40: past it, after an
  // end_turn, the cache missed: the one return. minute 70: past it and missed, but the request before ended in a tool call.
  const rows = [R(0, { cw5: 100000 }), R(3, { cr: 100000, cw5: 100 }), R(20, { cr: 100100, cw5: 50 }), R(40, { cr: 5000, cw5: 95200, stop: 'tool_use' }), R(70, { cr: 5000, cw5: 95300 })];
  const f = adv.coldReturnFacts({ rows, prices: PRICES });
  assert.equal(f.returns, 1);
  near(f.continueUsd, (95200 * 12.5) / 1e6, 'the return at minute 40 paid its 5m write');
});

test('sessionLengthText: the largest context, what one request there reads, the cost so far; null without a main loop or a price', () => {
  const rows = [R(0, { cw1: 100000, out: 1000 }), R(5, { cr: 100000, cw1: 300000, out: 2000 }), R(9, { cr: 400000, cw1: 10, out: 500 })];
  const t = adv.sessionLengthText({ rows, prices: PRICES });
  assert.match(t, /largest context 400,010 tokens/);
  assert.match(t, /\$0\.40 \(the cache read price\)/);
  const total = (100000 * 20 + 1000 * 50 + 100000 * 1 + 300000 * 20 + 2000 * 50 + 400000 * 1 + 10 * 20 + 500 * 50) / 1e6;
  assert.ok(t.includes(`$${total.toFixed(2)} so far`), t);
  assert.match(t, /estimate/);
  assert.equal(adv.sessionLengthText({ rows: [R(0, { cw1: 5, agent: 'a1', kind: 'subagent-oneshot' })], prices: PRICES }), null);
  assert.doesNotMatch(String(adv.sessionLengthText({ rows: rows.map((r) => ({ ...r, model: 'claude-noprice-9' })), prices: PRICES })), /\$/);
});

test('headlessGaps: per headless run the gap from the previous run of the same project\'s last request: shares under 4 minutes, 4 to 60, over 60; runs with an inner gap over 4 minutes', () => {
  const run = (project, startMin, endMin, inner = 0) => ({ project, startMs: T0 + startMin * M, endMs: T0 + endMin * M, innerGapMs: inner * M });
  const g = adv.headlessGaps({ sessions: [run('p1', 0, 2), run('p1', 3, 5), run('p1', 9, 12, 6), run('p1', 80, 81), run('p2', 1, 2), run('p2', 50, 55)] });
  assert.equal(g.runs, 6);
  assert.equal(g.withPrevious, 4, 'the first run of each project has none');
  assert.deepEqual([g.under4, g.from4to60, g.over60], [1, 2, 1], 'p1: 1, 4, 68 minutes; p2: 48 minutes');
  assert.equal(g.innerOver4, 1);
  assert.deepEqual(g.shares, { under4: 0.25, from4to60: 0.5, over60: 0.25 });
  assert.equal(adv.headlessGaps({ sessions: [] }).runs, 0);
  assert.equal(adv.headlessGaps({ sessions: [] }).shares, null);
  // exactly 4 minutes belongs to 4-60; exactly 60 to 4-60
  const e = adv.headlessGaps({ sessions: [run('p', 0, 1), run('p', 5, 6), run('p', 66, 67)] });
  assert.deepEqual([e.under4, e.from4to60, e.over60], [0, 2, 0]);
  // runs that overlap are 0 apart
  assert.equal(adv.headlessGaps({ sessions: [run('p', 0, 10), run('p', 4, 12)] }).under4, 1);
});

test('headlessSessionsOf: the main-headless loops as runs, with the project the caller gives and the longest gap inside the run', () => {
  const rows = [R(0, { kind: 'main-headless', session: 'h1', cw1: 10 }), R(1, { kind: 'main-headless', session: 'h1', cr: 10 }), R(9, { kind: 'main-headless', session: 'h1', cr: 20 }), R(0, { session: 'i1', cw1: 10 })];
  const out = adv.headlessSessionsOf({ rows, projects: new Map([['h1', 'proj-a']]) });
  assert.equal(out.length, 1);
  assert.deepEqual([out[0].project, out[0].startMs, out[0].endMs, out[0].innerGapMs], ['proj-a', T0, T0 + 9 * M, 8 * M]);
});

// ---------------------------------------------------------------- the rows

const base = (o = {}) => ({ rows: breaks(3), prices: PRICES, lookup: lookupOf({}), ...o });
const rowOf = (opp, check) => opp.rows.find((r) => r.check === check);

test('opportunityOf: idle compaction OFF by a setting -> a note with the replay as an estimate with its range, the setting named (never its value), what to change, tier opportunity', () => {
  const r = rowOf(adv.opportunityOf(base({ flags: { idleCompaction: false } })), 'idle compaction');
  assert.equal(r.level, 'note');
  assert.equal(r.tier, 'opportunity');
  assert.match(r.detail, /^off \(the setting idleCompaction is false\)/);
  assert.match(r.detail, /3 long breaks/);
  assert.match(r.detail, /about \$\d+\.\d\d less \(estimate; range \$\d+\.\d\d to \$\d+\.\d\d\)/);
  assert.match(r.detail, /replaces the conversation with a summary/);
  assert.match(r.fix, /idleCompaction/);
  assert.equal(typeof r.figureUsd, 'object');
  near(r.figureUsd.central, adv.idleCompactionFacts({ rows: breaks(3), prices: PRICES }).replayUsd.central);
  // off by the environment: the variable's name, not its value
  const e = rowOf(adv.opportunityOf(base({ lookup: lookupOf({ DISABLE_AUTO_COMPACT: 'ZZSECRET-1' }) })), 'idle compaction');
  assert.match(e.detail, /^off \(DISABLE_AUTO_COMPACT is set\)/);
  assert.doesNotMatch(JSON.stringify(e), /ZZSECRET/);
});

test('opportunityOf: idle compaction ON and fired -> ok; ON, three long breaks, none fired -> note "did not run on 3 of 3"; fewer than three -> ok "not enough long breaks yet"; none at all -> ok', () => {
  const seen = [{ component: 'keepalive', action: 'ic-seen', session: 's1', ts: new Date(T0 + 30 * M).toISOString() }];
  const fired = rowOf(adv.opportunityOf(base({ events: seen })), 'idle compaction');
  assert.equal(fired.level, 'ok');
  assert.match(fired.detail, /ran on 1 of 3 long breaks/);
  const none = rowOf(adv.opportunityOf(base()), 'idle compaction');
  assert.equal(none.level, 'note');
  assert.match(none.detail, /did not run on 3 of 3 long breaks/);
  assert.match(none.detail, /cannot read whether/);
  assert.match(none.detail, /estimate; range/);
  const few = rowOf(adv.opportunityOf(base({ rows: breaks(2) })), 'idle compaction');
  assert.deepEqual([few.level, few.figureUsd], ['ok', undefined]);
  assert.match(few.detail, /not enough long breaks yet \(2 of 3\)/);
  const empty = rowOf(adv.opportunityOf(base({ rows: [] })), 'idle compaction');
  assert.equal(empty.level, 'ok');
  assert.match(empty.detail, /not enough long breaks yet \(0 of 3\)/);
});

test('opportunityOf: a model with no price shows n/a (never $0) and no figure', () => {
  const r = rowOf(adv.opportunityOf(base({ rows: breaks(3, { model: 'claude-noprice-9' }), flags: { idleCompaction: false } })), 'idle compaction');
  assert.match(r.detail, /n\/a/);
  assert.doesNotMatch(r.detail, /\$0\b|\$0\.00/);
  assert.equal(r.figureUsd, undefined);
  assert.notEqual(r.level, 'warn');
});

test('opportunityOf: idle compaction off but the replay would not pay -> ok with that said, no advice', () => {
  // a break at a small context: the summary and what follows cost more than the re-write
  const rows = [R(0, { cw1: 200000 }), R(56, { cr: 5000, cw1: 20000 })]; // the return wrote only 20,000
  const r = rowOf(adv.opportunityOf(base({ rows, flags: { idleCompaction: false } })), 'idle compaction');
  assert.equal(r.level, 'ok');
  assert.match(r.detail, /would not have paid/);
  assert.equal(r.fix, undefined);
});

test('opportunityOf: the cache lifetime row appears only when the main loop ran at 5m with returns over 5 minutes; labelled estimate with range and what it does not cover; a 1h cache is silent', () => {
  assert.equal(rowOf(adv.opportunityOf(base()), 'cache lifetime'), undefined, 'a 1h main loop');
  const rows = [R(0, { cw5: 250000 }), R(2, { cr: 250000, cw5: 1000 }), R(20, { cr: 5000, cw5: 246000 }), R(22, { cr: 251000, cw5: 100 }), R(50, { cr: 5000, cw5: 246100 })];
  const r = rowOf(adv.opportunityOf(base({ rows })), 'cache lifetime');
  assert.ok(r, 'the row');
  assert.equal(r.level, 'note');
  assert.match(r.detail, /2 of 5 main-loop requests on a 5-minute cache came back after more than 5 minutes/);
  assert.match(r.detail, /estimate; range \$/);
  assert.match(r.detail, /API-key, cloud and usage-credit accounts differ and cannot be tested here/);
  assert.match(r.fix, /ENABLE_PROMPT_CACHING_1H/);
  // where a 1h cache would not have paid (writes cost more than the re-writes): no advice
  const flat = [R(0, { cw5: 100000 }), R(1, { cr: 100000, cw5: 100000 }), R(2, { cr: 200000, cw5: 100000 }), R(3, { cr: 300000, cw5: 100000 }), R(10, { cr: 5000, cw5: 1000, stop: 'tool_use' })];
  const f = rowOf(adv.opportunityOf(base({ rows: flat })), 'cache lifetime');
  assert.equal(f.level, 'ok');
  assert.equal(f.fix, undefined);
  assert.match(f.detail, /no change advised/);
});

test('opportunityOf: the price step row shows the models that crossed their step in the records, with the extra cost as an estimate; none crossed -> no row', () => {
  const rows = [R(0, { cw1: 90000, model: STEPM, out: 0 }), R(1, { cr: 90000, cw1: 30000, model: STEPM, out: 0 }), R(2, { cr: 120000, cw1: 10000, model: STEPM, out: 0 })];
  const opp = adv.opportunityOf(base({ rows }));
  const r = rowOf(opp, 'price step');
  assert.ok(r);
  assert.match(r.detail, /claude-stepmodel-1/);
  assert.match(r.detail, /5x above 100k prompt tokens/);
  assert.match(r.detail, /2 of 3 main requests/);
  // extra = long minus base per token kind: r1 read 90,000 x (5 - 1) + write 30,000 x (100 - 20) ; r2 read 120,000 x 4 + write 10,000 x 80
  near(r.figureUsd.central, (90000 * 4 + 30000 * 80 + 120000 * 4 + 10000 * 80) / 1e6);
  assert.equal(rowOf(adv.opportunityOf(base({ rows: [R(0, { cw1: 90000, model: STEPM })] })), 'price step'), undefined);
  assert.equal(rowOf(adv.opportunityOf(base({ rows: [R(0, { cw1: 190000 }), R(1, { cr: 190000, cw1: 10 })] })), 'price step'), undefined, 'a model with no step');
});

test('opportunityOf: advice is not a saving: no key of it is named saved, and the rows carry no figure that is not an estimate', () => {
  const opp = adv.opportunityOf(base({ flags: { idleCompaction: false }, lookup: lookupOf({ FORCE_PROMPT_CACHING_5M: '1' }) }));
  for (const r of [...opp.rows, ...opp.info]) {
    assert.equal(r.tier, 'opportunity', r.check);
    assert.doesNotMatch(r.detail, /\bsaved\b|you saved|the plugin saved|\bsaving\b/i, r.check);
    if (/\$\d/.test(r.detail)) assert.match(r.detail, /estimate/, `${r.check} says estimate`);
  }
  assert.match(adv.OPPORTUNITY_HEADER, /^opportunity \(not saved; what you could still recover; estimates\)$/);
});

test('opportunityOf: no advice to lower effort, to think less or to switch model in any row, and no internal word', () => {
  const opp = adv.opportunityOf(base({ flags: { idleCompaction: false }, lookup: lookupOf({ FORCE_PROMPT_CACHING_5M: '1', ENABLE_TOOL_SEARCH: '0', DISABLE_AUTO_COMPACT: '1', BASH_MAX_OUTPUT_LENGTH: '99999' }), rows: [...breaks(3), R(500, { cw5: 100000 }), R(510, { cr: 5000, cw5: 95000 })] }));
  const all = JSON.stringify([...opp.rows, ...opp.info]);
  assert.doesNotMatch(all, /effort|thinking|think less|switch (to )?(another )?model|a cheaper model|Haiku|Sonnet|Opus|Fable/i);
  assert.doesNotMatch(all, /\bWP\d|\bR\d{1,2}[A-Z]?\b|round \d|research|snapshot|review|\.md\b|0\.5\.0|plan/i);
});

test('opportunityOf: the info lines (start prefix, cold returns, headless runs) exist where there is data and carry the same tier and wording rules', () => {
  const rows = [R(0, { cw1: 20000 }), R(70, { cr: 5000, cw1: 400000 }), R(0, { kind: 'main-headless', session: 'h1', cw1: 10 }), R(30, { kind: 'main-headless', session: 'h2', cw1: 10 })];
  const opp = adv.opportunityOf({ rows, prices: PRICES, lookup: lookupOf({}), projects: new Map([['h1', 'p'], ['h2', 'p']]) });
  const checks = opp.info.map((r) => r.check);
  assert.deepEqual(checks, ['start prefix', 'cold returns', 'headless runs']);
  assert.match(opp.info[0].detail, /estimate/);
  assert.match(opp.info[2].detail, /1 of 1 runs? started 4 to 60 minutes after the previous one/);
  assert.match(opp.info[2].detail, /5-minute cache is cheaper when runs follow each other within 5 minutes and dearer when they do not/);
  assert.deepEqual(adv.opportunityOf({ rows: [], prices: PRICES, lookup: lookupOf({}) }).info, []);
});

test('hintCounts: the hint events per id: shown, followed, ignored', () => {
  const ev = ['shown', 'shown', 'followed', 'ignored', 'skipped', 'sleep'].map((action) => ({ component: 'hint', action, id: 'price-step' })).concat([{ component: 'hint', action: 'shown', id: 'cold-return' }, { component: 'hint', action: 'shown', id: 'unknown-id' }, { component: 'other', action: 'shown', id: 'price-step' }]);
  assert.deepEqual(adv.hintCounts(ev), { 'price-step': { shown: 2, followed: 1, ignored: 1 }, 'cold-return': { shown: 1, followed: 0, ignored: 0 } });
  assert.deepEqual(adv.hintCounts([]), {});
});

// ---------------------------------------------------------------- the doctor (a throwaway data folder, an injected clock)

const NOW = T0 + 10 * 24 * 3600000; // a fixed "now": the fixtures below are written relative to it
const rec = (r, nowMs) => ({ t: 'req', v: 1, ts: new Date(r.ts).toISOString(), start: r.ts, session: r.session, agent: r.agent === 'main' ? null : r.agent, kind: r.kind, model: r.model, in: r.in, cr: r.cr, cw: r.cw, cw5: r.cw5, cw1: r.cw1, out: r.out, think: 0, ctx: r.in + r.cr + r.cw, stop: r.stop, ok: true });
// the fixture's rows move so that the last one is `ageDays` before NOW
function shifted(rows, ageDays = 1) {
  const last = Math.max(...rows.map((r) => r.ts));
  return rows.map((r) => ({ ...r, ts: r.ts + (NOW - ageDays * 24 * 3600000 - last) }));
}
function folder(rows, { events = [], extra = {} } = {}) {
  const base = tmpDir('ms-wp7-advice-');
  const data = path.join(base, 'data');
  fs.mkdirSync(path.join(data, 'state'), { recursive: true, mode: 0o700 });
  const bySession = new Map();
  for (const r of rows) bySession.set(r.session, [...(bySession.get(r.session) || []), r]);
  for (const [sid, list] of bySession) write(path.join(data, 'telemetry', core.shortId(sid), 'part-1.jsonl'), list.map((r) => JSON.stringify(rec(r))).join('\n') + '\n');
  if (events.length) write(path.join(data, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  for (const [name, text] of Object.entries(extra)) write(path.join(data, name), text);
  return { base, data };
}
function diag(rows, { env = {}, settings = [], events = [], config = null } = {}) {
  const f = folder(rows, { events });
  try {
    const cfg = config || { version: 2, stats: { pricesPerMTok: { [MODEL]: PLAIN, [STEPM]: STEPPED } } };
    return doctor.diagnose({ args: doctor.parseArgs(['--data', f.data]), env: { HOME: '/nonexistent-home', USAGE_SAVER_CONFIG: JSON.stringify(cfg), ...env }, nowMs: NOW, settings, selftest: false });
  } finally {
    rm(f.base);
  }
}
const drow = (d, check) => d.rows.find((r) => r.check === check);

test('doctor: the idle compaction row from the records of the last 7 days: off by the settings file -> note with the replay; the setting is read from the settings sources', () => {
  const d = diag(shifted(breaks(3)), { settings: [{ label: 'user', env: {}, idleCompaction: false }] });
  const r = drow(d, 'idle compaction');
  assert.ok(r, 'the row');
  assert.equal(r.level, 'note');
  assert.match(r.detail, /^off \(the setting idleCompaction is false\)/);
  assert.match(r.detail, /3 long breaks/);
  assert.match(r.detail, /estimate; range/);
  assert.equal(r.tier, 'opportunity');
  assert.ok(r.fix);
});

test('doctor: ON and never ran on 3 long breaks -> note; the ic-seen events of the data folder make it ok; the minimum comes from CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS (floor 100,000)', () => {
  const rows = shifted(breaks(3));
  assert.match(drow(diag(rows), 'idle compaction').detail, /did not run on 3 of 3 long breaks/);
  const seen = [{ component: 'keepalive', action: 'ic-seen', session: 's1', ts: new Date(rows[2].ts + 5 * M).toISOString() }];
  const ok = drow(diag(rows, { events: seen }), 'idle compaction');
  assert.equal(ok.level, 'ok');
  assert.match(ok.detail, /ran on 1 of 3 long breaks/);
  const high = drow(diag(rows, { env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '300000' } }), 'idle compaction');
  assert.match(high.detail, /not enough long breaks yet \(0 of 3\)/, 'the context is below a minimum of 300,000');
  const low = drow(diag(shifted([R(0, { cw1: 120000 }), R(56, { cr: 5000, cw1: 118000 }), R(116, { cr: 5000, cw1: 118000 }), R(176, { cr: 5000, cw1: 118000 })]), { env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '50000' } }), 'idle compaction');
  assert.match(low.detail, /did not run on 3 of 3/, 'a value under the floor counts as 100,000');
});

test('doctor: records older than 7 days are not read', () => {
  assert.match(drow(diag(shifted(breaks(3), 9)), 'idle compaction').detail, /not enough long breaks yet \(0 of 3\)/);
  assert.match(drow(diag(shifted(breaks(3), 6)), 'idle compaction').detail, /did not run on 3 of 3/);
});

test('doctor: I8: a user with no advice sees exactly one new row, "idle compaction" (ok), and no other advice row', () => {
  const d = diag([]);
  const names = d.rows.filter((r) => r.tier === 'opportunity').map((r) => r.check);
  assert.deepEqual(names, ['idle compaction']);
  assert.equal(drow(d, 'idle compaction').level, 'ok');
});

test('doctor: costly settings rows from the process environment and from the settings files; none when unset; values reduced; I7: nothing of the folder, the session or the value in any advice row', () => {
  const none = diag(shifted(breaks(3)));
  assert.deepEqual(none.rows.filter((r) => r.tier === 'opportunity').map((r) => r.check), ['idle compaction']);
  const d = diag(shifted(breaks(3)), { env: { ENABLE_TOOL_SEARCH: 'false', MAX_MCP_OUTPUT_TOKENS: 'ZZSECRET-abc' }, settings: [{ label: 'project', env: { FORCE_PROMPT_CACHING_5M: '1' }, autoCompactEnabled: false }] });
  const names = d.rows.filter((r) => r.tier === 'opportunity').map((r) => r.check);
  assert.deepEqual(names, ['idle compaction', 'tool search', 'prompt caching', 'auto-compaction', 'output caps']);
  const text = JSON.stringify(d.rows.filter((r) => r.tier === 'opportunity'));
  assert.doesNotMatch(text, /ZZSECRET|ms-wp7-advice|nonexistent-home|"s1"|telemetry/);
});

test('doctor: the cache lifetime and price step rows', () => {
  const five = [R(0, { cw5: 250000 }), R(2, { cr: 250000, cw5: 1000 }), R(20, { cr: 5000, cw5: 246000 }), R(22, { cr: 251000, cw5: 100 }), R(50, { cr: 5000, cw5: 246100 })];
  const d = diag(shifted(five));
  assert.match(drow(d, 'cache lifetime').detail, /came back after more than 5 minutes/);
  const step = diag(shifted([R(0, { cw1: 90000, model: STEPM, out: 0 }), R(1, { cr: 90000, cw1: 30000, model: STEPM, out: 0 })]));
  assert.match(drow(step, 'price step').detail, /1 of 2 main requests/);
  assert.equal(drow(diag(shifted(breaks(3))), 'price step'), undefined);
});

test('X2 Y6 doctor: the agent-teams flag reads the variable as Claude Code does (yes, on, true, 1 in any case; not 0, no, off, empty); the price step row says the guard is not applied with teams on', () => {
  const rows = () => shifted([R(0, { cw1: 90000, model: STEPM, out: 0 }), R(1, { cr: 90000, cw1: 30000, model: STEPM, out: 0 })]);
  const said = (value) => /not applied with agent teams on/.test(drow(diag(rows(), { env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: value } }), 'price step').fix);
  for (const on of ['1', 'true', 'TRUE', 'yes', 'Yes', ' on ', 'ON']) assert.equal(said(on), true, on);
  for (const off of ['0', 'false', 'no', 'off', '', '2']) assert.equal(said(off), false, JSON.stringify(off));
  assert.equal(/not applied with agent teams on/.test(drow(diag(rows()), 'price step').fix), false, 'not set');
});

test('doctor: the keep-alive row says where the first ping waits for Claude Code\'s idle compaction (57 minutes on a 1h cache) unless idle compaction is off', () => {
  const on = drow(diag([]), 'keep-alive');
  assert.match(on.detail, /first ping of a break waits until after Claude Code's idle compaction moment \(57 minutes on a 1h cache\) from contexts of 180k tokens/);
  const off = drow(diag([], { settings: [{ label: 'user', env: {}, idleCompaction: false }] }), 'keep-alive');
  assert.doesNotMatch(off.detail, /idle compaction moment/);
});

// ---------------------------------------------------------------- stats and audit (records only: no transcript)

async function report(rows, { events = [], env = {}, session = 's1' } = {}) {
  const f = folder(rows, { events });
  try {
    const e = { ...isolatedEnv(f.base), USAGE_SAVER_CONFIG: JSON.stringify({ version: 2, stats: { pricesPerMTok: PRICES } }), ...env };
    const rep = await stats.buildReport({ ...stats.parseArgs([]), session, data: f.data, keepRequests: true }, e);
    return rep;
  } finally {
    rm(f.base);
  }
}

test('stats: the report gains an `opportunity` key (new key only) and a block after the saving lines, never part of a saving', async () => {
  const rep = await report(breaks(3));
  assert.equal(rep.error, undefined, rep.error);
  assert.ok(rep.opportunity && Array.isArray(rep.opportunity.rows) && Array.isArray(rep.opportunity.info));
  const r = rep.opportunity.rows.find((x) => x.check === 'idle compaction');
  assert.match(r.detail, /did not run on 3 of 3 long breaks/);
  const text = stats.formatReport(rep, {});
  assert.match(text, /\nopportunity \(not saved; what you could still recover; estimates\)\n/);
  const without = stats.formatReport({ ...rep, opportunity: undefined }, {});
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.startsWith('opportunity (not saved'));
  let end = at;
  while (end < lines.length && lines[end] !== '') end++;
  assert.equal([...lines.slice(0, at - 1), ...lines.slice(end)].join('\n'), without, 'the rest of the report is as it was without the block');
  assert.ok(at > lines.findIndex((l) => /^Levers \(/.test(l)), 'after the saving lines');
  assert.ok(at < lines.findIndex((l) => l.startsWith('Components (')), 'before the components');
  for (const k of Object.keys(rep.totals)) assert.ok(!/saved|opportunity/i.test(k), k);
});

test('stats: --vs-off and the levers do not move when advice is on (advice is never added to a saving)', async () => {
  const rep = await report(breaks(3));
  const a = JSON.stringify({ totals: rep.totals, levers: rep.levers, hidden: rep.hidden });
  const withOpp = { ...rep };
  delete withOpp.opportunity;
  assert.equal(a, JSON.stringify({ totals: withOpp.totals, levers: withOpp.levers, hidden: withOpp.hidden }));
  assert.equal(JSON.stringify(rep.opportunity).match(/vsOff|saving/i), null);
});

test('stats: a user with no advice sees no block and an empty opportunity (I8)', async () => {
  const rep = await report([R(0, { cw1: 1000 }), R(1, { cr: 1000, cw1: 10 })]);
  assert.deepEqual(rep.opportunity.rows.filter((r) => r.level !== 'ok'), []);
  assert.doesNotMatch(stats.formatReport(rep, {}), /opportunity \(not saved/);
});

test('stats: the hints line: shown, followed and ignored per id from the hint events', async () => {
  const ev = ['shown', 'followed', 'shown', 'ignored'].map((action, i) => ({ ts: new Date(T0 + i * M).toISOString(), session: 's1', component: 'hint', action, id: 'price-step' }));
  const rep = await report([R(0, { cw1: 1000 }), R(1, { cr: 1000, cw1: 10 })], { events: ev });
  assert.deepEqual(rep.opportunity.hints, { 'price-step': { shown: 2, followed: 1, ignored: 1 } });
  assert.match(stats.formatReport(rep, {}), /hints: price-step shown 2, followed 1, ignored 1/);
});

test('audit: the sections idle compaction, cache lifetime and long tool calls, settings that cost money, start prefix, cold returns, session length, headless runs, each with a data line; absent ones are not printed', async () => {
  const rep = await report(breaks(3), { env: { FORCE_PROMPT_CACHING_5M: '1' } });
  const a = audit.buildAudit(rep, PRICES);
  assert.ok(a.opportunity);
  const text = audit.formatAudit(a);
  for (const h of ['Idle compaction:', 'Settings that cost money:', 'Start prefix:', 'Session length:']) assert.ok(text.includes(`\n${h}\n`), `section ${h}`);
  assert.match(text, /did not run on 3 of 3 long breaks/);
  assert.match(text, /Start prefix:\n  .*250,000 tokens/);
  assert.match(text, /Session length:\n  .*largest context/);
  assert.doesNotMatch(text, /\nHeadless runs:\n/, 'no headless run in this session');
  const plain = audit.formatAudit(audit.buildAudit(await report([R(0, { cw1: 1000 }), R(1, { cr: 1000, cw1: 10 })]), PRICES));
  assert.doesNotMatch(plain, /Idle compaction:|Settings that cost money:|Cold returns:|Cache lifetime and long tool calls:/);
});

// ---------------------------------------------------------------- the mod: the prefix/listing event

const BREAKDOWN = {
  skills: { total: 3, included: 3, rows: [{ name: 'secret-skill-name', tokens: 100, source: 'userSettings' }, { name: 'other', tokens: 200 }] },
  agents: [{ name: 'my-private-agent', tokens: 300, source: 'userSettings' }],
  slashCommands: { total: 2, included: 2, tokens: 50 },
  mcpTools: [{ server: 'private-server', tokens: 7 }],
  memoryFiles: [{ path: '/hm/u/CLAUDE.md', tokens: 500 }],
  messageBreakdown: { attachmentsByType: { skill_listing: 300, agent_listing_delta: 120, deferred_tools_delta: 10, 'weird-custom_type': 40, 'secret-name-type': 2 } },
  totalTokens: 26957,
};
const listingEvents = (s) => modLines(s.st, s.f.written).filter((e) => e && e.component === 'prefix' && e.action === 'listing');
// The reads of the listing code alone: the mod's other summary reads (the window of a loop at its first request, the start
// observation) ask for the same breakdown, so a read is attributed by the function that made it (the stack of the call).
// Changed from counting every `summary` read (the first run saw 2 for request 1: the lifecycle's own window read is one of them).
function spyListing(s) {
  const real = s.f.$.session.usage;
  const c = { listing: 0 };
  s.f.$ = { ...s.f.$, session: { ...s.f.$.session, usage: (a) => ((a && a.breakdown === 'summary' && /prefixListing/.test(new Error().stack)) ? (c.listing++, real(a)) : real(a)) } };
  return c;
}
const summaryCalls = (c) => c.listing;

test('mod: after the first main request with usage ONE summary breakdown is read for the session, never `full`; the event holds token counts and allow-listed type words only', async () => {
  const s = setup({ breakdownExtra: BREAKDOWN });
  await start(s);
  const c = spyListing(s);
  const before = summaryCalls(c);
  await hreq(s, { prompt: 20000 });
  assert.equal(summaryCalls(c) - before, 1, 'one breakdown read for request 1');
  await hreq(s, { prompt: 21000 });
  await hreq(s, { prompt: 22000 });
  assert.equal(summaryCalls(c) - before, 1, 'once per session');
  assert.equal(s.f.usageArgs.filter((a) => a && a.breakdown === 'full').length, 0, 'never full');
  const ev = listingEvents(s);
  assert.equal(ev.length, 1, JSON.stringify(ev));
  const e = ev[0];
  assert.deepEqual(e.skills, { n: 3, tokens: 300 });
  assert.deepEqual(e.agents, { n: 1, tokens: 300 });
  assert.deepEqual(e.slashCommands, { n: 2, tokens: 50 });
  assert.deepEqual(e.mcpTools, { n: 1, tokens: 7 });
  assert.deepEqual(e.memoryFiles, { n: 1, tokens: 500 });
  assert.deepEqual(e.attachments, { skill_listing: 300, agent_listing_delta: 120, deferred_tools_delta: 10, other: 42 });
  assert.equal(e.total, 26957);
  assert.doesNotMatch(JSON.stringify(e), /secret|private|CLAUDE\.md|weird|\/hm\/u/);
});

test('mod: the breakdown read fails open: a throw, a hang and a junk answer leave the request result and the other events as they were, and write no listing event', async () => {
  for (const mode of ['throw', 'junk', 'hang']) {
    const s = setup({ breakdownExtra: BREAKDOWN });
    await start(s);
    const real = s.f.$.session.usage;
    const $ = { ...s.f.$, session: { ...s.f.$.session, usage: async (a) => (a && a.breakdown === 'summary' && s.armed ? (mode === 'throw' ? Promise.reject(new Error('x')) : mode === 'junk' ? 'nope' : new Promise(() => {})) : real(a)) } };
    s.armed = true;
    const e = Object.freeze({ turnId: 't1', index: 0, model: HAIKU, effort: 'medium', messageCount: 3 });
    const result = { stopReason: 'end_turn', usage: { input_tokens: 20000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, toolUses: [] };
    const g = s.hooks['turn.step']($, e, async function* () {
      return result;
    });
    let r;
    do r = await g.next();
    while (!r.done);
    await settle();
    assert.equal(r.value, result, `${mode}: the very result comes back`);
    assert.equal(listingEvents(s).length, 0, mode);
  }
});

test('mod: no listing event for an agent\'s request, a request with no usage, or a disabled plugin; the read waits for a MAIN request', async () => {
  const s = setup({ breakdownExtra: BREAKDOWN });
  await start(s);
  const c = spyListing(s);
  const before = summaryCalls(c);
  await hreq(s, { prompt: 20000, agentId: 'a1' });
  await hreq(s, { prompt: 0, usage: { input_tokens: 0, output_tokens: 0 } });
  assert.equal(summaryCalls(c) - before, 0);
  await hreq(s, { prompt: 20000 });
  assert.equal(summaryCalls(c) - before, 1);
});

test('mod: the new code adds no environment read and keeps `$` out of objects (static)', () => {
  const text = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  const i = text.indexOf('prefix/listing');
  assert.ok(i > 0, 'the section exists');
  const part = text.slice(text.indexOf('async function prefixListing'), text.indexOf('async function prefixListing') + 4000);
  assert.doesNotMatch(part, /\$\.env\./);
  assert.doesNotMatch(part, /breakdown:\s*'full'|breakdown:\s*"full"/);
  assert.match(part, /breakdown: 'summary'/);
});

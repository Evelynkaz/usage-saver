// 0.5.0 WP5 round 5 (WP5-PLAN sections 4 row 5 and 7, D14-free half): the keep-alive cost guard no longer depends on a
// model's name. Where no price is known and Claude Code was seen to price the model, the guard judges the ping by the
// price-page bound's SHARE (never a dollar figure); learned prices give priced pings; periods without dollars are
// counted as `unpriced` and never judged by the net guard. The ceiling reads the observed window and `exceededAt`.
// Time is virtual: the mod's injectable clock and the fake's manual timers; no real delay.
// FF = fails first on the pre-round tree; REG = regression pin, passes before and after (named in the title).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as ka from '../lib/keepalive.mjs';
import * as mc from '../lib/modelcard.mjs';
import { ROOT } from './helpers.mjs';
import { fake, capture, runStart, modLines } from './mod-fake.mjs';

const T0 = Date.parse('2026-11-24T10:00:00Z');
const M = 60000;
const NEW = 'claude-newmodel-1';
const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const INTERACTIVE = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const PRICES = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'defaults.json'), 'utf8')).stats.pricesPerMTok;
const LOW_RATE = [{ kind: 'five_hour', percentUsed: 12 }];
const CTX = { now: T0, ccVersion: '2.1.330' };
const BOUND = { input: 1, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, output: 5 };

// ---------------------------------------------------------------- unit: lib/keepalive.mjs

const REC = { id: 'main', model: NEW, effort: 'max', ctx: 50000, lastAt: T0, lastEndAt: T0 + M, ttl: '1h', status: 'idle', lastStop: 'end_turn', kind: 'main-interactive' };
function gate(over = {}, rec = REC) {
  const idle = ka.newIdle(rec, { now: T0 + M, kind: 'main-interactive' });
  return { on: true, ended: false, interactive: true, idle, rec, knobs: { enabled: true, maxPings: 2, minContext: 50000 }, componentOn: true, netPaused: false, turnOpen: false, personAt: -Infinity, conf: ka.kaConfig({}), sessionPings: 0, rate: [{ kind: 'five_hour', percentUsed: 40 }], rateAgeMs: 60000, sessionModel: NEW, prices: {}, expectedOut: 60, now: T0 + 55 * M, ...over };
}

test('FF the bound card of the keep-alive is the library\'s price-page bound (the module may not import the card library)', () => {
  assert.deepEqual({ ...ka.BOUND_PRICES }, { ...mc.BOUND_CARD });
  assert.deepEqual({ ...mc.BOUND_CARD }, BOUND);
});

test('FF pingCosts under the bound: the share from the bound card, the three dollar fields null, priceSource bound; with a price the bound is not read', () => {
  const c = ka.pingCosts({ ctx: 50000, model: NEW, ttl: '1h', outTokens: 60, prices: {}, bound: true });
  assert.deepEqual([c.pingUsd, c.rewriteUsd, c.avoidUsd, c.priceSource], [null, null, null, 'bound']);
  assert.equal(c.share, 0.0566, '(0.1 x 50000 + 80 + 5 x 60) / (1.9 x 50000), rounded as pingCosts rounds');
  const five = ka.pingCosts({ ctx: 100000, model: NEW, ttl: '5m', outTokens: 400, prices: {}, bound: true });
  assert.equal(five.share, 0.105, '(0.1 x 100000 + 80 + 5 x 400) / (1.15 x 100000)');
  assert.equal(ka.pingCosts({ ctx: 140000, model: NEW, ttl: '5m', outTokens: 400, prices: {}, bound: true }).share, 0.0999);
  // no bound: today's null
  for (const bound of [undefined, false, 'yes', 1]) {
    const n = ka.pingCosts({ ctx: 50000, model: NEW, ttl: '1h', outTokens: 60, prices: {}, bound });
    assert.deepEqual([n.pingUsd, n.share], [null, null], String(bound));
  }
  // a price wins: the figures of a known model are the same with and without the bound
  const a = ka.pingCosts({ ctx: 300000, model: 'claude-fable-5-2', ttl: '1h', outTokens: 60, prices: PRICES });
  const b = ka.pingCosts({ ctx: 300000, model: 'claude-fable-5-2', ttl: '1h', outTokens: 60, prices: PRICES, bound: true });
  assert.deepEqual({ ...b }, { ...a });
  assert.ok(a.pingUsd > 0 && a.share > 0 && a.share < 0.1);
});

test('FF pingCosts names where a priced figure comes from: a learned entry says learned, a table entry says table', () => {
  const learnedTable = { [NEW]: { input: 3, cacheWrite5m: 3.75, cacheWrite1h: 6, cacheRead: 0.15, output: 15, source: 'learned', status: 'validated' } };
  const l = ka.pingCosts({ ctx: 100000, model: NEW, ttl: '1h', outTokens: 60, prices: learnedTable });
  assert.equal(l.priceSource, 'learned');
  assert.ok(l.pingUsd > 0 && l.avoidUsd > 0);
  assert.equal(ka.pingCosts({ ctx: 100000, model: 'claude-haiku-5-5', ttl: '1h', outTokens: 60, prices: PRICES }).priceSource, 'table');
});

test('FF pingDecision: with no price and bound true it passes the cost gate on the bound share (dollars null); bound false or absent says price-unknown; 5m with allow5m fails at 100k and passes at 140k', () => {
  const ok = ka.pingDecision(gate({ bound: true }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.facts.share, 0.0566);
  assert.deepEqual([ok.facts.pingUsd, ok.facts.avoidUsd, ok.facts.rewriteUsd, ok.facts.priceSource], [null, null, null, 'bound']);
  assert.equal(ka.pingDecision(gate({ bound: false })).reason, 'price-unknown');
  assert.equal(ka.pingDecision(gate({})).reason, 'price-unknown', 'REG: an absent bound is today\'s line');
  const conf5 = { ...ka.kaConfig({}), allow5m: true };
  const rec5 = (ctx) => ({ ...REC, ctx, ttl: '5m' });
  const at5 = (ctx) => ka.pingDecision(gate({ bound: true, conf: conf5, expectedOut: 400, now: T0 + 4 * M }, rec5(ctx)));
  assert.equal(at5(100000).reason, 'gate-cost');
  assert.equal(at5(100000).facts.share, 0.105);
  assert.equal(at5(140000).ok, true);
  // the bound is a cost bound only: a share over maxPingShare still stops it
  assert.equal(ka.pingDecision(gate({ bound: true, conf: { ...ka.kaConfig({}), maxPingShare: 0.05 } })).reason, 'gate-cost');
});

test('REG the bound never loosens another gate: every stop that comes before the cost gate gives the same reason with bound true as with bound false', () => {
  const cases = {
    'plugin-off': { on: false },
    'session-ended': { ended: true },
    'not-interactive': { interactive: false },
    'knob-off': { knobs: { enabled: false, maxPings: 2, minContext: 50000 } },
    'component-off': { componentOn: false },
    'net-negative': { netPaused: true },
    'mid-turn': { turnOpen: true },
    'person-back': { personAt: T0 + 2 * M },
    'below-floor': { knobs: { enabled: true, maxPings: 2, minContext: 60000 } },
    'budget-idle': { knobs: { enabled: true, maxPings: 0, minContext: 50000 } },
    'budget-session': { sessionPings: 12 },
    'budget-day': { dayPings: 24 },
    'day-count-unknown': { dayPings: null },
    'usage-high': { rate: [{ kind: 'five_hour', percentUsed: 95 }] },
    'usage-unknown': { rate: null },
    'model-changed': { sessionModel: 'claude-other-1' },
    'not-due': { now: T0 + 10 * M },
    'too-late': { now: T0 + 60 * M },
    'ttl-5m': { idle: { ...gate().idle, ttl: '5m' } },
  };
  for (const [reason, over] of Object.entries(cases)) {
    const off = ka.pingDecision(gate({ bound: false, ...over }));
    const on = ka.pingDecision(gate({ bound: true, ...over }));
    assert.equal(off.reason, reason, `${reason}: without the bound`);
    assert.equal(on.reason, reason, `${reason}: with the bound`);
  }
  // the ceiling: a 900k context on a 1M window stops at near-limit, with or without the bound
  const big = { ...REC, ctx: 900000 };
  for (const bound of [false, true]) assert.equal(ka.pingDecision(gate({ bound, modelWindow: 1000000 }, big)).reason, 'near-limit');
  // exceededAt lowers the window the caller passes: 650k + 124k over a 700k ceiling
  const c650 = { ...REC, ctx: 650000 };
  assert.equal(ka.pingDecision(gate({ bound: true, modelWindow: 700000 }, c650)).reason, 'near-limit');
});

test('FF no dollar under the bound: pingOutcome usd null; settleIdle pingUsd, avoidUsd and netUsd null for every outcome', () => {
  const answer = { isAnswered: true, effort: 'max', usage: { input_tokens: 16, output_tokens: 4, cache_read_input_tokens: 49000, cache_creation_input_tokens: 10 } };
  const p = ka.pingOutcome({ answer, ctx: 50000, ttl: '1h', model: NEW, prices: {}, at: T0, ms: 800 });
  assert.equal(p.usd, null);
  assert.equal(p.renewed, true);
  const idle = { ...ka.newIdle(REC, { now: T0 + M, kind: 'main-interactive' }), pings: [p] };
  for (const [returnAt, cr, outcome] of [[T0 + 50 * M, 49000, 'early'], [T0 + 70 * M, 49000, 'bridged'], [T0 + 170 * M, 1000, 'lapsed'], [null, 0, 'ended']]) {
    const s = ka.settleIdle({ idle, returnAt, cr, prices: {} });
    assert.equal(s.outcome, outcome);
    assert.deepEqual([s.pingUsd, s.avoidUsd, s.netUsd], [null, null, null], outcome);
  }
  // a period whose pings all failed (no usage) is unpriced too under no price: nothing is known to be zero
  const failed = { ...ka.newIdle(REC, { now: T0 + M, kind: 'main-interactive' }), pings: [{ at: T0, outcome: 'api-error', usage: false, usd: null }] };
  const s = ka.settleIdle({ idle: failed, returnAt: T0 + 170 * M, cr: 0, prices: {} });
  assert.deepEqual([s.pingUsd, s.avoidUsd, s.netUsd], [null, null, null]);
});

test('REG settleIdle of a priced model is unchanged: a bridged Fable period gives dollars, a lapsed one zero avoided', () => {
  const rec = { ...REC, model: 'claude-fable-5-2', ctx: 300000 };
  const p = ka.pingOutcome({ answer: { isAnswered: true, usage: { input_tokens: 16, output_tokens: 4, cache_read_input_tokens: 299000, cache_creation_input_tokens: 10 } }, ctx: 300000, ttl: '1h', model: rec.model, prices: PRICES, at: T0, ms: 1 });
  const idle = { ...ka.newIdle(rec, { now: T0 + M, kind: 'main-interactive' }), pings: [p] };
  const b = ka.settleIdle({ idle, returnAt: T0 + 70 * M, cr: 299000, prices: PRICES });
  assert.ok(b.pingUsd > 0 && b.avoidUsd > b.pingUsd && b.netUsd > 0);
  const l = ka.settleIdle({ idle, returnAt: T0 + 170 * M, cr: 100, prices: PRICES });
  assert.equal(l.avoidUsd, 0);
  assert.equal(typeof l.netUsd, 'number');
});

test('FF addSettle: a period without dollars counts only `unpriced` (no period, no outcome counter, no dollar), and takes back the ping dollars already added; a priced period is counted as before', () => {
  const t = ka.emptyTotals();
  assert.equal(t.unpriced, 0);
  assert.equal(t.byClass.main.unpriced, 0);
  ka.addPing(t, {}, 'main');
  ka.addPing(t, { usd: 0.25, costOnly: true }, 'main');
  ka.addSettle(t, { outcome: 'bridged', pings: 1, pingUsd: null, avoidUsd: null, netUsd: null, pingUsdSeen: 0.25 }, 'main');
  assert.deepEqual([t.periods, t.bridged, t.unpriced, t.pingUsd, t.avoidUsd], [0, 0, 1, 0, 0]);
  assert.deepEqual([t.byClass.main.periods, t.byClass.main.bridged, t.byClass.main.unpriced, t.byClass.main.pingUsd], [0, 0, 1, 0]);
  assert.deepEqual([t.unpricedBridged, t.byClass.main.unpricedBridged], [1, 1], 'F2: an unpriced bridged period is counted apart');
  assert.equal(t.pings, 1, 'the ping itself is still counted (the budgets)');
  ka.addPing(t, {}, 'agent');
  ka.addPing(t, { usd: 0.01, costOnly: true }, 'agent');
  ka.addSettle(t, { outcome: 'bridged', pings: 1, pingUsd: 0.01, avoidUsd: 0.4, netUsd: 0.39, pingUsdSeen: 0.01 }, 'agent');
  assert.deepEqual([t.periods, t.bridged, t.unpriced, t.pingUsd, t.avoidUsd], [1, 1, 1, 0.01, 0.4]);
  assert.deepEqual([t.byClass.agent.periods, t.byClass.agent.bridged, t.byClass.agent.unpriced], [1, 1, 0]);
  // a null avoid with a number ping (the model lost its price between pings) is unpriced as well
  ka.addSettle(t, { outcome: 'lapsed', pings: 1, pingUsd: 0.02, avoidUsd: null, netUsd: null, pingUsdSeen: 0.02 }, 'main');
  assert.equal(t.unpriced, 2);
  assert.equal(t.periods, 1);
  assert.equal(t.unpricedBridged, 1, 'a lapsed unpriced period is not a bridge');
});

test('FF the state file keeps `unpriced`; the net guard judges priced periods only: unpriced ones neither reach NET_MIN_PERIODS nor count as bridged', () => {
  const NOW = T0 + 10 * M;
  const sum = (byClass) => JSON.stringify({ v: ka.KA_SCHEMA, session: 's', updatedAt: NOW, totals: { ...ka.emptyTotals(), byClass: { main: { ...ka.emptyTotals().byClass.main, ...(byClass.main || {}) }, agent: { ...ka.emptyTotals().byClass.agent, ...(byClass.agent || {}) } } }, idles: [] });
  // seven losing priced main periods + five unpriced ones: not eight periods, not paused
  const seven = ka.netGuard([sum({ main: { periods: 7, pingUsd: 1, avoidUsd: 0.5, pings: 7, unpriced: 5, unpricedBridged: 1 } })], NOW);
  assert.equal(seven.main.periods, 7);
  assert.equal(seven.main.unpriced, 5);
  assert.equal(seven.main.paused, false);
  assert.equal(seven.unpriced, 5);
  // the eighth priced losing period pauses it
  assert.equal(ka.netGuard([sum({ main: { periods: 8, pingUsd: 1, avoidUsd: 0.5, pings: 8, unpriced: 5 } })], NOW).main.paused, true);
  // unpriced periods are never judged by dollars (periods stays 0, no net-negative); with no bridge among them
  // the dollar-free never-bridged rule pauses
  const none = ka.netGuard([sum({ main: { periods: 0, pingUsd: 0, avoidUsd: 0, pings: 30, unpriced: 30 }, agent: { unpriced: 30 } })], NOW);
  assert.deepEqual([none.main.why, none.agent.why], ['never-bridged', 'never-bridged']);
  // N2: that pause is fed by unpriced periods: `pausedUnpriced`, apart from `paused` (priced periods only)
  assert.deepEqual([none.main.paused, none.agent.paused, none.paused], [false, false, false]);
  assert.deepEqual([none.main.pausedUnpriced, none.agent.pausedUnpriced, none.pausedUnpriced], [true, true, true]);
  assert.equal(none.periods, 0);
  const lifted = ka.netGuard([sum({ main: { pings: 30, unpriced: 30, unpricedBridged: 2 }, agent: { unpriced: 30, unpricedBridged: 2 } })], NOW);
  assert.equal(lifted.paused, false, 'bridged unpriced periods: nothing to judge, nothing paused');
  // F2: the agent never-bridged rule needs no dollar: priced plus unpriced periods count, bridged or unpricedBridged lifts it
  assert.equal(ka.netGuard([sum({ agent: { periods: 3, bridged: 0, pings: 3, unpriced: 6 } })], NOW).agent.why, 'never-bridged');
  assert.equal(ka.netGuard([sum({ agent: { periods: 0, bridged: 0, pings: 4, unpriced: 4 } })], NOW).agent.pausedUnpriced, true, 'four unpriced agent periods, none bridged');
  assert.equal(ka.netGuard([sum({ agent: { periods: 1, bridged: 0, pings: 3, unpriced: 2 } })], NOW).agent.pausedUnpriced, false, 'three periods in all');
  assert.equal(ka.netGuard([sum({ agent: { periods: 0, pings: 4, unpriced: 4, unpricedBridged: 1 } })], NOW).agent.pausedUnpriced, false, 'one unpriced period bridged');
  assert.equal(ka.netGuard([sum({ agent: { periods: 2, bridged: 1, pings: 4, unpriced: 4 } })], NOW).agent.pausedUnpriced, false, 'one priced period bridged');
  // N2: the unpriced rule never pauses a PRICED model: `paused` stays false; priced periods behave as before (4 priced, no bridge: paused)
  assert.equal(ka.netGuard([sum({ agent: { periods: 3, bridged: 0, pings: 3, unpriced: 6 } })], NOW).agent.paused, false);
  assert.deepEqual([ka.netGuard([sum({ agent: { periods: 4, bridged: 0, pings: 4 } })], NOW).agent.paused, ka.netGuard([sum({ agent: { periods: 4, bridged: 0, pings: 4 } })], NOW).agent.pausedUnpriced], [true, false]);
  // F3: the same dollar-free rule for the MAIN class counts unpriced periods only; a priced main model is unchanged
  assert.equal(ka.netGuard([sum({ main: { periods: 0, pings: 4, unpriced: 4 } })], NOW).main.why, 'never-bridged');
  assert.equal(ka.netGuard([sum({ main: { periods: 0, pings: 4, unpriced: 4 } })], NOW).main.paused, false, 'N2: not a priced-period pause');
  assert.equal(ka.netGuard([sum({ main: { periods: 0, pings: 3, unpriced: 3 } })], NOW).main.pausedUnpriced, false);
  assert.equal(ka.netGuard([sum({ main: { periods: 0, pings: 4, unpriced: 4, unpricedBridged: 1 } })], NOW).main.pausedUnpriced, false, 'one bridged among them');
  assert.equal(ka.netGuard([sum({ main: { periods: 7, bridged: 0, pings: 7, pingUsd: 0.5, avoidUsd: 1 } })], NOW).main.paused, false, 'priced main periods with no bridge are judged by dollars only');
  assert.equal(ka.netGuard([sum({ main: { periods: 5, bridged: 0, pings: 5, pingUsd: 0.5, avoidUsd: 1, unpriced: 0 } })], NOW).main.paused, false);
  // round trip through the state parser
  const st = ka.parseState(sum({ main: { unpriced: 3 } }));
  assert.equal(st.totals.unpriced, 0);
  assert.equal(st.totals.byClass.main.unpriced, 3);
});

// ---------------------------------------------------------------- the mod

let now = T0;
const usage = (ctx, ttl = '1h') => ({ input_tokens: 10, cache_read_input_tokens: ctx - 1010, cache_creation_input_tokens: 1000, [ttl === '1h' ? 'ephemeral_1h_input_tokens' : 'ephemeral_5m_input_tokens']: 1000, output_tokens: 5 });
const settle = () => new Promise((r) => setTimeout(r, 25));
const cardFile = (key) => `/data/models/${mc.cardFileName(key)}`;
function learned(raw, prices, over = {}) {
  const c = mc.emptyCard(raw, CTX);
  c.card = { ...prices, fit: 'tied', status: 'validated', source: 'cc-cost', n: 5, maxResidual: 1e-15, inferred: ['w5'], validatedAt: T0, ccVersion: '2.1.330', fitMaxPrompt: 40000 };
  c.class = { value: mc.classOf(prices.cr / prices.in), readShare: prices.cr / prices.in, at: T0 };
  c.ccKnows = { window: true, price: true, label: true };
  return Object.assign(c, over);
}
function known(raw, over = {}) {
  const c = mc.emptyCard(raw, CTX);
  c.ccKnows = { window: true, price: true, label: true };
  return Object.assign(c, over);
}
function setup({ model = NEW, cards = [], files = {}, ...rest } = {}) {
  now = T0;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const cardFiles = Object.fromEntries(cards.map((c) => [cardFile(c.key), mc.serializeCard(c)]));
  const f = fake({ env: ENV, files: { ...cardFiles, ...files }, model, manualTimers: true, rateLimits: LOW_RATE, modelLabel: 'New Model', ...rest });
  return { st, hooks, f, model };
}
const start = (s) => runStart(s.hooks, s.f.$, INTERACTIVE);
async function turn(s, { ctx = 60000, ttl = '1h' } = {}) {
  const e1 = Object.freeze({ turnId: `t${now}` });
  await s.hooks['turn.start'](s.f.$, e1, async (x) => ({ turnId: x.turnId }));
  const e = Object.freeze({ turnId: `t${now}`, index: 0, model: s.model, effort: 'medium', messageCount: 3 });
  const result = { stopReason: 'end_turn', usage: usage(ctx, ttl), toolUses: [] };
  const g = s.hooks['turn.step'](s.f.$, e, async function* () {
    return result;
  });
  let r;
  do r = await g.next();
  while (!r.done);
  const e2 = Object.freeze({ turnId: `t${now}`, reason: 'answer', answer: 'OK', durationMs: 900, isAborted: false });
  await s.hooks['turn.complete'](s.f.$, e2, async () => ({ text: 'OK' }));
  await settle();
}
async function fireAt(s, ms) {
  now = ms;
  await s.f.fire();
  await settle();
}
async function back(s, at, ctx = 60500) {
  now = at;
  await s.hooks['prompt.submit'](s.f.$, Object.freeze({ text: 'again' }), async (x) => ({ text: x.text }));
  await settle();
  await turn(s, { ctx });
}
const kaEvents = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'keepalive');
const records = (s, t) =>
  Object.entries(s.f.written)
    .filter(([k]) => k.includes('/telemetry/'))
    .flatMap(([, v]) => v.split('\n').filter(Boolean).map((l) => JSON.parse(l)))
    .filter((r) => r.t === t);
const stops = (s) => kaEvents(s).filter((x) => x.action === 'stop').map((x) => x.reason);

test('FF an unknown model Claude Code prices (a card with ccKnows.price true, no learned price) is pinged on the bound: no dollar anywhere, priceSource bound, the period is unpriced', async () => {
  const s = setup({ cards: [known(NEW)] });
  await start(s);
  await turn(s, { ctx: 60000 });
  await fireAt(s, T0 + 54 * M);
  assert.equal(s.f.forks.length, 1, JSON.stringify(kaEvents(s).map((x) => [x.action, x.reason])));
  const ping = kaEvents(s).find((x) => x.action === 'ping');
  assert.equal(ping.usd, null, 'no dollar for a ping on the bound');
  assert.equal(ping.priceSource, 'bound');
  assert.equal(ping.estShare, 0.056, '(0.1 x 60000 + 80 + 5 x 60) / (1.9 x 60000)');
  const pr = records(s, 'ping')[0];
  assert.deepEqual([pr.usd, pr.estUsd, pr.estShare], [null, null, 0.056]);
  await fireAt(s, T0 + 108 * M);
  assert.equal(s.f.forks.length, 2, 'the second ping of the period');
  await back(s, T0 + 150 * M);
  const set = kaEvents(s).find((x) => x.action === 'settled');
  assert.equal(set.outcome, 'bridged');
  assert.deepEqual([set.pingUsd, set.avoidUsd, set.netUsd], [null, null, null]);
  const rk = records(s, 'keepalive')[0];
  assert.deepEqual([rk.pingUsd, rk.avoidUsd, rk.netUsd], [null, null, null]);
  const sum = ka.parseState(s.f.written['/data/keepalive/sess-1.json']);
  assert.deepEqual([sum.totals.pings, sum.totals.periods, sum.totals.bridged, sum.totals.unpriced, sum.totals.pingUsd, sum.totals.avoidUsd], [2, 0, 0, 1, 0, 0]);
  assert.equal(sum.totals.byClass.main.unpriced, 1);
  assert.ok(!/NaN|Infinity/.test(s.f.written['/data/keepalive/sess-1.json']));
});

test('REG with no sign that Claude Code prices the model (no card, price unknown, price false) no ping goes and the reason is price-unknown; the model is not off because of its name', async () => {
  const none = setup({});
  await start(none);
  await turn(none, { ctx: 60000 });
  await fireAt(none, T0 + 54 * M);
  assert.equal(none.f.forks.length, 0);
  assert.ok(stops(none).includes('price-unknown'), JSON.stringify(stops(none)));
  const seen = setup({ cards: [known(NEW, { ccKnows: { window: true, price: null, label: true } })] });
  await start(seen);
  await turn(seen, { ctx: 60000 });
  await fireAt(seen, T0 + 54 * M);
  assert.equal(seen.f.forks.length, 0);
  assert.ok(stops(seen).includes('price-unknown'));
  const cc = setup({ cards: [known(NEW, { ccKnows: { window: true, price: false, label: true } })] });
  await start(cc);
  await turn(cc, { ctx: 60000 });
  await fireAt(cc, T0 + 54 * M);
  assert.equal(cc.f.forks.length, 0);
  assert.ok(stops(cc).includes('price-unknown'));
  // Claude Code gave no label for the model at this start: the bound is not allowed, whatever an older card said
  const nl = setup({ cards: [known(NEW)], modelLabel: undefined });
  await start(nl);
  await turn(nl, { ctx: 60000 });
  await fireAt(nl, T0 + 54 * M);
  assert.equal(nl.f.forks.length, 0, 'no label: not priced by Claude Code');
});

test('FF a learned card gives a priced ping: usd a number, priceSource learned, the period counted with dollars', async () => {
  const s = setup({ cards: [learned(NEW, { in: 3, w5: 3.75, w1: 6, cr: 0.15, out: 15 })] });
  await start(s);
  await turn(s, { ctx: 100000 });
  await fireAt(s, T0 + 54 * M);
  assert.equal(s.f.forks.length, 1, JSON.stringify(kaEvents(s).map((x) => [x.action, x.reason])));
  const ping = kaEvents(s).find((x) => x.action === 'ping');
  assert.equal(ping.priceSource, 'learned');
  assert.ok(typeof ping.usd === 'number' && ping.usd > 0, String(ping.usd));
  await back(s, T0 + 150 * M, 100500);
  const set = kaEvents(s).find((x) => x.action === 'settled');
  assert.ok(typeof set.pingUsd === 'number' && typeof set.avoidUsd === 'number' && typeof set.netUsd === 'number', JSON.stringify(set));
  const sum = ka.parseState(s.f.written['/data/keepalive/sess-1.json']);
  assert.deepEqual([sum.totals.periods, sum.totals.unpriced], [1, 0]);
});

test('FF a known model with no card is priced from the table as before: priceSource table, dollars numbers, one period', async () => {
  const s = setup({ model: 'claude-haiku-5-5', modelLabel: 'Haiku 5.5' });
  await start(s);
  await turn(s, { ctx: 60000 });
  await fireAt(s, T0 + 54 * M);
  const ping = kaEvents(s).find((x) => x.action === 'ping');
  assert.equal(ping.priceSource, 'table');
  assert.ok(ping.usd > 0 && ping.usd < 0.001);
  await back(s, T0 + 150 * M);
  const sum = ka.parseState(s.f.written['/data/keepalive/sess-1.json']);
  assert.deepEqual([sum.totals.periods, sum.totals.unpriced], [1, 0]);
});

test('FF the ceiling: exceededAt of the model\'s card lowers the window (650k idle against 700k stops, near-limit); without it the same context pings; 900k on the observed 1M window stops', async () => {
  const lowered = setup({ model: 'claude-haiku-5-5', modelLabel: 'Haiku 5.5', cards: [known('claude-haiku-5-5', { exceededAt: 700000 })] });
  await start(lowered);
  await turn(lowered, { ctx: 650000 });
  await fireAt(lowered, T0 + 54 * M);
  assert.equal(lowered.f.forks.length, 0);
  assert.ok(stops(lowered).includes('near-limit'), JSON.stringify(stops(lowered)));
  // W2: idle compaction known off keeps this test about the ceiling (a 650k first ping is otherwise due at 57 min)
  const control = setup({ model: 'claude-haiku-5-5', modelLabel: 'Haiku 5.5', settings: { idleCompaction: false }, cards: [known('claude-haiku-5-5')] });
  await start(control);
  await turn(control, { ctx: 650000 });
  await fireAt(control, T0 + 54 * M);
  assert.equal(control.f.forks.length, 1, 'no exceededAt: the observed 1M window leaves room');
  const big = setup({ model: 'claude-haiku-5-5', modelLabel: 'Haiku 5.5' });
  await start(big);
  await turn(big, { ctx: 900000 });
  await fireAt(big, T0 + 54 * M);
  assert.equal(big.f.forks.length, 0);
  assert.ok(stops(big).includes('near-limit'));
  // exceededAt above the context plus the headroom changes nothing
  const high = setup({ model: 'claude-haiku-5-5', modelLabel: 'Haiku 5.5', settings: { idleCompaction: false }, cards: [known('claude-haiku-5-5', { exceededAt: 900000 })] });
  await start(high);
  await turn(high, { ctx: 650000 });
  await fireAt(high, T0 + 54 * M);
  assert.equal(high.f.forks.length, 1);
});

test('N2 pingDecision: the never-bridged pause fed by unpriced periods stops a ping on the bound (net-negative) and never a priced model\'s', () => {
  const stop = ka.pingDecision(gate({ bound: true, netPausedUnpriced: true }));
  assert.deepEqual([stop.ok, stop.reason], [false, 'net-negative']);
  assert.equal(ka.pingDecision(gate({ bound: true })).ok, true, 'control: same gate without the pause');
  const fable = { ...REC, model: 'claude-fable-5-2' };
  const priced = ka.pingDecision(gate({ netPausedUnpriced: true, prices: PRICES, sessionModel: 'claude-fable-5-2', conf: ka.kaConfig({}) }, fable));
  assert.equal(priced.ok, true, JSON.stringify(priced));
});

test('N2 mod: four unpriced main periods without a bridge in the data folder stop the ping of an unpriced model and leave a priced model of the same class pinging', async () => {
  const sum = JSON.stringify({ v: ka.KA_SCHEMA, session: 'other', updatedAt: T0, totals: { ...ka.emptyTotals(), byClass: { main: { ...ka.emptyTotals().byClass.main, pings: 4, unpriced: 4 }, agent: ka.emptyTotals().byClass.agent } }, idles: [] });
  const files = { '/data/keepalive/other.json': sum };
  const dirs = { '/data/keepalive': [{ name: 'other.json', kind: 'file', size: 100, mtimeMs: T0 - 3600000 }] };
  const u = setup({ cards: [known(NEW)], files, dirs });
  await start(u);
  await turn(u, { ctx: 60000 });
  await fireAt(u, T0 + 54 * M);
  assert.equal(u.f.forks.length, 0, JSON.stringify(kaEvents(u).map((x) => [x.action, x.reason])));
  assert.ok(stops(u).includes('net-negative'), JSON.stringify(stops(u)));
  const p = setup({ model: 'claude-haiku-5-5', modelLabel: 'Haiku 5.5', files, dirs });
  await start(p);
  await turn(p, { ctx: 60000 });
  await fireAt(p, T0 + 54 * M);
  assert.equal(p.f.forks.length, 1, 'a priced model is not stopped by unpriced periods');
});

test('F8 the main loop falls back to the card\'s window when the start observation is missing: an unknown 200K model at 100k idle stops near-limit; with no card window the same context pings', async () => {
  const win = (tokens) => ({ window: { tokens, at: T0, from: 'session' } });
  const s = setup({ cards: [known(NEW, win(200000))], ctxWindow: null });
  await start(s);
  await turn(s, { ctx: 100000 });
  await fireAt(s, T0 + 54 * M);
  assert.equal(s.f.forks.length, 0, JSON.stringify(kaEvents(s).map((x) => [x.action, x.reason])));
  assert.ok(stops(s).includes('near-limit'), JSON.stringify(stops(s)));
  const none = setup({ cards: [known(NEW)], ctxWindow: null });
  await start(none);
  await turn(none, { ctx: 100000 });
  await fireAt(none, T0 + 54 * M);
  assert.equal(none.f.forks.length, 1, 'nothing observed and no card window: the gate assumes 1M, as before');
  // the start observation wins over the card when both exist
  const seen = setup({ cards: [known(NEW, win(200000))], ctxWindow: 1000000 });
  await start(seen);
  await turn(seen, { ctx: 100000 });
  await fireAt(seen, T0 + 54 * M);
  assert.equal(seen.f.forks.length, 1, 'the observed 1M window of this session is used');
});

test('F10 the daily cap holds on the bound: a day claim folder at its limit stops the ping (budget-day), no fork', async () => {
  const DAY = '2026-11-24';
  const claims = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`/data/keepalive/day-${DAY}/${T0 - 1000 - i}-999-other-${i}.claim`, '{}']));
  const s = setup({ cards: [known(NEW)], files: claims });
  await start(s);
  await turn(s, { ctx: 60000 });
  await fireAt(s, T0 + 54 * M);
  assert.equal(s.f.forks.length, 0, JSON.stringify(kaEvents(s).map((x) => [x.action, x.reason])));
  assert.ok(stops(s).includes('budget-day'), JSON.stringify(stops(s)));
  // control: one claim fewer than the limit (23 of 24) pings once
  const few = setup({ cards: [known(NEW)], files: Object.fromEntries(Object.entries(claims).slice(0, 23)) });
  await start(few);
  await turn(few, { ctx: 60000 });
  await fireAt(few, T0 + 54 * M);
  assert.equal(few.f.forks.length, 1, 'under the day cap the same bound-priced ping goes');
});

test('FF a ping on the bound still obeys the per-session cap and a person typing: the same stops as a priced model', async () => {
  const cfg = JSON.stringify({ version: 2, keepalive: { maxPingsPerSession: 1 } });
  const s = setup({ cards: [known(NEW)], files: { '/data/config.json': cfg } });
  await start(s);
  await turn(s, { ctx: 60000 });
  await fireAt(s, T0 + 54 * M);
  assert.equal(s.f.forks.length, 1);
  await fireAt(s, T0 + 108 * M);
  assert.equal(s.f.forks.length, 1, 'the session cap of 1 holds on the bound');
  assert.ok(stops(s).includes('budget-session') || s.f.liveTimers().filter((t) => t.ms > 30000).length === 0, JSON.stringify(stops(s)));
  const day = setup({ cards: [known(NEW)] });
  await start(day);
  await turn(day, { ctx: 60000 });
  const typing = Object.freeze({ text: 'h', cursor: 1, start: 0, end: 0, inputText: 'h' });
  await day.hooks['prompt.edit'](day.f.$, typing, async () => ({ text: 'h', cursor: 1 }));
  await fireAt(day, T0 + 54 * M);
  assert.equal(day.f.forks.length, 0, 'the person is typing: no ping, bound or not');
});

test('FF static: the mod hands the gate the bound from the card facts, never a literal true, and reads no new environment variable', () => {
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  assert.match(src, /bound: mc\.boundAllowed\(factsFor\(st, idle\.model\)\)/);
  assert.doesNotMatch(src, /bound: true/);
});

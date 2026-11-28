// B9b keep-alive (PLAN K9b, §4 rules 8 / 8s / 8a / 8b / 8c, §6.5; project decision) and B9c cold-time cut (PLAN K3b /
// K9c, STRONG S5 / S5-r), unit (lib/keepalive.mjs, lib/coldcut.mjs) and through the real mod with a fake engine:
// the ping gate (floors, per-idle and per-session budget, the usage stop, the person back or typing, the mid-turn
// guard, never claude -p, never a teammate, 1h only unless opted in, the cost gate, the model unchanged), the ping
// call itself (the prompt alone: same model, effort and thinking as the main loop; nothing appended to any
// conversation), per-ping and per-idle-period telemetry and the net, reloads, safe mode and the breaker, the
// opt-in subagent fork; the cold cut armed at prompt.submit (STRONG) or a resumed agent's spawn (opt-in), answered
// with B7's stubs or `{ skip }` (never a summary), the plugin's window restored.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as ka from '../lib/keepalive.mjs';
import * as cold from '../lib/coldcut.mjs';
import { ROOT } from './helpers.mjs';
import { fake, capture, breakMethod, runStart, runSpawn, runTool, modLines, MOD_METHODS, MODES, apiFor } from './mod-fake.mjs';
import { PRESETS } from './hard-rule-matrix.mjs';

const T0 = Date.parse('2026-11-24T10:00:00Z');
const H = 3600000;
const M = 60000;
const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const INTERACTIVE = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const HEADLESS = Object.freeze({ cwd: '/w', surface: null, isInteractive: false });
const PRICES = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'defaults.json'), 'utf8')).stats.pricesPerMTok;
// 0.5.0 (WP3): STANDARD sets no window; the cold cut, the re-stub arming and the one-round wait need the plugin's own, here the two rules of the keep-window example overlay.
const KEEP_RULES = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json'), 'utf8')).rules;
const withKeep = (rules = []) => JSON.stringify({ version: 1, rules: [...KEEP_RULES, ...rules] });
const usage = (ctx, ttl = '1h', extra = {}) => ({ input_tokens: 10, cache_read_input_tokens: ctx - 1010, cache_creation_input_tokens: 1000, [ttl === '1h' ? 'ephemeral_1h_input_tokens' : 'ephemeral_5m_input_tokens']: 1000, output_tokens: 5, ...extra });
const settle = () => new Promise((r) => setTimeout(r, 25));

let now = T0;
const LOW_RATE = [{ kind: 'five_hour', percentUsed: 12 }];
function setup({ env = ENV, files = {}, model = 'claude-haiku-5-5', interactive = true, state = new Map(), ...rest } = {}) {
  now = T0;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  // B9b review F8: pings need rate-limit figures (an empty list is no figures): a low reading by default.
  const f = fake({ env, files, model, state, manualTimers: true, rateLimits: LOW_RATE, ...rest });
  return { st, hooks, f, interactive, model };
}
const start = (s) => runStart(s.hooks, s.f.$, s.interactive ? INTERACTIVE : HEADLESS);

// One main-loop request (identity checked), as the engine drives turn.step.
async function step(s, { agentId, ctx = 60000, ttl = '1h', stop = 'end_turn', effort = 'medium', model, cr } = {}) {
  const e = Object.freeze({ turnId: `t${now}`, index: 0, model: model || s.model, effort, messageCount: 3, ...(agentId ? { agentId } : {}) });
  const u = cr === undefined ? usage(ctx, ttl) : { input_tokens: 10, cache_read_input_tokens: cr, cache_creation_input_tokens: ctx - cr - 10, [ttl === '1h' ? 'ephemeral_1h_input_tokens' : 'ephemeral_5m_input_tokens']: ctx - cr - 10, output_tokens: 5 };
  const result = { stopReason: stop, usage: u, toolUses: [] };
  const sent = [];
  const g = s.hooks['turn.step'](s.f.$, e, async function* (x) {
    sent.push(x);
    return result;
  });
  let r;
  do r = await g.next();
  while (!r.done);
  assert.equal(sent[0], e, 'turn.step passes the identical request');
  assert.equal(r.value, result);
  return result;
}
async function turnStart(s, agentId) {
  const e = Object.freeze({ turnId: `t${now}`, ...(agentId ? { agentId } : {}) });
  const got = [];
  const r = await s.hooks['turn.start'](s.f.$, e, async (x) => (got.push(x), { turnId: e.turnId }));
  assert.equal(got[0], e);
  return r;
}
async function turnComplete(s, agentId, reason = 'answer') {
  const e = Object.freeze({ turnId: `t${now}`, reason, answer: 'OK', durationMs: 900, isAborted: reason === 'aborted', ...(agentId ? { agentId } : {}) });
  const got = [];
  const res = { text: 'OK' };
  const r = await s.hooks['turn.complete'](s.f.$, e, async (x) => (got.push(x), res));
  assert.equal(got[0], e);
  assert.equal(r, res, 'turn.complete answers by identity');
  await settle();
  return r;
}
// A whole main turn: start, one request, the end (the idle period begins).
async function turn(s, opts = {}) {
  await turnStart(s);
  const r = await step(s, opts);
  await turnComplete(s);
  return r;
}
async function submit(s, text = 'next step please', extra = {}) {
  const e = Object.freeze({ text, ...extra });
  const got = [];
  const r = await s.hooks['prompt.submit'](s.f.$, e, async (x) => (got.push(x), { text: x.text }));
  assert.equal(got[0], e, 'prompt.submit passes the identical prompt');
  await settle();
  return r;
}
async function typing(s) {
  const e = Object.freeze({ text: 'h', cursor: 1, start: 0, end: 0, inputText: 'h' });
  const out = { text: 'h', cursor: 1 };
  const r = await s.hooks['prompt.edit'](s.f.$, e, async (x) => (assert.equal(x, e), out));
  assert.equal(r, out);
}
const kaEvents = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'keepalive');
const records = (s, t) =>
  Object.entries(s.f.written)
    .filter(([k]) => k.includes('/telemetry/'))
    .flatMap(([, v]) => v.split('\n').filter(Boolean).map((l) => JSON.parse(l)))
    .filter((r) => r.t === t);
async function fireAt(s, ms) {
  now = ms;
  const t = await s.f.fire();
  await settle();
  return t;
}
const live = (s) => s.f.liveTimers().filter((t) => t.ms > 30000);

// ---------------------------------------------------------------- unit: lib/keepalive.mjs

const BASE_REC = { id: 'main', model: 'claude-fable-5-2', effort: 'max', ctx: 300000, lastAt: T0, lastEndAt: T0 + M, ttl: '1h', status: 'idle', lastStop: 'end_turn', kind: 'main-interactive' };
function gateBase(over = {}) {
  const idle = ka.newIdle(BASE_REC, { now: T0 + M, kind: 'main-interactive' });
  return { on: true, ended: false, interactive: true, idle, rec: BASE_REC, knobs: { enabled: true, maxPings: 2, minContext: 50000 }, componentOn: true, netPaused: false, turnOpen: false, personAt: -Infinity, conf: ka.kaConfig({}), sessionPings: 0, rate: [{ kind: 'five_hour', percentUsed: 40 }], rateAgeMs: 60000, sessionModel: 'claude-fable-5-2', prices: PRICES, expectedOut: 60, now: T0 + 55 * M, ...over };
}

test('unit: the gate pings an idle interactive main loop at its due time (TTL - 6 min of a 1h cache) and says why it does not, in order', () => {
  const g = gateBase();
  assert.equal(ka.dueAt(g.idle), T0 + 54 * M);
  const ok = ka.pingDecision(g);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.ok(ok.facts.share < 0.03, `a Fable 1h ping is a few percent of the re-write (${ok.facts.share})`);
  const why = (over) => ka.pingDecision(gateBase(over)).reason || undefined;
  assert.equal(why({ on: false }), 'plugin-off');
  assert.equal(why({ ended: true }), 'session-ended');
  assert.equal(why({ interactive: false }), 'not-interactive', 'never in claude -p');
  assert.equal(why({ interactive: null }), 'not-interactive', 'unknown counts as no');
  assert.equal(why({ knobs: null }), 'cell-inactive');
  assert.equal(why({ knobs: { enabled: false, maxPings: 2, minContext: 50000 } }), 'knob-off');
  assert.equal(why({ componentOn: false }), 'component-off');
  assert.equal(why({ netPaused: true }), 'net-negative');
  assert.equal(why({ rec: { ...BASE_REC, lastAt: T0 + 5 } }), 'superseded', 'a newer request: another idle period');
  assert.equal(why({ turnOpen: true }), 'mid-turn');
  assert.equal(why({ rec: { ...BASE_REC, inFlight: true } }), 'mid-turn');
  assert.equal(why({ rec: { ...BASE_REC, status: 'running' } }), 'mid-turn');
  assert.equal(why({ personAt: T0 + 2 * M }), 'person-back');
  assert.equal(why({ personAt: T0 }), undefined, 'typing before the turn ended does not count');
  const g2 = gateBase();
  assert.equal(ka.pingDecision({ ...g2, idle: { ...g2.idle, ttl: null } }).reason, 'ttl-unknown');
  assert.equal(ka.pingDecision({ ...g2, idle: { ...g2.idle, ttl: '5m' }, now: T0 + 4 * M }).reason, 'ttl-5m', 'a 5m cache only with keepalive.allow5m');
  assert.equal(ka.pingDecision({ ...g2, idle: { ...g2.idle, ttl: '5m' }, now: T0 + 4 * M, conf: { ...g2.conf, allow5m: true } }).ok, true);
  assert.equal(ka.pingDecision({ ...g2, idle: { ...g2.idle, kind: 'teammate' } }).reason, 'teammate', 'never a teammate');
  assert.equal(ka.pingDecision({ ...g2, idle: { ...g2.idle, ctx: 49999 } }).reason, 'below-floor');
  assert.equal(why({ sessionPings: 12 }), 'budget-session');
  assert.equal(why({ now: T0 + 53 * M }), 'not-due');
  assert.equal(ka.pingDecision(gateBase({ now: T0 + 53 * M })).final, false, 'not-due re-arms');
  assert.equal(why({ now: T0 + 60 * M - 10000 }), 'too-late', 'never in the last 20 s of the TTL: the entry may be gone');
  assert.equal(why({ rate: [{ kind: 'seven_day', percentUsed: 90 }] }), 'usage-high', 'the usage stop at 90%');
  assert.equal(why({ rate: [{ kind: 'five_hour', percentUsed: 89.9 }, { kind: 'seven_day', percentUsed: 12 }] }), undefined, 'under 90%: pings');
  assert.equal(why({ rate: null }), 'usage-unknown', 'unreadable figures: no ping');
  // B9b review F8: no figures at all is usage-unknown too (was: nothing to protect).
  assert.equal(ka.pingDecision(gateBase({ rate: [] })).reason, 'usage-unknown', 'no figures: no ping');
  assert.equal(why({ conf: { ...ka.kaConfig({}), stopAtUsagePercent: 40 } }), 'usage-high');
  assert.equal(why({ sessionModel: 'claude-opus-5-5' }), 'model-changed', 'the session model changed: a fork would write it all');
  assert.equal(why({ sessionModel: null }), 'model-changed');
  assert.equal(why({ prices: {} }), 'price-unknown');
  assert.equal(why({ conf: { ...ka.kaConfig({}), maxPingShare: 0.005 } }), 'gate-cost', 'the cost gate');
});

test('unit: per idle period at most keepalive.maxPings; a failed or partial ping ends the period; each ping renews from its own start', () => {
  const g = gateBase();
  const p1 = { at: T0 + 54 * M, outcome: 'answered', renewed: true };
  const idle1 = { ...g.idle, pings: [p1] };
  assert.equal(ka.touchAt(idle1), T0 + 54 * M);
  assert.equal(ka.dueAt(idle1), T0 + 108 * M, 'the second ping 54 min after the first');
  assert.equal(ka.pingDecision({ ...g, idle: idle1, now: T0 + 109 * M }).ok, true);
  const idle2 = { ...g.idle, pings: [p1, { at: T0 + 108 * M, outcome: 'answered', renewed: true }] };
  assert.equal(ka.pingDecision({ ...g, idle: idle2, now: T0 + 163 * M }).reason, 'budget-idle');
  assert.equal(ka.pingDecision({ ...g, idle: idle1, knobs: { ...g.knobs, maxPings: 1 }, now: T0 + 109 * M }).reason, 'budget-idle');
  assert.equal(ka.pingDecision({ ...g, idle: { ...g.idle, pings: [{ ...p1, renewed: false }] }, now: T0 + 109 * M }).reason, 'partial-hit');
  assert.equal(ka.pingDecision({ ...g, idle: { ...g.idle, pings: [{ at: p1.at, outcome: 'api-error' }] }, now: T0 + 109 * M }).reason, 'ping-failed');
  assert.equal(ka.pingDecision({ ...g, idle: { ...g.idle, pings: [{ at: p1.at, outcome: 'timeout' }] }, now: T0 + 109 * M }).reason, 'ping-failed');
});

test('unit: ping outcome, verdict, costs at list prices; settle outcomes (early, bridged, lapsed, ended) and the net; totals; state file round trip; the net guard', () => {
  const fable = ka.pingCosts({ ctx: 38181, model: 'claude-fable-5-2', ttl: '1h', outTokens: 4, prices: PRICES });
  // a probe run: the ping reads the cache and writes 4 output tokens, about 1.3% of a 1h re-write.
  assert.ok(fable.share > 0.01 && fable.share < 0.02, String(fable.share));
  const haiku5m = ka.pingCosts({ ctx: 45000, model: 'claude-haiku-5-5', ttl: '5m', outTokens: 4, prices: PRICES });
  assert.ok(haiku5m.share < 0.1, `Haiku 5m with a measured 4-token ping passes the 10% gate (${haiku5m.share})`);
  const p = ka.pingOutcome({ answer: { isAnswered: true, effort: 'max', usage: { input_tokens: 16, output_tokens: 4, cache_read_input_tokens: 38171, cache_creation_input_tokens: 10 } }, ctx: 38181, ttl: '1h', model: 'claude-fable-5-2', prices: PRICES, at: T0, ms: 800 });
  assert.equal(p.renewed, true);
  assert.equal(ka.pingVerdict(p), 'pass');
  assert.ok(Math.abs(p.usd - (38171 * 0.2 + 16 * 8 + 4 * 40 + 10 * 16) / 1e6) < 1e-6);
  assert.equal(ka.pingVerdict({ ...p, share: 0.68 }), null, 'partial: cannot tell');
  assert.equal(ka.pingVerdict({ ...p, share: 0.05 }), 'fail');
  assert.equal(ka.pingVerdict(ka.pingOutcome({ answer: { isAnswered: false, reason: 'nothing-to-fork' }, ctx: 1000, ttl: '1h', model: 'x', prices: PRICES, at: T0 })), null);
  const idle = { ...ka.newIdle(BASE_REC, { now: T0 + M }), pings: [p] };
  assert.equal(ka.settleIdle({ idle, returnAt: T0 + 50 * M, cr: 299000, prices: PRICES }).outcome, 'early');
  const b = ka.settleIdle({ idle, returnAt: T0 + 70 * M, cr: 299000, prices: PRICES });
  assert.equal(b.outcome, 'bridged');
  assert.ok(Math.abs(b.avoidUsd - (300000 * (16 - 0.2)) / 1e6) < 1e-9);
  assert.ok(b.netUsd > 4, 'a bridged 300k Fable idle period saves dollars');
  assert.equal(ka.settleIdle({ idle, returnAt: T0 + 170 * M, cr: 9000, prices: PRICES }).outcome, 'lapsed');
  const e = ka.settleIdle({ idle, returnAt: null, cr: 0, prices: PRICES });
  assert.equal(e.outcome, 'ended');
  assert.ok(e.netUsd < 0, 'pings of a session that ended are a loss');
  assert.equal(ka.settleIdle({ idle: { ...idle, pings: [] }, returnAt: T0, cr: 0, prices: PRICES }), null);
  const t = ka.emptyTotals();
  ka.addSettle(ka.addPing(t, p), b);
  assert.deepEqual([t.pings, t.periods, t.bridged], [1, 1, 1]);
  const text = JSON.stringify(ka.toState({ session: 's1', totals: t, idles: [idle], now: T0 }));
  const back = ka.parseState(text);
  assert.deepEqual(back.totals, t);
  assert.equal(back.idles.length, 1);
  for (const bad of ['', '{', '[]', '{"v":2}', JSON.stringify({ v: 1, totals: { pings: -1 }, idles: [{ loop: 'main' }] })]) {
    const r = ka.parseState(bad);
    assert.ok(r === null || (r.totals.pings === 0 && r.idles.length === 0), bad);
  }
  // The net guard: 8 periods whose pings cost more than they saved pause keep-alive; fewer periods or a gain do not.
  // (B9b review F2: totals by class; `mainOnly` puts the same figures in the main class.)
  const mainOnly = (x) => ({ ...ka.emptyTotals(), ...x, byClass: { main: { ...ka.emptyTotals().byClass.main, ...x }, agent: ka.emptyTotals().byClass.agent } });
  const lossy = (i) => ka.toState({ session: `s${i}`, totals: mainOnly({ pings: 2, pingUsd: 0.2, periods: 1, ended: 1, avoidUsd: 0 }), idles: [], now: T0 });
  assert.equal(ka.netGuard(Array.from({ length: 8 }, (_, i) => lossy(i)), T0 + H).paused, true);
  assert.equal(ka.netGuard(Array.from({ length: 7 }, (_, i) => lossy(i)), T0 + H).paused, false, 'too few periods to judge');
  const gain = ka.toState({ session: 'g', totals: mainOnly({ pings: 2, pingUsd: 0.2, periods: 1, bridged: 1, avoidUsd: 5 }), idles: [], now: T0 });
  assert.equal(ka.netGuard([...Array.from({ length: 8 }, (_, i) => lossy(i)), gain], T0 + H).paused, false);
  assert.equal(ka.netGuard(Array.from({ length: 8 }, (_, i) => lossy(i)), T0 + 31 * 24 * H).paused, false, 'older than 30 days: out of the window');
  assert.equal(ka.netGuard(['garbage', null, 7], T0).paused, false);
});

test('unit: the ping prompts and the fork description name no effort, model or thinking setting; records hold ids, counts and codes only', () => {
  for (const t of [ka.PING_PROMPT_MAIN, ka.PING_PROMPT_AGENT, ka.FORK_DESCRIPTION]) {
    assert.doesNotMatch(t, /\beffort\b|\bmodel\b|thinking budget|budget_tokens|max_tokens/i);
    assert.ok(t.length < 200);
  }
  const idle = ka.newIdle(BASE_REC, { now: T0 + M });
  const p = ka.pingOutcome({ answer: { isAnswered: true, text: 'SECRET-ANSWER-TEXT', effort: 'max', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 1, cache_creation_input_tokens: 0 } }, ctx: 300000, ttl: '1h', model: 'claude-fable-5-2', prices: PRICES, at: T0 });
  const rec = ka.pingRecord({ ts: T0, session: 's1', load: 'l1', loop: 'main', kind: 'main-interactive', idle: { ...idle, pings: [p] }, p, facts: { share: 0.01 } });
  assert.doesNotMatch(JSON.stringify(rec), /SECRET/);
  assert.deepEqual([rec.t, rec.effortLoop, rec.effortSent, rec.agent], ['ping', 'max', 'max', null]);
});

// ---------------------------------------------------------------- unit: lib/coldcut.mjs

test('unit: cold state from the later of the last request and the last renewing ping; the uncertain zone is not cold; the arming rules', () => {
  const rec = { ...BASE_REC, ctx: 150000, lastEndAt: T0 };
  assert.equal(cold.coldState(rec, T0 + 30 * M, null).state, 'warm');
  assert.equal(cold.coldState(rec, T0 + 60 * M + 30000, null).state, 'uncertain');
  assert.equal(cold.coldState(rec, T0 + 62 * M, null).cold, true);
  assert.equal(cold.coldState(rec, T0 + 62 * M, T0 + 54 * M).cold, false, 'a ping renewed it');
  assert.equal(cold.coldState({ ...rec, ttl: null }, T0 + 9 * H, null).state, 'unknown');
  assert.equal(cold.coldState({ ...rec, inFlight: true }, T0 + 9 * H, null).state, 'in-use');
  const base = { on: true, onCold: 'results', componentOn: true, loop: 'main', kind: 'main-interactive', interactive: true, rec, now: T0 + 2 * H, touch: null, midTurn: false, command: false, floorIsOwn: true, modelOk: true, pending: false };
  assert.equal(cold.coldDecision(base).arm, true);
  assert.equal(cold.coldDecision({ ...base, onCold: 'results+bodies+thinking' }).facts.cut, 'results', 'tool results only (B7 forbids rebuilt assistant messages)');
  const why = (o) => cold.coldDecision({ ...base, ...o }).reason;
  assert.deepEqual(
    [why({ on: false }), why({ onCold: 'off' }), why({ interactive: false }), why({ kind: 'main-headless' }), why({ componentOn: false }), why({ command: true }), why({ midTurn: true }), why({ pending: true }), why({ now: T0 + 20 * M }), why({ rec: { ...rec, ctx: cold.COLD_MIN_CTX - 1 } }), why({ floorIsOwn: false }), why({ modelOk: false }), why({ loop: 'a1', kind: 'teammate' }), why({ loop: 'a1', kind: 'subagent-oneshot' })],
    ['plugin-off', 'knob-off', 'not-interactive', 'not-interactive', 'component-off', 'command', 'mid-turn', 'pending', 'warm', 'below-window', 'floor-not-own', 'model-not-probed', 'teammate', 'not-resumed'],
  );
  assert.equal(cold.coldDecision({ ...base, loop: 'a1', kind: 'subagent-resumed', interactive: false }).arm, true, 'a resumed subagent: opt-in, also headless');
  assert.equal(cold.COLD_FIRING, 67000);
});

// ---------------------------------------------------------------- the mod: keep-alive of the main loop

test('main loop: idle after its turn -> one timer at TTL - 6 min; the ping is $.model.fork with the prompt ALONE (no model, effort or thinking), at the main loop\'s effort; 2 pings per idle period on Haiku, then stop; the return reads the renewed cache: bridged, net > 0', async () => {
  const s = setup();
  await start(s);
  await turn(s, { ctx: 60000 });
  const timers = live(s);
  assert.equal(timers.length, 1, 'one keep-alive timer');
  assert.equal(timers[0].ms, 54 * M, 'due 54 min after the start of the last request');
  assert.equal(s.f.forks.length, 0, 'no ping before the due time');
  await fireAt(s, T0 + 54 * M);
  assert.equal(s.f.forks.length, 1);
  assert.deepEqual(Object.keys(s.f.forks[0]), ['prompt'], 'the ping names the prompt alone');
  assert.equal(s.f.forks[0].prompt, ka.PING_PROMPT_MAIN);
  // Nothing was appended to, sent into or submitted to any conversation by the ping.
  for (const m of ['session.append', 'session.send', 'prompt.submit', 'session.compact']) assert.equal(s.f.calls[m] || 0, 0, m);
  assert.equal(live(s).length, 1, 'the second ping is armed');
  assert.equal(live(s)[0].ms, 54 * M, 'from the first ping');
  await fireAt(s, T0 + 108 * M);
  assert.equal(s.f.forks.length, 2);
  assert.equal(live(s).length, 0, 'Haiku (r10): at most 2 pings per idle period');
  const ev = kaEvents(s);
  assert.equal(ev.filter((x) => x.action === 'ping').length, 2);
  assert.ok(ev.some((x) => x.action === 'stop' && x.reason === 'budget-idle'));
  const pings = ev.filter((x) => x.action === 'ping');
  for (const x of pings) {
    assert.equal(x.outcome, 'answered');
    assert.equal(x.renewed, true);
    assert.equal(x.sameEffort, true, 'the engine reports the main loop\'s own effort');
    assert.ok(x.usd > 0 && x.usd < 0.001);
  }
  // The person returns at T0 + 150 min (the cache would have lapsed at 60 min without pings): the request reads it.
  now = T0 + 150 * M;
  await submit(s);
  await turnStart(s);
  await step(s, { ctx: 60500 });
  await settle();
  const st = kaEvents(s).find((x) => x.action === 'settled');
  assert.equal(st.outcome, 'bridged');
  assert.ok(st.avoidUsd > st.pingUsd, `net > 0 (${st.avoidUsd} vs ${st.pingUsd})`);
  const recs = records(s, 'ping');
  assert.equal(recs.length, 2, 'one ping record per ping');
  assert.deepEqual([recs[0].effortLoop, recs[0].effortSent, recs[0].renewed], ['medium', 'medium', true]);
  const kr = records(s, 'keepalive');
  assert.equal(kr.length, 1);
  assert.equal(kr[0].outcome, 'bridged');
  // The state file and the data folder's summary for the net guard.
  const sum = ka.parseState(s.f.written['/data/keepalive/sess-1.json']);
  assert.deepEqual([sum.totals.pings, sum.totals.periods, sum.totals.bridged], [2, 1, 1]);
});

test('Opus 5.5 main (r05): up to 4 pings per idle period; Fable 5.2: 2', async () => {
  for (const [model, want] of [['claude-opus-5-5', 4], ['claude-fable-5-2', 2]]) {
    const s = setup({ model, forkEffort: 'max', forkCtx: 80000 });
    await start(s);
    await turn(s, { ctx: 80000, effort: 'max' });
    let t = T0 + 54 * M;
    for (let i = 0; i < 6 && live(s).length; i++, t += 54 * M) await fireAt(s, t);
    assert.equal(s.f.forks.length, want, model);
  }
});

test('floors and scope: below 50k no timer; never in claude -p; STANDARD subagents and teammates never; profile off / disabled / safe nothing', async () => {
  const small = setup();
  await start(small);
  await turn(small, { ctx: 40000 });
  assert.equal(live(small).length, 0, 'below the 50k floor');
  assert.ok(kaEvents(small).some((x) => x.action === 'stop' && x.reason === 'below-floor'));
  const headless = setup({ interactive: false });
  await start(headless);
  await turn(headless, { ctx: 90000 });
  assert.equal(live(headless).length, 0, 'never in claude -p');
  await mod.kaFireForTest(headless.f.$);
  assert.equal(headless.f.forks.length, 0);
  for (const files of [{ '/data/config.json': JSON.stringify({ version: 2, profile: 'off' }) }, { '/data/config.json': JSON.stringify({ version: 2, disabled: true }) }, { '/data/config.json': JSON.stringify({ version: 2, profile: 'safe' }) }]) {
    const s = setup({ files });
    await start(s);
    await turn(s, { ctx: 90000 });
    assert.equal(live(s).length, 0, JSON.stringify(files));
    await mod.kaFireForTest(s.f.$);
    assert.equal(s.f.forks.length, 0);
  }
  const safeEnv = setup({ env: { ...ENV, USAGE_SAVER_SAFE: '1' } });
  await start(safeEnv);
  await turn(safeEnv, { ctx: 90000 });
  assert.equal(live(safeEnv).length, 0, 'USAGE_SAVER_SAFE=1: class B off');
  // A subagent of the default cell: no timer, no spawn.
  const sub = setup({ spawnImpl: () => ({ agentId: 'fk1', model: 'claude-haiku-5-5' }) });
  await start(sub);
  await turn(sub, { ctx: 90000 });
  await runSpawn(sub.hooks, sub.f.$, Object.freeze({ tool_use_id: 'toolu_a', subagentType: 'general-purpose', prompt: 'p', description: 'd', parentModel: 'claude-haiku-5-5', background: false, fork: false }), { agentId: 'a1', model: 'claude-haiku-5-5' });
  await turnStart(sub, 'a1');
  await step(sub, { agentId: 'a1', ctx: 250000 });
  await turnComplete(sub, 'a1');
  assert.equal(sub.f.liveTimers().filter((t) => t.ms > 30000).length, 1, 'only the main loop\'s timer');
  assert.equal(sub.f.spawns.length, 0);
});

test('the person is back: typing (prompt.edit), a recalled entry (prompt.change) or a prompt cancels the timer and no ping goes', async () => {
  for (const act of ['edit', 'change', 'submit']) {
    const s = setup();
    await start(s);
    await turn(s, { ctx: 60000 });
    assert.equal(live(s).length, 1);
    now = T0 + 20 * M;
    if (act === 'edit') await typing(s);
    else if (act === 'change') {
      const e = Object.freeze({ text: 'old prompt', cursor: 10, origin: { kind: 'history' } });
      await s.hooks['prompt.change'](s.f.$, e, async (x) => (assert.equal(x, e), { text: e.text }));
    } else await submit(s);
    assert.equal(live(s).length, 0, `${act}: timer cancelled`);
    await mod.kaFireForTest(s.f.$);
    assert.equal(s.f.forks.length, 0, `${act}: no ping`);
    assert.ok(kaEvents(s).some((x) => x.action === 'stop' && /^person-/.test(x.reason)), act);
  }
  // A plugin's own fill of the prompt box is not the person.
  const s = setup();
  await start(s);
  await turn(s, { ctx: 60000 });
  const e = Object.freeze({ text: 'x', cursor: 1, origin: { kind: 'plugin', name: 'other' } });
  await s.hooks['prompt.change'](s.f.$, e, async () => ({ text: 'x' }));
  assert.equal(live(s).length, 1);
});

test('mid-turn guard: a running main turn (turn.start without its end) cancels the timer; a fire then sends nothing', async () => {
  const s = setup();
  await start(s);
  await turn(s, { ctx: 60000 });
  now = T0 + 30 * M;
  await turnStart(s);
  assert.equal(live(s).length, 0);
  now = T0 + 54 * M;
  await mod.kaFireForTest(s.f.$);
  assert.equal(s.f.forks.length, 0);
});

test('the usage stop: a rate-limit window at 90% or more (or unreadable figures) stops pinging; the last measurement counts when $.session.usage fails', async () => {
  const hi = setup({ rateLimits: [{ kind: 'five_hour', percentUsed: 93 }] });
  await start(hi);
  await turn(hi, { ctx: 60000 });
  await fireAt(hi, T0 + 54 * M);
  assert.equal(hi.f.forks.length, 0);
  assert.ok(kaEvents(hi).some((x) => x.action === 'stop' && x.reason === 'usage-high' && x.peak === 93));
  // $.session.usage fails: the session.measure figures decide.
  const s = setup();
  s.f.$ = breakMethod(s.f.$, 'session.usage', 'reject');
  await start(s);
  await s.hooks['session.measure'](s.f.$, Object.freeze({ context: {}, rateLimits: [{ kind: 'seven_day', percentUsed: 95 }], changed: ['rateLimits'] }), async (x) => ({ changed: x.changed }));
  await turn(s, { ctx: 60000 });
  await fireAt(s, T0 + 54 * M);
  assert.equal(s.f.forks.length, 0, 'the measured 95% stops it');
  const none = setup();
  none.f.$ = breakMethod(none.f.$, 'session.usage', 'reject');
  await start(none);
  await turn(none, { ctx: 60000 });
  await fireAt(none, T0 + 54 * M);
  assert.equal(none.f.forks.length, 0);
  assert.ok(kaEvents(none).some((x) => x.reason === 'usage-unknown'));
});

test('budget per session (keepalive.maxPingsPerSession) holds across idle periods; the cost gate (keepalive.maxPingShare) holds before any ping', async () => {
  const s = setup({ files: { '/data/config.json': JSON.stringify({ version: 2, keepalive: { maxPingsPerSession: 3 } }) } });
  await start(s);
  let t = T0;
  for (let period = 0; period < 3; period++) {
    now = t;
    await turn(s, { ctx: 60000 });
    for (let i = 0; i < 3 && live(s).length; i++) await fireAt(s, now + 54 * M);
    t = now + 10 * M;
  }
  assert.equal(s.f.forks.length, 3, 'three pings in the session, then none');
  assert.ok(kaEvents(s).some((x) => x.reason === 'budget-session'));
  const gate = setup({ files: { '/data/config.json': JSON.stringify({ version: 2, keepalive: { maxPingShare: 0.01 } }) } });
  await start(gate);
  await turn(gate, { ctx: 60000 });
  assert.equal(live(gate).length, 0, 'a Haiku ping is over 1% of its re-write: never armed');
  assert.ok(kaEvents(gate).some((x) => x.reason === 'gate-cost'));
});

test('same model, same effort: a changed session model stops it; an engine-reported effort other than the main loop\'s switches keep-alive off for the session (invariant) with an error event', async () => {
  let m = 'claude-haiku-5-5';
  const s = setup({ model: () => m });
  s.model = 'claude-haiku-5-5';
  await start(s);
  await turn(s, { ctx: 60000 });
  m = 'claude-sonnet-5-5';
  await fireAt(s, T0 + 54 * M);
  assert.equal(s.f.forks.length, 0);
  assert.ok(kaEvents(s).some((x) => x.reason === 'model-changed'));
  const e = setup({ forkEffort: 'low' });
  await start(e);
  await turn(e, { ctx: 60000, effort: 'medium' });
  await fireAt(e, T0 + 54 * M);
  assert.equal(e.f.forks.length, 1);
  const lines = modLines(e.st, e.f.written);
  assert.ok(lines.some((x) => x.component === 'error' && x.action === 'keepalive-effort'));
  assert.equal(mod.compOn(e.st, 'keepalive', e.st.cfg), false, 'off for the session');
  assert.equal(records(e, 'ping')[0].effortSent, 'low');
  // The next idle period gets no timer.
  now = T0 + 60 * M;
  await turn(e, { ctx: 60000 });
  assert.equal(live(e).length, 0);
});

test('a partial cache read ends the idle period (no verdict); a ping that wrote nearly everything trips the component for the session (0.4.5 round 2: the version only on a second session\'s miss); an API error counts against the breaker; nothing-to-fork stops quietly', async () => {
  const part = setup({ forkImpl: () => ({ isAnswered: true, effort: 'medium', text: 'OK', usage: { input_tokens: 50, output_tokens: 4, cache_read_input_tokens: 40000, cache_creation_input_tokens: 20000 } }) });
  await start(part);
  await turn(part, { ctx: 60000 });
  await fireAt(part, T0 + 54 * M);
  assert.equal(part.f.forks.length, 1);
  assert.equal(live(part).length, 0, 'no second ping after a partial read');
  assert.ok(kaEvents(part).some((x) => x.action === 'stop' && x.reason === 'partial-hit'));
  assert.ok(!Object.keys(part.f.written).some((k) => k.includes('keepalive.verified') || k.includes('keepalive.tripped')));
  const miss = setup({ forkImpl: () => ({ isAnswered: true, effort: 'medium', text: 'OK', usage: { input_tokens: 50, output_tokens: 4, cache_read_input_tokens: 1000, cache_creation_input_tokens: 59000 } }) });
  await start(miss);
  await turn(miss, { ctx: 60000 });
  await fireAt(miss, T0 + 54 * M);
  await settle();
  // 0.4.5 FR4 / fix round 2 (N2): one miss is not a version verdict (an eviction, a reconnect); the session breaker
  // trips and the miss is recorded; a miss in another session then writes the version verdict (tests/v045).
  assert.ok(!Object.keys(miss.f.written).some((k) => /compat\/2\.1\.330\/keepalive\.tripped\.json$/.test(k)), 'no version trip on the first miss');
  assert.ok(Object.keys(miss.f.written).some((k) => /compat\/2\.1\.330\/keepalive\.miss\.json$/.test(k)), 'the miss is recorded');
  assert.equal(mod.compOn(miss.st, 'keepalive', miss.st.cfg), false);
  const ok = setup();
  await start(ok);
  await turn(ok, { ctx: 60000 });
  await fireAt(ok, T0 + 54 * M);
  await settle();
  assert.ok(Object.keys(ok.f.written).some((k) => /compat\/2\.1\.330\/keepalive\.verified\.json$/.test(k)), 'a full read verifies it');
  const err = setup({ forkImpl: () => ({ isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }) });
  await start(err);
  await turn(err, { ctx: 60000 });
  await fireAt(err, T0 + 54 * M);
  assert.equal(live(err).length, 0);
  assert.equal(err.st.failures.get('sess-1|keepalive'), 1, 'one failure counted');
  const nf = setup({ forkImpl: () => ({ isAnswered: false, reason: 'nothing-to-fork' }) });
  await start(nf);
  await turn(nf, { ctx: 60000 });
  await fireAt(nf, T0 + 54 * M);
  assert.equal(nf.st.failures.get('sess-1|keepalive') || 0, 0, 'nothing to fork is no failure');
});

test('session end: an idle period with pings is settled `ended` (a loss in the net); no timer survives the end; /clear starts a new session state', async () => {
  const s = setup();
  await start(s);
  await turn(s, { ctx: 60000 });
  await fireAt(s, T0 + 54 * M);
  const end = Object.freeze({ reason: 'prompt_input_exit', sessionId: 'sess-1' });
  await s.hooks['session.end'](s.f.$, end, async (x) => (assert.equal(x, end), { sessionId: 'sess-1' }));
  await settle();
  const st = kaEvents(s).find((x) => x.action === 'settled');
  assert.equal(st.outcome, 'ended');
  assert.ok(st.netUsd < 0);
  assert.equal(live(s).length, 0);
  assert.equal(mod.kaStateForTest().ended, true);
  await mod.kaFireForTest(s.f.$);
  assert.equal(s.f.forks.length, 1, 'no ping after the end');
});

test('a reload of the mod in the same process: the pings already sent count (state file); the budget holds', async () => {
  const state = new Map();
  const s = setup({ state });
  await start(s);
  await turn(s, { ctx: 60000 });
  await fireAt(s, T0 + 54 * M);
  assert.equal(s.f.forks.length, 1);
  await settle();
  // New load: fresh module state, the same data folder, a session.start that is a reload of this process.
  const written = { ...s.f.written };
  const st2 = mod.resetForTest(() => now);
  const { hooks } = capture();
  const f2 = fake({ env: ENV, files: written, state, manualTimers: true, rateLimits: LOW_RATE });
  const s2 = { st: st2, hooks, f: f2, interactive: true, model: 'claude-haiku-5-5' };
  await runStart(hooks, f2.$, INTERACTIVE);
  await settle();
  assert.equal(mod.kaStateForTest().totals.pings, 1, 'the ping of the earlier load is counted');
  const idle = mod.kaStateForTest().idles.get('main');
  assert.ok(idle && idle.pings.length === 1, 'the open idle period is restored with its ping');
  for (let i = 0; i < 3 && live(s2).length; i++) await fireAt(s2, now + 54 * M);
  assert.equal(f2.forks.length, 1, 'one more ping at most (2 per idle period in all)');
});

test('the measured-net guard: a data folder whose settled pings cost more than they saved pauses keep-alive (no timer); with keepalive.netGuard false it runs', async () => {
  const files = {};
  for (let i = 0; i < 9; i++) {
    // A summary written before B9b review F2 (no classes): it counts as the main class.
    const { byClass, ...flat } = { ...ka.emptyTotals(), pings: 2, pingUsd: 0.05, periods: 1, ended: 1 };
    const text = JSON.stringify({ v: 1, session: `old${i}`, updatedAt: T0 - H, totals: flat, idles: [] });
    files[`/data/keepalive/old${i}.json`] = text;
  }
  const dirs = { '/data/keepalive': Array.from({ length: 9 }, (_, i) => ({ name: `old${i}.json`, kind: 'file', size: 100, mtimeMs: T0 - H })) };
  const s = setup({ files, dirs });
  await start(s);
  await turn(s, { ctx: 60000 });
  assert.equal(live(s).length, 0);
  assert.ok(kaEvents(s).some((x) => x.reason === 'net-negative'));
  const off = setup({ files: { ...files, '/data/config.json': JSON.stringify({ version: 2, keepalive: { netGuard: false } }) }, dirs });
  await start(off);
  await turn(off, { ctx: 60000 });
  assert.equal(live(off).length, 1);
});

test('the breaker: two failed pings in a session switch keep-alive off (class B); a hung fork is bounded and counted', async () => {
  const s = setup({ forkImpl: () => ({ isAnswered: false, reason: 'api-error', status: 500, error: 'server_error', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }) });
  await start(s);
  for (let i = 0; i < 2; i++) {
    now = T0 + i * 2 * H;
    await turn(s, { ctx: 60000 });
    await fireAt(s, now + 54 * M);
  }
  assert.equal(mod.compOn(s.st, 'keepalive', s.st.cfg), false);
  now = T0 + 5 * H;
  await turn(s, { ctx: 60000 });
  assert.equal(live(s).length, 0, 'no timer once tripped');
});

test('opt-in subagent ping: a policy rule turns it on for subagents; the fork is $.agent.spawn { prompt, subagentType: fork, parentAgentId, description } and nothing else; its requests pass by identity and are its cost; its report is consumed; it never enters the ledger', async () => {
  const overlay = JSON.stringify({ version: 1, rules: [{ id: 'sub-ka', when: { kind: ['subagent-oneshot', 'subagent-resumed', 'subagent-background'] }, set: { 'keepalive.enabled': true, 'keepalive.minContext': 20000 } }] });
  let s;
  const spawnImpl = async (args) => {
    // The engine runs agent.spawn hooks for the plugin's own spawn too.
    const r = await s.hooks['agent.spawn'](s.f.$, Object.freeze({ ...args, tool_use_id: '', fork: true, background: true, parentModel: 'claude-haiku-5-5' }), async () => ({ agentId: 'fk1', model: 'claude-haiku-5-5' }));
    setTimeout(async () => {
      await turnStart(s, 'fk1');
      now += 1000;
      await step(s, { agentId: 'fk1', ctx: 30000, cr: 29900, effort: 'medium' });
      const rep = Object.freeze({ agentId: 'fk1', parentAgentId: 'a1', subagentType: 'fork', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: 'OK' });
      const out = await s.hooks['agent.report'](s.f.$, rep, async () => ({ text: 'OK' }));
      assert.deepEqual(out, { consumed: 'usage-saver keep-alive ping' });
      await turnComplete(s, 'fk1');
    }, 5);
    return r;
  };
  s = setup({ files: { '/data/policy.json': overlay }, spawnImpl });
  await start(s);
  await turn(s, { ctx: 60000 });
  await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_a', subagentType: 'general-purpose', prompt: 'p', description: 'd', parentModel: 'claude-haiku-5-5', background: false, fork: false }), { agentId: 'a1', model: 'claude-haiku-5-5' });
  await turnStart(s, 'a1');
  await step(s, { agentId: 'a1', ctx: 30000 });
  await turnComplete(s, 'a1');
  const subTimer = s.f.liveTimers().find((t) => t.ms === 54 * M && t !== s.f.liveTimers()[0]) || s.f.liveTimers()[1];
  assert.ok(subTimer, 'the subagent has its own timer');
  now = T0 + 54 * M;
  subTimer.fired = true;
  await subTimer.fn();
  await settle();
  assert.equal(s.f.spawns.length, 1);
  assert.deepEqual(s.f.spawns[0], { prompt: ka.PING_PROMPT_AGENT, subagentType: 'fork', parentAgentId: 'a1', description: ka.FORK_DESCRIPTION });
  const ping = kaEvents(s).find((x) => x.action === 'ping' && x.agent === 'a1');
  assert.ok(ping, 'a ping event for the subagent');
  assert.equal(ping.cr, 29900);
  assert.equal(ping.renewed, true);
  assert.ok(!mod.lifeStateForTest().ledger.agents.has('fk1'), 'the fork is no agent of the ledger');
  const req = records(s, 'req').find((r) => r.agent === 'fk1');
  assert.equal(req && req.kind, 'keepalive-fork', 'its request record names it');
});

test('chaos: the timer firing with each $ method failing in each mode never throws, sends at most one ping, and never touches a conversation', async () => {
  for (const method of MOD_METHODS) {
    for (const mode of MODES) {
      if (method === 'clock.after' && mode === 'hang') continue;
      const s = setup();
      await start(s);
      await turn(s, { ctx: 60000 });
      s.f.$ = breakMethod(s.f.$, method, mode);
      now = T0 + 54 * M;
      await mod.kaFireForTest(s.f.$);
      await settle();
      assert.ok((s.f.calls['model.fork'] || 0) <= 1, `${method}/${mode}`);
      for (const m of ['session.append', 'session.send', 'session.compact']) assert.equal(s.f.calls[m] || 0, 0, `${method}/${mode}: ${m}`);
    }
  }
});

// ---------------------------------------------------------------- the mod: the cold-time cut

const STRONG = JSON.stringify({ version: 2, profile: 'strong', keepalive: { maxPingsPerSession: 0 } });
// the cold-cut tests whose subject is not the step guard: STRONG with the guard off (their window is the profile's own)
const STRONG_NG = JSON.stringify({ version: 2, profile: 'strong', keepalive: { maxPingsPerSession: 0 }, window: { stepGuard: 'off' } });
// A main history of large Read results (B7's allowlist), its API form and transcript written (apiFor).
function history(n = 12, chars = 30000) {
  const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
  for (let i = 0; i < n; i++) {
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_r${i}`, tool: 'Read', input: { file_path: `/w/f${i}.py` } }], handle: `a${i}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_r${i}`, isError: false, text: `line ${i}\n${'x'.repeat(chars)}` }], handle: `u${i}` });
  }
  msgs.push({ role: 'assistant', text: 'done', toolUses: [], handle: 'z' });
  return msgs;
}
async function compactEv(s, e) {
  apiFor(s.f.$, e);
  const sent = [];
  const r = await s.hooks['session.compact'](s.f.$, e, async (x) => (sent.push(x), { messages: x.messages, summary: 'NATIVE' }));
  return { r, sent };
}
// One model tool call of a loop returning (a Bash command), as the engine drives tool.call.
let toolN = 0;
const toolReturn = (s, agentId) => runTool(s.hooks, s.f.$, Object.freeze({ tool: 'Bash', tool_use_id: `toolu_tr${++toolN}`, command: 'make', description: 'build', ...(agentId ? { agentId } : {}) }), () => ({ ref: 1, text: 'ok', result: { stdout: 'ok', stderr: '', interrupted: false } }));
const windowSets = (s) => s.f.sets.filter(([n]) => n === 'CLAUDE_CODE_AUTO_COMPACT_WINDOW').map(([, v]) => v);
const coldEvents = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'compaction' && /^cold-/.test(x.action));

test('cold cut (STRONG, interactive main): a prompt after the cache lapsed lowers the window to 100k for one check; the compaction is answered with B7 stubs; the plugin\'s window is back before the answer returns; the next request verifies it', async () => {
  const s = setup({ files: { '/data/config.json': STRONG_NG } });
  await start(s);
  const own = windowSets(s)[0];
  assert.equal(own, '333000', 'the plugin set the session window (Haiku: r10)');
  await turn(s, { ctx: 130000 });
  now = T0 + 2 * H;
  await submit(s, 'continue');
  assert.deepEqual(windowSets(s), [own, '100000'], 'lowered for the check');
  assert.equal(mod.coldStateForTest().pending.loop, 'main');
  const e = Object.freeze({ trigger: 'auto', messages: history(30) });
  const { r, sent } = await compactEv(s, e);
  assert.equal(sent.length, 0, 'never a native summary');
  assert.ok(Array.isArray(r.messages), 'answered with stubs');
  assert.ok(r.messages.some((m) => m.toolResults && m.toolResults.some((t) => t.text.startsWith('[usage-saver: tool result cleared'))));
  assert.deepEqual(windowSets(s), [own, '100000', own], 'restored before the answer returned');
  assert.equal(mod.coldStateForTest().pending, null);
  const ev = coldEvents(s);
  assert.ok(ev.some((x) => x.action === 'cold-armed'));
  assert.ok(ev.some((x) => x.action === 'cold-stub'));
  assert.ok(ev.some((x) => x.action === 'cold-restored' && x.ok === true && x.why === 'answered'));
  await turnStart(s);
  await step(s, { ctx: 60000, cr: 0 });
  await settle();
  assert.ok(Object.keys(s.f.written).some((k) => /compat\/2\.1\.330\/cold-cut\.verified\.json$/.test(k)), 'the next request succeeded: verified (the cache is cold by construction)');
});

test('cold cut: not armed when warm, in STANDARD, headless, mid-turn, for a slash command, under a user window, below the window\'s reach, on an unprobed model, in safe mode', async () => {
  const cases = [
    ['warm', { files: { '/data/config.json': STRONG } }, 20 * M, {}],
    ['standard', {}, 2 * H, {}],
    ['headless', { files: { '/data/config.json': STRONG }, interactive: false }, 2 * H, {}],
    ['mid-turn', { files: { '/data/config.json': STRONG } }, 2 * H, { turnId: 't-run' }],
    ['command', { files: { '/data/config.json': STRONG } }, 2 * H, { command: { name: 'compact' } }],
    ['user window', { files: { '/data/config.json': STRONG }, env: { ...ENV, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500000' } }, 2 * H, {}],
    ['percent override', { files: { '/data/config.json': STRONG }, env: { ...ENV, CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '80' } }, 2 * H, {}],
    ['safe', { files: { '/data/config.json': JSON.stringify({ version: 2, profile: 'safe' }) } }, 2 * H, {}],
    ['opus-4-7', { files: { '/data/config.json': STRONG }, model: 'claude-opus-4-7' }, 2 * H, {}],
  ];
  for (const [name, opts, after, extra] of cases) {
    const s = setup(opts);
    await start(s);
    const before = windowSets(s).length;
    await turn(s, { ctx: 130000 });
    now = T0 + after;
    await submit(s, extra.command ? '/compact' : 'continue', extra);
    assert.equal(windowSets(s).length, before, `${name}: the window is not touched`);
    assert.equal(mod.coldStateForTest().pending, null, name);
  }
  const small = setup({ files: { '/data/config.json': STRONG } });
  await start(small);
  await turn(small, { ctx: 60000 });
  now = T0 + 2 * H;
  await submit(small);
  assert.equal(mod.coldStateForTest().pending, null, 'below the lowered window\'s reach (and the STRONG rule\'s 100k)');
});

test('cold cut: another loop asked while the window is low gets { skip }; the armed loop\'s precompute too; a cut B7 does not accept is { skip } (never a summary); the window comes back', async () => {
  const s = setup({ files: { '/data/config.json': STRONG } });
  await start(s);
  const own = windowSets(s)[0];
  await turn(s, { ctx: 130000 });
  now = T0 + 2 * H;
  await submit(s);
  const other = await compactEv(s, Object.freeze({ trigger: 'auto', agentId: 'other1', messages: history(4) }));
  assert.equal(other.sent.length, 0);
  assert.match(other.r.skip, /another loop/);
  const pre = await compactEv(s, Object.freeze({ trigger: 'precompute', messages: history(30) }));
  assert.equal(pre.sent.length, 0);
  assert.ok(pre.r.skip);
  // A history with too little to stub (B7's freed share): skip, not native.
  const tiny = await compactEv(s, Object.freeze({ trigger: 'auto', messages: history(3, 2500) }));
  assert.equal(tiny.sent.length, 0, 'no summary the person did not ask for');
  assert.ok(tiny.r.skip);
  assert.equal(windowSets(s).at(-1), own);
  assert.ok(coldEvents(s).some((x) => x.action === 'cold-skip'));
});

test('cold cut safety: armed and never asked -> the main loop\'s next request restores the window; the timer restores it; session end restores it; a failed restore is retried at the next request', async () => {
  const s = setup({ files: { '/data/config.json': STRONG } });
  await start(s);
  const own = windowSets(s)[0];
  await turn(s, { ctx: 130000 });
  now = T0 + 2 * H;
  await submit(s);
  await turnStart(s);
  await step(s, { ctx: 131000, cr: 0 });
  assert.equal(windowSets(s).at(-1), own, 'restored at the request');
  const t = setup({ files: { '/data/config.json': STRONG } });
  await start(t);
  await turn(t, { ctx: 130000 });
  now = T0 + 2 * H;
  await submit(t);
  const timer = t.f.liveTimers().find((x) => x.ms === cold.RESTORE_MS);
  assert.ok(timer);
  timer.fired = true;
  await timer.fn();
  assert.equal(windowSets(t).at(-1), windowSets(t)[0], 'restored by the timer');
  const e = setup({ files: { '/data/config.json': STRONG } });
  await start(e);
  await turn(e, { ctx: 130000 });
  now = T0 + 2 * H;
  await submit(e);
  await e.hooks['session.end'](e.f.$, Object.freeze({ reason: 'prompt_input_exit' }), async () => ({}));
  assert.equal(windowSets(e).at(-1), windowSets(e)[0], 'restored at the end');
  const d = setup({ files: { '/data/config.json': STRONG }, deny: {} });
  await start(d);
  await turn(d, { ctx: 130000 });
  now = T0 + 2 * H;
  await submit(d);
  const real = d.f.$.env.set;
  let fails = 1;
  d.f.$.env.set = (n, v) => (fails-- > 0 ? Promise.reject(new Error('busy')) : real(n, v));
  await compactEv(d, Object.freeze({ trigger: 'auto', messages: history(30) }));
  assert.equal(mod.coldStateForTest().unrestored, windowSets(d)[0], 'kept for a retry');
  await turnStart(d);
  await step(d, { ctx: 60000, cr: 0 });
  assert.equal(mod.coldStateForTest().unrestored, null);
  assert.equal(windowSets(d).at(-1), windowSets(d)[0]);
});

test('cold cut: a 400 on the request after the cut trips it (session and version)', async () => {
  const s = setup({ files: { '/data/config.json': STRONG } });
  await start(s);
  await turn(s, { ctx: 130000 });
  now = T0 + 2 * H;
  await submit(s);
  await compactEv(s, Object.freeze({ trigger: 'auto', messages: history(30) }));
  const e = Object.freeze({ turnId: 'tx', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 });
  const g = s.hooks['turn.step'](s.f.$, e, async function* () {
    throw Object.assign(new Error('invalid_request_error: bad'), { status: 400 });
  });
  await assert.rejects(async () => {
    let r;
    do r = await g.next();
    while (!r.done);
  });
  await settle();
  assert.equal(mod.compOn(s.st, 'cold-cut', s.st.cfg), false);
  assert.ok(Object.keys(s.f.written).some((k) => /compat\/2\.1\.330\/cold-cut\.tripped\.json$/.test(k)));
});

test('cold cut for a resumed subagent: off by default (STRONG too); with the opt-in rule, its spawn with `resume` after its cache lapsed lowers the window; that agent\'s compaction is stubbed; the window comes back', async () => {
  const run = async (files) => {
    const s = setup({ files });
    await start(s);
    await turn(s, { ctx: 60000 });
    await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_b', subagentType: 'general-purpose', prompt: 'build it', description: 'd', parentModel: 'claude-haiku-5-5', background: false, fork: false }), { agentId: 'b1', model: 'claude-haiku-5-5' });
    await turnStart(s, 'b1');
    await step(s, { agentId: 'b1', ctx: 140000 });
    await turnComplete(s, 'b1');
    now = T0 + 2 * H;
    const before = windowSets(s).length;
    await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_c', subagentType: 'general-purpose', prompt: 'more', description: 'd', parentModel: 'claude-haiku-5-5', background: false, fork: false, resume: { agentId: 'b1' } }), { agentId: 'b1', model: 'claude-haiku-5-5' });
    return { s, armed: windowSets(s).length > before };
  };
  assert.equal((await run({ '/data/config.json': STRONG })).armed, false, 'STRONG keeps it off for resumed subagents');
  const overlay = withKeep([{ id: 'cold-resumed', when: { kind: ['subagent-resumed'] }, set: { 'compaction.onCold': 'results' } }]);
  const { s, armed } = await run({ '/data/policy.json': overlay });
  assert.equal(armed, true);
  const main = await compactEv(s, Object.freeze({ trigger: 'auto', messages: history(4) }));
  assert.match(main.r.skip, /another loop/, 'the main loop is not the target');
  const { r, sent } = await compactEv(s, Object.freeze({ trigger: 'auto', agentId: 'b1', messages: history(30) }));
  assert.equal(sent.length, 0);
  assert.ok(Array.isArray(r.messages));
  assert.equal(windowSets(s).at(-1), windowSets(s)[0]);
});

// 0.4.0 item 5 (verify P14 s1, D18): a subagent this plugin stubbed gets its recorded results back whole when it is
// resumed by SendMessage (a new spawn with `resume`); its first check is armed for the re-stub (the cold-cut route:
// the window lowered for one check) and answered with exactly the recorded ids stubbed again, never new stubs.
test('re-stub at a SendMessage resume: a subagent with a stub record is armed for its first check; that check re-stubs exactly the recorded ids; the window comes back; no record, an opted-out cell or another loop: not armed', async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `toolu_r${i}`);
  const record = JSON.stringify({ v: 1, generation: 1, at: T0, trigger: 'auto', dir: '/data/spill/sess-1/compact', rulesKept: false, ids, count: ids.length, pid: '999' });
  const stubCell = withKeep([{ id: 'stub-agents', when: { kind: ['subagent-oneshot'] }, set: { 'compaction.onAuto': 'stub' } }]);
  const run = async (files, agentCtx = 140000) => {
    const s = setup({ files });
    await start(s);
    await turn(s, { ctx: 60000 });
    await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_b', subagentType: 'general-purpose', prompt: 'build it', description: 'd', parentModel: 'claude-haiku-5-5', background: false, fork: false }), { agentId: 'b1', model: 'claude-haiku-5-5' });
    await turnStart(s, 'b1');
    await step(s, { agentId: 'b1', ctx: agentCtx });
    await turnComplete(s, 'b1');
    now = T0 + 10 * M; // warm: no cold cut would be armed
    const before = windowSets(s).length;
    await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_c', subagentType: 'general-purpose', prompt: 'more', description: 'd', parentModel: 'claude-haiku-5-5', background: false, fork: false, resume: { agentId: 'b1' } }), { agentId: 'b1', model: 'claude-haiku-5-5' });
    await settle();
    return { s, armed: windowSets(s).length > before, ev: modLines(s.st, s.f.written).filter((x) => /^(cold|restub)-/.test(x.action)) };
  };
  const rec = { '/data/state/sess-1/b1/stub-compact.json': record };
  // No record: nothing armed, nothing logged for it.
  const none = await run({ '/data/policy.json': stubCell });
  assert.equal(none.armed, false);
  assert.equal(none.ev.filter((x) => /restub/.test(x.action)).length, 0);
  // A record but the cell opted out (STANDARD: compaction.onAuto native): not armed, said why.
  const opted = await run({ ...rec, '/data/policy.json': withKeep() });
  assert.equal(opted.armed, false);
  assert.deepEqual(opted.ev.filter((x) => x.action === 'restub-not-armed').map((x) => x.reason), ['opted-out']);
  // Below the lowered window's reach (the engine's check before the first request would not fire): the window is
  // not lowered; the re-stub waits for the agent's first automatic check, which it answers (never deferred).
  const small = await run({ ...rec, '/data/policy.json': stubCell }, 50000);
  assert.equal(small.armed, false);
  assert.deepEqual(small.ev.filter((x) => x.action === 'restub-first-check').map((x) => [x.reason, x.ids]), [['below-reach', 10]]);
  const sm = history(30).slice(0, -1);
  const fc = await compactEv(small.s, Object.freeze({ trigger: 'auto', agentId: 'b1', messages: sm }));
  assert.equal(fc.sent.length, 0, 'never a native summary');
  const fcIds = fc.r.messages.map((m, i) => (m === sm[i] ? null : m)).filter(Boolean).flatMap((m) => (m.toolResults || []).map((x) => x.tool_use_id));
  assert.deepEqual(fcIds.sort(), [...ids].sort());
  assert.equal(modLines(small.s.st, small.s.f.written).filter((x) => x.component === 'compaction' && x.action === 'restub').length, 1);
  // Review R-F1: below the reach, the agent's first resumed request goes out whole; after its response (a tool call,
  // its size now above the lowered window's firing point) the window is lowered for the check before its next
  // request, which re-stubs; the window comes back.
  const small2 = await run({ ...rec, '/data/policy.json': stubCell }, 50000);
  const own2 = windowSets(small2.s)[0];
  await step(small2.s, { agentId: 'b1', ctx: 140000, stop: 'tool_use' });
  await settle();
  assert.equal(windowSets(small2.s).at(-1), own2, 'not lowered at the response (final fix 1)');
  await toolReturn(small2.s, 'b1');
  await settle();
  assert.equal(windowSets(small2.s).at(-1), '100000');
  assert.ok(modLines(small2.s.st, small2.s.f.written).some((x) => x.action === 'restub-window' && x.via === 'tool-result'));
  const fc2 = await compactEv(small2.s, Object.freeze({ trigger: 'auto', agentId: 'b1', messages: sm }));
  assert.equal(fc2.sent.length, 0);
  assert.ok(Array.isArray(fc2.r.messages));
  assert.equal(windowSets(small2.s).at(-1), own2, 'the plugin\'s window is back');
  // Armed.
  const { s, armed, ev } = await run({ ...rec, '/data/policy.json': stubCell });
  assert.equal(armed, true);
  assert.deepEqual(windowSets(s).slice(-1), ['100000']);
  assert.ok(ev.some((x) => x.action === 'restub-armed' && x.ids === 10), JSON.stringify(ev.map((x) => x.action)));
  // Another loop's auto check while armed: { skip }.
  const main = await compactEv(s, Object.freeze({ trigger: 'auto', messages: history(4) }));
  assert.match(main.r.skip, /another loop/);
  // The agent's check: exactly the recorded ids are stubbed (the later results stay whole), no native summary.
  const msgs = history(30);
  const { r, sent } = await compactEv(s, Object.freeze({ trigger: 'auto', agentId: 'b1', messages: msgs }));
  assert.equal(sent.length, 0, 'never a native summary');
  assert.ok(Array.isArray(r.messages), JSON.stringify(r).slice(0, 200));
  const changed = r.messages.map((m, i) => (m === msgs[i] ? null : m)).filter(Boolean);
  const stubbedIds = changed.flatMap((m) => (m.toolResults || []).map((x) => x.tool_use_id));
  assert.deepEqual(stubbedIds.sort(), [...ids].sort());
  const restub = modLines(s.st, s.f.written).filter((x) => x.component === 'compaction' && x.action === 'restub');
  assert.equal(restub.length, 1);
  assert.equal(windowSets(s).at(-1), windowSets(s)[0], 'the plugin\'s window is back');
});

// Review R-F1: under the plugin's own window (433k / 333k) the check a re-stub waits for would not come for a resumed
// loop below it: the window is lowered for it (the cold cut's route) at the arming, and again after a response of
// the loop that ends in a tool call when the first request went out whole (its check counted the stubbed size).
test('review R-F1 + final fix 1: a headless resume lowers the window for the main loop\'s check (at session.start, then when the calls of a tool round return, at most 3 lowerings); the check re-stubs; the window comes back; a user window is never lowered', async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `toolu_r${i}`);
  const record = JSON.stringify({ v: 1, generation: 1, at: T0, trigger: 'auto', dir: '/data/spill/sess-1/compact', rulesKept: false, ids, count: ids.length, pid: '999' });
  const files = { '/data/config.json': JSON.stringify({ version: 2, window: { tokens: 333000 }, compaction: { onAuto: 'stub' } }), '/data/state/sess-1/main/stub-compact.json': record };
  const restubs = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'compaction' && x.action === 'restub');
  const rsEv = (s, a) => modLines(s.st, s.f.written).filter((x) => x.component === 'compaction' && x.action === a);
  // The check before the first request fires (the stubbed size the transcript recorded is above 67k): re-stubbed
  // before any request.
  {
    const s = setup({ files, interactive: false });
    await start(s);
    await settle();
    const own = windowSets(s)[0];
    assert.notEqual(own, '100000');
    assert.deepEqual(windowSets(s), [own, '100000'], 'lowered at session.start');
    assert.deepEqual(rsEv(s, 'restub-at-resume').map((x) => [x.result, x.window, x.ids]), [['armed-first-check', 100000, 10]]);
    const marker = JSON.parse(s.f.written['/data/state/cold-pid-4242.json'] || 'null');
    assert.ok(marker && marker.armed === true && marker.window === '100000' && marker.prev === own && marker.loop === 'main', 'the cold marker first');
    const msgs = history(30);
    const { r, sent } = await compactEv(s, Object.freeze({ trigger: 'auto', messages: msgs }));
    assert.equal(sent.length, 0, 'never a native summary');
    const stubbed = r.messages.map((m, i) => (m === msgs[i] ? null : m)).filter(Boolean).flatMap((m) => (m.toolResults || []).map((x) => x.tool_use_id));
    assert.deepEqual(stubbed.sort(), [...ids].sort());
    assert.equal(restubs(s).length, 1);
    assert.equal(windowSets(s).at(-1), own, 'the plugin\'s window is back');
    // Answered once: a later round lowers nothing.
    await step(s, { ctx: 140000, stop: 'tool_use' });
    await toolReturn(s);
    await settle();
    assert.equal(windowSets(s).at(-1), own);
  }
  // The check before the first request does not fire (the recorded size below 67k): the first request goes out
  // whole (the window goes back at it). Final fix 1: after its response (a tool call, 134k) nothing is lowered yet;
  // the round's call runs past the 30 s timer; when it returns the window is lowered, and the check after the
  // round re-stubs.
  {
    const s = setup({ files, interactive: false });
    await start(s);
    await settle();
    const own = windowSets(s)[0];
    await step(s, { ctx: 134000, stop: 'tool_use' });
    await settle();
    assert.deepEqual(windowSets(s), [own, '100000', own], 'not lowered at the response');
    now += 31000;
    await toolReturn(s);
    await settle();
    assert.deepEqual(windowSets(s), [own, '100000', own, '100000']);
    assert.deepEqual(rsEv(s, 'restub-window').map((x) => [x.via, x.ctx, x.ids, x.round, x.window]), [['tool-result', 134000, 10, 1, 100000]]);
    const msgs = history(30);
    const { r, sent } = await compactEv(s, Object.freeze({ trigger: 'auto', messages: msgs }));
    assert.equal(sent.length, 0);
    assert.ok(Array.isArray(r.messages));
    assert.equal(restubs(s).length, 1);
    assert.equal(windowSets(s).at(-1), own);
  }
  // A round of two calls: the first returns (lowered), the 30 s timer puts the window back while the second runs
  // (that lowering does not count), the second returns (lowered again): the window is low at the check.
  {
    const s = setup({ files, interactive: false });
    await start(s);
    await settle();
    const own = windowSets(s)[0];
    await step(s, { ctx: 134000, stop: 'tool_use' });
    await toolReturn(s);
    await settle();
    assert.equal(windowSets(s).at(-1), '100000');
    const t = s.f.liveTimers().find((x) => x.ms === cold.RESTORE_MS);
    assert.ok(t, 'the restore timer');
    await s.f.fire((x) => x === t);
    await settle();
    assert.equal(windowSets(s).at(-1), own, 'the timer put it back');
    await toolReturn(s);
    await settle();
    assert.equal(windowSets(s).at(-1), '100000', 'lowered again at the round\'s last return');
    assert.equal(rsEv(s, 'restub-window').length, 1, 'one event per round');
    const { r } = await compactEv(s, Object.freeze({ trigger: 'auto', messages: history(30) }));
    assert.ok(Array.isArray(r.messages));
    assert.equal(restubs(s).length, 1);
  }
  // No check comes at all: at most 3 lowerings that reached the loop's request (session.start + 2 rounds); a response
  // that ends the turn, a loop below 72k, or a call with no round awaited lowers nothing.
  {
    const s = setup({ files, interactive: false });
    await start(s);
    await settle();
    const own = windowSets(s)[0];
    await step(s, { ctx: 134000, stop: 'end_turn' });
    await toolReturn(s);
    await step(s, { ctx: 50000, stop: 'tool_use' });
    await toolReturn(s);
    await settle();
    assert.equal(windowSets(s).filter((v) => v === '100000').length, 1);
    for (let i = 0; i < 4; i++) {
      now += 1000;
      await step(s, { ctx: 134000 + i, stop: 'tool_use' });
      await toolReturn(s);
      await settle();
    }
    await step(s, { ctx: 135000, stop: 'end_turn' });
    await settle();
    assert.equal(windowSets(s).filter((v) => v === '100000').length, 3);
    assert.equal(windowSets(s).at(-1), own);
  }
  // A window the user chose: never lowered; final fix 2: one note at the arming, none per round; the re-stub
  // answers the check that comes at that window.
  {
    const s = setup({ files, interactive: false, env: { ...ENV, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' } });
    await start(s);
    for (let i = 0; i < 3; i++) {
      await step(s, { ctx: 134000, stop: 'tool_use' });
      await toolReturn(s);
    }
    await settle();
    assert.deepEqual(windowSets(s), []);
    assert.deepEqual(rsEv(s, 'restub-at-resume').map((x) => [x.window, x.reason]), [[null, 'floor-not-own']]);
    assert.equal(modLines(s.st, s.f.written).filter((x) => /^restub-window/.test(x.action)).length, 0, 'no event per round');
    const { r, sent } = await compactEv(s, Object.freeze({ trigger: 'auto', messages: history(30) }));
    assert.equal(sent.length, 0);
    assert.ok(Array.isArray(r.messages));
    assert.equal(restubs(s).length, 1);
  }
});

test('0.4.0 item 8: an armed cold cut whose check comes right after a tool round is { skip } (never a summary) and the window comes back', async () => {
  const s = setup({ files: { '/data/config.json': STRONG } });
  await start(s);
  const own = windowSets(s)[0];
  await turn(s, { ctx: 130000 });
  now = T0 + 2 * H;
  await submit(s, 'continue');
  assert.deepEqual(windowSets(s), [own, '100000']);
  const round = history(30).slice(0, -1); // ends with the tool results of a batch
  const { r, sent } = await compactEv(s, Object.freeze({ trigger: 'auto', messages: round }));
  assert.equal(sent.length, 0);
  assert.equal(typeof r.skip, 'string');
  assert.equal(windowSets(s).at(-1), own);
  const ev = coldEvents(s).concat(modLines(s.st, s.f.written).filter((x) => x.component === 'compaction' && x.action === 'cold-skip'));
  assert.ok(ev.some((x) => x.reason === 'cold-after-tool-round'), JSON.stringify(ev.map((x) => [x.action, x.reason])));
});

// ---------------------------------------------------------------- hard rule

test('hard rule (static): the ping calls name the prompt alone (main) or the fork\'s four fields (subagent); the section sets only the plugin\'s window switch through setSwitch; every next() is next(e); no effort, model or thinking field anywhere in it', () => {
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  const sec = src.slice(src.indexOf('// ---------------------------------------------------------------- keep-alive (B9b'), src.indexOf('export const register'));
  assert.ok(sec.length > 10000);
  const code = sec.replace(/^\s*\/\/.*$/gm, '');
  const forks = [...code.matchAll(/\$\.model\.fork\(([^)]*)\)/g)].map((m) => m[1]);
  assert.deepEqual(forks, ['{ prompt: ka.PING_PROMPT_MAIN }'], 'one $.model.fork call, the prompt alone');
  const spawns = [...code.matchAll(/\$\.agent\.spawn\(([^)]*)\)/g)].map((m) => m[1]);
  assert.deepEqual(spawns, ["{ prompt: ka.PING_PROMPT_AGENT, subagentType: 'fork', parentAgentId: loop, description: ka.FORK_DESCRIPTION }"]);
  assert.equal((src.replace(/^\s*\/\/.*$/gm, '').match(/\$\.model\.fork\(/g) || []).length, 1, 'no other fork anywhere in the mod');
  for (const m of sec.matchAll(/\bnext\(([^)]*)\)/g)) assert.equal(m[1], 'e', `next(${m[1]})`);
  assert.doesNotMatch(code, /\$\.env\.set|\$\.session\.(append|send)|\$\.prompt\.submit|\bthinking\b|budget_tokens/, 'no environment set directly, nothing appended or sent, no thinking setting');
  // Every effort / model field in the section records what the engine reported or the loop's ledger holds (for the
  // ping's record and its price), never a value sent to a request.
  const fields = [...code.matchAll(/\b(effort|model)\s*:\s*([^,}\n;]+)/g)].map((m) => `${m[1]}=${m[2].trim()}`);
  for (const x of fields) assert.ok(['effort=f.effort', 'effort=null', 'model=null', 'model=idle.model'].includes(x), `field ${x}`);
  const sets = [...code.matchAll(/setSwitch\(\$, ([A-Z_]+),/g)].map((m) => m[1]);
  assert.ok(sets.length >= 2 && sets.every((x) => x === 'WINDOW_SWITCH'), 'only the window switch');
  const lib = fs.readFileSync(path.join(ROOT, 'lib', 'keepalive.mjs'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(lib, /\$\.|process\.|\bthinking\s*:/);
});

test('hard rule (dynamic): under every shipped preset x 5 main models x interactive, a keep-alive ping carries the prompt alone; main requests pass by identity', async () => {
  const { MODELS } = await import('./hard-rule-matrix.mjs');
  let pings = 0;
  for (const preset of PRESETS) {
    for (const model of MODELS) {
      now = T0;
      const st = mod.resetForTest(() => now);
      const { hooks } = capture();
      const files = {};
      if (preset.configJson !== undefined) files['/data/config.json'] = preset.configJson;
      if (preset.overlay !== undefined) files['/data/policy.json'] = preset.overlay;
      const f = fake({ env: { HOME: '/hm/u', ...preset.env }, files, model, manualTimers: true, rateLimits: LOW_RATE });
      const s = { st, hooks, f, interactive: true, model };
      await runStart(hooks, f.$, INTERACTIVE);
      await turn(s, { ctx: 120000, effort: 'max' });
      for (let i = 0; i < 5 && live(s).length; i++) await fireAt(s, now + 54 * M);
      for (const req of f.forks) assert.deepEqual(Object.keys(req), ['prompt'], `${preset.name} ${model}`);
      pings += f.forks.length;
    }
  }
  assert.ok(pings > 0, 'keep-alive acts in some cells (not vacuous)');
});

// ---------------------------------------------------------------- 0.5.0 WP3 review F1: the cold cut guard and the keep-alive ceiling through the mod

test('0.5.0 WP3 F1(a): STANDARD with a user rule `compaction.onCold: results` and NO plugin window: a prompt after the cache lapsed arms nothing (`cold-not-armed`, reason floor-not-own) and no window variable is set', async () => {
  const overlay = JSON.stringify({ version: 1, rules: [{ id: 'cold-main', when: {}, set: { 'compaction.onCold': 'results' } }] });
  const files = { '/data/policy.json': overlay, '/data/config.json': JSON.stringify({ version: 2, compaction: { onAuto: 'stub' } }) };
  const s = setup({ files });
  await start(s);
  assert.deepEqual(windowSets(s), [], 'STANDARD sets no window at the start');
  await turn(s, { ctx: 130000 });
  now = T0 + 2 * H;
  await submit(s, 'continue');
  assert.deepEqual(windowSets(s), [], 'no window value, not even the cold window 100000');
  assert.equal(mod.coldStateForTest().pending, null);
  const ev = modLines(s.st, s.f.written).filter((x) => x.action === 'cold-not-armed');
  assert.deepEqual(ev.map((x) => x.reason), ['floor-not-own']);
});

test('0.5.0 WP5 round 7 (your values win): DISABLE_COMPACT set after the plugin set its window is the user\'s choice: the cold cut arms nothing (floor-not-own) and lowers no window; `0` does not count', async () => {
  const run = async (value) => {
    const env = { ...ENV };
    const s = setup({ env, files: { '/data/config.json': STRONG_NG } });
    await start(s);
    const own = windowSets(s)[0];
    assert.equal(own, '333000');
    if (value !== undefined) env.DISABLE_COMPACT = value;
    await turn(s, { ctx: 130000 });
    now = T0 + 2 * H;
    await submit(s, 'continue');
    return { s, own };
  };
  const off = await run('1');
  assert.deepEqual(windowSets(off.s), [off.own], 'no lowered window');
  assert.deepEqual(modLines(off.s.st, off.s.f.written).filter((x) => x.action === 'cold-not-armed').map((x) => x.reason), ['floor-not-own']);
  const zero = await run('0');
  assert.deepEqual(windowSets(zero.s), [zero.own, '100000'], 'DISABLE_COMPACT=0 is not "off": the cut arms as before');
});

test('0.5.0 WP3 F1(b): keep-alive stops with `near-limit` and sends no ping when the loop\'s context plus the 124k headroom passes its model window: a main loop on a 200K model and a resumed subagent whose record says 200K, each idle at 150k', async () => {
  // main: the window is the start observation's (fake ctxWindow)
  const m = setup({ ctxWindow: 200000 });
  await start(m);
  await turn(m, { ctx: 150000 });
  await fireAt(m, T0 + 54 * M);
  assert.equal(m.f.forks.length, 0, 'no ping');
  assert.ok(kaEvents(m).some((x) => x.action === 'stop' && x.reason === 'near-limit'), JSON.stringify(kaEvents(m).map((x) => [x.action, x.reason])));
  // control: the same idle context on a 1M model pings
  const c = setup({ ctxWindow: 1000000 });
  await start(c);
  await turn(c, { ctx: 150000 });
  await fireAt(c, T0 + 54 * M);
  assert.equal(c.f.forks.length, 1, 'a 1M model at 150k pings');
  // resumed subagent: the window is the ledger record's (the engine's agent list)
  const rule = JSON.stringify({ version: 1, rules: [{ id: 'sub-ka', when: { kind: ['subagent-resumed'] }, set: { 'keepalive.enabled': true, 'keepalive.minContext': 20000 } }] });
  for (const [win, pings] of [[200000, 0], [1000000, 1]]) {
    const s = setup({ files: { '/data/policy.json': rule }, agents: [{ id: 'a1', name: null, kind: 'subagent', status: 'idle', contextWindowSize: win }] });
    await start(s);
    await turn(s, { ctx: 60000 });
    await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_a', subagentType: 'general-purpose', prompt: 'p', description: 'd', parentModel: 'claude-haiku-5-5', background: false, fork: false, resume: { agentId: 'a1' } }), { agentId: 'a1', model: 'claude-haiku-5-5' });
    await turnStart(s, 'a1');
    await step(s, { agentId: 'a1', ctx: 150000 });
    await turnComplete(s, 'a1');
    const timers = s.f.liveTimers();
    const sub = timers.find((t) => t !== timers[0]) || timers[1];
    assert.ok(sub, `window ${win}: the subagent has its own timer`);
    now = T0 + 54 * M;
    sub.fired = true;
    await sub.fn();
    await settle();
    assert.equal(s.f.spawns.length, pings, `window ${win}: pings`);
    if (!pings) assert.ok(kaEvents(s).some((x) => x.action === 'stop' && x.reason === 'near-limit' && x.agent === 'a1'), JSON.stringify(kaEvents(s).map((x) => [x.action, x.reason, x.agent])));
  }
});

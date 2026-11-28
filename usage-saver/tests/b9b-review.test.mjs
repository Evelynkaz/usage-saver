// B9b / B9c review fixes F1–F11 (review of .snapshots/b9b) and the lead's rulings (per-class net guard with the
// agent zero-bridge pause, the data folder's daily ping cap, the rate-limit figures' age bands), one test or more
// each, through the real mod with a fake engine where the fix is in the mod.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as ka from '../lib/keepalive.mjs';
import * as cold from '../lib/coldcut.mjs';
import * as h from '../lib/handlers.mjs';
import * as core from '../lib/core.mjs';
import { decideSwitches, KA_FORKS_FILE, coldMarkerPath, parseColdMarker } from '../lib/lifecycle.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, hookInput } from './helpers.mjs';
import { fake, capture, runStart, runSpawn, runTool, modLines, apiFor, ENGINE_ORIGIN, withOrigin } from './mod-fake.mjs';

const T0 = Date.parse('2026-11-24T10:00:00Z');
const DAY = '2026-11-24';
const H = 3600000;
const M = 60000;
const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const INTERACTIVE = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const LOW_RATE = [{ kind: 'five_hour', percentUsed: 12 }];
const STRONG = JSON.stringify({ version: 2, profile: 'strong', keepalive: { maxPingsPerSession: 0 } });
// the cold-cut tests whose subject is not the step guard: STRONG with the guard off (their window is the profile's own)
const STRONG_NG = JSON.stringify({ version: 2, profile: 'strong', keepalive: { maxPingsPerSession: 0 }, window: { stepGuard: 'off' } });
const usage = (ctx, ttl = '1h') => ({ input_tokens: 10, cache_read_input_tokens: ctx - 1010, cache_creation_input_tokens: 1000, [ttl === '1h' ? 'ephemeral_1h_input_tokens' : 'ephemeral_5m_input_tokens']: 1000, output_tokens: 5 });
const settle = () => new Promise((r) => setTimeout(r, 25));

let now = T0;
function setup({ env = ENV, files = {}, model = 'claude-haiku-5-5', ...rest } = {}) {
  now = T0;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const f = fake({ env, files, model, manualTimers: true, rateLimits: LOW_RATE, ...rest });
  return { st, hooks, f, model };
}
const start = (s) => runStart(s.hooks, s.f.$, INTERACTIVE);
async function step(s, { agentId, ctx = 60000, ttl = '1h', effort = 'medium', cr, during } = {}) {
  const e = Object.freeze({ turnId: `t${now}`, index: 0, model: s.model, effort, messageCount: 3, ...(agentId ? { agentId } : {}) });
  const u = cr === undefined ? usage(ctx, ttl) : { input_tokens: 10, cache_read_input_tokens: cr, cache_creation_input_tokens: ctx - cr - 10, [ttl === '1h' ? 'ephemeral_1h_input_tokens' : 'ephemeral_5m_input_tokens']: ctx - cr - 10, output_tokens: 5 };
  const result = { stopReason: 'end_turn', usage: u, toolUses: [] };
  const g = s.hooks['turn.step'](s.f.$, e, async function* (x) {
    assert.equal(x, e);
    if (typeof during === 'function') during();
    return result;
  });
  let r;
  do r = await g.next();
  while (!r.done);
  return result;
}
async function turnStart(s, agentId) {
  const e = Object.freeze({ turnId: `t${now}`, ...(agentId ? { agentId } : {}) });
  await s.hooks['turn.start'](s.f.$, e, async () => ({ turnId: e.turnId }));
}
async function turnComplete(s, agentId) {
  const e = Object.freeze({ turnId: `t${now}`, reason: 'answer', answer: 'OK', durationMs: 900, isAborted: false, ...(agentId ? { agentId } : {}) });
  await s.hooks['turn.complete'](s.f.$, e, async () => ({ text: 'OK' }));
  await settle();
}
async function turn(s, opts = {}) {
  await turnStart(s, opts.agentId);
  await step(s, opts);
  await turnComplete(s, opts.agentId);
}
async function submit(s, text = 'continue') {
  const e = Object.freeze({ text });
  await s.hooks['prompt.submit'](s.f.$, e, async (x) => ({ text: x.text }));
  await settle();
}
async function fireAt(s, ms) {
  now = ms;
  const t = await s.f.fire((x) => x.ms > 30000);
  await settle();
  return t;
}
const live = (s) => s.f.liveTimers().filter((t) => t.ms > 30000);
const kaEvents = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'keepalive');
const windowSets = (s) => s.f.sets.filter(([n]) => n === 'CLAUDE_CODE_AUTO_COMPACT_WINDOW').map(([, v]) => v);
const claims = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`/data/keepalive/day-${DAY}/${T0 - 1000 - i}-999-other-${i}.claim`, '{}']));
const dayFiles = (s) => Object.keys(s.f.written).filter((k) => k.startsWith(`/data/keepalive/day-${DAY}/`) && k.endsWith('.claim'));

// The opt-in subagent keep-alive of keepalive.test.mjs: a one-shot subagent `a1` with its own idle timer, the fork
// `fk1` started through the real agent.spawn hook; `during(s)` runs while the fork runs (before its report).
const SUB_OVERLAY = JSON.stringify({ version: 1, rules: [{ id: 'sub-ka', when: { kind: ['subagent-oneshot', 'subagent-resumed', 'subagent-background'] }, set: { 'keepalive.enabled': true, 'keepalive.minContext': 20000 } }] });
async function subagentPing({ files = { '/data/policy.json': SUB_OVERLAY }, during = null, startCtx = null } = {}) {
  let s;
  const seen = { startNext: 0, startOut: null };
  const spawnImpl = async (args) => {
    // The engine's SubagentStart for the fork comes while the spawn runs (before its id is known to the mod).
    if (startCtx) {
      const ev = Object.freeze(hookInput({ hook_event_name: 'SubagentStart', agent_id: 'fk1', agent_type: 'fork' }));
      seen.startOut = await s.hooks['classic.SubagentStart'](s.f.$, ev, async (x) => (seen.startNext++, assert.equal(x, ev), startCtx));
    }
    const r = await s.hooks['agent.spawn'](s.f.$, Object.freeze({ ...args, tool_use_id: '', fork: true, background: true, parentModel: 'claude-haiku-5-5' }), async () => ({ agentId: 'fk1', model: 'claude-haiku-5-5' }));
    setTimeout(async () => {
      await turnStart(s, 'fk1');
      now += 1000;
      await step(s, { agentId: 'fk1', ctx: 30000, cr: 29900 });
      if (during) await during(s);
      await s.hooks['agent.report'](s.f.$, Object.freeze({ agentId: 'fk1', parentAgentId: 'a1', subagentType: 'fork', status: 'completed', text: 'OK' }), async () => ({ text: 'OK' }));
      await turnComplete(s, 'fk1');
    }, 5);
    return r;
  };
  s = setup({ files, spawnImpl });
  await start(s);
  await turn(s, { ctx: 60000 });
  await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_a', subagentType: 'general-purpose', prompt: 'p', description: 'd', parentModel: 'claude-haiku-5-5', background: false, fork: false }), { agentId: 'a1', model: 'claude-haiku-5-5' });
  await turn(s, { agentId: 'a1', ctx: 30000 });
  const subTimer = s.f.liveTimers().find((t) => t.ms > 30000 && t !== live(s)[0]) || live(s)[1];
  assert.ok(subTimer, 'the subagent has its own timer');
  now = T0 + 54 * M;
  subTimer.fired = true;
  await subTimer.fn();
  await settle();
  return { s, seen };
}

// ---------------------------------------------------------------- F1 (blocker)

test('F1: every tool call of a keep-alive agent fork is refused before anything runs (next never called); a call-time tool.offer is not offered, the list passes by identity; other agents are untouched', async () => {
  const calls = [];
  const { s } = await subagentPing({
    during: async (x) => {
      for (const [tool, extra] of [['Bash', { command: 'rm -rf build' }], ['Edit', { file_path: '/w/a.py', old_string: 'a', new_string: 'b' }], ['Agent', { prompt: 'go', subagent_type: 'general-purpose' }], ['Read', { file_path: '/w/a.py' }]]) {
        const r = await runTool(x.hooks, x.f.$, Object.freeze({ tool, tool_use_id: `toolu_${tool}`, agentId: 'fk1', ...extra }), (y) => (calls.push(y), { result: 'ran' }));
        assert.deepEqual(r.returned, { deny: mod.KA_FORK_DENY }, tool);
        assert.equal(r.sent.length, 0, `${tool}: next never called`);
      }
      // A call not raised by the model (another plugin's $.tool.call in the fork's loop) is refused too.
      const r2 = await runTool(x.hooks, x.f.$, Object.freeze({ tool: 'Bash', tool_use_id: 'toolu_p', agentId: 'fk1', command: 'ls' }), (y) => (calls.push(y), { result: 'ran' }), { plugin: 'other', tier: 'user' });
      assert.deepEqual(r2.returned, { deny: mod.KA_FORK_DENY });
      const offerCall = await x.hooks['tool.offer'](x.f.$, Object.freeze({ tool: 'Bash', for: 'call', agentId: 'fk1', provider: ENGINE_ORIGIN }), async () => (calls.push('offer-call'), { isOffered: true }));
      assert.deepEqual(offerCall, { isOffered: false });
      const listE = Object.freeze({ tool: 'Bash', for: 'list', agentId: 'fk1', provider: ENGINE_ORIGIN });
      const listAns = { isOffered: true };
      const offerList = await x.hooks['tool.offer'](x.f.$, listE, async (y) => (assert.equal(y, listE), listAns));
      assert.equal(offerList, listAns, 'the fork keeps its parent\'s list (its cache read depends on it)');
    },
  });
  assert.deepEqual(calls, [], 'nothing reached the engine');
  assert.ok(kaEvents(s).some((x) => x.action === 'ping' && x.agent === 'a1' && x.renewed === true), 'the ping itself still renewed the cache');
  // A normal agent's call goes on.
  const r = await runTool(s.hooks, s.f.$, Object.freeze({ tool: 'Bash', tool_use_id: 'toolu_n', agentId: 'a1', command: 'ls' }), () => ({ result: 'ok' }));
  assert.equal(r.sent.length, 1);
  assert.deepEqual(r.returned, { result: 'ok' });
  const mainR = await runTool(s.hooks, s.f.$, Object.freeze({ tool: 'Bash', tool_use_id: 'toolu_m', command: 'ls' }), () => ({ result: 'ok' }));
  assert.equal(mainR.sent.length, 1);
  assert.match(mod.KA_FORK_DENY, /no tools here; reply OK/);
});

// ---------------------------------------------------------------- F2 (+ project decision: agent zero-bridge pause)

const classTotals = (cls, x) => {
  const t = ka.emptyTotals();
  Object.assign(t, x);
  Object.assign(t.byClass[cls], x);
  return t;
};
const summary = (cls, x, i, at = T0 - H) => JSON.stringify(ka.toState({ session: `${cls}${i}`, totals: classTotals(cls, x), idles: [], now: at }));

test('F2 (unit): the net guard judges main and agent pings apart; agent pings also pause after 4 settled agent periods none of which bridged', () => {
  const lossyMain = Array.from({ length: 8 }, (_, i) => summary('main', { pings: 2, pingUsd: 0.2, periods: 1, ended: 1 }, i));
  const g1 = ka.netGuard(lossyMain, T0);
  assert.equal(g1.main.paused, true);
  assert.equal(g1.agent.paused, false, 'main losses never pause agent pings');
  const lossyAgent = Array.from({ length: 8 }, (_, i) => summary('agent', { pings: 2, pingUsd: 0.2, periods: 1, ended: 1 }, i));
  const g2 = ka.netGuard(lossyAgent, T0);
  assert.equal(g2.agent.paused, true);
  assert.equal(g2.main.paused, false, 'agent losses never pause main pings');
  // Project decision: 4 settled agent periods with zero bridged pause agent pings, whatever their cost.
  const cheap = (n, extra = {}) => Array.from({ length: n }, (_, i) => summary('agent', { pings: 1, pingUsd: 0.0001, periods: 1, early: 1, ...extra }, i));
  assert.equal(ka.netGuard(cheap(3), T0).agent.paused, false, '3 periods: too few');
  const four = ka.netGuard(cheap(4), T0);
  assert.equal(four.agent.paused, true);
  assert.equal(four.agent.why, 'never-bridged');
  assert.equal(four.main.paused, false);
  assert.equal(ka.netGuard([...cheap(4), summary('agent', { pings: 1, pingUsd: 0.01, periods: 1, bridged: 1, avoidUsd: 1 }, 9)], T0).agent.paused, false, 'one bridged period lifts it');
  assert.equal(ka.AGENT_ZERO_BRIDGE_PERIODS, 4);
  // A summary without classes (written before this fix) counts as main.
  const { byClass, ...flat } = classTotals('main', { pings: 2, pingUsd: 0.2, periods: 1, ended: 1 });
  const legacy = Array.from({ length: 8 }, (_, i) => JSON.stringify({ v: 1, session: `l${i}`, updatedAt: T0, totals: flat, idles: [] }));
  assert.deepEqual([ka.netGuard(legacy, T0).main.paused, ka.netGuard(legacy, T0).agent.paused], [true, false]);
  // Session totals add by class.
  const t = ka.emptyTotals();
  ka.addPing(t, {}, 'agent');
  ka.addPing(t, { usd: 0.5, costOnly: true }, 'agent');
  // 0.5.0 WP5 round 5: a settled period carries both dollar figures (as settleIdle gives them); one without is `unpriced`.
  ka.addSettle(t, { outcome: 'bridged', pingUsd: 0.5, avoidUsd: 2 }, 'agent');
  assert.deepEqual([t.pings, t.pingUsd, t.byClass.agent.pings, t.byClass.agent.bridged, t.byClass.main.pings], [1, 0.5, 1, 1, 0]);
  assert.deepEqual(ka.parseState(JSON.stringify(ka.toState({ session: 's', totals: t, idles: [], now: T0 }))).totals, t, 'round trip');
});

test('F2 (mod): agent losses in the data folder pause the subagent pings only; the main loop still pings', async () => {
  const files = { '/data/policy.json': SUB_OVERLAY };
  const dirs = { '/data/keepalive': [] };
  for (let i = 0; i < 4; i++) {
    files[`/data/keepalive/ag${i}.json`] = summary('agent', { pings: 1, pingUsd: 0.001, periods: 1, ended: 1 }, i);
    dirs['/data/keepalive'].push({ name: `ag${i}.json`, kind: 'file', size: 100, mtimeMs: T0 - H });
  }
  const s = setup({ files, dirs });
  await start(s);
  await turn(s, { ctx: 60000 });
  assert.equal(live(s).length, 1, 'the main loop is armed');
  await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_a', subagentType: 'general-purpose', prompt: 'p', description: 'd', parentModel: 'claude-haiku-5-5', background: false, fork: false }), { agentId: 'a1', model: 'claude-haiku-5-5' });
  await turn(s, { agentId: 'a1', ctx: 30000 });
  assert.equal(live(s).length, 1, 'no timer for the subagent');
  assert.ok(kaEvents(s).some((x) => x.action === 'stop' && x.reason === 'net-negative' && x.agent === 'a1'));
  await fireAt(s, T0 + 54 * M);
  assert.equal(s.f.forks.length, 1, 'the main ping went');
});

// ---------------------------------------------------------------- F3

test('F3: the data folder summary is written after every ping (its cost counts before the idle period settles); at session end it is written with the settled period before the end goes on', async () => {
  const s = setup();
  await start(s);
  await turn(s, { ctx: 60000 });
  await fireAt(s, T0 + 54 * M);
  assert.equal(s.f.forks.length, 1);
  const sum = ka.parseState(s.f.written['/data/keepalive/sess-1.json']);
  // (The summary's write takes a turn of the event loop from here on: the end must wait for it.)
  const write0 = s.f.$.fs.write;
  s.f.$.fs.write = async (p, t) => {
    if (String(p).endsWith('/keepalive/sess-1.json')) await new Promise((r) => setImmediate(r));
    return write0(p, t);
  };
  assert.ok(sum, 'a summary after the first ping');
  assert.deepEqual([sum.totals.pings, sum.totals.periods, sum.totals.byClass.main.pings], [1, 0, 1]);
  assert.ok(sum.totals.pingUsd > 0, 'its cost is in it');
  let atEnd = null;
  await s.hooks['session.end'](s.f.$, Object.freeze({ reason: 'prompt_input_exit', sessionId: 'sess-1' }), async () => {
    atEnd = ka.parseState(s.f.written['/data/keepalive/sess-1.json']);
    return {};
  });
  assert.ok(atEnd, 'written before next');
  assert.deepEqual([atEnd.totals.periods, atEnd.totals.ended, atEnd.totals.byClass.main.ended], [1, 1, 1]);
});

// ---------------------------------------------------------------- project decision: the daily cap

test('daily cap (keepalive.maxPingsPerDay, default 24, every session and process): one claim file per ping; at the cap no ping; an unreadable count no ping; two processes racing for the last slot never exceed it', async () => {
  assert.equal(DEFAULTS.keepalive.maxPingsPerDay, 24);
  assert.equal(ka.kaConfig({}).maxPingsPerDay, 24);
  // 23 claims today (other sessions): this one pings and claims the 24th.
  const a = setup({ files: claims(23) });
  await start(a);
  await turn(a, { ctx: 60000 });
  await fireAt(a, T0 + 54 * M);
  assert.equal(a.f.forks.length, 1);
  assert.equal(dayFiles(a).length, 1, 'its claim is a new file');
  assert.ok(ka.isClaim(path.basename(dayFiles(a)[0])));
  // 24 already: no ping, stop `budget-day`.
  const b = setup({ files: claims(24) });
  await start(b);
  await turn(b, { ctx: 60000 });
  await fireAt(b, T0 + 54 * M);
  assert.equal(b.f.forks.length, 0);
  assert.ok(kaEvents(b).some((x) => x.action === 'stop' && x.reason === 'budget-day'));
  // The count cannot be read: no ping.
  const c = setup();
  const list = c.f.$.fs.list;
  c.f.$.fs.list = async (p) => (String(p).includes('/keepalive/day-') ? Promise.reject(new Error('EIO')) : list(p));
  c.f.$.fs.exists = async () => true;
  await start(c);
  await turn(c, { ctx: 60000 });
  await fireAt(c, T0 + 54 * M);
  assert.equal(c.f.forks.length, 0);
  assert.ok(kaEvents(c).some((x) => x.reason === 'day-count-unknown'));
  // A race: another process claims the last slot between this one's claim and its count: neither exceeds the cap.
  const d = setup({ files: claims(23) });
  const dl = d.f.$.fs.list;
  let lists = 0;
  d.f.$.fs.list = async (p) => {
    const r = await dl(p);
    if (String(p).endsWith(`/day-${DAY}`) && ++lists >= 3) return [...r, { name: `${T0}-777-rival-1.claim`, kind: 'file' }];
    return r;
  };
  await start(d);
  await turn(d, { ctx: 60000 });
  await fireAt(d, T0 + 54 * M);
  assert.equal(d.f.forks.length, 0, 'the recount saw 25: no ping');
  assert.ok(kaEvents(d).some((x) => x.reason === 'budget-day' && x.day === 25));
  // maxPingsPerDay 0: never; validation keeps the default for a bad value.
  const z = setup({ files: { '/data/config.json': JSON.stringify({ version: 2, keepalive: { maxPingsPerDay: 0 } }) } });
  await start(z);
  await turn(z, { ctx: 60000 });
  await fireAt(z, T0 + 54 * M);
  assert.equal(z.f.forks.length, 0);
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 2, keepalive: { maxPingsPerDay: -3 } }), envConfigText: null, env: {} });
  assert.equal(r.config.keepalive.maxPingsPerDay, 24);
  assert.ok(r.errors.some((x) => /maxPingsPerDay/.test(x)));
  // Unit: names, the gate.
  assert.equal(ka.dayKey(Date.parse('2026-11-24T23:59:59Z')), '2026-11-24');
  assert.equal(ka.isClaim('../x.claim'), false);
});

// ---------------------------------------------------------------- F4

test('F4: exempt prefixes match through quotes, brackets, list numbers, bullets, zero-width and no-break blanks, bold and quote markers, `-` / `_` / blank spellings and any case; a normal message is not exempt', () => {
  const P = DEFAULTS.resume.refuseExemptPrefixes;
  for (const t of ['"SAFETY-STOP: x"', '“SAFETY-STOP”', '[SAFETY-STOP] x', '1. SAFETY-STOP', '• SHUTDOWN', 'SAFETY STOP: x', 'OPERATOR-NOTE: x', '​SHUTDOWN', '**SAFETY-STOP**', '> SHUTDOWN', 'safety-stop: stop now', 'shutdown please', '2) BRIEF CHANGE: y', ' «OPERATOR_NOTE»', '(SAFETY-STOP) x', '~~SHUTDOWN~~', '`SAFETY-STOP`', '# OPERATOR NOTE']) assert.equal(mod.exemptPrefix(t, P), true, JSON.stringify(t));
  for (const t of ['Open round 4.', 'Please stop the safety checks', 'Status: SAFETY-STOP lifted', '12 SHUTDOWN', '', 'OPERATOR']) assert.equal(mod.exemptPrefix(t, P), false, JSON.stringify(t));
  assert.equal(mod.exemptPrefix('SAFETY-STOP', []), false, 'an empty list exempts none');
  assert.equal(mod.exemptPrefix('my-custom stop: x', ['MY CUSTOM-STOP']), true, 'the configured side is normalised too');
});

// ---------------------------------------------------------------- F5

// (The policy's `stub-scope` constraint holds compaction.onAuto at native for a resumed subagent's cell, so the native
// answer comes with reason policy-native before B7's own resumable-subagent check; either is the resumed cell's.)
test('F5: a one-shot subagent resumed later is a resumed one: under a stub overlay for one-shot agents its compaction is native, decided for the subagent-resumed cell', async () => {
  const overlay = JSON.stringify({ version: 1, rules: [{ id: 'stub-sub', when: { kind: ['subagent-oneshot'] }, set: { 'compaction.onAuto': 'stub', 'compaction.keepRecentRequests': 1 } }] });
  const s = setup({ files: { '/data/policy.json': overlay }, agents: [{ id: 'b1', type: 'general-purpose', status: 'idle', contextWindowSize: 200000 }] });
  await start(s);
  await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_b', subagentType: 'general-purpose', prompt: 'build it', description: 'd', parentModel: 'claude-haiku-5-5', background: false, fork: false }), { agentId: 'b1', model: 'claude-haiku-5-5' });
  assert.equal(s.st.agents.get('b1').kind, 'subagent-oneshot');
  await turn(s, { agentId: 'b1', ctx: 90000 });
  await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_c', subagentType: 'general-purpose', prompt: 'more', description: 'd', parentModel: 'claude-haiku-5-5', background: false, fork: false, resume: { agentId: 'b1' } }), { agentId: 'b1', model: 'claude-haiku-5-5' });
  assert.equal(s.st.agents.get('b1').kind, 'subagent-resumed');
  assert.equal(s.st.agents.get('b1').group, 'subagent');
  // At once, in noteSpawned, not only in the spawn's after-phase (recordSpawn, which a slow disk can hold past its
  // deadline while the resumed agent already runs).
  const st2 = { agents: new Map(), diet: { spawnFacts: new Map() } };
  const sp = Object.freeze({ tool_use_id: 'toolu_x', subagentType: 'general-purpose', prompt: 'p', description: 'd', background: false, fork: false });
  mod.noteSpawned(st2, sp, { agentId: 'z1', model: 'claude-haiku-5-5' });
  assert.equal(st2.agents.get('z1').kind, 'subagent-oneshot');
  mod.noteSpawned(st2, Object.freeze({ ...sp, resume: { agentId: 'z1' } }), { agentId: 'z1', model: 'claude-haiku-5-5' });
  assert.deepEqual([st2.agents.get('z1').kind, st2.agents.get('z1').group], ['subagent-resumed', 'subagent']);
  const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
  for (let i = 0; i < 8; i++) {
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_r${i}`, tool: 'Read', input: { file_path: `/w/f${i}.py` } }], handle: `a${i}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_r${i}`, isError: false, text: `line ${i}\n${'x'.repeat(30000)}` }], handle: `u${i}` });
  }
  msgs.push({ role: 'assistant', text: 'done', toolUses: [], handle: 'z' });
  const e = Object.freeze({ trigger: 'auto', agentId: 'b1', messages: msgs });
  apiFor(s.f.$, e);
  const sent = [];
  const r = await s.hooks['session.compact'](s.f.$, e, async (x) => (sent.push(x), { messages: x.messages, summary: 'NATIVE' }));
  assert.equal(sent.length, 1, 'native: the engine\'s summary');
  assert.equal(r.summary, 'NATIVE');
  const ev = modLines(s.st, s.f.written).filter((x) => x.component === 'compaction');
  const nat = ev.find((x) => x.action === 'native');
  assert.ok(nat && ['policy-native', 'resumable-subagent'].includes(nat.reason) && nat.kind === 'subagent-resumed', JSON.stringify(ev.map((x) => [x.action, x.reason, x.kind])));
  // A teammate brought back stays a teammate.
  await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_t', subagentType: 'teammate', name: 'm1', prompt: 'x', description: 'd', parentModel: 'claude-haiku-5-5', background: true, fork: false, isTeammate: true }), { agentId: 't1', model: 'claude-haiku-5-5' });
  await runSpawn(s.hooks, s.f.$, Object.freeze({ tool_use_id: 'toolu_t2', subagentType: 'teammate', name: 'm1', prompt: '', description: 'd', parentModel: 'claude-haiku-5-5', background: true, fork: false, isTeammate: true, resume: { agentId: 't1' } }), { agentId: 't1', model: 'claude-haiku-5-5' });
  assert.equal(s.st.agents.get('t1').kind, 'teammate');
});

// ---------------------------------------------------------------- F6

test('F6: the cold test runs from the latest of the last request\'s start, its end and a later touch of the cache (an answered ping)', async () => {
  const rec = { id: 'main', model: 'claude-haiku-5-5', ctx: 150000, lastAt: T0, lastEndAt: T0 + 50 * M, ttl: '1h', status: 'idle' };
  assert.equal(cold.coldState(rec, T0 + 62 * M, null).cold, false, 'a long last request kept the entry alive past its start');
  assert.equal(cold.coldState({ ...rec, lastEndAt: T0 + M }, T0 + 63 * M, null).cold, true);
  assert.equal(cold.coldState({ ...rec, lastEndAt: T0 + M }, T0 + 63 * M, T0 + 30 * M).cold, false, 'a later touch');
  // Through the mod (STRONG): a request that ended 50 min after it started is not cold 62 min after its start.
  const s = setup({ files: { '/data/config.json': STRONG } });
  await start(s);
  const before = windowSets(s).length;
  await turnStart(s);
  await step(s, { ctx: 130000, during: () => (now += 50 * M) });
  await turnComplete(s);
  now = T0 + 62 * M;
  await submit(s);
  assert.equal(windowSets(s).length, before, 'not armed: the cache may still be warm');
  assert.equal(mod.coldStateForTest().pending, null);
  now = T0 + 50 * M + 62 * M;
  await submit(s);
  assert.equal(windowSets(s).at(-1), '100000', 'armed once past TTL + slack from the end');
});

// ---------------------------------------------------------------- F7

test('F7: a pending cut older than PENDING_MS is restored at any loop\'s request; a stale cut or a failed restore makes the compaction hook restore and skip an auto check the lowered window raised (a big loop goes on as usual)', async () => {
  const a = setup({ files: { '/data/config.json': STRONG_NG } });
  await start(a);
  const own = windowSets(a)[0];
  await turn(a, { ctx: 130000 });
  now = T0 + 2 * H;
  await submit(a);
  assert.equal(windowSets(a).at(-1), '100000');
  now += cold.PENDING_MS + 1000;
  await turnStart(a, 'x1');
  await step(a, { agentId: 'x1', ctx: 20000 });
  assert.equal(windowSets(a).at(-1), own, 'another loop\'s request restored the stale cut');
  assert.ok(modLines(a.st, a.f.written).some((x) => x.action === 'cold-restored' && x.why === 'stale'));
  // A stale cut asked by the compaction hook: restored, a small loop's auto check skipped.
  const b = setup({ files: { '/data/config.json': STRONG_NG } });
  await start(b);
  await turn(b, { ctx: 130000 });
  now = T0 + 2 * H;
  await submit(b);
  now += cold.PENDING_MS + 1000;
  const small = Object.freeze({ trigger: 'auto', messages: [{ role: 'user', text: 'x', toolUses: [] }, { role: 'assistant', text: 'y', toolUses: [] }] });
  const sent = [];
  const r = await b.hooks['session.compact'](b.f.$, small, async (x) => (sent.push(x), { summary: 'NATIVE' }));
  assert.equal(sent.length, 0);
  assert.match(r.skip, /lowered for a moment/);
  assert.equal(windowSets(b).at(-1), windowSets(b)[0]);
  assert.ok(modLines(b.st, b.f.written).some((x) => x.action === 'cold-skip' && x.reason === 'stale-window'));
  // A failed restore kept for a retry: the next auto check restores; a loop past the plugin's own firing point is
  // compacted as usual (never held below its real limit).
  const c = setup({ files: { '/data/config.json': STRONG_NG } });
  await start(c);
  await turn(c, { ctx: 130000 });
  now = T0 + 2 * H;
  await submit(c);
  const real = c.f.$.env.set;
  let fails = 1;
  c.f.$.env.set = (n, v) => (fails-- > 0 ? Promise.reject(new Error('busy')) : real(n, v));
  const timer = c.f.liveTimers().find((x) => x.ms === cold.RESTORE_MS);
  timer.fired = true;
  await timer.fn();
  assert.ok(mod.coldStateForTest().unrestored, 'the restore failed');
  const huge = Object.freeze({ trigger: 'auto', messages: [{ role: 'user', text: 'x'.repeat(900000), toolUses: [] }, { role: 'assistant', text: 'y', toolUses: [] }] });
  const sent2 = [];
  await c.hooks['session.compact'](c.f.$, huge, async (x) => (sent2.push(x), { summary: 'NATIVE' }));
  assert.equal(mod.coldStateForTest().unrestored, null, 'restored by the hook');
  assert.equal(windowSets(c).at(-1), windowSets(c)[0]);
  assert.equal(sent2.length, 1, 'a loop the plugin\'s own window would compact too: as usual');
});

test('F7: a hot reload while the window is lowered: the new load\'s session start puts the plugin\'s window back (never leaves 100k); without the plugin\'s marker 100k is a user value', async () => {
  const s = setup({ files: { '/data/config.json': STRONG } });
  await start(s);
  const own = windowSets(s)[0];
  await turn(s, { ctx: 130000 });
  now = T0 + 2 * H;
  await submit(s);
  assert.equal(s.f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '100000');
  const marker = parseColdMarker(s.f.written[coldMarkerPath('/data', '4242')]);
  assert.deepEqual([marker.armed, marker.window, marker.pid], [true, '100000', '4242'], 'written before the window was lowered');
  // The reload: fresh module state (its timer gone with the old copy), the same process environment and data folder.
  const reload = async (written) => {
    now += 5000;
    mod.resetForTest(() => now);
    const { hooks } = capture();
    const f2 = fake({ env: { ...ENV, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '100000' }, files: written, manualTimers: true, rateLimits: LOW_RATE });
    await runStart(hooks, f2.$, INTERACTIVE);
    await settle();
    return f2;
  };
  const f2 = await reload({ ...s.f.written });
  assert.equal(f2.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, own, 'the plugin\'s window is back');
  assert.equal(parseColdMarker(f2.written[coldMarkerPath('/data', '4242')]).armed, false);
  // No marker (the plugin never lowered it in this process): 100000 is someone else's, left alone.
  const noMarker = { ...s.f.written };
  delete noMarker[coldMarkerPath('/data', '4242')];
  const f3 = await reload(noMarker);
  assert.equal(f3.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '100000');
  // Unit: decideSwitches.
  const prior = { session: 's1', switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: { action: 'set', value: '333000', result: 'set' } } };
  const desired = [{ name: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', value: '333000' }];
  const dec = (lowered) => decideSwitches({ desired, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '100000' }, settings: {}, prior, sessionId: 's1', lowered }).find((x) => x.name === 'CLAUDE_CODE_AUTO_COMPACT_WINDOW');
  assert.deepEqual([dec({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '100000' }).action, dec({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '100000' }).value], ['re-set', '333000']);
  assert.equal(dec({}).action, 'respect');
});

// ---------------------------------------------------------------- F8 (project decision: three bands)

test('F8: rate-limit figures under usageFreshMinutes old allow a ping up to stopAt; 15-65 min old only at or below stopAt - usageStaleMarginPct; older, unread or none: usage-unknown', async () => {
  const conf = ka.kaConfig({});
  assert.deepEqual([conf.usageFreshMinutes, conf.usageStaleMarginPct, ka.USAGE_MAX_AGE_MS], [15, 20, 65 * M]);
  const band = (pct, ageMin, c = conf) => ka.usageBand({ rate: [{ kind: 'five_hour', percentUsed: pct }, { kind: 'seven_day', percentUsed: 5 }], ageMs: ageMin === null ? null : ageMin * M, conf: c });
  assert.equal(band(89.9, 14).ok, true, 'fresh: up to 90%');
  assert.equal(band(90, 14).reason, 'usage-high');
  assert.equal(band(70, 16).ok, true, 'aged: at most 70%');
  assert.equal(band(70.1, 16).reason, 'usage-high');
  assert.equal(band(70, 65).ok, true);
  assert.equal(band(10, 65.1).reason, 'usage-unknown', 'older than 65 min');
  assert.equal(band(10, null).reason, 'usage-unknown', 'no response known');
  assert.equal(ka.usageBand({ rate: [], ageMs: 0, conf }).reason, 'usage-unknown', 'no figures');
  assert.equal(ka.usageBand({ rate: null, ageMs: 0, conf }).reason, 'usage-unknown', 'unreadable');
  assert.equal(band(75, 30, { ...conf, usageFreshMinutes: 45 }).ok, true, 'usageFreshMinutes widens the fresh band');
  assert.equal(band(85, 30, { ...conf, usageStaleMarginPct: 5 }).ok, true, 'usageStaleMarginPct narrows the margin');
  // Through the mod, 1h cache: the ping is due 54 min after the last response, so the figures are in the aged band.
  const run = async (pct, extraFiles = {}) => {
    const s = setup({ rateLimits: [{ kind: 'five_hour', percentUsed: pct }], files: extraFiles });
    await start(s);
    await turn(s, { ctx: 60000 });
    await fireAt(s, T0 + 54 * M);
    return s;
  };
  assert.equal((await run(70)).f.forks.length, 1, '70% at 54 min: ping');
  const hi = await run(75);
  assert.equal(hi.f.forks.length, 0, '75% at 54 min: no ping');
  const stop = kaEvents(hi).find((x) => x.action === 'stop' && x.reason === 'usage-high');
  assert.ok(stop && stop.band === 'aged' && stop.limit === 70 && stop.ageMs >= 53 * M, JSON.stringify(stop));
  assert.equal((await run(75, { '/data/config.json': JSON.stringify({ version: 2, keepalive: { usageFreshMinutes: 60 } }) })).f.forks.length, 1, 'a fresh band of 60 min: 75% pings');
  // 5m cache (allow5m): due 3:45 after the response: fresh band, 85% pings.
  const five = setup({ rateLimits: [{ kind: 'five_hour', percentUsed: 85 }], files: { '/data/config.json': JSON.stringify({ version: 2, keepalive: { allow5m: true } }) } });
  await start(five);
  await turn(five, { ctx: 60000, ttl: '5m' });
  await fireAt(five, T0 + 225000);
  assert.equal(five.f.forks.length, 1);
  // No figures (an empty list): no ping.
  const none = setup({ rateLimits: [] });
  await start(none);
  await turn(none, { ctx: 60000 });
  await fireAt(none, T0 + 54 * M);
  assert.equal(none.f.forks.length, 0);
  assert.ok(kaEvents(none).some((x) => x.reason === 'usage-unknown'));
  // Config validation.
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 2, keepalive: { usageFreshMinutes: 0, usageStaleMarginPct: 120 } }), envConfigText: null, env: {} });
  assert.deepEqual([r.config.keepalive.usageFreshMinutes, r.config.keepalive.usageStaleMarginPct], [15, 20]);
  assert.equal(r.errors.filter((x) => /usageFreshMinutes|usageStaleMarginPct/.test(x)).length, 2);
});

// ---------------------------------------------------------------- F9

test('F9: the keep-alive fork\'s SubagentStart answer carries no hook context (the hooks beneath still ran once); a user fork\'s passes by identity; the SubagentStop hidden-fork count leaves the plugin\'s forks out', async () => {
  const ctxAnswer = { additionalContext: "rules from the usage-saver plugin ... (600 tokens)" };
  const { s, seen } = await subagentPing({ startCtx: ctxAnswer });
  assert.equal(seen.startNext, 1, 'the command hooks beneath (the user\'s too) ran');
  assert.ok(seen.startOut && !('additionalContext' in seen.startOut), JSON.stringify(seen.startOut));
  assert.ok(kaEvents(s).some((x) => x.action === 'fork-context-dropped' && x.agent === 'a1'), 'logged for the pinged agent');
  // A user's own fork, no plugin spawn running: the answer as the hooks gave it.
  const userEv = Object.freeze(hookInput({ hook_event_name: 'SubagentStart', agent_id: 'userfork', agent_type: 'fork' }));
  const ans = { additionalContext: 'user hook text' };
  assert.equal(await s.hooks['classic.SubagentStart'](s.f.$, userEv, async () => ans), ans);
  // A block a hook answered for the plugin's fork stands (only the context is left out).
  const blocked = await s.hooks['classic.SubagentStart'](s.f.$, Object.freeze(hookInput({ hook_event_name: 'SubagentStart', agent_id: 'fk1', agent_type: 'fork' })), async () => ({ additionalContext: 'x', block: true }));
  assert.deepEqual(blocked, { block: true });
  // The mod lists its fork ids for the SubagentStop hook.
  const ids = JSON.parse(s.f.written[`/data/state/sess-1/${KA_FORKS_FILE}`]);
  assert.deepEqual(ids.ids, ['fk1']);
  // The command hook: the listed fork is not counted, whatever type it carries; the engine's own hidden fork is.
  const base = tmpDir('b9bf9-');
  try {
    const data = path.join(base, 'data');
    write(path.join(data, 'state', 'sess-1', KA_FORKS_FILE), JSON.stringify({ v: 1, ids: ['fk1'] }));
    const ctx = () => h.makeContext({ dataDir: data, env: { USAGE_SAVER_DATA_DIR: data, HOME: path.join(base, 'home') } });
    h.runHook('subagent-stop', hookInput({ hook_event_name: 'SubagentStop', agent_id: 'fk1', agent_type: '' }), ctx());
    h.runHook('subagent-stop', hookInput({ hook_event_name: 'SubagentStop', agent_id: 'fk1', agent_type: 'fork' }), ctx());
    h.runHook('subagent-stop', hookInput({ hook_event_name: 'SubagentStop', agent_id: 'suggest1', agent_type: '' }), ctx());
    const events = fs.existsSync(path.join(data, 'events.jsonl')) ? fs.readFileSync(path.join(data, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    const hidden = events.filter((x) => x.action === 'hidden-fork');
    assert.equal(hidden.length, 1, 'only the engine\'s own fork');
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- F10

test('F10: keep-alive forks are never agents of the ledger, its mirror or /usage-saver:agents (by id, or by the fork type and the plugin\'s description; a restored mirror is cleaned)', async () => {
  const forkEntry = { id: 'fkX', type: 'fork', description: ka.FORK_DESCRIPTION, status: 'running', parentId: 'a1' };
  const mirror = JSON.stringify({ v: 1, session: 'sess-1', savedAt: T0, pid: '1', mainKind: 'main-interactive', agents: [{ id: 'fkOld', type: 'fork', description: ka.FORK_DESCRIPTION, kind: null }, { id: 'a9', type: 'general-purpose', description: 'build', kind: 'subagent-oneshot' }] });
  const s = setup({ agents: [forkEntry, { id: 'a1', type: 'general-purpose', description: 'build', status: 'idle' }], files: { '/data/state/sess-1/ledger.json': mirror } });
  await start(s);
  await turn(s, { ctx: 60000 });
  const out = await mod.serveAgents(s.f.$, '--json');
  const rows = JSON.parse(out.text).agents.map((r) => r.id);
  assert.ok(rows.includes('a1') && rows.includes('a9'), rows.join(','));
  assert.ok(!rows.includes('fkX') && !rows.includes('fkOld'), rows.join(','));
  await settle();
  const written = JSON.parse(s.f.written['/data/state/sess-1/ledger.json']);
  assert.ok(!written.agents.some((a) => a.id === 'fkX' || a.id === 'fkOld'), 'the mirror holds no fork');
  // A fork the mod started, by id (its list entry may carry no description).
  const { s: t } = await subagentPing();
  t.f.$.agent.list = async () => [{ id: 'fk1', type: 'fork', status: 'running' }, { id: 'a1', type: 'general-purpose', status: 'idle' }];
  const out2 = await mod.serveAgents(t.f.$, '--json');
  assert.ok(!JSON.parse(out2.text).agents.some((r) => r.id === 'fk1'));
});

// ---------------------------------------------------------------- F11

test('F11: the keep-alive comments say what STANDARD does for subagents (ON for resumed-once agents) and that a fork\'s tools are refused', () => {
  const kal = fs.readFileSync(path.join(ROOT, 'lib', 'keepalive.mjs'), 'utf8');
  const modSrc = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  assert.doesNotMatch(kal, /a subagent \(opt-in, default off\)/);
  assert.doesNotMatch(modSrc, /Subagents \(opt-in, keepalive\.enabled for their cell; default off\)/);
  assert.match(kal, /keepalive-resumed/);
  assert.match(modSrc, /every tool\s+\/\/ call it makes refused|every tool call it makes refused/);
});

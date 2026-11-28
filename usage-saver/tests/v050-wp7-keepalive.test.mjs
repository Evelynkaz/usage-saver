// 0.5.0 WP7 round W2: the keep-alive. (1) rule P: the plugin's own main-loop ping (a `$.model.fork`) cannot run a tool: a
// tool.call that comes from an unknown agent id while that fork is in flight is denied (deny-only: nothing on tool.offer),
// and no call of the main conversation, of a ledger agent or of a listed agent is. (2) The first ping of an idle where Claude
// Code's idle compaction may act is due after the compaction's last possible moment (57 min on a 1h cache); everywhere else
// the due time is as before. (3) A main compaction (auto / precompute) seen during an idle ends that idle's pings; it is
// never counted as a cache miss. (4) The texts no longer call the ping tool-less. Through the real mod with the fake engine;
// every clock is injected (no real delays).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as ka from '../lib/keepalive.mjs';
import { ROOT } from './helpers.mjs';
import { fake, capture, runStart, runSpawn, runTool, modLines } from './mod-fake.mjs';

const T0 = Date.parse('2026-11-24T10:00:00Z');
const M = 60000;
const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const INTERACTIVE = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const LOW_RATE = [{ kind: 'five_hour', percentUsed: 12 }];
const usage = (ctx, ttl = '1h') => ({ input_tokens: 10, cache_read_input_tokens: ctx - 1010, cache_creation_input_tokens: 1000, [ttl === '1h' ? 'ephemeral_1h_input_tokens' : 'ephemeral_5m_input_tokens']: 1000, output_tokens: 5 });
const settle = () => new Promise((r) => setTimeout(r, 25));
const OK = (ctx) => ({ isAnswered: true, effort: 'medium', text: 'OK', usage: { input_tokens: 50, output_tokens: 4, cache_read_input_tokens: ctx - 1000, cache_creation_input_tokens: 10 } });
const MISS = (ctx) => ({ isAnswered: true, effort: 'medium', text: 'OK', usage: { input_tokens: 50, output_tokens: 4, cache_read_input_tokens: 500, cache_creation_input_tokens: ctx } });

let now = T0;
// The ping's own 180 s deadline is held by hand too (`held`): a hung fork times out only when the test says so.
function setup({ env = ENV, files = {}, model = 'claude-haiku-5-5', ...rest } = {}) {
  now = T0;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const f = fake({ env, files, model, manualTimers: true, rateLimits: LOW_RATE, ...rest });
  const held = [];
  const real = f.$.clock.after;
  f.$.clock = { ...f.$.clock, after: (ms, fn) => (ms === 180000 ? (held.push(fn), { cancel: () => {} }) : real(ms, fn)) };
  return { st, hooks, f, model, held };
}
const start = (s) => runStart(s.hooks, s.f.$, INTERACTIVE);
async function step(s, { agentId, ctx = 60000, ttl = '1h', effort = 'medium', cr } = {}) {
  const e = Object.freeze({ turnId: `t${now}`, index: 0, model: s.model, effort, messageCount: 3, ...(agentId ? { agentId } : {}) });
  const u = cr === undefined ? usage(ctx, ttl) : { input_tokens: 10, cache_read_input_tokens: cr, cache_creation_input_tokens: ctx - cr - 10, [ttl === '1h' ? 'ephemeral_1h_input_tokens' : 'ephemeral_5m_input_tokens']: ctx - cr - 10, output_tokens: 5 };
  const result = { stopReason: 'end_turn', usage: u, toolUses: [] };
  const g = s.hooks['turn.step'](s.f.$, e, async function* (x) {
    assert.equal(x, e);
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
const live = (s) => s.f.liveTimers().filter((t) => t.ms > 30000);
const kaEvents = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'keepalive');
const armed = (s) => kaEvents(s).filter((x) => x.action === 'armed');
async function fireAt(s, ms) {
  now = ms;
  const t = await s.f.fire((x) => x.ms > 30000);
  await settle();
  return t;
}
const tool = (s, e, answer = () => ({ result: 'ran' })) => runTool(s.hooks, s.f.$, Object.freeze({ tool_use_id: `toolu_${e.tool}`, command: 'rm -rf build', ...e }), answer);
const compact = (s, e) => s.hooks['session.compact'](s.f.$, Object.freeze({ messages: [], ...e }), async () => ({ messages: [] }));
const missFiles = (s) => Object.keys(s.f.written).filter((k) => /keepalive\.(miss|tripped)\.json$/.test(k));
const SUB = { tool_use_id: 'toolu_a', subagentType: 'general-purpose', prompt: 'p', description: 'd', parentModel: 'claude-haiku-5-5', background: false, fork: false };

// ---------------------------------------------------------------- 1. rule P

// A ping at 54 min whose fork runs `during(s)` before it answers; the ping call is finished when this returns.
async function pingWith(during, opts = {}) {
  let s;
  s = setup({ ...opts, forkImpl: async () => (await during(s), OK(60000)) });
  await start(s);
  await turn(s, { ctx: 60000 });
  if (opts.beforePing) await opts.beforePing(s);
  await fireAt(s, T0 + 54 * M);
  return s;
}

test('rule P: a tool call of an unknown agent id while the main ping fork is in flight is denied (next never called), once logged without the tool input', async () => {
  const seen = [];
  const s = await pingWith(async (x) => {
    for (const t of ['Bash', 'Edit']) {
      const r = await tool(x, { tool: t, agentId: 'mf-x1' });
      seen.push(r);
    }
  });
  assert.equal(s.f.forks.length, 1);
  for (const r of seen) {
    assert.deepEqual(r.returned, { deny: mod.KA_FORK_DENY });
    assert.equal(r.sent.length, 0, 'next never called');
  }
  const ev = kaEvents(s).filter((x) => x.action === 'fork-call-denied');
  assert.equal(ev.length, 1, 'one event per fork');
  assert.equal(ev[0].tool, 'Bash');
  assert.ok(!JSON.stringify(ev[0]).includes('rm -rf'), 'no tool input in the event');
  assert.equal(kaEvents(s).find((x) => x.action === 'ping').deniedCalls, 2);
  assert.equal(mod.kaStateForTest().modelForks, 0, 'released after the answer');
});

test('rule P: during the same fork a main call, a ledger agent\'s call and a listed agent\'s call run; after the fork nothing is denied', async () => {
  const out = {};
  const s = await pingWith(
    async (x) => {
      const before = x.f.calls['agent.list'] || 0;
      out.main = await tool(x, { tool: 'Bash' });
      out.ledger = await tool(x, { tool: 'Bash', agentId: 'a1' });
      out.listedFrom = x.f.calls['agent.list'] || 0;
      out.listed = await tool(x, { tool: 'Bash', agentId: 'la1' });
      out.listedTo = x.f.calls['agent.list'] || 0;
      out.before = before;
    },
    {
      agents: [{ id: 'la1', name: null, kind: 'subagent', status: 'idle' }],
      beforePing: async (x) => {
        await runSpawn(x.hooks, x.f.$, Object.freeze(SUB), { agentId: 'a1', model: 'claude-haiku-5-5' });
        await turn(x, { agentId: 'a1', ctx: 30000 });
      },
    },
  );
  for (const k of ['main', 'ledger', 'listed']) {
    assert.equal(out[k].sent.length, 1, `${k}: next called`);
    assert.deepEqual(out[k].returned, { result: 'ran' }, k);
  }
  assert.ok(out.listedTo > out.listedFrom, 'an id the ledger does not know is looked up in one agent.list read');
  assert.equal(kaEvents(s).filter((x) => x.action === 'fork-call-denied').length, 0);
  // the fork has ended: an unknown id is no longer denied
  const after = await tool(s, { tool: 'Bash', agentId: 'mf-x1' });
  assert.equal(after.sent.length, 1);
  assert.equal(mod.kaStateForTest().modelForks, 0);
});

// W2 fix round F2 (was: "an agent list that cannot be read counts as not known (denied)"): the guard FAILS OPEN when the list cannot
// be read (throws, never answers, answers a non-array): a real agent's call is never refused for a failed read; a fork's call let
// through costs nothing (Claude Code refuses it itself). An agent fork of the plugin still goes by isKaFork.
test('rule P: an agent list that cannot be read fails OPEN (the call passes); an agent fork of the plugin still goes by isKaFork', async () => {
  for (const mode of ['throw', 'junk', 'hang']) {
    let s;
    s = setup({ forkImpl: async () => OK(60000) });
    const list = mode === 'throw' ? async () => { throw new Error('list down'); } : mode === 'junk' ? async () => ({ 0: 'x' }) : () => new Promise(() => {});
    s.f.$.agent = { ...s.f.$.agent, list };
    let r1;
    s.f.$.model = { fork: async (q) => (r1 = await tool(s, { tool: 'Bash', agentId: 'mf-x1' }), s.f.forks.push(q), OK(60000)) };
    await start(s);
    await turn(s, { ctx: 60000 });
    await fireAt(s, T0 + 54 * M);
    assert.deepEqual(r1.returned, { result: 'ran' }, mode);
    assert.equal(r1.sent.length, 1, mode);
    assert.equal(kaEvents(s).filter((x) => x.action === 'fork-call-denied').length, 0, mode);
  }
  const s = setup({ forkImpl: async () => OK(60000) });
  await start(s);
  await turn(s, { ctx: 60000 });
  // the existing agent-fork guard is untouched: a registered fork id is denied with no fork in flight
  mod.kaStateForTest().forks.set('fk9', { target: 'a1' });
  const r2 = await tool(s, { tool: 'Bash', agentId: 'fk9' });
  assert.deepEqual(r2.returned, { deny: mod.KA_FORK_DENY });
  assert.equal(r2.sent.length, 0);
});

test('rule P: a ping that times out, and one that throws, release the count; a stuck count denies only inside its time window', async () => {
  // hung fork: the call of an unknown id is denied while it is in flight and inside the window, runs after the window
  let s;
  s = setup({ forkImpl: () => new Promise(() => {}) });
  await start(s);
  await turn(s, { ctx: 60000 });
  const p = fireAt(s, T0 + 54 * M);
  await settle();
  assert.equal(mod.kaStateForTest().modelForks, 1, 'in flight');
  now = T0 + 54 * M + 10000;
  assert.deepEqual((await tool(s, { tool: 'Bash', agentId: 'mf-x1' })).returned, { deny: mod.KA_FORK_DENY });
  now = T0 + 54 * M + 180000 + 31000;
  assert.equal((await tool(s, { tool: 'Bash', agentId: 'mf-x1' })).sent.length, 1, 'after the window nothing is denied though the count is stuck');
  now = T0 + 54 * M + 180000;
  assert.equal(s.held.length, 1, 'the ping deadline was set');
  s.held[0]();
  await p;
  await settle();
  assert.equal(mod.kaStateForTest().modelForks, 0, 'a timeout releases the count');
  assert.ok(kaEvents(s).some((x) => x.action === 'ping' && x.outcome === 'timeout'));
  assert.equal((await tool(s, { tool: 'Bash', agentId: 'mf-x1' })).sent.length, 1);
  // a fork that throws
  const e = setup({ forkImpl: async () => { throw new Error('boom'); } });
  await start(e);
  await turn(e, { ctx: 60000 });
  await fireAt(e, T0 + 54 * M);
  assert.equal(mod.kaStateForTest().modelForks, 0, 'an error releases the count');
  assert.ok(kaEvents(e).some((x) => x.action === 'ping' && x.outcome === 'error'));
});

test('rule P: static: nothing on tool.offer for model forks; the fork is called with the prompt alone; the guard sits in onToolCall behind isKaFork', () => {
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  const forks = src.split('\n').filter((l) => /\$\.model\.fork\(/.test(l) && !l.trim().startsWith('//'));
  assert.equal(forks.length, 1);
  assert.match(src, /\$\.model\.fork\(\{ prompt: ka\.PING_PROMPT_MAIN \}\)/);
  const offer = src.slice(src.indexOf('async function onOffer('), src.indexOf('async function onOffer(') + 1200);
  assert.ok(!/modelForks/.test(offer), 'no model-fork rule on tool.offer');
  const call = src.slice(src.indexOf('async function onToolCall('), src.indexOf('async function onToolCall(') + 900);
  assert.ok(call.indexOf('isKaFork(e)') >= 0 && call.indexOf('isKaFork(e)') < call.indexOf('kaForkCall($, e)'), 'isKaFork first, then rule P');
  assert.ok(call.indexOf('kaForkCall($, e)') < call.indexOf('fromModel(next)'), 'rule P before anything that reads the call');
});

// ---------------------------------------------------------------- 2. the later first ping

const idle = (o = {}) => ({ ...ka.newIdle({ id: 'main', lastAt: T0, ctx: 250000, ttl: '1h', model: 'claude-haiku-5-5', lastEndAt: T0 }, { now: T0 + 1, kind: 'main-interactive' }), ...o });
const IC = (known = 'on', minTokens = 200000) => ({ known, minTokens });

test('dueAt: 57 min for the first ping of a 1h main idle at or above 0.9 x the threshold; 54 min where idle compaction is off, below it, for an agent, for a 5m cache, for a later ping, and with no ic argument', () => {
  assert.equal(ka.dueAt(idle(), IC('on')), T0 + 57 * M);
  assert.equal(ka.dueAt(idle(), IC('unknown')), T0 + 57 * M);
  assert.equal(ka.dueAt(idle(), IC('off')), T0 + 54 * M);
  assert.equal(ka.dueAt(idle()), T0 + 54 * M, 'no ic argument: as before');
  assert.equal(ka.dueAt(idle({ ctx: 150000 }), IC('on')), T0 + 54 * M, 'below 0.9 x 200k');
  assert.equal(ka.dueAt(idle({ ctx: 180000 }), IC('on')), T0 + 57 * M, 'at 0.9 x 200k');
  assert.equal(ka.dueAt(idle({ ctx: 179999 }), IC('on')), T0 + 54 * M);
  assert.equal(ka.dueAt(idle({ loop: 'a1' }), IC('on')), T0 + 54 * M, 'agent loop');
  assert.equal(ka.dueAt(idle({ ttl: '5m' }), IC('on')), T0 + 5 * M - 75000, '5m cache: as before');
  const later = idle({ pings: [{ at: T0 + 57 * M, renewed: true, outcome: 'answered' }] });
  assert.equal(ka.dueAt(later, IC('on')), T0 + 57 * M + 54 * M, 'the second ping keeps the 6-minute lead');
  assert.equal(ka.dueAt(idle({ ctx: 120000 }), IC('on', 100000)), T0 + 57 * M, 'a lower threshold');
  assert.equal(ka.dueAt(idle({ ctx: 120000 }), IC('on', 200000)), T0 + 54 * M);
  assert.equal(ka.dueAt(idle(), null), T0 + 54 * M);
  assert.ok(ka.dueAt(idle(), IC('on')) <= T0 + 60 * M - ka.LATE_MS - 60000, 'never past the end minus LATE_MS and a minute');
  assert.equal(ka.icMayAct(idle(), IC('on')), true);
  assert.equal(ka.icMayAct(idle({ loop: 'a1' }), IC('on')), false);
});

const gate = (i, extra = {}) => ka.pingDecision({ now: T0 + 57 * M, on: true, ended: false, interactive: true, idle: i, rec: { lastAt: i.key, status: 'idle' }, knobs: { enabled: true, minContext: 50000, maxPings: 2 }, componentOn: true, conf: ka.kaConfig({}), sessionPings: 0, ...extra });

test('pingDecision: not due at 54 min where idle compaction may act, due at 57; a compaction seen in the idle ends it (idle-compaction, final)', () => {
  const early = gate(idle(), { now: T0 + 54 * M + 1, ic: IC('on') });
  assert.equal(early.reason, 'not-due');
  assert.equal(early.final, false);
  assert.equal(early.facts.dueAt, T0 + 57 * M);
  assert.notEqual(gate(idle(), { now: T0 + 54 * M + 1, ic: IC('off') }).reason, 'not-due');
  assert.notEqual(gate(idle(), { now: T0 + 54 * M + 1 }).reason, 'not-due');
  assert.notEqual(gate(idle(), { ic: IC('on') }).reason, 'not-due');
  const seen = gate(idle({ icSeenAt: T0 + 54 * M + 300 }), { ic: IC('on') });
  assert.equal(seen.reason, 'idle-compaction');
  assert.equal(seen.final, true);
  assert.notEqual(gate(idle({ icSeenAt: T0 - 1 }), { ic: IC('on') }).reason, 'idle-compaction', 'a compaction before this idle began does not count');
});

test('settleIdle: an idle that saw a compaction settles `compacted`, whatever the return read, with no avoided cost', () => {
  const i = idle({ icSeenAt: T0 + 54 * M + 300, pings: [{ at: T0 + 54 * M, renewed: true, outcome: 'answered', usage: true, usd: 0.01 }] });
  for (const cr of [0, 240000]) {
    const s = ka.settleIdle({ idle: i, returnAt: T0 + 70 * M, cr, prices: null });
    assert.equal(s.outcome, 'compacted');
    assert.ok(s.avoidUsd === 0 || s.avoidUsd === null);
  }
  assert.equal(ka.settleIdle({ idle: idle({ pings: i.pings }), returnAt: T0 + 70 * M, cr: 240000, prices: null }).outcome, 'bridged', 'unchanged without a compaction');
});

// 250k context: the idle is one where idle compaction may act
const BIG = 250000;
async function armedAt(opts = {}) {
  const s = setup({ ...opts });
  if (opts.break) {
    const read = s.f.$.settings.read;
    s.f.$.settings = { ...s.f.$.settings, read: async (a) => { if (a && a.key === 'idleCompaction') throw new Error('settings down'); return read(a); } };
  }
  await start(s);
  await turn(s, { ctx: opts.ctx || BIG });
  return s;
}

test('mod: the first ping is armed at 57 min where idle compaction may act (setting absent or unreadable), at 54 where it is off, below the threshold, or auto-compaction is off', async () => {
  const inMs = (s) => armed(s).map((x) => x.inMs);
  assert.deepEqual(inMs(await armedAt({ settings: { idleCompaction: false } })), [54 * M]);
  const on = await armedAt();
  assert.deepEqual(inMs(on), [57 * M]);
  assert.equal(armed(on)[0].ic, true);
  assert.deepEqual(inMs(await armedAt({ settings: { idleCompaction: true } })), [57 * M]);
  assert.deepEqual(inMs(await armedAt({ autoOn: false })), [54 * M]);
  assert.deepEqual(inMs(await armedAt({ break: true })), [57 * M], 'unreadable: unknown, later');
  const low = await armedAt({ ctx: 150000 });
  assert.deepEqual(inMs(low), [54 * M]);
  assert.equal(armed(low)[0].ic, undefined, 'the event of an unaffected session is as before');
  assert.deepEqual(inMs(await armedAt({ env: { ...ENV, CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '100000' }, ctx: 120000 })), [57 * M], 'a lower threshold from the environment');
  assert.deepEqual(inMs(await armedAt({ env: { ...ENV, CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '50000' }, ctx: 120000 })), [57 * M], 'the floor is 100k');
  assert.deepEqual(inMs(await armedAt({ env: { ...ENV, CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '300000' }, ctx: 250000 })), [54 * M], 'a higher threshold');
  assert.deepEqual(inMs(await armedAt({ env: { ...ENV, CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: 'lots' }, ctx: 250000 })), [57 * M], 'an unreadable value: the default');
});

test('mod: no compaction by 57 min: the ping goes then (none at 54), and a return after the cache end settles bridged', async () => {
  const s = await armedAt({ forkImpl: async () => OK(BIG) });
  await fireAt(s, T0 + 57 * M);
  assert.equal(s.f.forks.length, 1);
  const p = kaEvents(s).find((x) => x.action === 'ping');
  assert.equal(p.renewed, true);
  // the second ping keeps the 6-minute lead (54 min after the first)
  assert.deepEqual(armed(s).map((x) => x.inMs), [57 * M, 54 * M]);
  now = T0 + 70 * M;
  await step(s, { ctx: BIG, cr: BIG - 1000 });
  await settle();
  assert.equal(kaEvents(s).find((x) => x.action === 'settled').outcome, 'bridged');
});

// ---------------------------------------------------------------- 3. a compaction ends the pings

test('compaction: the 108-minute case: auto during the idle cancels the armed ping; no ping, no stop later, no breaker, no miss file', async () => {
  const s = await armedAt({ forkImpl: async () => MISS(BIG) });
  assert.equal(live(s).length, 1);
  const old = live(s)[0];
  now = T0 + 54 * M + 300;
  await compact(s, { trigger: 'auto' });
  assert.equal(live(s).length, 0, 'the armed timer is cancelled');
  assert.ok(old.cancelled);
  const ev = kaEvents(s);
  assert.ok(ev.some((x) => x.action === 'stop' && x.reason === 'idle-compaction'));
  const seen = ev.filter((x) => x.action === 'ic-seen');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].trigger, 'auto');
  // the old timer fires anyway (a timer that cannot be cancelled), and later times: nothing is sent
  now = T0 + 57 * M;
  await old.fn();
  await settle();
  now = T0 + 108 * M;
  await old.fn();
  await settle();
  assert.equal(s.f.forks.length, 0, 'no ping');
  assert.deepEqual(missFiles(s), [], 'no miss file, no trip');
  assert.equal(mod.compOn(s.st, 'keepalive', s.st.cfg), true, 'the breaker is untouched');
  assert.ok(!ev.some((x) => x.action === 'miss-session'));
  // the person returns at 115 min: the idle had no pings, nothing to settle, nothing counted
  now = T0 + 115 * M;
  await step(s, { ctx: 30000, cr: 14000 });
  await settle();
  assert.ok(!kaEvents(s).some((x) => x.action === 'settled'));
  assert.equal(s.st.failures.get('sess-1|keepalive') || 0, 0);
});

test('compaction: precompute ends the pings too; manual during an open turn, a compaction with an agent id and a compaction while no idle is open change nothing', async () => {
  const p = await armedAt();
  now = T0 + 54 * M;
  await compact(p, { trigger: 'precompute' });
  assert.equal(live(p).length, 0);
  assert.ok(kaEvents(p).some((x) => x.action === 'stop' && x.reason === 'idle-compaction'));
  const a = await armedAt();
  await compact(a, { trigger: 'auto', agentId: 'a1' });
  assert.equal(live(a).length, 1, 'an agent\'s compaction');
  assert.ok(!kaEvents(a).some((x) => x.action === 'ic-seen'));
  const m = await armedAt();
  await compact(m, { trigger: 'manual' });
  assert.equal(live(m).length, 1, 'a manual compaction is the person\'s');
  assert.ok(!kaEvents(m).some((x) => x.action === 'ic-seen'));
  const t = await armedAt();
  await turnStart(t);
  await compact(t, { trigger: 'auto' });
  assert.ok(!kaEvents(t).some((x) => x.action === 'ic-seen'), 'a turn is open: the compaction is the loop\'s own');
  assert.equal(mod.kaStateForTest().idles.get('main').icSeenAt, undefined);
});

test('compaction: during a ping in flight (idle compaction known off, but a compaction came): the idle ends, settles compacted, and a ping that reads the smaller context is no cache miss', async () => {
  let s;
  s = setup({
    settings: { idleCompaction: false },
    forkImpl: async () => {
      now = T0 + 54 * M + 300;
      await compact(s, { trigger: 'auto' });
      return MISS(BIG);
    },
  });
  await start(s);
  await turn(s, { ctx: BIG });
  await fireAt(s, T0 + 54 * M);
  assert.equal(s.f.forks.length, 1);
  const ev = kaEvents(s);
  assert.ok(ev.some((x) => x.action === 'stop' && x.reason === 'idle-compaction'));
  assert.ok(!ev.some((x) => x.action === 'miss-session'), 'never a miss');
  assert.deepEqual(missFiles(s), []);
  assert.equal(mod.compOn(s.st, 'keepalive', s.st.cfg), true);
  assert.equal(live(s).length, 0, 'no second ping');
  now = T0 + 70 * M;
  await step(s, { ctx: 30000, cr: 14000 });
  await settle();
  const st = ev.length ? kaEvents(s).find((x) => x.action === 'settled') : null;
  assert.equal(st.outcome, 'compacted');
});

test('the idle compaction threshold variable is read by exactly one literal $.env.get line', () => {
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  const lines = src.split('\n').filter((l) => l.includes('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS') && /\$\.env\.get\(/.test(l));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\$\.env\.get\('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS'\)/);
  assert.ok(!fs.readFileSync(path.join(ROOT, 'lib', 'lifecycle.mjs'), 'utf8').includes('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS'), 'not a lifecycle switch');
});

// ---------------------------------------------------------------- fix round W2 (review F1-F9)

test('F1: a precompute ends the pings only where idle compaction may act; with the setting off (or auto-compaction off) the pings go out and the idle bridges', async () => {
  for (const o of [{ settings: { idleCompaction: false } }, { autoOn: false }]) {
    const s = await armedAt({ ...o, forkImpl: async () => OK(BIG) });
    now = T0 + 30 * M;
    await compact(s, { trigger: 'precompute' });
    assert.equal(live(s).length, 1, 'the armed ping stays');
    assert.ok(!kaEvents(s).some((x) => x.action === 'ic-seen' || (x.action === 'stop' && x.reason === 'idle-compaction')));
    await fireAt(s, T0 + 54 * M);
    assert.equal(s.f.forks.length, 1);
    now = T0 + 70 * M;
    await step(s, { ctx: BIG, cr: BIG - 1000 });
    await settle();
    assert.equal(kaEvents(s).find((x) => x.action === 'settled').outcome, 'bridged');
  }
  // the same event where idle compaction may act ends them (and an auto compaction ends them even with the setting off: it compacted)
  const on = await armedAt();
  await compact(on, { trigger: 'precompute' });
  assert.equal(live(on).length, 0);
  const auto = await armedAt({ settings: { idleCompaction: false } });
  await compact(auto, { trigger: 'auto' });
  assert.equal(live(auto).length, 0);
});

test('F3: a compaction the plugin itself skips re-arms the pings; one that ran stays ended', async () => {
  const s = await armedAt({ forkImpl: async () => OK(BIG) });
  now = T0 + 54 * M + 300;
  await s.hooks['session.compact'](s.f.$, Object.freeze({ messages: [], trigger: 'auto' }), async () => ({ skip: 'nothing to do' }));
  await settle();
  const idleNow = mod.kaStateForTest().idles.get('main');
  assert.equal(idleNow.icSeenAt, undefined, 'the mark is undone');
  assert.equal(idleNow.stopped ?? null, null);
  assert.equal(live(s).length, 1, 're-armed');
  await fireAt(s, T0 + 57 * M);
  assert.equal(s.f.forks.length, 1, 'the ping goes');
  assert.ok(armed(s).some((x) => x.why === 'compaction-skipped'));
});

test('N1: an idle already stopped for another reason before a compaction the plugin skips stays stopped with that reason: no re-arm, no ping', async () => {
  for (const reason of ['gate-timeout', 'no-timer']) {
    const s = await armedAt({ forkImpl: async () => OK(BIG) });
    mod.kaStateForTest().idles.get('main').stopped = reason;
    now = T0 + 54 * M + 300;
    await s.hooks['session.compact'](s.f.$, Object.freeze({ messages: [], trigger: 'auto' }), async () => ({ skip: 'nothing to do' }));
    await settle();
    const idleNow = mod.kaStateForTest().idles.get('main');
    assert.equal(idleNow.icSeenAt, undefined, `${reason}: the mark is undone`);
    assert.equal(idleNow.stopped, reason, `${reason}: the earlier stop is restored`);
    assert.equal(live(s).length, 0, `${reason}: not re-armed`);
    assert.ok(!armed(s).some((x) => x.why === 'compaction-skipped'), reason);
    await fireAt(s, T0 + 57 * M);
    assert.equal(s.f.forks.length, 0, `${reason}: no ping`);
  }
  // A second event for an idle that already saw a compaction marks nothing new: a skipped one cannot undo the first.
  const s = await armedAt({ forkImpl: async () => OK(BIG) });
  now = T0 + 40 * M;
  await compact(s, { trigger: 'auto' });
  await s.hooks['session.compact'](s.f.$, Object.freeze({ messages: [], trigger: 'auto' }), async () => ({ skip: 'nothing to do' }));
  await settle();
  assert.equal(typeof mod.kaStateForTest().idles.get('main').icSeenAt, 'number', 'the first compaction still stands');
  assert.equal(live(s).length, 0);
});

test('N2: a ping whose idle already saw a compaction spends no day claim and writes no fork window', async () => {
  const s = await armedAt({ forkImpl: async () => OK(BIG) });
  const idle = mod.kaStateForTest().idles.get('main');
  // The mark lands in the gap the gate cannot see (older than the idle's end for the gate, set for the ping).
  idle.icSeenAt = idle.endAt - 1;
  await fireAt(s, T0 + 57 * M);
  assert.equal(s.f.forks.length, 0, 'no fork');
  assert.deepEqual(Object.keys(s.f.written).filter((k) => /\.claim$|ka-forks\.json$/.test(k)), [], 'no day claim, no fork window');
  assert.equal(idle.pings.length, 0);
  assert.equal(mod.kaStateForTest().totals.pings, 0);
  assert.ok(kaEvents(s).some((x) => x.action === 'stop' && x.reason === 'idle-compaction'));
});

test('F4: a compaction that lands after the gate said ok but before the fork call sends no ping (the slot is released)', async () => {
  let s;
  let fired = false;
  s = setup({ forkImpl: async () => OK(BIG) });
  const w = s.f.$.fs.write;
  s.f.$.fs = { ...s.f.$.fs, write: async (...a) => { if (!fired && String(a[0]).endsWith('ka-forks.json')) { fired = true; await compact(s, { trigger: 'auto' }); } return w(...a); } };
  await start(s);
  await turn(s, { ctx: BIG });
  await fireAt(s, T0 + 57 * M);
  assert.equal(fired, true);
  assert.equal(s.f.forks.length, 0, 'no fork');
  assert.equal(mod.kaStateForTest().idles.get('main').pings.length, 0, 'the slot is released');
  assert.equal(mod.kaStateForTest().totals.pings, 0, 'not counted as sent');
  assert.ok(kaEvents(s).some((x) => x.action === 'stop' && x.reason === 'idle-compaction'));
  assert.equal(mod.kaStateForTest().modelForks, 0);
});

test('F5: the threshold variable is max(100000, value) whenever it parsed: 0 -> 100k, 150k -> 150k; absent or junk -> 200k', async () => {
  const inMs = async (v, ctx) => armed(await armedAt({ env: v === undefined ? ENV : { ...ENV, CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: v }, ctx }))[0].inMs;
  assert.equal(await inMs('0', 120000), 57 * M, '0 gives the floor 100k (0.9 x = 90k)');
  assert.equal(await inMs('150000', 120000), 54 * M, '0.9 x 150k = 135k > 120k');
  assert.equal(await inMs('150000', 140000), 57 * M);
  assert.equal(await inMs(undefined, 120000), 54 * M, 'absent: 200k');
  assert.equal(await inMs('junk', 120000), 54 * M, 'junk: 200k');
  assert.equal(await inMs('junk', 190000), 57 * M);
});

test('F6: the idle-compaction reads come after the heartbeat is written, in one bounded call; with both hanging the heartbeat is there and the state is unknown', async () => {
  const s = setup();
  let at = null;
  const read = s.f.$.settings.read;
  s.f.$.settings = { ...s.f.$.settings, read: (a) => (a && a.key === 'idleCompaction' ? ((at = Object.keys(s.f.written).filter((k) => /\/state\/.*mod(-pid-\d+)?\.json$/.test(k))), new Promise(() => {})) : read(a)) };
  const get = s.f.$.env.get;
  s.f.$.env = { ...s.f.$.env, get: (n) => (n === 'CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS' ? new Promise(() => {}) : get(n)) };
  await start(s);
  // The reads hang, so the one bounded call ends on its time limit: a real timer (the fake clock scales 1 s to 5 ms), and session.start's
  // own bound can return first on a loaded machine. Wait for the bounded call to settle (a deadline of 2 s, no fixed sleep), then assert.
  const applied = () => modLines(s.st, s.f.written).some((x) => x.component === 'lifecycle' && x.action === 'applied');
  for (let i = 0; i < 400 && !(s.st.ic && applied()); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(at && at.length >= 1, `heartbeat written before the reads: ${JSON.stringify(at)}`);
  assert.ok(applied());
  assert.deepEqual(s.st.ic, { known: 'unknown', minTokens: ka.IC_MIN_TOKENS_DEFAULT });
});

test('F7a: the gate\'s ok facts carry ic: true only where idle compaction may act', () => {
  const ok = (i, ic) => ka.pingDecision({ ...{ now: T0 + 57 * M, on: true, ended: false, interactive: true, idle: i, rec: { lastAt: i.key, status: 'idle' }, knobs: { enabled: true, minContext: 50000, maxPings: 2 }, componentOn: true, conf: ka.kaConfig({}), sessionPings: 0, rate: LOW_RATE, rateAgeMs: 1000, sessionModel: 'claude-haiku-5-5', prices: JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'defaults.json'), 'utf8')).stats.pricesPerMTok, expectedOut: 4 }, ic });
  const a = ok(idle(), IC('on'));
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.facts.ic, true);
  const b = ok(idle(), IC('off'));
  assert.equal(b.ok, true);
  assert.ok(!('ic' in b.facts));
  assert.ok(!('ic' in ok(idle(), undefined).facts));
});

test('F9: a throw inside the guard lets the call pass; a ledger agent\'s call passes while the agent list throws (no list read); a failing settings read leaves the session start unchanged', async () => {
  // a throw inside the guard
  let s;
  const out = {};
  s = setup({ forkImpl: async () => {
    const agents = s.st.life.ledger.agents;
    const had = agents.has;
    agents.has = () => { throw new Error('guard breaks'); };
    try { out.r = await tool(s, { tool: 'Bash', agentId: 'mf-x1' }); } finally { agents.has = had; }
    return OK(60000);
  } });
  await start(s);
  await turn(s, { ctx: 60000 });
  await fireAt(s, T0 + 54 * M);
  assert.equal(out.r.sent.length, 1, 'the call passed');
  // a ledger agent while the list throws
  const o2 = {};
  let t;
  t = setup({ forkImpl: async () => {
    const before = t.f.calls['agent.list'] || 0;
    o2.r = await tool(t, { tool: 'Bash', agentId: 'a1' });
    o2.lists = (t.f.calls['agent.list'] || 0) - before;
    return OK(60000);
  } });
  t.f.$.agent = { ...t.f.$.agent, list: async () => { t.f.calls['agent.list'] = (t.f.calls['agent.list'] || 0) + 1; throw new Error('list down'); } };
  await start(t);
  await turn(t, { ctx: 60000 });
  await runSpawn(t.hooks, t.f.$, Object.freeze(SUB), { agentId: 'a1', model: 'claude-haiku-5-5' });
  await turn(t, { agentId: 'a1', ctx: 30000 });
  await fireAt(t, T0 + 54 * M);
  assert.equal(o2.r.sent.length, 1);
  assert.equal(o2.lists, 0, 'the ledger knew it: no list read');
  // the settings read throws: the session start is the same
  const a = setup();
  const ra = await start(a);
  const setsA = JSON.stringify(a.f.sets);
  const b = setup();
  const read = b.f.$.settings.read;
  b.f.$.settings = { ...b.f.$.settings, read: async (x) => { if (x && x.key === 'idleCompaction') throw new Error('settings down'); return read(x); } };
  const rb = await start(b);
  assert.deepEqual(rb.returned, ra.returned);
  assert.deepEqual(rb.sent, ra.sent);
  assert.equal(JSON.stringify(b.f.sets), setsA);
  assert.equal(b.st.ic.known, 'unknown');
});

// ---------------------------------------------------------------- 4. the texts

test('texts: nothing calls the ping tool-less; the code says what is true', () => {
  for (const f of ['lib/keepalive.mjs', 'hooks/hooks.json', 'lib/compat.mjs', 'hooks/mod.mjs']) {
    const t = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.ok(!/tool-less/i.test(t.replace(/-p --resume, tool-less/g, '')), `${f}: tool-less`);
  }
  const k = fs.readFileSync(path.join(ROOT, 'lib', 'keepalive.mjs'), 'utf8');
  assert.match(k, /refuses every tool call of such a fork/);
  assert.match(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8'), /one fork \(its tool calls refused\)/);
  assert.match(fs.readFileSync(path.join(ROOT, 'lib', 'compat.mjs'), 'utf8'), /one fork \(its tool calls refused\)/);
});

// ---------------------------------------------------------------- 5. the record of idle compactions seen (read by the doctor)

const IC_FILE = '/data/keepalive/ic-2.1.330.json';
const icFiles = (s) => Object.keys(s.f.written).filter((k) => /keepalive\/ic-/.test(k));

test('ic record: one compaction seen during an idle writes { v: 1, fired, lastAt } for the engine version (a count and a time only); the next adds one', async () => {
  const s = await armedAt({ files: { [IC_FILE]: JSON.stringify({ v: 1, fired: 4, lastAt: 7 }) } });
  now = T0 + 54 * M + 300;
  await compact(s, { trigger: 'auto' });
  await settle();
  const rec = JSON.parse(s.f.written[IC_FILE]);
  assert.deepEqual(Object.keys(rec).sort(), ['fired', 'lastAt', 'v']);
  assert.deepEqual([rec.v, rec.fired, rec.lastAt], [1, 5, now]);
  // a first record where there was none
  const t = await armedAt();
  now = T0 + 54 * M + 300;
  await compact(t, { trigger: 'auto' });
  await settle();
  assert.deepEqual(JSON.parse(t.f.written[IC_FILE]), { v: 1, fired: 1, lastAt: now });
  // a damaged record starts counting again
  const d = await armedAt({ files: { [IC_FILE]: '{{{' } });
  now = T0 + 54 * M + 300;
  await compact(d, { trigger: 'auto' });
  await settle();
  assert.equal(JSON.parse(d.f.written[IC_FILE]).fired, 1);
});

test('ic record: nothing is written for a manual compaction, an agent\'s, one with a turn open or one with no idle; the same idle is counted once', async () => {
  const s = await armedAt();
  now = T0 + 54 * M + 300;
  await compact(s, { trigger: 'manual' });
  await compact(s, { trigger: 'auto', agentId: 'a1' });
  await settle();
  assert.ok(!(IC_FILE in s.f.written), 'manual and agent compactions are not idle compactions');
  await compact(s, { trigger: 'auto' });
  await compact(s, { trigger: 'auto' });
  await settle();
  assert.equal(JSON.parse(s.f.written[IC_FILE]).fired, 1, 'the idle already saw a compaction: a second event of it does not count');
  const t = setup();
  await start(t);
  await compact(t, { trigger: 'auto' });
  await settle();
  assert.ok(!(IC_FILE in t.f.written), 'no idle period');
  assert.equal(icFiles(t).length, 0);
});

test('ic record: a compaction the plugin\'s own handler skipped (it waits one round after a tool round) is not counted; the one that goes through afterwards is', async () => {
  const toolRound = (n = 30) => {
    const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
    for (let i = 0; i < n; i++) {
      msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_m${i}`, tool: 'Bash', input: { command: `make ${i}` } }], handle: `a${i}` });
      msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_m${i}`, isError: false, text: `result ${i}\n${'x'.repeat(30000)}` }], handle: `u${i}` });
    }
    return Object.freeze(msgs.map((m) => Object.freeze(m)));
  };
  const s = await armedAt({ files: { '/data/config.json': JSON.stringify({ version: 2, window: { tokens: 333000 } }) } });
  now = T0 + 54 * M + 300;
  const skipped = await s.hooks['session.compact'](s.f.$, Object.freeze({ trigger: 'auto', messages: toolRound() }), async () => ({ messages: [] }));
  await settle();
  assert.equal(typeof skipped.skip, 'string', 'the handler waited one round: a skip');
  assert.ok(!(IC_FILE in s.f.written), 'a skipped compaction is not counted');
  const ok = await s.hooks['session.compact'](s.f.$, Object.freeze({ trigger: 'auto', messages: toolRound(31) }), async () => ({ messages: [] }));
  await settle();
  assert.equal(typeof ok.skip, 'undefined');
  assert.equal(JSON.parse(s.f.written[IC_FILE]).fired, 1, 'the compaction that went through counts once');
});

test('ic record: a failed, a hanging or an unreadable record changes nothing the keep-alive decides (the compaction result, the ic-seen event and the stop are as without it)', async () => {
  const run = async (mode) => {
    const s = setup();
    const w = s.f.$.fs.write;
    const r = s.f.$.fs.read;
    s.f.$.fs = { ...s.f.$.fs, write: async (p, t) => (/keepalive\/ic-/.test(p) ? (mode === 'write-throws' ? Promise.reject(new Error('disk full')) : mode === 'write-hangs' ? new Promise(() => {}) : w(p, t)) : w(p, t)), read: async (p, o) => (/keepalive\/ic-/.test(p) && mode === 'read-throws' ? Promise.reject(new Error('gone')) : r(p, o)) };
    await start(s);
    await turn(s, { ctx: BIG });
    now = T0 + 54 * M + 300;
    const out = await compact(s, { trigger: 'auto' });
    await settle();
    const ev = kaEvents(s);
    return { out, seen: ev.filter((x) => x.action === 'ic-seen').length, stop: ev.some((x) => x.action === 'stop' && x.reason === 'idle-compaction'), live: live(s).length, rec: s.f.written[IC_FILE] };
  };
  const base = await run('ok');
  assert.equal(JSON.parse(base.rec).fired, 1);
  for (const mode of ['write-throws', 'write-hangs', 'read-throws']) {
    const x = await run(mode);
    assert.deepEqual(x.out, base.out, mode);
    assert.deepEqual([x.seen, x.stop, x.live], [base.seen, base.stop, base.live], mode);
  }
});

test('ic record: the net guard and the doctor\'s net text do not read the record as a session summary (keepalive folder listing skips ic-*)', () => {
  const text = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  assert.match(text, /!\/\^ic-\/\.test\(f\.name\)/);
  assert.match(fs.readFileSync(path.join(ROOT, 'scripts', 'doctor.mjs'), 'utf8'), /!x\.startsWith\('ic-'\)/);
});

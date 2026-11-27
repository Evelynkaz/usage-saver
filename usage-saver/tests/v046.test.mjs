// 0.4.6: the fixes from the first long-session replay (items 1-3; evidence a replay of long sessions). Each test
// names its item; the defect tests fail on 0.4.5.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../hooks/mod.mjs';
import * as L from '../lib/ledger.mjs';
import * as kaLib from '../lib/keepalive.mjs';
import * as compactLib from '../lib/compact.mjs';
import * as io from '../lib/node-io.mjs';
import * as doctor from '../scripts/doctor.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, tmpDir, rm, isolatedEnv } from './helpers.mjs';
import { fake, capture, runStart } from './mod-fake.mjs';

const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const REPORT = 'usage-saver stats v2 · session sess-1\n';
const ABORTED = 'usage-saver: $.process.run(node) aborted';

// The turn a command is dispatched under: `next` with the turn's signal (the engine's next.signal).
function turn() {
  const ac = new AbortController();
  const sent = [];
  const next = Object.assign(async (x) => (sent.push(x), { text: 'markdown ran' }), { signal: ac.signal });
  return { ac, next, sent };
}

// The hook's `$`: its process.run lives until the turn's signal aborts, then rejects as the engine does.
function killedBy(signal, f) {
  const runs = [];
  f.$.process.run = (argv, init) => {
    runs.push({ argv, init });
    return new Promise((resolve, reject) => {
      const fire = () => reject(new Error(ABORTED));
      if (signal.aborted) fire();
      else signal.addEventListener('abort', fire, { once: true });
    });
  };
  return runs;
}

// The load's session.start `$` (the outside loop's): its process.run answers the report after `ms` real ms.
async function armed(hooks, { ms = 0, impl = null } = {}) {
  const r = fake({ env: ENV, hookEnv: { CLAUDE_PID: '4242', CLAUDE_PLUGIN_DATA: '/pdata' } });
  const runs = [];
  r.$.process.run = async (argv, init) => {
    runs.push({ argv, init });
    if (impl) return impl(argv, init);
    if (ms) await settle(ms);
    return { stdout: REPORT, stderr: '', exitCode: 0 };
  };
  await runStart(hooks, r.$);
  return { r, runs };
}

const statsEvent = (args = '--by-agent') => Object.freeze({ command: 'usage-saver:stats', args, origin: { kind: 'composer' }, presentation: {} });

test('item 1: an interrupt kills the hook\'s own run; the outside loop runs it again and its report is the answer (file written too)', async () => {
  mod.resetForTest(() => Date.now());
  const { hooks } = capture();
  const out = await armed(hooks);
  const f = fake({ env: ENV, hookEnv: { CLAUDE_PID: '4242', CLAUDE_PLUGIN_DATA: '/pdata' } });
  const t = turn();
  const hookRuns = killedBy(t.ac.signal, f);
  const p = hooks['command.run'](f.$, statsEvent(), t.next);
  await settle(5);
  t.ac.abort();
  const r = await p;
  assert.equal(t.sent.length, 0, 'the markdown fallback never runs');
  assert.match(r.text, /stats v2/);
  assert.equal(r.exitCode, 0);
  assert.equal(r.isTextDisplayOnly, true);
  assert.equal(hookRuns.length, 1);
  assert.equal(out.runs.length, 1, 'run once more, by the loop');
  assert.deepEqual(out.runs[0].argv, hookRuns[0].argv, 'the same argument vector');
  assert.equal(out.runs[0].init.stdin, '--by-agent', 'the arguments verbatim on stdin');
  assert.equal(out.runs[0].init.timeoutMs, hookRuns[0].init.timeoutMs);
  await settle(10);
  assert.match(out.r.written['/data/commands/stats.txt'], /run outside the interrupted turn[\s\S]*stats v2/);
});

test('item 1: a re-run longer than the grace: the answer names the file within the grace; the loop writes it when done', async () => {
  mod.resetForTest(() => Date.now());
  const { hooks } = capture();
  const out = await armed(hooks, { ms: 150 });
  const f = fake({ env: ENV, hookEnv: { CLAUDE_PID: '4242', CLAUDE_PLUGIN_DATA: '/pdata' } });
  const t = turn();
  killedBy(t.ac.signal, f);
  const p = hooks['command.run'](f.$, statsEvent(''), t.next);
  await settle(5);
  t.ac.abort();
  const t0 = Date.now();
  const r = await p;
  assert.ok(Date.now() - t0 < 140, 'answered within the grace (4 s engine time = 20 ms here)');
  assert.equal(r.exitCode, 1);
  assert.equal(r.isTextDisplayOnly, true);
  assert.match(r.text, /^the turn was interrupted while \/usage-saver:stats ran, so it runs again outside the turn: its output will be in \/data\/commands\/stats\.txt/);
  assert.match(r.text, /node \/plugin\/scripts\/stats\.mjs <arguments>/);
  assert.equal(r.interrupted, undefined, 'no internal field in the engine answer');
  assert.equal(out.r.written['/data/commands/stats.txt'], undefined, 'not yet');
  await settle(250);
  assert.match(out.r.written['/data/commands/stats.txt'], /stats v2/);
  assert.ok(mod.CMD_GRACE_MS < 5000, 'below the engine lingerMs (5 s after an interrupt the hook is dropped)');
});

test('item 1: no outside loop in this load: the interrupt answer says so with the terminal line; never the markdown', async () => {
  mod.resetForTest(() => Date.now());
  const { hooks } = capture();
  const f = fake({ env: ENV, hookEnv: { CLAUDE_PID: '4242' } });
  const t = turn();
  killedBy(t.ac.signal, f);
  const p = hooks['command.run'](f.$, Object.freeze({ command: 'usage-saver:doctor', args: '' }), t.next);
  await settle(5);
  t.ac.abort();
  const r = await p;
  assert.equal(t.sent.length, 0);
  assert.equal(r.exitCode, 1);
  assert.match(r.text, /interrupted while \/usage-saver:doctor ran, which stopped it\. Run it again when the session is idle, or in a terminal: node \/plugin\/scripts\/doctor\.mjs/);
});

test('item 1 kept: no interrupt = one run by the hook, the loop unused; the engine timeout ("still running after") is not run again', async () => {
  mod.resetForTest(() => Date.now());
  const { hooks } = capture();
  const out = await armed(hooks);
  const f = fake({ env: ENV, hookEnv: { CLAUDE_PID: '4242', CLAUDE_PLUGIN_DATA: '/pdata' } });
  const runs = [];
  f.$.process.run = async (argv, init) => (runs.push(argv), { stdout: REPORT, stderr: '', exitCode: 0 });
  const t = turn();
  const r = await hooks['command.run'](f.$, statsEvent(), t.next);
  assert.match(r.text, /stats v2/);
  assert.equal(runs.length, 1);
  assert.equal(out.runs.length, 0);
  f.$.process.run = async () => {
    throw new Error('usage-saver: $.process.run(node) aborted: still running after 60000ms');
  };
  const bad = await hooks['command.run'](f.$, statsEvent(), turn().next);
  assert.equal(bad.exitCode, 1);
  assert.match(bad.text, /could not run \(usage-saver: \$\.process\.run\(node\) aborted: still running after 60000ms\)/);
  assert.equal(out.runs.length, 0);
});

test('item 1: a bare "aborted" with no signal to follow counts as the interrupt; a loop whose own run is cut is not used again', async () => {
  mod.resetForTest(() => Date.now());
  const { hooks } = capture();
  let cut = true;
  const out = await armed(hooks, { impl: async () => (cut ? Promise.reject(new Error(ABORTED)) : { stdout: REPORT, stderr: '', exitCode: 0 }) });
  const f = fake({ env: ENV, hookEnv: { CLAUDE_PID: '4242', CLAUDE_PLUGIN_DATA: '/pdata' } });
  f.$.process.run = async () => {
    throw new Error(ABORTED);
  };
  const plain = async () => ({ text: 'markdown ran' });
  const r1 = await hooks['command.run'](f.$, statsEvent(), plain);
  assert.equal(out.runs.length, 1, 'the loop tried');
  assert.match(r1.text, /which stopped it/);
  cut = false;
  const r2 = await hooks['command.run'](f.$, statsEvent(), plain);
  assert.equal(out.runs.length, 1, 'a cut loop is not tried again in this load');
  assert.match(r2.text, /which stopped it/);
});

test('item 1: /usage-saver:agents dispatched as its turn is interrupted is served by the outside loop', async () => {
  mod.resetForTest(() => Date.now());
  const { hooks } = capture();
  const out = await armed(hooks);
  const before = out.r.calls['agent.list'] || 0;
  const f = fake({ env: ENV });
  const t = turn();
  // The engine fails the hook's `$` calls under the aborted signal (0.4.6 fix 1 RR F1: a view that finished is the
  // answer, so the cut list read is what sends it to the loop).
  f.$.agent.list = async () => {
    throw new Error('usage-saver: $.agent.list() aborted');
  };
  t.ac.abort();
  const r = await hooks['command.run'](f.$, Object.freeze({ command: 'usage-saver:agents', args: '' }), t.next);
  assert.equal(t.sent.length, 0);
  assert.equal(r.exitCode, 0);
  assert.ok((out.r.calls['agent.list'] || 0) > before, 'the loop\'s $ listed the agents');
  assert.doesNotMatch(r.text, /interrupted/);
});

// ---------------------------------------------------------------- item 2

const M = 60000;
const T0 = Date.UTC(2026, 10, 26, 12, 0, 0);
const H = 60 * M;
const U = (ctx) => ({ in: 10, cr: ctx - 1010, cw: 1000, cw5: 0, cw1: 1000, out: 50 });
const teammate = (id, name, status = 'idle') => ({ id, name, kind: 'in_process_teammate', type: 'teammate', status, description: 'zone' });

test('item 2: a teammate missing from two list reads (5 s apart) is ended (gone): a last tool_use stop or a request cut mid-way no longer reads running / in use', () => {
  const led = L.createLedger();
  L.noteList(led, [teammate('am1', 'm1'), teammate('am2', 'm2')], T0);
  // m1: its last request went on with a tool call (the long-session replay case a); m2: shut down mid-request (case b).
  L.noteRequestStart(led, 'am1', { model: 'claude-mythos-5-2' }, T0 + M);
  L.noteRequestEnd(led, 'am1', { u: U(390000), model: 'claude-mythos-5-2', stop: 'tool_use', startMs: T0 + M, now: T0 + 2 * M, isTeammate: true });
  L.noteRequestStart(led, 'am2', { model: 'claude-mythos-5-2' }, T0 + 2 * M);
  assert.equal(led.agents.get('am1').status, 'running');
  assert.equal(led.agents.get('am2').inFlight, true);
  // The replacements are listed; the old generation is not.
  const next = [teammate('am1-z1', 'm1-z1', 'running'), teammate('am2-z1', 'm2-z1', 'running')];
  L.noteList(led, next, T0 + 3 * M);
  assert.equal(led.agents.get('am1').gone, false, 'one read is not enough');
  L.noteList(led, next, T0 + 3 * M + 2000);
  assert.equal(led.agents.get('am1').gone, false, 'a second read within 5 s of the first miss is the same read');
  L.noteList(led, next, T0 + 3 * M + 6000);
  // 0.4.6 fix 1 (RL F1): m2's request is open and under OPEN_MS old: never gone on list misses alone (the list can
  // miss a loop mid-request); a miss once the request is OPEN_MS old (stale by then) makes it gone.
  assert.equal(led.agents.get('am2').gone, false, 'a request open under OPEN_MS: not gone');
  assert.equal(led.agents.get('am1').gone, true);
  L.noteList(led, next, T0 + 2 * M + L.OPEN_MS);
  for (const id of ['am1', 'am2']) {
    const r = led.agents.get(id);
    assert.equal(r.gone, true, id);
    assert.equal(r.status, 'ended', id);
    assert.equal(r.inFlight, false, id);
  }
  const now = T0 + 3 * H;
  const rows = L.agentRows(led, now, null);
  const m1 = rows.find((r) => r.id === 'am1');
  assert.equal(m1.status, 'ended');
  assert.equal(m1.gone, true);
  assert.notEqual(m1.cache, 'in-use');
  assert.equal(m1.wakeShown, false, 'a teammate that left cannot be woken: no wake / successor figure');
  const text = L.formatAgents(rows, { now });
  const line = text.split('\n').find((l) => l.startsWith('m1 '));
  assert.match(line, /ended \(gone\)/);
  assert.doesNotMatch(line, /in use|running/);
  assert.match(text, /ended \(gone\) = no longer in the engine's agent list/);
  assert.doesNotMatch(text, /lapsed: .*m1 /, 'no wake advice line for a gone teammate');
});

test('item 2: GONE_MS after the first miss with no second read; listed again or a new request: live again; never listed: never gone', () => {
  const led = L.createLedger();
  L.noteList(led, [teammate('am3', 'm3', 'running')], T0);
  L.noteList(led, [], T0 + M);
  const r = led.agents.get('am3');
  assert.equal(r.gone, false);
  assert.equal(L.goneNow(r, T0 + M + L.GONE_MS - 1), false);
  assert.equal(L.goneNow(r, T0 + M + L.GONE_MS), true);
  assert.equal(L.agentRows(led, T0 + 12 * M, null).find((x) => x.id === 'am3').status, 'ended');
  L.noteList(led, [teammate('am3', 'm3', 'idle')], T0 + 13 * M);
  assert.equal(L.goneNow(r, T0 + 13 * M), false, 'listed again');
  L.noteList(led, [], T0 + 14 * M);
  L.noteList(led, [], T0 + 15 * M);
  assert.equal(r.gone, true);
  L.noteRequestStart(led, 'am3', {}, T0 + 16 * M);
  assert.equal(r.gone, false, 'a new request (a resume) makes it live');
  assert.equal(L.cacheState(r, T0 + 17 * M).state, 'in-use');
  // A loop the engine never listed (a workflow's): reads do not end it.
  L.noteRequestStart(led, 'wf1', {}, T0 + 16 * M);
  L.noteList(led, [], T0 + 17 * M);
  L.noteList(led, [], T0 + 18 * M);
  assert.equal(led.agents.get('wf1').gone, false);
});

test('item 2: "in use" only while the open request (or tool round) started under OPEN_MS ago; past it stale (no end seen), cache from the last completed request', () => {
  const led = L.createLedger();
  L.noteRequestStart(led, 'a1', {}, T0);
  L.noteRequestEnd(led, 'a1', { u: U(200000), stop: 'end_turn', startMs: T0, now: T0 + M });
  L.noteRequestStart(led, 'a1', {}, T0 + 20 * M);
  const r = led.agents.get('a1');
  assert.equal(L.openState(r, T0 + 25 * M), 'in-use');
  assert.equal(L.cacheState(r, T0 + 25 * M).state, 'in-use');
  assert.equal(L.openState(r, T0 + 30 * M), 'stale');
  const cs = L.cacheState(r, T0 + 30 * M);
  assert.equal(cs.state, 'warm', 'judged from the last completed request: started at T0, 1h TTL');
  assert.equal(cs.idleMs, 30 * M);
  assert.equal(L.cacheState(r, T0 + 2 * H).state, 'lapsed');
  assert.equal(cs.stale, true);
  const row = L.agentRows(led, T0 + 30 * M, null).find((x) => x.id === 'a1');
  assert.equal(row.status, 'stale');
  assert.match(L.formatAgents([row], { now: T0 + 30 * M }), /stale \(no end seen\)/);
  // A tool round: status running from a tool_use stop, stale OPEN_MS after that request's end.
  L.noteRequestEnd(led, 'a1', { u: U(210000), stop: 'tool_use', startMs: T0 + 20 * M, now: T0 + 31 * M });
  assert.equal(L.cacheState(r, T0 + 35 * M).state, 'in-use');
  assert.equal(L.openState(r, T0 + 41 * M), 'stale');
  assert.equal(L.cacheState(r, T0 + 41 * M).state, 'warm', 'its last completed request started at +20 min (1h): warm');
});

test('item 2: the mirror keeps gone / missingSince / pendingStart / runningAt; the keep-alive gate stops on a gone teammate (fix 1 RR F2: not on a subagent)', () => {
  const led = L.createLedger();
  L.noteList(led, [teammate('am1', 'm1', 'running')], T0);
  L.noteRequestStart(led, 'a2', {}, T0 + M);
  L.noteList(led, [], T0 + 2 * M);
  L.noteList(led, [], T0 + 3 * M);
  const back = L.fromMirror(JSON.parse(JSON.stringify(L.toMirror(led, { now: T0 + 3 * M }))));
  assert.equal(back.ledger.agents.get('am1').gone, true);
  assert.equal(back.ledger.agents.get('a2').pendingStart, T0 + M);
  assert.equal(back.ledger.agents.get('a2').runningAt, T0 + M);
  assert.equal(L.openState(back.ledger.agents.get('a2'), T0 + 20 * M), 'stale');
  const rec = { id: 'a9', kind: 'subagent-resumed', ctx: 300000, lastAt: T0, lastEndAt: T0 + M, ttl: '1h', status: 'ended', lastStop: 'end_turn', gone: true };
  const idle = kaLib.newIdle(rec, { now: T0 + M, kind: 'subagent-resumed' });
  const g = { on: true, ended: false, interactive: true, idle, rec, knobs: { enabled: true, maxPings: 2, minContext: 50000 }, componentOn: true, netPaused: false, turnOpen: false, conf: kaLib.kaConfig({}), now: T0 + 55 * M };
  // 0.4.6 fix 1 (RR F2): `gone` gates teammates only; this resumable subagent keeps its 0.4.5 keep-alive.
  assert.notEqual(kaLib.pingDecision(g).reason, 'gone');
  assert.equal(kaLib.pingDecision({ ...g, rec: { ...rec, kind: 'teammate' }, idle: { ...idle, kind: 'teammate' } }).reason, 'gone');
});

test('item 2 (mod): /usage-saver:agents over the engine\'s list: a replaced teammate reads ended (gone) after two reads, not running / in use', async () => {
  let now = T0;
  mod.resetForTest(() => now);
  const { hooks } = capture();
  const agents = [teammate('am1', 'm1', 'running')];
  const f = fake({ env: ENV, agents });
  await runStart(hooks, f.$);
  await mod.serveAgents(f.$, '--json');
  agents.splice(0, 1, teammate('am1-z1', 'm1-z1', 'running'));
  now += 5 * M;
  await mod.serveAgents(f.$, '--json');
  now += 6000;
  const rows = JSON.parse((await mod.serveAgents(f.$, '--json')).text).agents;
  const old = rows.find((r) => r.id === 'am1');
  assert.equal(old.status, 'ended');
  assert.equal(old.gone, true);
  assert.notEqual(old.cache, 'in-use');
  assert.equal(rows.find((r) => r.id === 'am1-z1').status, 'running');
});

// ---------------------------------------------------------------- item 3

const W433 = { ...ENV, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '433000', CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' };
// 0.5.0 WP3 D4 (setup moved): STANDARD's rotate-long-agents 400k note and advice left with the window; these tests report
// thresholds at the compaction point, so the 400k thresholds come from a user's rule of the same id.
const ROT400 = { '/data/policy.json': JSON.stringify({ version: 1, rules: [{ id: 'rotate-long-agents', when: { kind: ['teammate', 'subagent-resumed'] }, set: { 'rotate.adviceAtContext': 400000, 'rotate.noteAtContext': [400000] } }] }) };
// An r10 teammate (Opus 4.8): STANDARD's rotate-long-agents 400k applies (4a turned it off for r025 teammates).
const mythosTeammate = (id = 'am1') => ({ ...L.emptyRecord(id), name: 'm1', kind: 'teammate', type: 'teammate', model: 'claude-opus-4-8', effort: 'max', ctx: 300000, requests: 40, contextWindow: 1000000 });

// 0.4.6 item 3, REVISED by the lead (report only, no clamp): a threshold at or above the compaction point is a
// legitimate off-switch; the plugin must not switch it on.
test('item 3 (report only): at a 433k window a teammate\'s 400k note and advice thresholds stay as resolved (they never fire); rotate/above-firing-point logged once per agent', async () => {
  let now = T0;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const f = fake({ env: W433, files: ROT400 });
  await runStart(hooks, f.$);
  const rec = mythosTeammate();
  const k = await mod.lifeKnobs(f.$, st, rec, 'teammate', now);
  assert.ok(k, 'the teammate cell is active');
  assert.deepEqual(k.noteAt, [400000], 'not clamped');
  assert.equal(k.rotateAt, 400000, 'not clamped');
  assert.equal(k.clamped, undefined);
  now += 60000;
  await mod.lifeKnobs(f.$, st, { ...rec, ctx: 350000, requests: 60 }, 'teammate', now);
  const evs = [...st.life.events, ...Object.values(f.written).join('\n').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return {}; } })].filter((x) => x.component === 'rotate');
  assert.deepEqual(evs.map((x) => x.action), ['above-firing-point'], 'once per agent; no clamped event');
  assert.equal(evs[0].window, 433000);
  assert.equal(evs[0].point, 400000);
  assert.ok(evs[0].thresholds.some((x) => x.knob === 'rotate.noteAtContext' && x.value[0] === 400000 && x.above[0] === 400000));
  assert.ok(evs[0].thresholds.some((x) => x.knob === 'rotate.adviceAtContext' && x.value === 400000 && /rotate-long-agents/.test(String(x.rule))));
  // Nothing fires below the compaction point that did not fire in 0.4.5.
  assert.equal(L.dueNote({ ...rec, ctx: 380000 }, k.noteAt), null);
  // Another agent: its own event.
  await mod.lifeKnobs(f.$, st, mythosTeammate('am9'), 'teammate', now);
  assert.equal(st.life.events.filter((x) => x.component === 'rotate' && x.action === 'above-firing-point').length, 2);
});

test('item 3 (report only): no window switch: the model\'s own window decides (a 200k model: 167k); unknown window or thresholds below the point: nothing reported', async () => {
  const st = mod.resetForTest(() => T0);
  const { hooks } = capture();
  const f = fake({ env: { ...ENV, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' }, files: ROT400 });
  await runStart(hooks, f.$);
  delete f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  const small = { ...mythosTeammate('am2'), contextWindow: 200000 };
  const k = await mod.lifeKnobs(f.$, st, small, 'teammate', T0);
  assert.deepEqual(k.noteAt, [400000], 'as resolved');
  const ev = st.life.events.filter((x) => x.component === 'rotate');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].action, 'above-firing-point');
  assert.equal(ev[0].point, 167000);
  const none = { ...mythosTeammate('am3'), contextWindow: null };
  const k2 = await mod.lifeKnobs(f.$, st, none, 'teammate', T0);
  assert.deepEqual(k2.noteAt, [400000], 'no window known: as resolved');
  assert.equal(st.life.events.filter((x) => x.component === 'rotate').length, 1, 'no window known: nothing reported');
  assert.deepEqual(compactLib.aboveFiringPoint([250000, 300000], 400000), []);
  assert.deepEqual(compactLib.aboveFiringPoint([250000, 400000], 400000), [400000], 'at the point counts: it never fires');
  assert.deepEqual(compactLib.aboveFiringPoint(null, 400000), []);
  assert.equal(compactLib.compactionPoint(433000), 400000);
  assert.equal(compactLib.compactionPoint(undefined), null);
  assert.equal(compactLib.clampThreshold, undefined, 'no clamp');
  assert.equal(compactLib.aboveFiringPointLine('rotate.noteAtContext', [250000, 400000], 400000), 'rotate.noteAtContext at 400k (of 250k/400k) is at or above the compaction point (window - 33k = 400k): it never fires, so it is effectively off; set it below 400k to use it');
});

test('item 3 (report only): the doctor row names the rules whose thresholds never fire at the window in force; profile set warns in the same words and writes the value as asked', () => {
  const pol = io.loadPolicies({ dataDir: null });
  // 0.5.0 WP3 D4 (setup moved): STANDARD no longer has rules at or above the compaction point; STRONG's own 400k rules stand in.
  const r = io.loadConfig({ dataDir: null, env: { USAGE_SAVER_PROFILE: 'strong' } });
  const row = doctor.contextThresholdsRow({ raw: '433000', source: 'environment', cfg: r.config, explicit: r.explicit, pol });
  assert.equal(row[0], 'ok', '0.4.6 fix 1 FF4: the shipped profile\'s own: listed, no note');
  assert.equal(row[1], 'context thresholds');
  assert.match(row[2], /window 433k \(CLAUDE_CODE_AUTO_COMPACT_WINDOW, environment\): the engine compacts at 400k: /);
  assert.match(row[2], /handoff-note: rotate\.noteAtContext at 400k \(of 250k\/400k\) is at or above the compaction point \(window - 33k = 400k\): it never fires, so it is effectively off; set it below 400k to use it/);
  assert.match(row[2], /rotate-advice: rotate\.adviceAtContext at 400k is at or above the compaction point/);
  assert.doesNotMatch(row[2] + row[3], /clamp|plugin acts at| -> /);
  assert.equal(row[3], null);
  const big = doctor.contextThresholdsRow({ raw: '1000000', cfg: r.config, explicit: r.explicit, pol });
  assert.equal(big[0], 'ok');
  assert.equal(doctor.contextThresholdsRow({ raw: undefined, cfg: r.config, explicit: r.explicit, pol })[0], 'ok');
  const base = tmpDir('ms-v046-');
  try {
    const data = path.join(base, 'data');
    fs.mkdirSync(data, { recursive: true });
    const run = (args, extra = {}) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'profile.mjs'), '--data', data, ...args], { encoding: 'utf8', env: isolatedEnv(base, extra) });
    const out = run(['set', 'rotate.noteAtContext', '600000'], { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '433000' });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /warning: rotate\.noteAtContext at 600k is at or above the compaction point \(window - 33k = 400k\): it never fires, so it is effectively off; set it below 400k to use it \(window 433000, in force in this process\)/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8')).rotate.noteAtContext, 600000, 'written as asked');
    const low = run(['set', 'rotate.noteAtContext', '300000'], { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '433000' });
    assert.doesNotMatch(low.stdout, /compaction point/);
  } finally {
    rm(base);
  }
});

// ---- item 4a: shipped defaults follow the long-session replay (three analyses) ----
import * as core from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import { DEFAULTS } from './helpers.mjs';
import { shippedPolicies } from './policy-grid.mjs';

const OVERLAY_RAW4 = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'examples', 'max-measured.overlay.json'), 'utf8'));
const OVERLAY4 = policy.validatePolicy(OVERLAY_RAW4, 'policy.json');
function cell4(facts, overlay = null) {
  const r = core.resolveConfig({ defaults: DEFAULTS, env: {} });
  const c = policy.makeCell(facts, r.config);
  const res = policy.resolveCell({ cell: c, cfg: r.config, defaults: DEFAULTS, explicit: r.explicit, shipped: shippedPolicies(), overlay });
  return (k) => [res.knobs[k].value, res.knobs[k].source];
}

test('item 4a: max-measured overlay: stub-auto for the main kinds only, with the long-session replay basis; Mythos teammates and one-shot subagents keep the native summary; Fable/Mythos seats get no rotation note or advice, Opus seats keep 300k', () => {
  assert.deepEqual([OVERLAY4.rejected, OVERLAY4.errors], [false, []]);
  const stub = OVERLAY_RAW4.rules.find((r) => r.id === 'stub-auto');
  assert.deepEqual(stub.when.kind, ['main-interactive', 'main-headless']);
  assert.match(stub.basis, /a replay of long sessions/);
  assert.match(stub.basis, /the stub cost more than the native summary/);
  for (const kind of ['teammate', 'subagent-oneshot']) assert.deepEqual(cell4({ model: 'claude-mythos-5-2', kind, effort: 'max' }, OVERLAY4)('compaction.onAuto')[0], 'native', kind);
  for (const kind of ['main-interactive', 'main-headless']) assert.deepEqual(cell4({ model: 'claude-mythos-5-2', kind, effort: 'max' }, OVERLAY4)('compaction.onAuto'), ['stub', 'policy.json:stub-auto'], kind);
  const seat = cell4({ model: 'claude-mythos-5-2', kind: 'teammate', effort: 'max', name: 'm2-z1' }, OVERLAY4);
  assert.deepEqual([seat('rotate.noteAtContext'), seat('rotate.adviceAtContext')], [[null, 'policy.json:team-seats-r025-no-rotate'], [null, 'policy.json:team-seats-r025-no-rotate']]);
  assert.deepEqual(seat('resume.adviceMinContext')[0], 150000, 'the wake-vs-successor line stays');
  const challenger = cell4({ model: 'claude-fable-5-2', kind: 'teammate', name: 'r5-x' }, OVERLAY4);
  assert.equal(challenger('rotate.noteAtContext')[0], null);
  const opusSeat = cell4({ model: 'claude-opus-5-5', kind: 'teammate', name: 'm3-z2' }, OVERLAY4);
  assert.deepEqual([opusSeat('rotate.noteAtContext'), opusSeat('rotate.adviceAtContext')], [[300000, 'policy.json:team-members'], [300000, 'policy.json:team-members']]);
});

test('item 4a: STANDARD: no rotation note or advice for r025 (Fable/Mythos) teammates; Opus teammates keep 300k, r025 resumed subagents and other classes keep theirs', () => {
  for (const model of ['claude-mythos-5-2', 'claude-fable-5-2']) {
    const t = cell4({ model, kind: 'teammate', effort: 'max' });
    assert.deepEqual([t('rotate.noteAtContext'), t('rotate.adviceAtContext')], [[null, 'standard:rotate-off-r025-teammates'], [null, 'standard:rotate-off-r025-teammates']], model);
    assert.equal(t('resume.adviceMinContext')[0], 150000);
    assert.deepEqual(cell4({ model, kind: 'subagent-resumed' })('rotate.noteAtContext')[0], null, `${model} resumed: the 400k mark left STANDARD with the window (0.5.0 WP3 D4; was [400000])`);
  }
  assert.deepEqual(cell4({ model: 'claude-opus-5-5', kind: 'teammate' })('rotate.noteAtContext')[0], [300000]);
  assert.deepEqual(cell4({ model: 'claude-opus-4-8', kind: 'teammate' })('rotate.noteAtContext')[0], null, '0.5.0 WP3 D4: was [400000]');
  const rule = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'policy.standard.json'), 'utf8')).rules.find((r) => r.id === 'rotate-off-r025-teammates');
  assert.match(rule.basis, /the long-session replay/);
});

// ---- item 4c: discarded summary precomputes ----
import { runStep, modLines, apiFor } from './mod-fake.mjs';

const roundEnd4 = (n = 30, size = 30000) => {
  const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
  for (let i = 0; i < n; i++) {
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_m${i}`, tool: 'Bash', input: { command: `make ${i}` } }], handle: `a${i}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_m${i}`, isError: false, text: `result ${i}\n${'x'.repeat(size)}` }], handle: `u${i}` });
  }
  return Object.freeze(msgs.map((m) => Object.freeze(m)));
};
// 0.5.0 WP3 (setup moved): the one-round wait is bounded by the firing point in force; the plugin window of 333000 (Haiku) gives it one.
const WIN4 = JSON.stringify({ version: 2, window: { tokens: 333000 } });
async function setup4({ cfg = WIN4 } = {}) {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: ENV, files: cfg ? { '/data/config.json': cfg } : {}, model: 'claude-haiku-5-5' });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
  await runStep(hooks, f.$, Object.freeze({ turnId: 't0', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage: { input_tokens: 2000, output_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 500 } });
  return { st, hooks, f };
}
async function compact4(s, e) {
  const sent = [];
  apiFor(s.f.$, e);
  const result = Object.freeze({ messages: [], tokensBefore: 1, tokensAfter: 1 });
  const returned = await s.hooks['session.compact'](s.f.$, e, async (x) => (sent.push(x), result));
  return { sent, returned, result };
}
const cev4 = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'compaction');

test('item 4c: a loop whose compaction is native and whose summary the engine precomputed is not put off at the next auto check (the wait would discard the precomputed summary); without a precompute the one-round wait stays', async () => {
  const s = await setup4();
  const pre = Object.freeze({ trigger: 'precompute', messages: roundEnd4(29) });
  const p = await compact4(s, pre);
  assert.equal(p.sent[0], pre, 'the engine precomputes its summary');
  const e = Object.freeze({ trigger: 'auto', messages: roundEnd4(30) });
  const a = await compact4(s, e);
  assert.equal(a.sent[0], e, 'the summary at once, with the identical event');
  assert.equal(a.returned, a.result);
  const ev = cev4(s).at(-1);
  assert.deepEqual([ev.action, ev.trigger, ev.precomputeKept], ['native', 'auto', true]);
  // That answer clears it: the next round's check may wait once again.
  const b = await compact4(s, Object.freeze({ trigger: 'auto', messages: roundEnd4(32) }));
  assert.equal(b.sent.length, 0);
  assert.equal(cev4(s).at(-1).action, 'skip-after-tool-round');
  // Control: no precompute, the wait as in 0.4.0.
  const c = await setup4();
  const c1 = await compact4(c, Object.freeze({ trigger: 'auto', messages: roundEnd4(30) }));
  assert.equal(c1.sent.length, 0);
  assert.equal(typeof c1.returned.skip, 'string');
  // A stub loop is unchanged: its precompute is skipped by the plugin (stub-planned), then the cut waits once.
  const t = await setup4({ cfg: JSON.stringify({ version: 2, window: { tokens: 333000 }, compaction: { onAuto: 'stub' } }) });
  const t1 = await compact4(t, Object.freeze({ trigger: 'precompute', messages: roundEnd4(29) }));
  assert.equal(t1.sent.length, 0);
  assert.equal(cev4(t).at(-1).action, 'precompute-skip');
  const t2 = await compact4(t, Object.freeze({ trigger: 'auto', messages: roundEnd4(30) }));
  assert.equal(typeof t2.returned.skip, 'string');
  assert.equal(cev4(t).at(-1).action, 'cut-after-reply');
});

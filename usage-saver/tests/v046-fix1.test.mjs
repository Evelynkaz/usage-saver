// 0.4.6 fix round 1 (FINDINGS-0.4.6.md, "Lead decisions for fix round 1"). Each test names its finding id; the
// defect tests fail on the tree before the round (.snapshots/pre-0.4.6-fix1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as L from '../lib/ledger.mjs';
import * as kaLib from '../lib/keepalive.mjs';
import * as core from '../lib/core.mjs';
import { ROOT } from './helpers.mjs';
import { fake, capture, runStart } from './mod-fake.mjs';

const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const REPORT = 'usage-saver stats v2 · session sess-1\n';
const ABORTED = 'usage-saver: $.process.run(node) aborted';
const M = 60000;
const T0 = Date.UTC(2026, 10, 26, 12, 0, 0);
// 0.5.0 WP3 (setup moved): STANDARD sets no window and no 400k rotation thresholds any more. These tests get the plugin's own window from the
// keep-window example overlay's two rules, and the 400k thresholds from a user's rule of the id the shipped one had.
const KEEP_RULES = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json'), 'utf8')).rules;
const KEEP_AND_ROT400 = { '/data/policy.json': JSON.stringify({ version: 1, rules: [...KEEP_RULES, { id: 'rotate-long-agents', when: { kind: ['teammate', 'subagent-resumed'] }, set: { 'rotate.adviceAtContext': 400000, 'rotate.noteAtContext': [400000] } }] }) };
const WIN_CFG = { '/data/config.json': JSON.stringify({ version: 2, window: { tokens: 333000 } }) };

function turn() {
  const ac = new AbortController();
  const sent = [];
  const next = Object.assign(async (x) => (sent.push(x), { text: 'markdown ran' }), { signal: ac.signal });
  return { ac, next, sent };
}

// The load's session.start `$` (the outside loop's); its process.run answers at once.
async function armed(hooks, impl = null) {
  const r = fake({ env: ENV, hookEnv: { CLAUDE_PID: '4242', CLAUDE_PLUGIN_DATA: '/pdata' } });
  const runs = [];
  r.$.process.run = async (argv, init) => {
    runs.push({ argv, init });
    return impl ? impl(argv, init) : { stdout: 'LOOP ' + REPORT, stderr: '', exitCode: 0 };
  };
  await runStart(hooks, r.$);
  return { r, runs };
}

const cmd = (which, args) => Object.freeze({ command: `usage-saver:${which}`, args, origin: { kind: 'composer' }, presentation: {} });

// ---------------------------------------------------------------- RR F1

test('RR F1: a run that finished while the turn\'s signal aborted is the answer; nothing runs again (a write is never done twice)', async () => {
  for (const [which, args] of [['profile', 'set-cell --kind teammate rotate.noteAtContext=300000'], ['doctor', 'reset spill'], ['stats', '--by-agent']]) {
    mod.resetForTest(() => Date.now());
    const { hooks } = capture();
    const out = await armed(hooks);
    const f = fake({ env: ENV, hookEnv: { CLAUDE_PID: '4242', CLAUDE_PLUGIN_DATA: '/pdata' } });
    const t = turn();
    const hookRuns = [];
    f.$.process.run = async (argv, init) => {
      hookRuns.push(init.stdin);
      t.ac.abort();
      return { stdout: 'HOOK ' + REPORT, stderr: '', exitCode: 0 };
    };
    const r = await hooks['command.run'](f.$, cmd(which, args), t.next);
    assert.equal(hookRuns.length, 1, which);
    assert.equal(out.runs.length, 0, `${which}: the loop does not run it again`);
    assert.match(r.text, /^HOOK /, which);
    assert.equal(r.exitCode, 0, which);
  }
});

test('RR F1: a write action cut by an interrupt is never run again; the answer says check first; a read is run again as before', async () => {
  for (const [which, args, check] of [
    ['profile', 'set-cell --kind teammate rotate.noteAtContext=300000', /\/usage-saver:profile show/],
    ['profile', '"reset" --all', /\/usage-saver:profile show/],
    ['profile', 'strong', /\/usage-saver:profile show/],
    ['doctor', 'reset --all', /\/usage-saver:doctor\b/],
  ]) {
    mod.resetForTest(() => Date.now());
    const { hooks } = capture();
    const out = await armed(hooks);
    const f = fake({ env: ENV, hookEnv: { CLAUDE_PID: '4242', CLAUDE_PLUGIN_DATA: '/pdata' } });
    const t = turn();
    f.$.process.run = () =>
      new Promise((resolve, reject) => {
        t.ac.signal.addEventListener('abort', () => reject(new Error(ABORTED)), { once: true });
        setTimeout(() => t.ac.abort(), 2);
      });
    const r = await hooks['command.run'](f.$, cmd(which, args), t.next);
    await settle(10);
    assert.equal(out.runs.length, 0, `${which} ${args}: not run again`);
    assert.equal(t.sent.length, 0, 'never the markdown');
    assert.equal(r.exitCode, 1);
    assert.equal(r.isTextDisplayOnly, true);
    assert.match(r.text, new RegExp(`^the turn was interrupted while /usage-saver:${which} ran`));
    assert.match(r.text, /not run again/);
    assert.match(r.text, check);
    assert.match(r.text, /before re-running/);
    assert.equal(out.r.written[`/data/commands/${which}.txt`], undefined, 'no file promised or written');
  }
  // Reads keep item 1's path: the loop runs them once more.
  for (const [which, args] of [['profile', 'show'], ['profile', 'cell --kind teammate --name m1-x'], ['doctor', ''], ['stats', '--levers']]) {
    mod.resetForTest(() => Date.now());
    const { hooks } = capture();
    const out = await armed(hooks);
    const f = fake({ env: ENV, hookEnv: { CLAUDE_PID: '4242', CLAUDE_PLUGIN_DATA: '/pdata' } });
    const t = turn();
    f.$.process.run = () => Promise.reject(new Error(ABORTED));
    t.ac.abort();
    const r = await hooks['command.run'](f.$, cmd(which, args), t.next);
    assert.equal(out.runs.length, 1, `${which} ${args}: run again by the loop`);
    assert.match(r.text, /^LOOP /);
  }
});

test('RR F1: which commands change files (profile write actions in any case or quoting, doctor reset); the profile script uses the same list', async () => {
  for (const [which, args] of [['profile', 'set rotate.noteAtContext 300000'], ['profile', 'SET-CELL x=1'], ['profile', "'unset' x"], ['profile', 're"set"'], ['profile', '--data /d off'], ['doctor', 'reset --all']]) assert.equal(core.commandWrites(which, args), true, `${which} ${args}`);
  for (const [which, args] of [['profile', ''], ['profile', 'show'], ['profile', 'table'], ['profile', 'cell --kind teammate'], ['doctor', '--deep'], ['stats', 'reset'], ['audit', 'set'], ['agents', 'reset'], ['profile', undefined]]) assert.equal(core.commandWrites(which, args), false, `${which} ${args}`);
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'profile.mjs'), 'utf8');
  assert.match(src, /const WRITES = new Set\(core\.PROFILE_WRITE_ACTIONS\)/);
});

test('RR F1: /usage-saver:agents whose engine list read was cut by the interrupt is served by the loop; a view that finished is the answer', async () => {
  mod.resetForTest(() => Date.now());
  const { hooks } = capture();
  const out = await armed(hooks);
  const before = out.r.calls['agent.list'] || 0;
  const f = fake({ env: ENV });
  const t = turn();
  f.$.agent.list = async () => {
    throw new Error('usage-saver: $.agent.list() aborted');
  };
  t.ac.abort();
  const r = await hooks['command.run'](f.$, cmd('agents', ''), t.next);
  assert.equal(r.exitCode, 0);
  assert.ok((out.r.calls['agent.list'] || 0) > before, 'the loop\'s $ listed the agents');
  // The list read finished, then the signal aborted: the hook's view is the answer.
  const t2 = turn();
  let lists = 0;
  f.$.agent.list = async () => (lists++, t2.ac.abort(), []);
  const n = out.r.calls['agent.list'] || 0;
  const r2 = await hooks['command.run'](f.$, cmd('agents', ''), t2.next);
  assert.equal(r2.exitCode, 0);
  assert.equal(lists, 1);
  assert.equal(out.r.calls['agent.list'] || 0, n, 'the loop is not used');
});

// ---------------------------------------------------------------- RL F1

const mate = (id, name, status = 'idle') => ({ id, name, kind: 'in_process_teammate', type: 'teammate', status, description: 'zone' });

test('RL F1: an agent with a request in flight under OPEN_MS old is never marked gone by list misses; once the request ends (or it goes stale) the misses count', () => {
  const led = L.createLedger();
  L.noteList(led, [mate('a1', 'm1-x')], T0);
  L.noteRequestStart(led, 'a1', { model: 'claude-mythos-5-2' }, T0 + 1000);
  L.noteList(led, [], T0 + 2000);
  L.noteList(led, [], T0 + 9000);
  const r = led.agents.get('a1');
  assert.equal(r.gone, false, 'in flight: not gone');
  assert.equal(r.inFlight, true);
  assert.equal(r.status, 'running');
  assert.equal(r.pendingStart, T0 + 1000);
  assert.equal(L.goneNow(r, T0 + 9000), false);
  assert.equal(L.openState(r, T0 + 9000), 'in-use');
  // The request ends; the next miss 5 s on makes it gone (the first miss is kept).
  L.noteRequestEnd(led, 'a1', { u: { in: 10, cr: 100000, cw: 1000, cw5: 0, cw1: 1000, out: 50 }, stop: 'end_turn', startMs: T0 + 1000, now: T0 + 20000, isTeammate: true });
  L.noteList(led, [], T0 + 21000);
  assert.equal(r.gone, true);
  // An open request past OPEN_MS no longer protects it (it may still go stale by the openState rule).
  const led2 = L.createLedger();
  L.noteList(led2, [mate('a2', 'm2-x')], T0);
  L.noteRequestStart(led2, 'a2', {}, T0 + 1000);
  L.noteList(led2, [], T0 + 1000 + L.OPEN_MS);
  L.noteList(led2, [], T0 + 7000 + L.OPEN_MS);
  assert.equal(led2.agents.get('a2').gone, true);
});

// ---------------------------------------------------------------- RR F2 + RL F3

test('RR F2 + RL F3: `gone` gates keep-alive for teammates only (rec.gone or goneNow); a subagent the engine dropped from its list keeps its 0.4.5 keep-alive', () => {
  const gate = (rec, kind, now = T0 + 55 * M) => {
    const idle = kaLib.newIdle(rec, { now: T0 + M, kind });
    return kaLib.pingDecision({ on: true, ended: false, interactive: true, idle, rec, knobs: { enabled: true, maxPings: 2, minContext: 50000 }, componentOn: true, netPaused: false, turnOpen: false, conf: kaLib.kaConfig({}), now, dayPings: 0, sessionPings: 0 });
  };
  const sub = { id: 'a9', kind: 'subagent-resumed', ctx: 300000, lastAt: T0, lastEndAt: T0 + M, ttl: '1h', status: 'ended', lastStop: 'end_turn', gone: true };
  const live = gate({ ...sub, gone: false }, 'subagent-resumed');
  const dropped = gate(sub, 'subagent-resumed');
  assert.notEqual(dropped.reason, 'gone', 'a resumable subagent dropped from the list is not gated');
  assert.deepEqual([dropped.ok, dropped.reason], [live.ok, live.reason], 'the same answer as a listed one (0.4.5 behaviour)');
  const missing = gate({ ...sub, gone: false, missingSince: T0 }, 'subagent-resumed');
  assert.deepEqual([missing.ok, missing.reason], [live.ok, live.reason]);
  // Teammates: gone by the flag or by GONE_MS since the first miss (goneNow), else the teammate rule.
  const tm = { id: 'am1', kind: 'teammate', ctx: 300000, lastAt: T0, lastEndAt: T0 + M, ttl: '1h', status: 'idle', lastStop: 'end_turn' };
  assert.equal(gate({ ...tm, gone: true }, 'teammate').reason, 'gone');
  assert.equal(gate({ ...tm, missingSince: T0 + 2 * M }, 'teammate').reason, 'gone', 'goneNow: GONE_MS after the first miss');
  assert.equal(gate({ ...tm, missingSince: T0 + 50 * M }, 'teammate').reason, 'teammate');
  assert.equal(gate(tm, 'teammate').reason, 'teammate');
});

// ---------------------------------------------------------------- RR F3

const aboveEvents = (st) => st.life.events.filter((x) => x.component === 'rotate' && x.action === 'above-firing-point');

test('RR F3: the reported window follows window-skip (a subagent whose cell wants more than the plugin\'s floor compacts at its own window)', async () => {
  const st = mod.resetForTest(() => T0);
  const { hooks } = capture();
  const f = fake({ env: { ...ENV }, files: KEEP_AND_ROT400 });
  await runStart(hooks, f.$);
  assert.equal(f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '333000', 'the plugin\'s floor (the Haiku main cell)');
  const rec = { ...L.emptyRecord('as1'), kind: 'subagent-resumed', type: 'general-purpose', model: 'claude-mythos-5-2', effort: 'max', ctx: 200000, requests: 30, contextWindow: 1000000 };
  await mod.lifeKnobs(f.$, st, rec, 'subagent-resumed', T0);
  const ev = aboveEvents(st);
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0].window, ev[0].point], [433000, 400000], 'its own window (433k, capped by the model\'s 1M), not the 333k floor');
  // A teammate never skips: the floor.
  await mod.lifeKnobs(f.$, st, { ...rec, id: 'am7', name: 'x', kind: 'teammate', model: 'claude-opus-4-8' }, 'teammate', T0);
  assert.deepEqual([aboveEvents(st)[1].window, aboveEvents(st)[1].point], [333000, 300000]);
});

test('RR F3: CLAUDE_AUTOCOMPACT_PCT_OVERRIDE moves the compaction point (the engine\'s firing point); main with no switch takes the session\'s window', async () => {
  const st = mod.resetForTest(() => T0);
  const { hooks } = capture();
  const f = fake({ env: { ...ENV, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '433000', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50', CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' } });
  await runStart(hooks, f.$);
  const opus = { ...L.emptyRecord('am1'), name: 'm1', kind: 'teammate', type: 'teammate', model: 'claude-opus-5-5', effort: 'max', ctx: 100000, requests: 40, contextWindow: 1000000 };
  await mod.lifeKnobs(f.$, st, opus, 'teammate', T0);
  const ev = aboveEvents(st);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].point, 206500, 'min(floor((433k - 20k) x 50%), 433k - 33k)');
  assert.ok(ev[0].thresholds.some((x) => x.knob === 'rotate.noteAtContext' && x.above[0] === 300000), 'the 300k note sits above the 206.5k point');
  // Main, no switch in force: the session's own window (the context breakdown).
  const st2 = mod.resetForTest(() => T0);
  const c2 = capture();
  const g = fake({ env: { ...ENV } });
  await runStart(c2.hooks, g.$);
  delete g.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  g.$.session.usage = async () => ({ context: { window: 200000 } });
  await mod.lifeKnobs(g.$, st2, { ...L.emptyRecord('main'), kind: 'main-interactive', model: 'claude-haiku-5-5', ctx: 50000, requests: 5 }, 'main-interactive', T0);
  const ev2 = aboveEvents(st2);
  assert.equal(ev2.length, 1, 'main is reported');
  assert.deepEqual([ev2[0].window, ev2[0].point], [200000, 167000]);
});

// ---------------------------------------------------------------- RR F4

import { runStep, modLines, apiFor } from './mod-fake.mjs';
const roundEnd = (n = 30, size = 30000) => {
  const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
  for (let i = 0; i < n; i++) {
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_m${i}`, tool: 'Bash', input: { command: `make ${i}` } }], handle: `a${i}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_m${i}`, isError: false, text: `result ${i}\n${'x'.repeat(size)}` }], handle: `u${i}` });
  }
  return Object.freeze(msgs.map((m) => Object.freeze(m)));
};
async function compactSetup(clockRef) {
  const st = mod.resetForTest(() => clockRef.now);
  const { hooks } = capture();
  const f = fake({ env: ENV, model: 'claude-haiku-5-5', files: WIN_CFG });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
  await runStep(hooks, f.$, Object.freeze({ turnId: 't0', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage: { input_tokens: 2000, output_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 500 } });
  return { st, hooks, f };
}
async function compactRun(s, e) {
  const sent = [];
  apiFor(s.f.$, e);
  const result = Object.freeze({ messages: [], tokensBefore: 1, tokensAfter: 1 });
  const returned = await s.hooks['session.compact'](s.f.$, e, async (x) => (sent.push(x), result));
  return { sent, returned };
}
const cevs = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'compaction');

test('RR F4: a precompute older than PRECOMPUTE_KEEP_MS no longer blocks the one-round wait (and is forgotten); a younger one does', async () => {
  assert.equal(mod.PRECOMPUTE_KEEP_MS, 60 * M);
  for (const [age, kept] of [[mod.PRECOMPUTE_KEEP_MS - M, true], [mod.PRECOMPUTE_KEEP_MS + M, false]]) {
    const clk = { now: 1_000_000 };
    const s = await compactSetup(clk);
    await compactRun(s, Object.freeze({ trigger: 'precompute', messages: roundEnd(29) }));
    assert.equal(s.st.compact.precomputed.has('main'), true);
    clk.now += age;
    const a = await compactRun(s, Object.freeze({ trigger: 'auto', messages: roundEnd(30) }));
    const ev = cevs(s).at(-1);
    if (kept) assert.deepEqual([a.sent.length, ev.action, ev.precomputeKept], [1, 'native', true], 'young: summary at once');
    else {
      assert.deepEqual([a.sent.length, ev.action], [0, 'skip-after-tool-round'], 'old: the wait as without a precompute');
      assert.equal(s.st.compact.precomputed.has('main'), false, 'forgotten');
    }
  }
});

// ---------------------------------------------------------------- FF2, FF3 / RL F2

import * as policy from '../lib/policy.mjs';
import { DEFAULTS } from './helpers.mjs';
import { shippedPolicies } from './policy-grid.mjs';

function knobsOf(facts, { profile = 'standard', overlay = null } = {}) {
  const r = core.resolveConfig({ defaults: DEFAULTS, env: { USAGE_SAVER_PROFILE: profile } });
  const res = policy.resolveCell({ cell: policy.makeCell(facts, r.config), cfg: r.config, defaults: DEFAULTS, explicit: r.explicit, shipped: shippedPolicies(), overlay });
  return (k) => [res.knobs[k].value, res.knobs[k].source];
}
const ROT = ['rotate.noteAtContext', 'rotate.adviceAtContext'];

test('FF2: the team-workflow example overlay gives Fable/Mythos (r025) m and r5 seats no rotation note or advice; Opus seats keep the workflow\'s 300k; the max-measured overlay has the same rule', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'examples', 'team-workflow.overlay.json'), 'utf8'));
  const ex = policy.validatePolicy(raw, 'policy.json');
  assert.deepEqual([ex.rejected, ex.errors], [false, []]);
  assert.deepEqual(ex.rules.map((r) => r.id), ['team-members', 'team-challengers', 'team-seats-r025-no-rotate', 'workflow-markers', 'agent-connectors-0.4.6']);
  for (const profile of ['standard', 'strong']) {
    for (const model of ['claude-mythos-5-2', 'claude-fable-5-2']) {
      for (const name of ['m1-parser', 'm5-crypto-2', 'r5-parser']) {
        const k = knobsOf({ model, kind: 'teammate', effort: 'max', name }, { profile, overlay: ex });
        for (const knob of ROT) assert.deepEqual(k(knob), [null, 'policy.json:team-seats-r025-no-rotate'], `${profile} ${model} ${name} ${knob}`);
        assert.equal(k('resume.adviceMinContext')[0], 150000, 'the workflow\'s wake-vs-successor line stays');
      }
    }
    const opus = knobsOf({ model: 'claude-opus-5-5', kind: 'teammate', effort: 'xhigh', name: 'm1-parser' }, { profile, overlay: ex });
    assert.deepEqual([opus('rotate.noteAtContext')[0], opus('rotate.adviceAtContext')[0]], [300000, 300000], profile);
  }
  const mm = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'examples', 'max-measured.overlay.json'), 'utf8')).rules.find((r) => r.id === 'team-seats-r025-no-rotate');
  const tw = raw.rules.find((r) => r.id === 'team-seats-r025-no-rotate');
  assert.deepEqual([tw.when, tw.set], [mm.when, mm.set]);
});

test('FF3 / RL F2: STRONG gives Fable/Mythos (r025) teammates no rotation note or advice; r025 resumed subagents and Opus teammates keep STRONG\'s', () => {
  for (const model of ['claude-mythos-5-2', 'claude-fable-5-2']) {
    const k = knobsOf({ model, kind: 'teammate', effort: 'max', name: 'scout' }, { profile: 'strong' });
    for (const knob of ROT) assert.equal(k(knob)[0], null, `${model} ${knob}`);
    assert.match(k('rotate.noteAtContext')[1], /^strong:/);
    assert.equal(k('resume.adviceMinContext')[0], 150000);
    const res = knobsOf({ model, kind: 'subagent-resumed', effort: 'max' }, { profile: 'strong' });
    assert.deepEqual([res('rotate.noteAtContext')[0], res('rotate.adviceAtContext')[0]], [[250000, 400000], 400000], `${model} resumed`);
  }
  const opus = knobsOf({ model: 'claude-opus-5-5', kind: 'teammate', effort: 'max', name: 'scout' }, { profile: 'strong' });
  assert.deepEqual(opus('rotate.noteAtContext')[0], [250000, 300000]);
  const strong = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'policy.strong.json'), 'utf8'));
  assert.doesNotMatch(JSON.stringify(strong.rules.map((r) => r.set)), /effort|thinking|"model/i);
});

// ---------------------------------------------------------------- FF4

import * as io from '../lib/node-io.mjs';
import * as doctor from '../scripts/doctor.mjs';

test('FF4: the doctor\'s context-thresholds row is ok when every threshold at or above the compaction point is a shipped profile\'s own (STANDARD at 433k); note when one comes from the overlay or config.json (profile set)', () => {
  const pol = io.loadPolicies({ dataDir: null });
  const r = io.loadConfig({ dataDir: null, env: { USAGE_SAVER_PROFILE: 'strong' } }); // 0.5.0 WP3 D4: STANDARD has no threshold at the point any more; STRONG's own 400k rules stand in
  const row = doctor.contextThresholdsRow({ raw: '433000', source: 'environment', cfg: r.config, explicit: r.explicit, pol });
  assert.equal(row[0], 'ok', 'shipped defaults: no permanent note');
  assert.match(row[2], /handoff-note: rotate\.noteAtContext at 400k \(of 250k\/400k\) is at or above the compaction point/, 'still listed');
  assert.match(row[2], /rotate-advice: rotate\.adviceAtContext at 400k/);
  assert.match(row[2], /shipped strong profile/);
  assert.equal(row[3], null, 'nothing to fix');
  // An overlay rule above the point: note, with the fix line.
  const overlay = { rejected: false, rules: [{ id: 'late-note', when: { kind: ['teammate'] }, set: { 'rotate.noteAtContext': 420000 } }] };
  const o = doctor.contextThresholdsRow({ raw: '433000', source: 'environment', cfg: r.config, explicit: r.explicit, pol: { ...pol, overlay } });
  assert.equal(o[0], 'note');
  assert.match(o[2], /policy\.json:late-note: rotate\.noteAtContext at 420k/);
  assert.match(o[3], /nothing to do if off is what you want/);
  // A config.json value (profile set) above the point: note.
  const c = doctor.contextThresholdsRow({ raw: '433000', source: 'environment', cfg: { ...r.config, resume: { ...r.config.resume, adviceMinContext: 450000 } }, explicit: { ...r.explicit, 'resume.adviceMinContext': true }, pol });
  assert.equal(c[0], 'note');
  assert.match(c[2], /config\.json: resume\.adviceMinContext at 450k/);
});

// ---------------------------------------------------------------- RS F1-F5, FF6 (counterfactual / --vs-off)

import * as cf from '../scripts/counterfactual.mjs';
import * as acc from '../lib/accounting.mjs';

const PRICES = DEFAULTS.stats.pricesPerMTok;
const SID = 'cf-sess';
// One main loop of 60 requests a minute apart that grows 6k each, on Opus 5.5 (1h writes).
function loopRequests({ session = SID, n = 60, grow = 6000, start = 30000 } = {}) {
  const out = [];
  let ctx = start;
  for (let i = 0; i < n; i++) {
    out.push({ session, agent: null, ts: T0 + i * M, model: 'claude-opus-5-5', in: 10, cr: i ? ctx - grow : 0, cw: i ? grow : ctx, cw5: 0, cw1: i ? grow : ctx, out: 800, think: 300, compact: null });
    ctx += grow;
  }
  return out;
}
const applied = (session, w) => ({ ts: new Date(T0 - 1000).toISOString(), session, agent: null, component: 'lifecycle', action: 'applied', switches: w ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(w) } : { CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'off' } });
const respected = (session, w) => ({ ts: new Date(T0 - 1000).toISOString(), session, agent: null, component: 'lifecycle', action: 'respected-user-value', name: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', knob: 'session.compactWindow', source: 'env', value: String(w) });

test('RS F1: the read-back tokens come out of the no-plugin deltas (the content is back once, as the kept-out result, not twice); lever rows carry each read-back\'s time and size', () => {
  const requests = loopRequests({ n: 40 });
  const spill = { ts: new Date(T0 + 10 * M + 1000).toISOString(), session: SID, agent: null, component: 'spill', action: 'spill', savedChars: 90000 };
  const row = (rb) => ({ lever: 'spill', session: SID, agent: 'main', usdTrips: 0.05, readBacks: rb.length, readBackChars: rb.reduce((n, x) => n + x[1], 0), readBackAt: rb });
  const base = { requests, events: [applied(SID, 433000), spill], prices: PRICES };
  const none = cf.counterfactual(cf.inputsFrom({ ...base, leverRows: [row([])] }), {});
  const some = cf.counterfactual(cf.inputsFrom({ ...base, leverRows: [row([[T0 + 15 * M, 30000], [T0 + 25 * M, 30000]])] }), {});
  assert.ok(some.levers.spillOutline.central < none.levers.spillOutline.central - 0.05, `${some.levers.spillOutline.central} < ${none.levers.spillOutline.central}`);
  assert.ok(some.off.central < none.off.central, 'the no-plugin bill loses the read-back tokens');
  assert.equal(some.on.central, none.on.central, 'the replay with the plugin is the actual series');
  // accounting: each read-back's request time and characters on the row.
  const reqs = [
    { session: SID, agent: 'main', ts: T0, model: 'claude-opus-5-5', in: 10, cr: 0, cw: 30000, cw5: 0, cw1: 30000, out: 100, uses: [] },
    { session: SID, agent: 'main', ts: T0 + M, model: 'claude-opus-5-5', in: 10, cr: 30000, cw: 1000, cw5: 0, cw1: 1000, out: 100, uses: [{ id: 'tu1', tool: 'Read', pathHash: 'h1', ranged: false }], resultChars: { tu1: 12000 } },
    { session: SID, agent: 'main', ts: T0 + 2 * M, model: 'claude-opus-5-5', in: 10, cr: 43000, cw: 1000, cw5: 0, cw1: 1000, out: 100, uses: [] },
  ];
  const rows = acc.leverRows({ requests: reqs, agents: new Map(), events: [{ ts: T0 + 1000, session: SID, agent: null, component: 'spill', action: 'spill', savedChars: 50000, chars: 52000, pathHash: 'h1' }], prices: PRICES });
  const sp = rows.find((r) => r.lever === 'spill');
  assert.equal(sp.readBacks, 1);
  assert.deepEqual(sp.readBackAt, [[T0 + M, 12000]]);
});

test('RS F2: a window the plugin respected (the user\'s) is the window of both worlds (no window lever); a replay over 3% off the bill prints "not estimated"', () => {
  const requests = loopRequests({ n: 120 });
  const input = cf.inputsFrom({ requests, events: [applied(SID, null), respected(SID, 433000)], prices: PRICES, hiddenUsd: 0 });
  assert.equal(input.windows.on.get(SID), 433000);
  assert.equal(input.windows.offBy.get(SID), 433000, 'no plugin: the same user window');
  assert.equal(input.pluginWindow, false);
  const on = cf.scenario(input, cf.CENTRAL).usd;
  const v = cf.counterfactual(input, { actualUsd: on });
  assert.equal(v.levers.window.central, 0);
  assert.equal(v.windowUser, true);
  assert.match(cf.formatCounterfactual(v).join('\n'), /window .* the user's 433,000 in both \(respected\): 0/);
  // Before: the off window (1M) for both worlds, the replay compacting later than the user's window did.
  const plain = cf.inputsFrom({ requests, events: [applied(SID, null)], prices: PRICES });
  assert.equal(plain.windows.on.get(SID), cf.DEFAULT_WINDOW);
  // Calibration: within 3% the estimate stands; past it, "not estimated" in the text and the JSON.
  const off = cf.counterfactual(input, { actualUsd: on * 1.14 });
  assert.equal(off.notEstimated !== undefined && off.notEstimated !== null, true);
  assert.equal(off.saving, null);
  assert.equal(off.off, null);
  const text = cf.formatCounterfactual(off).join('\n');
  assert.match(text, /replay with the plugin \(calibration\): .*-12\.3% vs the actual bill/);
  assert.match(text, /no plugin: not estimated \(the replay misses the actual bill by -12\.3%, over 3%/);
  assert.doesNotMatch(text, /saving \(estimate\)|per lever/);
  assert.equal(cf.counterfactual(input, { actualUsd: on * 1.02 }).notEstimated, null);
});

test('RS F3, RS F4 / FF6, RS F5: TTL split reads 0 vs no plugin and its own figure vs all-1h; the actual bill names the pings; sessions with different windows print each, never NaN', () => {
  const requests = [...loopRequests({ session: 's1' }), ...loopRequests({ session: 's2' })];
  const input = cf.inputsFrom({ requests, events: [applied('s1', 433000), applied('s2', 333000)], prices: PRICES, hiddenUsd: 1.5 });
  const v = cf.counterfactual(input, { actualUsd: cf.scenario(input, cf.CENTRAL).usd, transcriptUsd: cf.scenario(input, cf.CENTRAL).usd - 1.5 - 0.25 });
  v.actual.pingsUsd = 0.25;
  const text = cf.formatCounterfactual(v).join('\n');
  assert.doesNotMatch(text, /NaN/);
  assert.match(text, /window .*333,000\/433,000 vs the default 1,000,000/);
  assert.match(text, /TTL split .*0 vs no plugin \(the no-plugin replay keeps each request's TTL\); this figure is vs every request at 1h/);
  assert.match(text, /actual bill: \$[\d.]+ \(transcripts \+ hidden requests \+ keep-alive pings: \$[\d.]+ \+ \$1\.50 \+ \$0\.25\)/);
});

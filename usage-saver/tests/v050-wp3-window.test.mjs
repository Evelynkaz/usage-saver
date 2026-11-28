// 0.5.0 WP3 (SPEC-0.5.0 section 3, R3.1-R3.6, I2, I6, I8): the compaction window leaves STANDARD and `safe`; only
// STRONG or a rule the user writes sets it. The one-round wait is bounded by the firing point in force, keep-alive
// has an upper context limit, stub acceptance never assumes a 1M window, session start observes the window Claude
// Code really uses (`startObservation`, kept on `plan.observed`), `stats --vs-off` replays both worlds at that
// window, the doctor describes Claude Code's own point.
// FF = fails first on the 0.4.6 / WP2 tree; REG = regression pin, passes before and after (named in the title).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as compact from '../lib/compact.mjs';
import * as core from '../lib/core.mjs';
import * as ka from '../lib/keepalive.mjs';
import * as lc from '../lib/lifecycle.mjs';
import * as policy from '../lib/policy.mjs';
import * as io from '../lib/node-io.mjs';
import * as doctor from '../scripts/doctor.mjs';
import * as cf from '../scripts/counterfactual.mjs';
import * as selftest from '../lib/selftest.mjs';
import { ROOT, DEFAULTS } from './helpers.mjs';
import { fake, capture, breakMethod, runStart, runStep, modLines, apiFor } from './mod-fake.mjs';
import { shippedPolicies } from './policy-grid.mjs';

const SHIPPED = shippedPolicies();
const WINDOW = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
const KEEP_FILE = path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json');
const keepOverlayText = () => fs.readFileSync(KEEP_FILE, 'utf8');
const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const INTERACTIVE = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const HEADLESS = Object.freeze({ cwd: '/w', surface: null, isInteractive: false });
const cfgOf = (profile) => core.resolveConfig({ defaults: DEFAULTS, env: { USAGE_SAVER_PROFILE: profile } }).config;
const resolveCellIn = (cell, cfg, overlay = null) => policy.resolveCell({ cell, cfg, defaults: DEFAULTS, explicit: {}, shipped: SHIPPED, overlay });
const winOf = (profile, overlay = null) => {
  const cfg = cfgOf(profile);
  return policy.gridCells(cfg).map((cell) => ({ cell, res: resolveCellIn(cell, cfg, overlay) })).filter((x) => x.res.active);
};

// ---------------------------------------------------------------- policy (R3.1, D1, D2)

test('FF R3.1: no STANDARD or safe cell sets window.tokens (every cell resolves null from the default); no rule of policy.standard.json sets it; every STRONG cell gets 433000, or 333000 for class r10, from strong:strong-window / strong:strong-r10-window', () => {
  for (const r of SHIPPED.standard.rules) assert.equal(Object.prototype.hasOwnProperty.call(r.set, 'window.tokens'), false, `rule ${r.id} sets no window`);
  assert.equal(SHIPPED.standard.rules.some((r) => r.id === 'r10-window'), false);
  for (const profile of ['standard', 'safe']) {
    const cells = winOf(profile);
    assert.ok(cells.length > 100, profile);
    for (const { cell, res } of cells) assert.deepEqual([res.knobs['window.tokens'].value, res.knobs['window.tokens'].source], [null, 'default'], `${profile}: ${cell.model} ${cell.kind}`);
  }
  assert.deepEqual(SHIPPED.strong.rules.slice(0, 2).map((r) => r.id), ['strong-window', 'strong-r10-window']);
  for (const { cell, res } of winOf('strong')) {
    const k = res.knobs['window.tokens'];
    if (cell.class === 'r10') assert.deepEqual([k.value, k.source], [333000, 'strong:strong-r10-window'], `${cell.model} ${cell.kind}`);
    else assert.deepEqual([k.value, k.source], [433000, 'strong:strong-window'], `${cell.model} ${cell.kind}`);
  }
  for (const id of ['strong-window', 'strong-r10-window']) assert.equal(SHIPPED.strong.rules.find((r) => r.id === id).when.teams, undefined, 'no teams condition (a cell\'s teams is null when the variable is unset)');
});

test('REG I2: a user\'s own window rule resolves under safe, standard and strong (500000), and under safe the other class-B constraints still hold', () => {
  const overlay = policy.validatePolicy({ version: 1, rules: [{ id: 'my-window', when: {}, set: { 'window.tokens': 500000 } }] }, 'policy.json');
  for (const profile of ['safe', 'standard', 'strong']) {
    const cells = winOf(profile, overlay);
    assert.ok(cells.length > 100);
    for (const { res } of cells) assert.deepEqual([res.knobs['window.tokens'].value, res.knobs['window.tokens'].source], [500000, 'policy.json:my-window'], profile);
  }
  assert.equal(policy.SAFE_CONSTRAINTS.some((c) => c.knob === 'window.tokens'), false, 'nothing about the window in the safe constraints');
});

test('FF D4: no STANDARD grid cell has a note or advice threshold at or above 400000; the 300k stale-wake advice, the r05 teammate 300000 / [300000] and a Fable resumed subagent\'s 150000 stay; STRONG keeps its own 400k values', () => {
  const cfg = cfgOf('standard');
  for (const { cell, res } of winOf('standard')) for (const k of compact.THRESHOLD_KNOBS) {
    const v = res.knobs[k].value;
    const nums = typeof v === 'number' ? [v] : Array.isArray(v) ? v : [];
    assert.ok(nums.every((x) => x < 400000), `${cell.model} ${cell.kind} ${k}=${JSON.stringify(v)}`);
  }
  const at = (profile, facts, knob) => resolveCellIn(policy.makeCell(facts, cfgOf(profile)), cfgOf(profile)).knobs[knob].value;
  assert.equal(at('standard', {}, 'resume.adviceMinContext'), 300000, 'the base cell keeps the 300k stale-wake advice');
  assert.equal(at('standard', { model: 'claude-opus-5-5', kind: 'teammate', agentType: 'teammate', name: 'm1-x', teams: true }, 'rotate.adviceAtContext'), 300000);
  assert.deepEqual(at('standard', { model: 'claude-opus-5-5', kind: 'teammate', agentType: 'teammate', name: 'm1-x', teams: true }, 'rotate.noteAtContext'), [300000]);
  assert.equal(at('standard', { model: 'claude-fable-5-2', kind: 'subagent-resumed', agentType: 'general-purpose' }, 'resume.adviceMinContext'), 150000);
  assert.equal(at('standard', {}, 'resume.warmAdviceMinContext'), null);
  assert.deepEqual(at('strong', { model: 'claude-haiku-5-5', kind: 'subagent-resumed', agentType: 'general-purpose' }, 'rotate.noteAtContext'), [250000, 400000], 'STRONG\'s handoff-note keeps its list');
  assert.equal(cfg.profile, 'standard');
});

test('REG I8: every file of config/examples/ (the keep-window example included) validates with 0 errors; so does a policy with rules setting window.tokens', () => {
  const dir = path.join(ROOT, 'config', 'examples');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.overlay.json'));
  assert.ok(files.includes('keep-window.overlay.json'), 'the new example ships');
  for (const f of files) {
    const p = policy.validatePolicy(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), 'policy.json');
    assert.deepEqual([f, p.rejected, p.errors], [f, false, []]);
  }
  const mine = policy.validatePolicy({ version: 1, rules: [{ id: 'a', when: {}, set: { 'window.tokens': 433000 } }, { id: 'b', when: { class: ['r10'] }, set: { 'window.tokens': 333000 } }, { id: 'c', when: { teams: true }, set: { 'window.tokens': 100000 } }] }, 'policy.json');
  assert.deepEqual([mine.rejected, mine.errors], [false, []]);
  const old = policy.validatePolicy({ version: 1, rules: [{ id: 'r10-window', when: { class: ['r10'] }, set: { 'window.tokens': 333000 } }] }, 'policy.json');
  assert.deepEqual([old.rejected, old.errors], [false, []], 'the id of the removed shipped rule is a free id for a user');
});

test('FF R3.5 / D9: the keep-window example, as /data/policy.json under STANDARD, gives every grid cell 333000 (class r10) or 433000 (others), with the example\'s own rule ids', () => {
  const ex = JSON.parse(keepOverlayText());
  assert.equal(ex.version, 1);
  assert.deepEqual(ex.rules.map((r) => r.id), ['keep-window-0.4.6', 'keep-window-0.4.6-r10']);
  assert.deepEqual(ex.rules.map((r) => r.set), [{ 'window.tokens': 433000 }, { 'window.tokens': 333000 }]);
  assert.deepEqual(ex.rules[0].when, {});
  assert.deepEqual(ex.rules[1].when, { class: ['r10'] });
  assert.match(ex.description, /0\.4\.6/);
  for (const r of ex.rules) assert.ok(typeof r.basis === 'string' && r.basis.length > 10 && typeof r.grade === 'string', r.id);
  const overlay = policy.validatePolicy(ex, 'policy.json');
  for (const { cell, res } of winOf('standard', overlay)) {
    const k = res.knobs['window.tokens'];
    assert.equal(k.value, cell.class === 'r10' ? 333000 : 433000, `${cell.model} ${cell.kind}`);
    assert.equal(k.source, cell.class === 'r10' ? 'policy.json:keep-window-0.4.6-r10' : 'policy.json:keep-window-0.4.6');
  }
});

// ---------------------------------------------------------------- lifecycle.windowChoice (D6) and the teammate cell helper

// WP5 D3 (round 3) inverts the last part of this test: with STRONG knobs and an unknown or missing main model the answer was
// null (not quiet, reason "the main model is not known (no-model)"); it is now the main cell's own value (433000, reason
// "the main session cell"), and with agent teams on and an unknown main the main cell's value with the m8 reason (never
// the teammate window). STANDARD's quiet answers are unchanged.
test('FF D6: windowChoice with STANDARD knobs answers null and quiet for a known model, an unknown one and with teams; with STRONG knobs an unknown model gets the main cell\'s value (WP5 D3)', () => {
  const choose = (profile, { model, teams }) => {
    const cfg = cfgOf(profile);
    const cell = policy.makeCell({ model, kind: 'main-interactive', teams }, cfg);
    const res = resolveCellIn(cell, cfg);
    const tc = teams === true ? lc.teammateWindowCell(cfg) : null;
    const teammateKnobs = tc ? resolveCellIn(tc, cfg).knobs : null;
    return lc.windowChoice({ mainCell: cell, mainKnobs: res.knobs, teams, teammateKnobs });
  };
  for (const facts of [{ model: 'claude-haiku-5-5' }, { model: 'claude-opus-5-5', teams: false }, { model: null }, { model: 'claude-newmodel-9' }, { model: 'claude-mythos-5-2', teams: true }, { model: null, teams: true }]) {
    const w = choose('standard', facts);
    assert.deepEqual([w.value, w.rule, w.quiet], [null, null, true], JSON.stringify(facts));
  }
  const unknown = choose('strong', { model: null });
  assert.equal(unknown.value, 433000);
  assert.notEqual(unknown.quiet, true);
  assert.equal(unknown.reason, 'the main session cell');
  const unknownTeams = choose('strong', { model: null, teams: true });
  assert.equal(unknownTeams.value, 433000);
  assert.match(unknownTeams.reason, /^agent teams on, but the main model's class is not learned yet/);
  assert.equal(choose('strong', { model: 'claude-haiku-5-5' }).value, 333000);
  assert.equal(choose('strong', { model: 'claude-opus-5-5' }).value, 433000);
  assert.equal(choose('strong', { model: 'claude-haiku-5-5', teams: true }).value, 433000, 'teams on: the teammate window of the long-agent classes');
});

// WP5 D3 (round 3): the helper no longer looks up the first r025 table model (cell.model was that id; null for a table with
// none): it builds a teammate cell of class r025 from a class hint, with no model, so it works on any table.
test('FF WP5 item 6: lifecycle.teammateWindowCell(cfg) is the one helper of the teammate window cell: class r025 from a hint, no model, teams on, on any table', () => {
  const cfg = cfgOf('standard');
  const cell = lc.teammateWindowCell(cfg);
  assert.equal(cell.kind, 'teammate');
  assert.equal(cell.class, 'r025');
  assert.equal(cell.classSource, 'hint');
  assert.equal(cell.teams, true);
  assert.equal(cell.model, null);
  assert.equal(lc.teammateWindowCell({ ...cfg, models: {} }).class, 'r025');
  assert.equal(lc.teammateWindowCell(null).class, 'r025');
});

// ---------------------------------------------------------------- the mod: session.start (R3.1, startObservation)

async function start(f, e = HEADLESS, { st = mod.resetForTest(() => 1_000_000) } = {}) {
  const { hooks } = capture();
  const before = f.sets.length;
  await runStart(hooks, f.$, e);
  const lines = modLines(st, f.written);
  return { st, hooks, sets: f.sets.slice(before), life: lines.filter((x) => x.component === 'lifecycle'), errors: lines.filter((x) => x.component === 'error'), lines };
}
const hbOf = (f, file = '/data/state/sess-1/mod.json') => JSON.parse(f.written[file]);
const profileFiles = (p) => ({ '/data/config.json': JSON.stringify({ version: 2, profile: p }) });
const windowSets = (sets) => sets.filter(([n]) => n === WINDOW);

test('FF R3.1 accept: session.start under STANDARD and safe (interactive and headless; Haiku 5.5, Opus 5.5, Mythos 5.2, no model; teams on and off) sets no window variable and logs no window event; applied.windowSeen and the heartbeat carry what the engine reported', async () => {
  for (const profile of ['standard', 'safe']) {
    for (const model of ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-mythos-5-2', null]) {
      for (const e of [INTERACTIVE, HEADLESS]) {
        for (const teams of [false, true]) {
          const env = { ...ENV, ...(teams ? { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' } : {}) };
          const f = fake({ env, model, files: profileFiles(profile) });
          const r = await start(f, e);
          const tag = `${profile} ${model} ${e.isInteractive ? 'interactive' : 'headless'} teams=${teams}`;
          assert.deepEqual(windowSets(f.sets), [], tag);
          assert.equal(f.env[WINDOW], undefined, tag);
          assert.equal(r.errors.length, 0, tag);
          const applied = r.life.filter((x) => x.action === 'applied');
          assert.equal(applied.length, 1, tag);
          assert.equal(WINDOW in applied[0].switches, false, tag);
          assert.equal(WINDOW in (applied[0].rules || {}), false, tag);
          assert.equal(applied[0].window, null, tag);
          assert.deepEqual(applied[0].windowSeen, { tokens: 1000000, source: 'model-default' }, tag);
          assert.equal('windowReason' in applied[0], false, `${tag}: no reason text about a window nobody asked for`);
          assert.equal(r.life.some((x) => x.name === WINDOW || x.action === 'not-applied'), false, tag);
          assert.doesNotMatch(JSON.stringify(r.life), /AUTO_COMPACT_WINDOW/, tag);
          const hb = hbOf(f);
          assert.equal(WINDOW in lc.switchesInForce(hb.switches), false, tag);
          assert.equal(hb.switches[WINDOW] && hb.switches[WINDOW].action, 'none', tag);
          assert.deepEqual(hb.windowSeen, { tokens: 1000000, source: 'model-default' }, tag);
          assert.equal(hb.window, null, tag);
        }
      }
    }
  }
});

test('FF R3.1: windowSeen is the window Claude Code uses when the user set one (env, settings, /autocompact): the plugin sets nothing and windowSeen carries the user\'s number and the source word only', async () => {
  const f = fake({ env: { ...ENV, [WINDOW]: '300000' } });
  const r = await start(f, HEADLESS);
  assert.deepEqual(windowSets(f.sets), []);
  assert.deepEqual(r.life.find((x) => x.action === 'applied').windowSeen, { tokens: 300000, source: 'env' });
  const s = fake({ env: ENV, settings: { autoCompactWindow: 500000 } });
  const rs = await start(s, HEADLESS);
  assert.deepEqual(rs.life.find((x) => x.action === 'applied').windowSeen, { tokens: 500000, source: 'settings' });
  const o = fake({ env: ENV, windowSource: 'settings' });
  assert.equal((await start(o, HEADLESS)).life.find((x) => x.action === 'applied').windowSeen.source, 'settings');
  // A source word is clipped to 20 characters and a number is a number: nothing else reaches the log.
  const long = fake({ env: ENV, windowSource: 'x'.repeat(60) });
  assert.equal((await start(long, HEADLESS)).life.find((x) => x.action === 'applied').windowSeen.source, 'x'.repeat(20));
});

test('REG R3.1: STRONG still sets the window (433000; 125000 for a Haiku 5.5 main without agent teams, the step guard: its price step plus 25000; 433000 with teams), logs its rule and the read-back, and logs no windowSeen (a switch is in force)', async () => {
  for (const [model, teams, want] of [['claude-haiku-5-5', false, '125000'], ['claude-haiku-5-5', true, '433000'], ['claude-opus-5-5', false, '433000'], ['claude-mythos-5-2', false, '433000'], ['claude-fable-5-2', false, '433000']]) {
    const f = fake({ env: { ...ENV, ...(teams ? { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' } : {}) }, model, files: profileFiles('strong') });
    const r = await start(f, INTERACTIVE);
    assert.deepEqual(windowSets(f.sets), [[WINDOW, want]], `${model} teams=${teams}`);
    const applied = r.life.find((x) => x.action === 'applied');
    assert.equal(applied.rules[WINDOW], want === '125000' ? 'window.stepGuard' : 'strong:strong-window');
    assert.deepEqual(applied.window, { tokens: Number(want), source: 'env' }, 'read back as /context reads it');
    assert.equal('windowSeen' in applied, false);
    assert.equal('windowSeen' in hbOf(f) && hbOf(f).windowSeen !== null, false);
  }
  // No model, or one nobody knows, under STRONG (WP5 D3, round 3; was: nothing set, "not known"): STRONG's base value, from
  // the base rule (an unknown class matches no class rule), with the plain reason.
  for (const model of [null, 'claude-newmodel-9']) {
    const f = fake({ env: ENV, model, files: profileFiles('strong') });
    const r = await start(f, INTERACTIVE);
    assert.deepEqual(windowSets(f.sets), [[WINDOW, '433000']], String(model));
    const applied = r.life.find((x) => x.action === 'applied');
    assert.equal(applied.rules[WINDOW], 'strong:strong-window');
    assert.equal(applied.windowReason, 'the main session cell');
    assert.equal(r.life.some((x) => x.action === 'not-applied' && x.name === WINDOW), false);
  }
});

test('FF R3.5: the keep-window example as <data>/policy.json under STANDARD reproduces 0.4.6: Opus 5.5, Mythos 5.2, Fable 5.2, Sonnet 5.5 mains 433000, Haiku 5.5 333000, teams on with a Haiku main 433000, no model 433000 (WP5 D3: was nothing set)', async () => {
  const files = { '/data/policy.json': keepOverlayText() };
  for (const [model, teams, want] of [['claude-opus-5-5', false, '433000'], ['claude-mythos-5-2', false, '433000'], ['claude-fable-5-2', false, '433000'], ['claude-sonnet-5-5', false, '433000'], ['claude-haiku-5-5', false, '333000'], ['claude-haiku-5-5', true, '433000'], [null, false, '433000']]) {
    const f = fake({ env: { ...ENV, ...(teams ? { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' } : {}) }, model, files });
    const r = await start(f, INTERACTIVE);
    assert.equal(r.errors.length, 0, JSON.stringify(r.errors));
    assert.deepEqual(windowSets(f.sets), want ? [[WINDOW, want]] : [], `${model} teams=${teams}`);
    if (want) assert.match(r.life.find((x) => x.action === 'applied').rules[WINDOW], /^policy\.json:keep-window-0\.4\.6/);
  }
  // Under safe the user's own window rules still work (I2).
  const f = fake({ env: ENV, model: 'claude-opus-5-5', files: { ...files, ...profileFiles('safe') } });
  await start(f, INTERACTIVE);
  assert.deepEqual(windowSets(f.sets), [[WINDOW, '433000']]);
});

test('FF startObservation: one bounded session.usage read after the switches are set, on plan.observed as numbers, booleans and strings only: { window, raw, threshold, source, autoOn, label, usd }', async () => {
  const f = fake({ env: ENV, ctxWindow: 200000, threshold: 167000, modelLabel: 'Haiku 5.5', autoOn: true, cost: 0.42 });
  const st = mod.resetForTest(() => 1_000_000);
  await start(f, HEADLESS, { st });
  assert.deepEqual(st.sessionPlan.observed, { window: 200000, raw: 200000, threshold: 167000, source: 'model-default', autoOn: true, label: true, usd: 0.42, unknown: false }); // `unknown` (fix round 6, F8b): Claude Code's flag at the start, for the learner
  for (const v of Object.values(st.sessionPlan.observed)) assert.ok(['number', 'string', 'boolean'].includes(typeof v) || v === null);
  assert.equal(f.calls['session.usage'], 1, 'one read, no window switch to read back');
  // Absent figures are null / false, never invented.
  const g = fake({ env: ENV });
  const st2 = mod.resetForTest(() => 1_000_000);
  await start(g, HEADLESS, { st: st2 });
  assert.deepEqual(st2.sessionPlan.observed, { window: 1000000, raw: 1000000, threshold: null, source: 'model-default', autoOn: null, label: false, usd: null, unknown: false });
  // The read-back of an own window is that same read (STRONG): still one call.
  const s = fake({ env: ENV, model: 'claude-opus-5-5', files: profileFiles('strong') });
  const st3 = mod.resetForTest(() => 1_000_000);
  await start(s, HEADLESS, { st: st3 });
  assert.equal(st3.sessionPlan.observed.raw, 433000);
  assert.equal(st3.sessionPlan.observed.source, 'env');
});

test('FF startObservation fails open and is not read for a disabled plugin or a reload: usage failing or hanging changes nothing else; disabled and off read nothing; a reload of the mod reads nothing again', async () => {
  const ref = fake({ env: ENV });
  const refRun = await start(ref, HEADLESS);
  for (const mode of ['reject', 'throw', 'hang', 'garbage']) {
    const f = fake({ env: ENV });
    const st = mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    await runStart(hooks, breakMethod(f.$, 'session.usage', mode), HEADLESS);
    assert.deepEqual(f.sets, ref.sets, mode);
    assert.equal(st.sessionPlan.observed == null, true, mode);
    const applied = modLines(st, f.written).find((x) => x.component === 'lifecycle' && x.action === 'applied');
    assert.ok(applied, mode);
    assert.equal(applied.windowSeen == null, true, mode);
  }
  assert.ok(refRun.life.some((x) => x.action === 'applied'));
  for (const env of [{ ...ENV, USAGE_SAVER_DISABLE: '1' }]) {
    const f = fake({ env });
    const st = mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    await runStart(hooks, f.$, HEADLESS);
    assert.equal(f.calls['session.usage'] || 0, 0, 'disabled: no read');
    assert.equal(st.sessionPlan.observed == null, true);
  }
  const off = fake({ env: ENV, files: profileFiles('off') });
  const stOff = mod.resetForTest(() => 1_000_000);
  await runStart(capture().hooks, off.$, HEADLESS);
  // WP5 fix round 6: profile off still makes the one start reading, for the model's card only (plan.observed stays null)
  assert.equal(off.calls['session.usage'] || 0, 1, 'profile off: one read, for the card');
  assert.equal(stOff.sessionPlan.observed == null, true);
  // A reload (same process, same session, heartbeat on disk): no new read, no new decision.
  const f = fake({ env: ENV });
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  await runStart(hooks, f.$, HEADLESS);
  const first = f.calls['session.usage'];
  assert.equal(first, 1);
  await runStart(hooks, f.$, HEADLESS);
  assert.equal(st.sessionPlan.reload, true);
  assert.equal(f.calls['session.usage'], first, 'a reload reads nothing');
});

// ---------------------------------------------------------------- D3: the one-round wait bound

const roundEnd = (n = 30, size = 30000) => {
  const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
  for (let i = 0; i < n; i++) {
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_m${i}`, tool: 'Bash', input: { command: `make ${i}` } }], handle: `a${i}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_m${i}`, isError: false, text: `result ${i}\n${'x'.repeat(size)}` }], handle: `u${i}` });
  }
  return Object.freeze(msgs.map((m) => Object.freeze(m)));
};
const replyEnd = (n, size) => Object.freeze([...roundEnd(n, size), Object.freeze({ role: 'assistant', text: 'done', toolUses: [], handle: 'end' })]);
const usageOf = (ctx) => ({ input_tokens: 2000, output_tokens: 5, cache_read_input_tokens: ctx - 2500, cache_creation_input_tokens: 500 });
async function setupCompact({ env = ENV, files = {}, ctx = 20000, model = 'claude-haiku-5-5', fakeOpts = {}, brokenUsage = false } = {}) {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env, files, model, ...fakeOpts });
  const $ = brokenUsage ? breakMethod(f.$, 'session.usage', 'reject') : f.$;
  await runStart(hooks, $, INTERACTIVE);
  await runStep(hooks, $, Object.freeze({ turnId: 't0', index: 0, model, effort: 'medium', messageCount: 3 }), { usage: usageOf(ctx) });
  return { st, hooks, f, $ };
}
async function compactWith(s, e) {
  const sent = [];
  apiFor(s.$, e);
  const result = Object.freeze({ messages: [], tokensBefore: 1, tokensAfter: 1 });
  const returned = await s.hooks['session.compact'](s.$, e, async (x) => (sent.push(x), result));
  return { sent, returned, result };
}
const cev = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'compaction');
const STUB_CFG = { '/data/config.json': JSON.stringify({ version: 2, compaction: { onAuto: 'stub' } }) };

test('REG accept: afterRoundSkip pins no-headroom for a 1M model at 967,000 and a 200K model at 167,000 (the size and lastCtx a check at Claude Code\'s own point has)', () => {
  const msgs = roundEnd(1, 1200);
  const base = { trigger: 'auto', on: true, kind: 'main-interactive', messages: msgs, skipped: false };
  assert.deepEqual(compact.afterRoundSkip({ ...base, size: 967000, lastCtx: 967000, modelWindow: 1000000 }), { skip: false, reason: 'no-headroom' });
  assert.deepEqual(compact.afterRoundSkip({ ...base, size: 167000, lastCtx: 167000, modelWindow: 200000 }), { skip: false, reason: 'no-headroom' });
});

test('FF D3: afterRoundSkip takes the firing point in force: it refuses when max(est, firing) + 124,000 > the model window, however small the estimate; no firing means the model\'s own point', () => {
  const msgs = roundEnd(1, 1200);
  const base = { trigger: 'auto', on: true, kind: 'main-interactive', messages: msgs, skipped: false, size: 100000, lastCtx: 100000 };
  assert.deepEqual(compact.afterRoundSkip({ ...base, modelWindow: 1000000, firing: 967000 }), { skip: false, reason: 'no-headroom' });
  assert.deepEqual(compact.afterRoundSkip({ ...base, modelWindow: 1000000 }), { skip: false, reason: 'no-headroom' }, 'firing missing: the highest point, 967000');
  for (const bad of [null, undefined, NaN, 0, -5, '400000']) assert.equal(compact.afterRoundSkip({ ...base, modelWindow: 1000000, firing: bad }).reason, 'no-headroom', String(bad));
  assert.equal(compact.afterRoundSkip({ ...base, modelWindow: 1000000, firing: 400000 }).skip, true, 'a window of 433k: the check comes at 400k, 524k fits');
  assert.deepEqual(compact.afterRoundSkip({ ...base, modelWindow: 424001, firing: 300000 }), { skip: true, reason: 'after-tool-round' });
  assert.deepEqual(compact.afterRoundSkip({ ...base, size: 300000, lastCtx: 300000, modelWindow: 424001, firing: 400000 }), { skip: false, reason: 'no-headroom' });
});

test('FF D3 (property): for modelWindow in {200000, 1000000} with firing = the model\'s own point, no size or lastCtx from 10k up to the window ever skips; 2,000 seeded random cases: every skip has max(est, firing) + 124000 <= modelWindow', () => {
  for (const mw of [200000, 1000000]) {
    const own = compact.firingPoint(mw, null);
    for (let ctx = 10000; ctx <= mw; ctx += 3000) assert.equal(compact.afterRoundSkip({ trigger: 'auto', on: true, kind: 'main-headless', messages: roundEnd(1, 1200), size: ctx, lastCtx: ctx, modelWindow: mw, firing: own, skipped: false }).skip, false, `${mw} at ${ctx}`);
  }
  let seed = 123456789;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  let skips = 0;
  for (let i = 0; i < 2000; i++) {
    const mw = 200000 + Math.floor(rnd() * 800000);
    const floor = rnd() < 0.3 ? null : 100000 + Math.floor(rnd() * 900000);
    const pct = rnd() < 0.5 ? null : 10 + Math.floor(rnd() * 91);
    const fw = floor === null ? mw : Math.min(floor, mw);
    const firing = rnd() < 0.15 ? undefined : compact.firingPoint(fw, pct);
    const lastCtx = 10000 + Math.floor(rnd() * (mw - 10000));
    const size = lastCtx + Math.floor(rnd() * 20000);
    const msgs = roundEnd(1, 100 + Math.floor(rnd() * 5000));
    const d = compact.afterRoundSkip({ trigger: 'auto', on: true, kind: 'main-interactive', messages: msgs, size, lastCtx, modelWindow: mw, firing, skipped: false });
    if (d.skip) {
      skips++;
      const est = Math.max(size, lastCtx + Math.ceil(compact.historyChars([msgs[msgs.length - 1]]) / compact.AFTER_ROUND_CHARS_PER_TOKEN));
      const f = Number.isFinite(firing) && firing > 0 ? firing : compact.firingPoint(mw, null);
      assert.ok(Math.max(est, f) + 124000 <= mw, `case ${i}: ${JSON.stringify({ mw, floor, pct, lastCtx, size, firing })}`);
    }
  }
  assert.ok(skips > 100, `the property is exercised (${skips} skips)`);
});

test('REG D3 (mod): a main auto check on a 1M model with no window anywhere, history ending in a tool round and lastCtx 967,000 goes native (no skip-after-tool-round event)', async () => {
  const s = await setupCompact({ ctx: 967000 });
  const e = Object.freeze({ trigger: 'auto', messages: roundEnd() });
  const r = await compactWith(s, e);
  assert.equal(r.sent[0], e);
  assert.equal(cev(s).some((x) => x.action === 'skip-after-tool-round'), false);
});

test('FF D3 (mod): the same with lastCtx 300,000 and no window is still native (the plugin\'s estimate alone would have skipped); with the user\'s window 433000 and lastCtx 410,000 the skip happens (the bound does not switch the lever off where a window is set)', async () => {
  const s = await setupCompact({ ctx: 300000 });
  const e = Object.freeze({ trigger: 'auto', messages: roundEnd() });
  const r = await compactWith(s, e);
  assert.equal(r.sent[0], e, 'native: the check comes at Claude Code\'s own point, 967k');
  assert.equal(cev(s).some((x) => x.action === 'skip-after-tool-round'), false);
  const w = await setupCompact({ ctx: 410000, env: { ...ENV, [WINDOW]: '433000' } });
  const rw = await compactWith(w, Object.freeze({ trigger: 'auto', messages: roundEnd() }));
  assert.equal(rw.sent.length, 0);
  assert.equal(typeof rw.returned.skip, 'string');
  const ev = cev(w).at(-1);
  assert.equal(ev.action, 'skip-after-tool-round');
  assert.equal(ev.firing, 400000, 'the firing point in force is on the event');
  // The plugin's own window (a rule of the user's): the same.
  const own = await setupCompact({ ctx: 410000, files: { '/data/policy.json': keepOverlayText() }, model: 'claude-opus-5-5' });
  const ro = await compactWith(own, Object.freeze({ trigger: 'auto', messages: roundEnd() }));
  assert.equal(cev(own).at(-1).action, 'skip-after-tool-round');
  assert.equal(ro.sent.length, 0);
});

test('FF D3 + WP5 item 2 (mod): the firing point the engine reported at the start (observed.threshold) bounds the wait while the window in force is the one it was read under; once the window changed, the formula takes over', async () => {
  // An observed point of 900,000 (a model whose own point is later than the 967k formula would say is impossible; this is the engine's number): 900k + 124k > 1M.
  const hi = await setupCompact({ ctx: 100000, fakeOpts: { threshold: 900000 } });
  const r = await compactWith(hi, Object.freeze({ trigger: 'auto', messages: roundEnd() }));
  assert.equal(r.sent.length, 1, 'native: observed 900k + 124k does not fit 1M');
  // A point of 700,000 fits (the formula alone, 967k, would refuse): the exact value wins when the window is as it was.
  const mid = await setupCompact({ ctx: 100000, fakeOpts: { threshold: 700000 } });
  const rm = await compactWith(mid, Object.freeze({ trigger: 'auto', messages: roundEnd() }));
  assert.equal(rm.sent.length, 0);
  const ev = cev(mid).at(-1);
  assert.deepEqual([ev.action, ev.firing], ['skip-after-tool-round', 700000]);
  // The window changed after the read (a user's /autocompact, a cold cut lowering it): the stale threshold is not used.
  const changed = await setupCompact({ ctx: 100000, fakeOpts: { threshold: 900000 } });
  changed.f.env[WINDOW] = '300000';
  const rc = await compactWith(changed, Object.freeze({ trigger: 'auto', messages: roundEnd() }));
  assert.equal(rc.sent.length, 0, 'the formula for 300000 (267k) fits');
  assert.equal(cev(changed).at(-1).firing, 267000);
});

// ---------------------------------------------------------------- D11: stub acceptance

test('FF D11 (mod): onAuto stub with no window anywhere and session.usage failing: the auto check is refused with window-unknown (native), never accepted against 1M; a manual /compact in the same state is still judged on its freed share; with the window observed at the start, an auto check is judged as before', async () => {
  const e = (trigger) => Object.freeze({ trigger, messages: replyEnd(30, 30000) });
  const s = await setupCompact({ files: STUB_CFG, brokenUsage: true });
  const auto = await compactWith(s, e('auto'));
  assert.equal(auto.sent.length, 1, 'the engine\'s summary');
  const ev = cev(s).at(-1);
  assert.deepEqual([ev.action, ev.reason], ['native', 'window-unknown']);
  const manual = await compactWith(s, e('manual'));
  assert.ok(Array.isArray(manual.returned.messages), 'a manual compaction is stubbed on its freed share');
  assert.equal(cev(s).at(-1).action, 'stub');
  // The read at the start answered, later reads fail: plan.observed.window is the fallback.
  const t = await setupCompact({ files: STUB_CFG });
  const later = { ...t, $: breakMethod(t.f.$, 'session.usage', 'reject') };
  const ok = await compactWith(later, e('auto'));
  assert.ok(Array.isArray(ok.returned.messages), 'stubbed against the observed window');
  assert.equal(cev(t).at(-1).action, 'stub');
});

// ---------------------------------------------------------------- D5: keep-alive ceiling

test('FF D5: pingDecision refuses near-limit when idle.ctx + 124,000 > the model window (unknown window: 1,000,000); 870,000 on 1M and 70,000 on 200K pass that check', () => {
  assert.equal(ka.KA_LIMIT_HEADROOM, 124000);
  const BASE_REC = { id: 'main', model: 'claude-fable-5-2', effort: 'max', ctx: 300000, lastAt: 1000, lastEndAt: 61000, ttl: '1h', status: 'idle', lastStop: 'end_turn', kind: 'main-interactive' };
  const T0 = Date.parse('2026-11-24T10:00:00Z');
  const M = 60000;
  const PRICES = DEFAULTS.stats.pricesPerMTok;
  const gate = (ctx, modelWindow) => {
    const rec = { ...BASE_REC, ctx, lastAt: T0, lastEndAt: T0 + M };
    const idle = ka.newIdle(rec, { now: T0 + M, kind: 'main-interactive' });
    return { on: true, ended: false, interactive: true, idle, rec, knobs: { enabled: true, maxPings: 2, minContext: 50000 }, componentOn: true, netPaused: false, turnOpen: false, personAt: -Infinity, conf: ka.kaConfig({}), sessionPings: 0, rate: [{ kind: 'five_hour', percentUsed: 40 }], rateAgeMs: 60000, sessionModel: 'claude-fable-5-2', prices: PRICES, expectedOut: 60, now: T0 + 55 * M, ...(modelWindow === undefined ? {} : { modelWindow }) };
  };
  assert.equal(ka.pingDecision(gate(900000, 1000000)).reason, 'near-limit');
  assert.notEqual(ka.pingDecision(gate(870000, 1000000)).reason, 'near-limit');
  assert.equal(ka.pingDecision(gate(900000, null)).reason, 'near-limit');
  assert.equal(ka.pingDecision(gate(900000, undefined)).reason, 'near-limit');
  assert.equal(ka.pingDecision(gate(900000, NaN)).reason, 'near-limit');
  assert.notEqual(ka.pingDecision(gate(870000, null)).reason, 'near-limit');
  assert.equal(ka.pingDecision(gate(150000, 200000)).reason, 'near-limit');
  assert.notEqual(ka.pingDecision(gate(70000, 200000)).reason, 'near-limit');
  assert.equal(ka.pingDecision(gate(76001, 200000)).reason, 'near-limit', '76,001 + 124,000 > 200,000');
  assert.notEqual(ka.pingDecision(gate(76000, 200000)).reason, 'near-limit');
  assert.equal(ka.pingDecision(gate(40000, 200000)).reason, 'below-floor', 'the floor is asked first');
});

// ---------------------------------------------------------------- cold cut / re-stub with no plugin window

test('FF (REG for the guard) cold cut and re-stub under STANDARD with the opt-ins (onAuto stub) and no window: the plugin sets no window value at all, and the re-stub at the resume answers floor-not-own', async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `toolu_r${i}`);
  const record = JSON.stringify({ v: 1, generation: 1, at: 1_000_000, trigger: 'auto', dir: '/data/spill/sess-1/compact', rulesKept: false, ids, count: ids.length, pid: '999' });
  const files = { ...STUB_CFG, '/data/state/sess-1/main/stub-compact.json': record };
  const f = fake({ env: ENV, files, model: 'claude-haiku-5-5', manualTimers: true });
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  await runStart(hooks, f.$, HEADLESS);
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(windowSets(f.sets), [], 'no window value, not even the cold window 100000');
  const ev = modLines(st, f.written).filter((x) => x.component === 'compaction' && x.action === 'restub-at-resume');
  assert.deepEqual(ev.map((x) => [x.window, x.reason]), [[null, 'floor-not-own']]);
});

// ---------------------------------------------------------------- counterfactual (R3.3, D7, D8; WP5 item 8)

const T0 = Date.UTC(2026, 10, 26, 12, 0, 0);
const MIN = 60000;
const PRICES = DEFAULTS.stats.pricesPerMTok;
const SID = 'cf-sess';
function loopRequests({ session = SID, n = 120, grow = 6000, start = 30000 } = {}) {
  const out = [];
  let ctx = start;
  for (let i = 0; i < n; i++) {
    out.push({ session, agent: null, ts: T0 + i * MIN, model: 'claude-opus-5-5', in: 10, cr: i ? ctx - grow : 0, cw: i ? grow : ctx, cw5: 0, cw1: i ? grow : ctx, out: 800, think: 300, compact: null });
    ctx += grow;
  }
  return out;
}
const applied = (session, w, seen) => ({ ts: new Date(T0 - 1000).toISOString(), session, agent: null, component: 'lifecycle', action: 'applied', switches: w ? { [WINDOW]: String(w) } : { CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'off' }, ...(seen ? { windowSeen: seen } : {}) });

test('FF R3.3 / D7: a session with no plugin window replays both worlds at the window Claude Code had (applied.windowSeen): 1,000,000, 200,000 or 500,000; the lever shows 0 and the text says "the same window in both worlds"', () => {
  const requests = loopRequests();
  for (const [seen, tokens] of [[{ tokens: 1000000, source: 'model-default' }, 1000000], [{ tokens: 200000, source: 'auto' }, 200000], [{ tokens: 500000, source: 'settings' }, 500000]]) {
    const input = cf.inputsFrom({ requests, events: [applied(SID, null, seen)], prices: PRICES, hiddenUsd: 0 });
    assert.equal(input.windows.on.get(SID), tokens, JSON.stringify(seen));
    assert.equal(input.windows.offBy.get(SID), tokens);
    assert.equal(input.pluginWindow, false);
    const v = cf.counterfactual(input, { actualUsd: cf.scenario(input, cf.CENTRAL).usd });
    assert.equal(v.levers.window.central, 0);
    assert.match(cf.formatCounterfactual(v).join('\n'), new RegExp(`the same window in both worlds \\(${tokens.toLocaleString('en-US')}\\): 0`));
    assert.match(cf.formatCounterfactual(v).join('\n'), /assumes: .*the window Claude Code had \(seen at the session start\)/);
  }
  // Precedence: the plugin's applied window, then a respected user window, then windowSeen, then --off-window.
  const respected = { ts: new Date(T0 - 900).toISOString(), session: SID, agent: null, component: 'lifecycle', action: 'respected-user-value', name: WINDOW, knob: 'session.compactWindow', source: 'env', value: '300000' };
  const u = cf.inputsFrom({ requests, events: [applied(SID, null, { tokens: 500000, source: 'env' }), respected], prices: PRICES, hiddenUsd: 0 });
  assert.equal(u.windows.on.get(SID), 300000, 'the respected user window beats windowSeen');
  const none = cf.inputsFrom({ requests, events: [applied(SID, null)], prices: PRICES, hiddenUsd: 0, offWindow: 750000 });
  assert.equal(none.windows.on.get(SID), 750000, 'nothing seen: --off-window');
  const skip = { ts: new Date(T0 - 1000).toISOString(), session: 's2', agent: null, component: 'lifecycle', action: 'skip', windowSeen: { tokens: 200000, source: 'auto' } };
  const sk = cf.inputsFrom({ requests: loopRequests({ session: 's2' }), events: [skip], prices: PRICES, hiddenUsd: 0 });
  assert.equal(sk.windows.on.get('s2'), 200000, 'a skip event carries windowSeen too');
  for (const bad of [{ tokens: 50, source: 'x' }, { tokens: 'big', source: 'x' }, { tokens: 1500000, source: 'x' }]) {
    const b = cf.inputsFrom({ requests, events: [applied(SID, null, bad)], prices: PRICES, hiddenUsd: 0 });
    assert.equal(b.windows.on.get(SID), cf.DEFAULT_WINDOW, JSON.stringify(bad));
  }
});

test('REG m11: a 0.4.6 session (applied with a window switch of 433000 and no windowSeen) still replays 433000 against the default, from its own event', () => {
  const input = cf.inputsFrom({ requests: loopRequests(), events: [applied(SID, 433000)], prices: PRICES, hiddenUsd: 0 });
  assert.equal(input.windows.on.get(SID), 433000);
  assert.equal(input.windows.offBy.get(SID), cf.DEFAULT_WINDOW);
  assert.equal(input.pluginWindow, true);
  // A windowSeen next to a plugin window does not override it.
  const both = cf.inputsFrom({ requests: loopRequests(), events: [applied(SID, 433000, { tokens: 433000, source: 'env' })], prices: PRICES, hiddenUsd: 0 });
  assert.equal(both.windows.offBy.get(SID), cf.DEFAULT_WINDOW);
});

test('FF I6 / D8: formatCounterfactual prints a "one-round wait" row of $0.00 saying inert when the selection holds no wait event, and "not separated (2 waits)" when it holds two', () => {
  const requests = loopRequests();
  const wait = (action) => ({ ts: new Date(T0 + 5 * MIN).toISOString(), session: SID, agent: null, component: 'compaction', action });
  const text = (events) => {
    const input = cf.inputsFrom({ requests, events: [applied(SID, 433000), ...events], prices: PRICES, hiddenUsd: 0 });
    const v = cf.counterfactual(input, { actualUsd: cf.scenario(input, cf.CENTRAL).usd });
    assert.ok(v.levers.oneRoundWait, 'on the JSON too');
    return { v, text: cf.formatCounterfactual(v).join('\n') };
  };
  const none = text([]);
  assert.match(none.text, /one-round wait.*\$0\.00.*inert: no wait in these sessions/);
  assert.equal(none.v.counts.waits, 0);
  const two = text([wait('skip-after-tool-round'), wait('cut-after-reply'), wait('stub')]);
  assert.equal(two.v.counts.waits, 2);
  assert.match(two.text, /one-round wait.*\$0\.00.*in the bill with the plugin, not separated \(2 waits\)/);
  assert.equal(two.v.levers.oneRoundWait.central, 0);
});

// ---------------------------------------------------------------- selftest (S8), doctor (S9)

function copyRoot(mutate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'us-wp3-'));
  fs.cpSync(path.join(ROOT, 'config'), path.join(dir, 'config'), { recursive: true });
  mutate(dir);
  return dir;
}
test('FF S8: the self-test no longer assumes STANDARD wants a window: a STANDARD that sets one fails `switches` with the code window; the shipped tree passes, and STRONG\'s Haiku headless cell still desires 333000', () => {
  const sw = (root) => selftest.runSelfTest({ root }).checks.find((c) => c.id === 'switches');
  assert.deepEqual([sw(ROOT).ok, sw(ROOT).code], [true, null]);
  const old = copyRoot((dir) => {
    const f = path.join(dir, 'config', 'policy.standard.json');
    const p = JSON.parse(fs.readFileSync(f, 'utf8'));
    p.rules.find((r) => r.id === 'base').set['window.tokens'] = 433000;
    fs.writeFileSync(f, JSON.stringify(p));
  });
  try {
    assert.deepEqual([sw(old).ok, sw(old).code], [false, 'window']);
  } finally {
    fs.rmSync(old, { recursive: true, force: true });
  }
  const noStrong = copyRoot((dir) => {
    const f = path.join(dir, 'config', 'policy.strong.json');
    const p = JSON.parse(fs.readFileSync(f, 'utf8'));
    p.rules = p.rules.filter((r) => !/window/.test(r.id));
    fs.writeFileSync(f, JSON.stringify(p));
  });
  try {
    assert.deepEqual([sw(noStrong).ok, sw(noStrong).code], [false, 'window'], 'a STRONG without its window rules fails the check');
  } finally {
    fs.rmSync(noStrong, { recursive: true, force: true });
  }
});

test('FF S9 / WP5 item 7: the doctor row with no window switch describes Claude Code\'s own point (about 967k on 1M models, 167k on 200K models), lists the rules whose values sit at or above 167k as never firing there, notes a user value at or above 967k, and names observed points when given', () => {
  const pol = io.loadPolicies({ dataDir: null });
  const r = io.loadConfig({ dataDir: null, env: {} });
  const row = doctor.contextThresholdsRow({ raw: undefined, cfg: r.config, explicit: r.explicit, pol });
  assert.equal(row[0], 'ok');
  assert.equal(row[1], 'context thresholds');
  assert.match(row[2], /no window switch in force: Claude Code compacts each model at its own point \(about 967k on 1M models, 167k on 200K models\)/);
  assert.match(row[2], /200K models: .*rotate-long-agents: resume\.adviceMinContext at 200k/);
  assert.match(row[2], /never fire there/);
  assert.doesNotMatch(row[2], /1M models: .*rotate-long-agents/);
  assert.equal(row[3], null);
  // A value of the user's at or above 967k: a note with the fix line.
  const explicit = { ...r.explicit, 'rotate.noteAtContext': true };
  const user = doctor.contextThresholdsRow({ raw: undefined, cfg: { ...r.config, rotate: { ...r.config.rotate, noteAtContext: [990000] } }, explicit, pol });
  assert.equal(user[0], 'note');
  assert.match(user[2], /1M models: config\.json: rotate\.noteAtContext at 990k/);
  assert.match(user[3], /set-cell/);
  // Observed points replace the generic numbers.
  const seen = doctor.contextThresholdsRow({ raw: undefined, cfg: r.config, explicit: r.explicit, pol, observed: [{ key: 'claude-haiku-4-5', threshold: 167000, window: 200000 }, { key: 'claude-opus-5-5', threshold: 967000, window: 1000000 }] });
  assert.match(seen[2], /observed: claude-haiku-4-5 compacts at 167k \(window 200k\); claude-opus-5-5 at 967k \(window 1000k\)/);
  assert.doesNotMatch(seen[2], /about 967k on 1M models/);
  // A window in force: the row is as before.
  const w = doctor.contextThresholdsRow({ raw: '433000', source: 'environment', cfg: r.config, explicit: r.explicit, pol });
  assert.match(w[2], /window 433k \(CLAUDE_CODE_AUTO_COMPACT_WINDOW, environment\): the engine compacts at 400k/);
});

// ---------------------------------------------------------------- docs (R3.4) and privacy (windowSeen)

// public copy: test removed (it pins the window sentence and tables of the old READMEs)

test('REG privacy: with no plugin window, a user\'s window variables (a secret-looking percent override, a window value of text) appear nowhere the mod logged or wrote; the parsed numbers may', async () => {
  const MARK = 'ZZSECRET-tok-9876';
  for (const env of [{ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: MARK }, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: MARK }, { DISABLE_AUTO_COMPACT: MARK }]) {
    const st = mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    const f = fake({ env: { ...ENV, ...env } });
    await runStart(hooks, f.$, INTERACTIVE);
    await new Promise((r) => setTimeout(r, 30));
    const all = JSON.stringify(modLines(st, f.written)) + JSON.stringify(st.lines) + JSON.stringify(st.life.events) + JSON.stringify(st.sessionPlan || null) + Object.entries(f.written).map(([k, v]) => `${k}\n${v}`).join('\n');
    assert.equal(all.includes('ZZSECRET'), false, Object.keys(env)[0]);
    assert.ok(Object.keys(f.written).some((k) => /mod-pid-|mod\.json/.test(k)), 'the state files were written (and checked)');
  }
});

// ---------------------------------------------------------------- review fixes F3, F6, F7

test('FF review F3: after a /model switch to a model with another window the engine\'s start threshold is not trusted: observed 200K / 167k, the loop\'s model window now 1M: the bound is the formula (967k), not 167k', async () => {
  const s = await setupCompact({ ctx: 100000, fakeOpts: { ctxWindow: 200000, threshold: 167000 } });
  // control: while the window is as observed, 167k bounds the wait (167k + 124k fits no 200K model: native), so use a point that fits
  const e = Object.freeze({ trigger: 'auto', messages: roundEnd() });
  s.$.session = { ...s.$.session, usage: async () => ({ context: { window: 1000000, breakdown: { rawMaxTokens: 1000000, autoCompactThreshold: 967000, autocompactSource: 'model-default', isAutoCompactEnabled: true } } }) };
  const r = await compactWith(s, e);
  assert.equal(r.sent[0], e, 'native: the formula for 1M (967k + 124k > 1M), not the stale 167k (which would have skipped)');
  assert.equal(cev(s).some((x) => x.action === 'skip-after-tool-round'), false);
});

test('FF review F6 (invariant I5): under STANDARD (no window desired) a user\'s window from the environment, CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, DISABLE_AUTO_COMPACT or a settings key is still logged once as lifecycle/respected-user-value; nothing present gives none; no decision changes (no window set)', async () => {
  const run = async (env, settings) => {
    const st = mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    const f = fake({ env: { ...ENV, ...env }, ...(settings ? { settings } : {}) });
    await runStart(hooks, f.$, INTERACTIVE);
    await new Promise((r) => setTimeout(r, 20));
    return { f, ev: modLines(st, f.written).filter((x) => x.component === 'lifecycle' && x.action === 'respected-user-value' && x.name === WINDOW) };
  };
  const a = await run({ [WINDOW]: '250000' });
  assert.deepEqual(a.ev.map((x) => [x.source, x.value]), [['env', '250000']]);
  assert.deepEqual(windowSets(a.f.sets), [], 'nothing set');
  const b = await run({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '70' });
  assert.deepEqual(b.ev.map((x) => [x.source, x.value]), [['env (related): CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 70]]);
  const c = await run({ DISABLE_AUTO_COMPACT: '1' });
  assert.deepEqual(c.ev.map((x) => x.source), ['env (related): DISABLE_AUTO_COMPACT']);
  const d = await run({}, { autoCompactWindow: 300000 });
  assert.equal(d.ev.length, 1, 'a settings key');
  assert.match(d.ev[0].source, /settings|autoCompactWindow/);
  const n = await run({});
  assert.deepEqual(n.ev, [], 'nothing present: no event');
  const secret = await run({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: 'ZZSECRET-1' });
  assert.equal(JSON.stringify(secret.ev).includes('ZZSECRET'), false);
});

const userWindowEvents = (st, f) => modLines(st, f.written).filter((x) => x.component === 'lifecycle' && x.action === 'respected-user-value' && x.name === WINDOW);

test('REG WP4 leftover (a): the respected-user-value event is logged once per process: a second start on the same hooks (a reload) adds none; a window another live process set (state file, same value in the environment) logs inherited and no respected-user-value', async () => {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: { ...ENV, [WINDOW]: '250000' } });
  await runStart(hooks, f.$, INTERACTIVE);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(userWindowEvents(st, f).length, 1, 'the first start');
  await runStart(hooks, f.$, INTERACTIVE);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(st.sessionPlan.reload, true, 'the second start is a reload');
  assert.equal(userWindowEvents(st, f).length, 1, 'a reload logs no new respected-user-value');
  const other = { heartbeat: 1, pid: '777', session: 'parent', atMs: 1, switches: { [WINDOW]: { action: 'set', value: '333000', result: 'set' } } };
  const g = fake({ env: { ...ENV, [WINDOW]: '333000' }, files: { '/data/state/mod-pid-777.json': JSON.stringify(other) } });
  const r = await start(g, INTERACTIVE);
  assert.deepEqual(r.life.filter((x) => x.action === 'inherited').map((x) => `${x.name}:${x.source}`), [`${WINDOW}:process 777`]);
  assert.equal(r.life.filter((x) => x.action === 'respected-user-value' && x.name === WINDOW).length, 0, 'inherited, not the user\'s');
});

test('FF WP4 leftover (b): a failed start observation says why: observeFailed is timeout, error or shape (the word only) on the applied and skip events and in the heartbeat; a good read has none; no error line', async () => {
  const good = await start(fake({ env: ENV }), HEADLESS);
  assert.equal('observeFailed' in good.life.find((x) => x.action === 'applied'), false);
  for (const [mode, word] of [['hang', 'timeout'], ['reject', 'error'], ['throw', 'error'], ['garbage', 'shape']]) {
    const f = fake({ env: ENV });
    const st = mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    await runStart(hooks, breakMethod(f.$, 'session.usage', mode), HEADLESS);
    const lines = modLines(st, f.written);
    const applied = lines.find((x) => x.component === 'lifecycle' && x.action === 'applied');
    assert.equal(applied.observeFailed, word, mode);
    assert.equal(hbOf(f).observeFailed, word, `${mode}: heartbeat`);
    assert.equal(lines.filter((x) => x.component === 'error').length, 0, `${mode}: not an error line`);
  }
  const shape = fake({ env: ENV });
  shape.$.session = { ...shape.$.session, usage: async () => ({ context: { window: 1 } }) };
  const st2 = mod.resetForTest(() => 1_000_000);
  await runStart(capture().hooks, shape.$, HEADLESS);
  assert.equal(modLines(st2, shape.written).find((x) => x.action === 'applied').observeFailed, 'shape', 'no breakdown');
  // a skipped start that is still observed (a policy error) carries it on the skip event
  const bad = fake({ env: ENV, files: { '/data/policy.json': JSON.stringify({ version: 1, rules: [{ id: 'x', when: {}, set: { 'no.such.knob': 1 } }] }) } });
  const stb = mod.resetForTest(() => 1_000_000);
  await runStart(capture().hooks, breakMethod(bad.$, 'session.usage', 'reject'), HEADLESS);
  const skip = modLines(stb, bad.written).find((x) => x.component === 'lifecycle' && x.action === 'skip');
  assert.ok(skip, 'a skip event');
  assert.equal(skip.observeFailed, 'error');
});

test('FF WP4 leftover (c): an environment window and a settings key give one respected-user-value (the environment value); a settings read that failed while the engine reports source settings is not labelled an /autocompact override, a settings object that was read is', async () => {
  const both = fake({ env: { ...ENV, [WINDOW]: '250000' }, settings: { autoCompactWindow: 300000 } });
  const r = await start(both, INTERACTIVE);
  const ev = r.life.filter((x) => x.action === 'respected-user-value' && x.name === WINDOW);
  assert.deepEqual(ev.map((x) => [x.source, x.value]), [['env', '250000']]);
  const failed = fake({ env: ENV, windowSource: 'settings' });
  const rf = await start({ ...failed, $: breakMethod(failed.$, 'settings.read', 'reject') }, INTERACTIVE);
  assert.deepEqual(rf.life.filter((x) => x.action === 'respected-user-value' && x.name === WINDOW), [], 'unread settings: no override label');
  const read = fake({ env: ENV, windowSource: 'settings' });
  const rr = await start(read, INTERACTIVE);
  const evr = rr.life.filter((x) => x.action === 'respected-user-value' && x.name === WINDOW);
  assert.equal(evr.length, 1);
  assert.match(evr[0].source, /autocompact/);
});

test('FF WP4 review F6: an EMPTY window variable is not the user\'s value: the settings key is respected and logged, not env ""', async () => {
  const s = fake({ env: { ...ENV, [WINDOW]: '' }, settings: { autoCompactWindow: 300000 } });
  const r = await start(s, INTERACTIVE);
  const ev = r.life.filter((x) => x.action === 'respected-user-value' && x.name === WINDOW);
  assert.equal(ev.length, 1);
  assert.notEqual(ev[0].source, 'env', 'an empty variable is no env value');
});

test('FF review F7: a cut-after-reply event keeps the wait\'s firing point under `waitFiring` (the stub acceptance\'s own `firing` no longer overwrites it)', async () => {
  const s = await setupCompact({ files: STUB_CFG, ctx: 100000, env: { ...ENV, [WINDOW]: '433000' } });
  const r = await compactWith(s, Object.freeze({ trigger: 'auto', messages: roundEnd() }));
  assert.equal(typeof r.returned.skip, 'string');
  const ev = cev(s).at(-1);
  assert.equal(ev.action, 'cut-after-reply');
  assert.equal(ev.waitFiring, 400000, 'the wait\'s own bound');
});

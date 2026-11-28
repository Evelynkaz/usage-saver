// `window.stepGuard` (off | on): a model with a price step (a prompt size above which a request costs several times more) gets
// its compaction window set just above the step, so the conversation is compacted before it crosses it. STRONG only; the user's
// own window from any source still wins; a model without a step is left alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../hooks/mod.mjs';
import * as lc from '../lib/lifecycle.mjs';
import * as policy from '../lib/policy.mjs';
import * as mc from '../lib/modelcard.mjs';
import * as cf from '../scripts/counterfactual.mjs';
import * as advice from '../lib/advice.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, DEFAULTS, tmpDir, rm, write, isolatedEnv } from './helpers.mjs';
import { shippedPolicies } from './policy-grid.mjs';
import { fake, capture, runStart, modLines } from './mod-fake.mjs';
import { learnedStepCard, T0, HAIKU } from './wp7-hints-kit.mjs';

const WINDOW = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const INTERACTIVE = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const SHIPPED = shippedPolicies();
const profileFiles = (p, extra = {}) => ({ '/data/config.json': JSON.stringify({ version: 2, profile: p, ...extra }) });

// A card of `model` that knows the window Claude Code reported (what an earlier session observed).
function windowCard(model, tokens) {
  const c = mc.emptyCard(model, { now: T0, ccVersion: '2.1.330' });
  c.window = { tokens, at: T0, from: 'session' };
  return { [`/data/models/${mc.cardFileName(model)}`]: mc.serializeCard(c) };
}

async function start({ model = HAIKU, profile = 'strong', env = {}, files = {}, settings = {}, config = {}, ctxWindow } = {}) {
  const st = mod.resetForTest(() => 1_000_000);
  const f = fake({ env: { ...ENV, ...env }, model, settings, files: { ...profileFiles(profile, config), ...files }, ...(ctxWindow !== undefined ? { ctxWindow } : {}) });
  const { hooks } = capture();
  await runStart(hooks, f.$, INTERACTIVE);
  const lines = modLines(st, f.written);
  return { f, lines, applied: lines.find((x) => x.component === 'lifecycle' && x.action === 'applied'), sets: f.sets.filter(([n]) => n === WINDOW) };
}

// ---------------------------------------------------------------- the knob

test('the knob validates (off | on), is off in the defaults and STANDARD, on in STRONG, and the safe profile holds it off', () => {
  assert.deepEqual(policy.KNOBS['window.stepGuard'].values, ['off', 'on']);
  for (const v of ['off', 'on']) assert.equal(policy.checkKnobValue('window.stepGuard', v), null, v);
  for (const v of ['', 'ON', null, true, 'auto']) assert.ok(policy.checkKnobValue('window.stepGuard', v), String(v));
  assert.equal(DEFAULTS.window.stepGuard, 'off');
  assert.ok(policy.SAFE_CONSTRAINTS.some((c) => c.knob === 'window.stepGuard' && c.value === 'off'));
  const want = { standard: 'off', strong: 'on', safe: 'off' };
  for (const profile of Object.keys(want)) {
    const cfg = { ...DEFAULTS, profile };
    for (const kind of ['main-headless', 'main-interactive']) {
      for (const model of [HAIKU, 'claude-opus-5-5']) {
        const res = policy.resolveCell({ cell: policy.makeCell({ model, kind }, cfg), cfg, defaults: DEFAULTS, shipped: SHIPPED });
        assert.equal(res.knobs['window.stepGuard'].value, want[profile], `${profile} ${kind} ${model}`);
      }
    }
  }
  // the rule sits after the two window rules (the order of the first two is pinned elsewhere)
  assert.deepEqual(SHIPPED.strong.rules.slice(0, 2).map((r) => r.id), ['strong-window', 'strong-r10-window']);
});

// ---------------------------------------------------------------- the value (pure)

test('stepGuardWindow: compaction fires 8000 below the step: floor(step) + the card\'s offset (else 33000) - 8000, held to [100000, the observed window]; the cell\'s own lower value wins; no step or no window known: unchanged', () => {
  const cell = { value: 433000, rule: 'strong:strong-window', reason: 'the main session cell' };
  const SH = 'strong:strong-window';
  const g = (o) => lc.stepGuardWindow({ choice: cell, on: true, lo: 100000, observed: 1000000, windowSource: SH, guardSource: SH, ...o });
  // the offset: the card's own where known (Claude Code compacts `offset` tokens below the window), else 33000
  assert.equal(g({ offset: 33000 }).value, 125000);
  assert.equal(g({ offset: 20000 }).value, 112000);
  assert.equal(g({ offset: 50000 }).value, 142000);
  for (const bad of [null, undefined, 0, -5, NaN, '33000']) assert.equal(g({ offset: bad }).value, 125000, `offset ${String(bad)} falls back to 33000`);
  assert.equal(g({ offset: 20000.9 }).value, 112000, 'the offset is floored');
  assert.equal(g({ offset: 20000, lo: 50000 }).value, 100000, 'the lower bound still holds');
  assert.equal(g({ offset: 90000, lo: 300000, observed: 320000 }).value, 320000, 'the upper bound still holds');
  assert.deepEqual([g({}).value, g({}).guarded], [125000, true]);
  assert.equal(g({}).rule, 'window.stepGuard');
  assert.equal(g({ lo: 150000 }).value, 175000);
  assert.equal(g({ lo: 100000.9 }).value, 125000, 'the step is floored');
  assert.equal(g({ lo: 50000 }).value, 100000, 'the lower bound is 100000');
  assert.equal(g({ lo: 300000, observed: 320000 }).value, 320000, 'the upper bound is the observed window');
  assert.equal(g({ lo: 400000 }).value, 425000, 'still lower than the cell value 433000');
  assert.equal(g({ lo: 420000 }).guarded, false, 'the guard value 445000 is above the cell value: the cell value stands');
  // the cell's own value wins when it is lower than the guard's
  const low = lc.stepGuardWindow({ choice: { ...cell, value: 110000 }, on: true, lo: 100000, observed: 1000000 });
  assert.deepEqual([low.value, low.guarded, low.rule], [110000, false, 'strong:strong-window']);
  assert.equal(lc.stepGuardWindow({ choice: { ...cell, value: 125000 }, on: true, lo: 100000, observed: 1000000 }).guarded, false);
  // F1: {guard source: shipped | user} x {window source: shipped rule | user number | user null | none}
  const none = { value: null, rule: null, quiet: true };
  const userNum = { value: 200000, rule: 'config', reason: 'the main session cell' };
  const table = [
    // guardSource, windowSource, choice, want value (null: the choice as it was)
    ['strong:strong-window', 'strong:strong-r10-window', { ...cell, value: 333000 }, 125000],
    ['strong:strong-window', 'config', userNum, null],
    ['strong:strong-window', 'config', none, null],
    ['strong:strong-window', 'default', none, null],
    ['config', 'strong:strong-window', cell, 125000],
    ['config', 'config', userNum, null],
    ['config', 'config', none, null],
    ['config', 'default', none, 125000],
    ['policy.json:mine', 'default', none, 125000],
    ['policy.json:mine', 'policy.json:mine', userNum, null],
    ['standard:base', 'default', none, null],
  ];
  for (const [guardSource, windowSource, choice, want] of table) {
    const r = g({ guardSource, windowSource, choice });
    const label = `${guardSource} / ${windowSource} / ${JSON.stringify(choice)}`;
    if (want === null) assert.deepEqual([r.value, r.guarded, r.rule], [choice.value, false, choice.rule], label);
    else assert.deepEqual([r.value, r.guarded, r.rule], [want, true, 'window.stepGuard'], label);
  }
  // nothing known, or the knob off: the choice as it was
  for (const o of [{ on: false }, { on: undefined }, { lo: null }, { lo: 0 }, { lo: NaN }, { observed: null }, { observed: 90000 }, { observed: 0 }]) {
    const r = g(o);
    assert.deepEqual([r.value, r.guarded, r.rule], [433000, false, 'strong:strong-window'], JSON.stringify(o));
  }
});

// ---------------------------------------------------------------- the mod

test('STRONG with a model that has a step and a known window: the window is the step plus 25000; the event says so; the read-back names the value', async () => {
  const r = await start({ files: windowCard(HAIKU, 1000000) });
  assert.deepEqual(r.sets, [[WINDOW, '125000']]);
  assert.equal(r.applied.stepGuard, true);
  assert.equal(r.applied.rules[WINDOW], 'window.stepGuard');
  assert.equal(r.applied.switches[WINDOW], '125000');
  // I7: the event holds no path, text or identifier of the project
  assert.doesNotMatch(JSON.stringify(r.applied), /\/w\b/);
});

test('the learned step wins over the seed: a card whose step is at 150k gives 175000', async () => {
  const files = learnedStepCard();
  const [file, text] = Object.entries(files)[0];
  const c = mc.parseCard(text);
  c.step = { lo: 145000, hi: 155000, factor: 3, n: 2 };
  c.window = { tokens: 1000000, at: T0, from: 'session' };
  const r = await start({ files: { [file]: mc.serializeCard(c) } });
  assert.deepEqual(r.sets, [[WINDOW, '175000']]);
  assert.equal(r.applied.stepGuard, true);
});

test('the window Claude Code reports in THIS session holds the value down (120000: 120000, not 125000); it wins over the card\'s; the card only stands in when it is not read', async () => {
  const a = await start({ ctxWindow: 120000 });
  assert.deepEqual(a.sets, [[WINDOW, '120000']]);
  assert.equal(a.applied.stepGuard, true);
  const b = await start({ ctxWindow: 120000, files: windowCard(HAIKU, 1000000) });
  assert.deepEqual(b.sets, [[WINDOW, '120000']], 'this session\'s window over the card\'s 1000000');
  const c = await start({ ctxWindow: 1000000, files: windowCard(HAIKU, 120000) });
  assert.deepEqual(c.sets, [[WINDOW, '125000']], 'this session\'s 1000000 over the card\'s 120000');
});

test('the offset: compaction fires 8000 tokens below the step: the card\'s own offset is used (20000: 112000), else 33000 (125000)', async () => {
  const files = windowCard(HAIKU, 1000000);
  const [file, text] = Object.entries(files)[0];
  const c = mc.parseCard(text);
  c.threshold = { tokens: 380000, raw: 400000, offset: 20000, source: 'env', autoOn: true, at: T0, ccVersion: '2.1.330' };
  const r = await start({ files: { [file]: mc.serializeCard(c) } });
  assert.deepEqual(r.sets, [[WINDOW, '112000']]);
  const plain = await start({ files });
  assert.deepEqual(plain.sets, [[WINDOW, '125000']]);
});

test('a read of the window that fails sets no window at all (the card is not a stand-in for a session whose window could not be read)', async () => {
  const st = mod.resetForTest(() => 1_000_000);
  const f = fake({ env: ENV, model: HAIKU, files: { ...profileFiles('strong'), ...windowCard(HAIKU, 1000000) } });
  f.$.session.usage = async () => {
    throw new Error('usage failed');
  };
  const { hooks } = capture();
  await runStart(hooks, f.$, INTERACTIVE);
  assert.deepEqual(f.sets.filter(([n]) => n === WINDOW), []);
  const lines = modLines(st, f.written);
  assert.ok(!lines.some((x) => x.component === 'lifecycle' && x.action === 'applied' && x.stepGuard === true));
});

test('agent teams on: the process window is shared with teammates whose models may have no step: the guard does not act (the profile\'s window stays)', async () => {
  const r = await start({ env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' }, files: windowCard(HAIKU, 1000000) });
  assert.deepEqual(r.sets, [[WINDOW, '433000']]);
  assert.equal('stepGuard' in r.applied, false);
  const off = await start({ env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '0' } });
  assert.deepEqual(off.sets, [[WINDOW, '125000']], 'teams off: guarded');
});

test('a window the user chose in their own config or policy (a number or an explicit null) is never replaced by the guard; the guard sets its value only where the user turned it on and nobody asks for a window', async () => {
  const files = windowCard(HAIKU, 1000000);
  const num = await start({ files, config: { window: { tokens: 200000 } } });
  assert.deepEqual(num.sets, [[WINDOW, '200000']], 'the user\'s number');
  assert.equal('stepGuard' in num.applied, false);
  assert.equal(num.applied.rules[WINDOW], 'config.json');
  const nul = await start({ files, config: { window: { tokens: null } } });
  assert.deepEqual(nul.sets, [], 'the user\'s explicit null');
  assert.ok(!nul.applied || !('stepGuard' in nul.applied));
  const overlay = { '/data/policy.json': JSON.stringify({ version: 1, rules: [{ id: 'mine', when: {}, set: { 'window.tokens': 250000 } }] }) };
  const pol = await start({ files: { ...files, ...overlay } });
  assert.deepEqual(pol.sets, [[WINDOW, '250000']], 'the user\'s policy value');
  assert.equal('stepGuard' in pol.applied, false);
  // the user turned the guard on themselves under STANDARD (no window rule anywhere): their guard sets its value
  const own = await start({ profile: 'standard', config: { window: { stepGuard: 'on' } } });
  assert.deepEqual(own.sets, [[WINDOW, '125000']]);
  assert.equal(own.applied.stepGuard, true);
  // ... but not over a window of theirs under STANDARD
  const own2 = await start({ profile: 'standard', config: { window: { stepGuard: 'on', tokens: 300000 } } });
  assert.deepEqual(own2.sets, [[WINDOW, '300000']]);
  assert.equal('stepGuard' in own2.applied, false);
});

test('a model without a step is left alone: STRONG\'s own value, no stepGuard in the event', async () => {
  for (const model of ['claude-opus-5-5', 'claude-fable-5-2', 'claude-newmodel-9']) {
    const r = await start({ model, files: windowCard(model, 1000000) });
    assert.deepEqual(r.sets, [[WINDOW, '433000']], model);
    assert.equal('stepGuard' in r.applied, false, model);
    assert.equal(r.applied.rules[WINDOW], 'strong:strong-window', model);
  }
});

test('a model\'s FIRST session (no card yet) is guarded: the window Claude Code reports in the session is the clamp\'s upper bound', async () => {
  const r = await start({});
  assert.deepEqual(r.sets, [[WINDOW, '125000']]);
  assert.equal(r.applied.stepGuard, true);
});

test('the user\'s own window wins from every source, and the guard is not logged as applied', async () => {
  const files = windowCard(HAIKU, 1000000);
  const cases = [
    { env: { [WINDOW]: '300000' } },
    { settings: { autoCompactWindow: 500000 } },
    { env: { DISABLE_AUTO_COMPACT: '1' } },
    { env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50' } },
  ];
  for (const c of cases) {
    const r = await start({ files, ...c });
    assert.deepEqual(r.sets, [], JSON.stringify(c));
    assert.ok(!r.applied || !('stepGuard' in r.applied), JSON.stringify(c));
    const respected = r.lines.filter((x) => x.component === 'lifecycle' && x.action === 'respected-user-value' && x.knob === 'window.tokens');
    assert.equal(respected.length, 1, JSON.stringify(c));
    assert.doesNotMatch(JSON.stringify(respected), /125000/);
  }
});

test('the knob off in STRONG (the user\'s config) gives STRONG\'s own value', async () => {
  const r = await start({ files: windowCard(HAIKU, 1000000), config: { window: { stepGuard: 'off' } } });
  assert.deepEqual(r.sets, [[WINDOW, '333000']]);
  assert.equal('stepGuard' in r.applied, false);
});

test('STANDARD and safe set no window (I2), also with a card that knows the window; safe holds the knob off even when asked', async () => {
  for (const [profile, config] of [['standard', {}], ['safe', {}], ['safe', { window: { stepGuard: 'on' } }]]) {
    const r = await start({ profile, config, files: windowCard(HAIKU, 1000000) });
    assert.deepEqual(r.sets, [], `${profile} ${JSON.stringify(config)}`);
    assert.ok(!r.applied || !('stepGuard' in r.applied), profile);
  }
});

// ---------------------------------------------------------------- --vs-off and the doctor

test('--vs-off: the guard\'s value is the window of the `window` row, and the row says how many sessions it chose; no row of its own', () => {
  const M = 60000;
  const T = Date.UTC(2026, 10, 26, 12, 0, 0);
  const requests = [];
  for (let i = 0; i < 40; i++) requests.push({ session: 'S1', agent: 'main', ts: T + i * M, model: HAIKU, in: 10, cr: 20000 + i * 5000, cw: 1000, cw5: 0, cw1: 1000, out: 100, uses: [] });
  const applied = (stepGuard) => ({ ts: new Date(T).toISOString(), session: 'S1', agent: null, component: 'lifecycle', action: 'applied', switches: { [WINDOW]: '125000' }, ...(stepGuard ? { stepGuard: true } : {}) });
  const prices = DEFAULTS.stats.pricesPerMTok;
  const run = (stepGuard) => {
    const input = cf.inputsFrom({ requests, events: [applied(stepGuard)], prices, hiddenUsd: 0 });
    assert.equal(input.windows.on.get('S1'), 125000);
    const v = cf.counterfactual(input, { actualUsd: cf.scenario(input, cf.CENTRAL).usd });
    return { v, text: cf.formatCounterfactual(v).join('\n') };
  };
  const on = run(true);
  assert.equal(on.v.stepGuardSessions, 1);
  assert.match(on.text, /window .*125,000.*1 of these set by the step guard/);
  assert.equal(on.text.split('\n').filter((l) => /step guard/.test(l)).length, 1, 'inside the window row only');
  const off = run(false);
  assert.equal(off.v.stepGuardSessions, 0);
  assert.doesNotMatch(off.text, /step guard/);
});

test('the doctor\'s `price step` row names the guard, with the cost of earlier compaction; without a guard event it names the knob as the way out', () => {
  const rows = [];
  for (let i = 0; i < 6; i++) rows.push({ session: 'S1', agent: 'main', ts: T0 + i * 60000, model: HAIKU, in: 150000, cr: 0, cw: 0, cw5: 0, cw1: 0, out: 100, uses: [] });
  const prices = DEFAULTS.stats.pricesPerMTok;
  const ev = { component: 'lifecycle', action: 'applied', session: 'S1', stepGuard: true, switches: { [WINDOW]: '125000' } };
  const withGuard = advice.opportunityOf({ rows, prices, events: [ev] }).rows.find((x) => x.check === 'price step');
  const without = advice.opportunityOf({ rows, prices, events: [] }).rows.find((x) => x.check === 'price step');
  assert.ok(withGuard && without);
  assert.match(withGuard.detail, /window\.stepGuard set the window just above the step in 1 of these sessions.*summary request/);
  assert.doesNotMatch(without.detail, /window\.stepGuard/);
  assert.match(without.fix, /window\.stepGuard \(STRONG profile, off elsewhere\).*earlier/);
  // honest words: the guard pays only when the session goes on; the break-even number is called an estimate
  assert.match(without.fix, /pays only when the session goes on for several requests after the step: a session that ends soon after crossing it pays a summary request and loses the conversation's detail for nothing/);
  assert.match(without.fix, /about five or six requests past the guard point: a hand estimate, not a measurement/);
  // agent teams on: the guard does not act; the row says so (and does not without teams)
  assert.doesNotMatch(without.fix, /agent teams/);
  const teams = advice.opportunityOf({ rows, prices, events: [], flags: { agentTeams: true } }).rows.find((x) => x.check === 'price step');
  assert.match(teams.fix, /not applied with agent teams on: the window is shared with teammates/);
});

test('a session continued after /clear keeps the guarded window and its new session id carries stepGuard too (so --vs-off does not undercount); again after a second /clear', async () => {
  const st = mod.resetForTest(() => 1_000_000);
  const f = fake({ env: ENV, model: HAIKU, files: profileFiles('strong') });
  const { hooks } = capture();
  await runStart(hooks, f.$, INTERACTIVE);
  const first = modLines(st, f.written).find((x) => x.component === 'lifecycle' && x.action === 'applied');
  assert.equal(first.stepGuard, true);
  let n = 1;
  for (const id of ['sess-2', 'sess-3']) {
    n++;
    f.$.session.id = async () => id;
    const st2 = mod.resetForTest(() => 1_000_000 + n * 1000);
    const cap = capture();
    await runStart(cap.hooks, f.$, INTERACTIVE);
    const applied = modLines(st2, f.written).find((x) => x.component === 'lifecycle' && x.action === 'applied' && x.session === id);
    assert.deepEqual(f.sets.filter(([k]) => k === WINDOW), [[WINDOW, '125000']], `${id}: the window is kept, not set again`);
    assert.equal(applied.switches[WINDOW], '125000', id);
    assert.ok(applied.kept.includes(WINDOW) && !applied.set.includes(WINDOW) && !applied.reSet.includes(WINDOW), `${id}: kept`);
    assert.equal(applied.stepGuard, true, `${id}: the kept guarded window carries the flag`);
  }
});

test('the `start prefix` info line names the knob that budgets the skill listing, only where the listing size is known', () => {
  const rows = [{ session: 'S1', agent: 'main', ts: T0, model: HAIKU, in: 1000, cr: 0, cw: 20000, cw5: 0, cw1: 20000, out: 100, uses: [] }];
  const prices = DEFAULTS.stats.pricesPerMTok;
  const listing = { component: 'prefix', action: 'listing', session: 'S1', ts: new Date(T0).toISOString(), skills: { n: 12, tokens: 3000 } };
  const withL = advice.opportunityOf({ rows, prices, events: [listing] }).info.find((x) => x.check === 'start prefix');
  assert.match(withL.detail, /listed in it: skills 12 \(.*tokens\); prefix\.skillChars \(off in every profile\) sets a budget for the skill listing: with a lower budget skills keep their names and lose their descriptions/);
  const without = advice.opportunityOf({ rows, prices, events: [] }).info.find((x) => x.check === 'start prefix');
  assert.ok(without);
  assert.doesNotMatch(without.detail, /skillChars/);
});

// ---------------------------------------------------------------- `profile show` and `profile cell`

const PROFILE = path.join(ROOT, 'scripts', 'profile.mjs');
function profileRun(args, { withCard, teams = false } = {}) {
  const base = tmpDir('ms-sg-');
  try {
    const data = path.join(base, 'data');
    write(path.join(data, 'config.json'), JSON.stringify({ version: 2, profile: 'strong' }));
    if (withCard) for (const [file, text] of Object.entries(windowCard(HAIKU, 1000000))) write(path.join(data, 'models', path.basename(file)), text);
    write(path.join(data, 'state', 'mod-pid-4242.json'), JSON.stringify({ heartbeat: 1, pid: '4242', session: 's', atMs: 1, model: HAIKU, isInteractive: true, switches: {
      [WINDOW]: { action: 'set', value: '125000', result: 'set', rule: 'window.stepGuard' },
    } }));
    const env = { CLAUDE_PID: '4242', [WINDOW]: '125000', ...(teams ? { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' } : {}) };
    const r = spawnSync(process.execPath, [PROFILE, '--data', data, ...args], { encoding: 'utf8', cwd: base, env: isolatedEnv(base, env), timeout: 30000 });
    return r.stdout;
  } finally {
    rm(base);
  }
}

test('profile show: the window the config asks for is the guarded one, and a window the guard set is not reported as differing; with no window known yet it says the guard decides at session start', () => {
  const known = profileRun(['show'], { withCard: true });
  assert.match(known, /the config now asks for: [^\n]*CLAUDE_CODE_AUTO_COMPACT_WINDOW=125000/);
  assert.doesNotMatch(known, /differs: [^\n]*CLAUDE_CODE_AUTO_COMPACT_WINDOW/);
  const unknown = profileRun(['show'], {});
  assert.match(unknown, /the step guard decides at session start from the window Claude Code reports/);
  assert.doesNotMatch(unknown, /differs: [^\n]*CLAUDE_CODE_AUTO_COMPACT_WINDOW/);
  const teams = profileRun(['show'], { withCard: true, teams: true });
  assert.match(teams, /the step guard is not applied with agent teams on: the window is shared with teammates/);
  assert.match(teams, /the config now asks for: [^\n]*CLAUDE_CODE_AUTO_COMPACT_WINDOW=433000/);
});

test('profile cell: a model with a known price step gets one line about the guarded window (the model\'s window known, not yet known, agent teams on); a model without a step gets none', () => {
  const withCard = profileRun(['cell', '--model', HAIKU, '--kind', 'main-interactive'], { withCard: true });
  assert.match(withCard, /step guard: window 125000 \(price step 100k prompt tokens: compaction fires 8000 tokens below it; the policy alone would give 333000\)/);
  assert.match(withCard, /session window 125000 \(window\.stepGuard\)/);
  const noCard = profileRun(['cell', '--model', HAIKU, '--kind', 'main-interactive'], {});
  assert.match(noCard, /step guard: on \(price step 100k prompt tokens\); the window of this model is not learned yet: it decides at session start/);
  const teams = profileRun(['cell', '--model', HAIKU, '--kind', 'main-interactive', '--teams'], { withCard: true });
  assert.match(teams, /step guard: not applied with agent teams on: the window is shared with teammates/);
  const opus = profileRun(['cell', '--model', 'claude-opus-5-5', '--kind', 'main-interactive'], {});
  assert.doesNotMatch(opus, /step guard/);
});

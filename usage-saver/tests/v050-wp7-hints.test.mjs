// 0.5.0 WP7 round W5: the hint framework. A hint is ONE short text on the status line (`$.ui.status`), shown at most once per
// session, only when a concrete figure says the user is about to pay more. It adds no request and no token to any model call:
// never a message into the conversation, never a system reminder, never in `claude -p`, never under `safe`, off with
// `hints.enabled: false`. Three ignores put a hint to sleep for 30 days. The state file holds ids, counts and times only.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as H from '../lib/hints.mjs';
import * as core from '../lib/core.mjs';
import * as profile from '../scripts/profile.mjs';
import { ROOT, tmpDir, rm, isolatedEnv, DEFAULTS } from './helpers.mjs';
import { breakMethod } from './mod-fake.mjs';
import { T0, DAY, HAIKU, STATE_FILE, LOW, setup, start, request, submit, compactManual, hintEvents, stateOf, shownLines, HEADLESS, settle } from './wp7-hints-kit.mjs';

const CONF = H.hintConfig(DEFAULTS);
const NOW = T0;

// ---------------------------------------------------------------- the pure part

test('ids and defaults: price-step and cold-return; on, 0.50 USD or 5%, three ignores, 30 days, nothing switched off', () => {
  assert.deepEqual(H.HINT_IDS, ['price-step', 'cold-return']);
  assert.deepEqual(H.HINT_DEFAULTS, { enabled: true, minUsd: 0.5, minShare: 0.05, ignoreLimit: 3, sleepDays: 30, off: [] });
  assert.deepEqual(DEFAULTS.hints, H.HINT_DEFAULTS, 'config/defaults.json carries the same section');
});

test('budgetUsd: 0.50 at 0 and at 9, 0.60 at 12; a bad session figure counts as 0', () => {
  assert.equal(H.budgetUsd(0, CONF), 0.5);
  assert.equal(H.budgetUsd(9, CONF), 0.5);
  assert.ok(Math.abs(H.budgetUsd(12, CONF) - 0.6) < 1e-12);
  for (const bad of [NaN, Infinity, -5, null, undefined, '12']) assert.equal(H.budgetUsd(bad, CONF), 0.5, String(bad));
});

test('hintConfig: a bad value takes its default, key by key; unknown ids in `off` are dropped', () => {
  assert.deepEqual(H.hintConfig({}), H.HINT_DEFAULTS);
  assert.deepEqual(H.hintConfig(null), H.HINT_DEFAULTS);
  const c = H.hintConfig({ hints: { enabled: 'yes', minUsd: -1, minShare: 7, ignoreLimit: 0, sleepDays: 1000, off: ['nope', 'price-step', 3] } });
  assert.deepEqual(c, { ...H.HINT_DEFAULTS, off: ['price-step'] });
  assert.deepEqual(H.hintConfig({ hints: { enabled: false, minUsd: 2, minShare: 0.2, ignoreLimit: 5, sleepDays: 7 } }), { enabled: false, minUsd: 2, minShare: 0.2, ignoreLimit: 5, sleepDays: 7, off: [] });
});

const base = () => ({ id: 'price-step', figureUsd: 1, sessionUsd: 3, state: H.emptyHintState(), sessionId: 's1', now: NOW, conf: CONF, ctx: { interactive: true, safe: false } });

test('mayShow: the reasons come in the order disabled, off-for-id, not-interactive, safe, no-figure, sleeping, shown-this-session, below-budget', () => {
  assert.deepEqual(H.mayShow(base()), { ok: true, reason: null, budget: 0.5 });
  const sleeping = { v: 1, hints: { 'price-step': { ...H.emptyHintState().hints['price-step'], sleepUntil: NOW + 1000, lastSession: 's1' } } };
  // every case below also meets ALL the later reasons: the first one in the list wins
  const all = { ...base(), conf: { ...CONF, enabled: false, off: ['price-step'] }, ctx: { interactive: false, safe: true }, figureUsd: NaN, state: sleeping };
  const order = [];
  let cur = all;
  const drops = [
    ['disabled', (x) => ({ ...x, conf: { ...x.conf, enabled: true } })],
    ['off-for-id', (x) => ({ ...x, conf: { ...x.conf, off: [] } })],
    ['not-interactive', (x) => ({ ...x, ctx: { ...x.ctx, interactive: true } })],
    ['safe', (x) => ({ ...x, ctx: { ...x.ctx, safe: false } })],
    ['no-figure', (x) => ({ ...x, figureUsd: 0.1 })],
    ['sleeping', (x) => ({ ...x, state: { v: 1, hints: { 'price-step': { ...sleeping.hints['price-step'], sleepUntil: null } } } })],
    ['shown-this-session', (x) => ({ ...x, state: H.emptyHintState() })],
    ['below-budget', (x) => ({ ...x, figureUsd: 5 })],
  ];
  for (const [reason, fix] of drops) {
    const r = H.mayShow(cur);
    assert.deepEqual([r.ok, r.reason], [false, reason]);
    order.push(r.reason);
    cur = fix(cur);
  }
  assert.equal(H.mayShow(cur).ok, true);
  assert.deepEqual(order, drops.map((d) => d[0]));
});

test('mayShow: no figure for a figure that is not a finite number; below-budget is strict (equal shows)', () => {
  for (const f of [NaN, Infinity, -Infinity, null, undefined, '1']) assert.equal(H.mayShow({ ...base(), figureUsd: f }).reason, 'no-figure', String(f));
  assert.equal(H.mayShow({ ...base(), figureUsd: 0.5 }).ok, true);
  assert.equal(H.mayShow({ ...base(), figureUsd: 0.49 }).reason, 'below-budget');
  assert.equal(H.mayShow({ ...base(), figureUsd: 0.6, sessionUsd: 12 }).ok, true);
  assert.equal(H.mayShow({ ...base(), figureUsd: 0.59, sessionUsd: 12 }).reason, 'below-budget');
});

test('a second show in one session is refused; another session is not', () => {
  const s1 = H.noteShown(H.emptyHintState(), 'price-step', 's1', NOW);
  assert.equal(H.mayShow({ ...base(), state: s1 }).reason, 'shown-this-session');
  assert.equal(H.mayShow({ ...base(), state: s1, sessionId: 's2' }).ok, true);
  assert.equal(s1.hints['price-step'].shown, 1);
  assert.equal(s1.hints['price-step'].lastShownAt, NOW);
  assert.equal(s1.hints['price-step'].lastSession, 's1');
  assert.equal(H.emptyHintState().hints['price-step'].shown, 0, 'noteShown does not change the state it was given');
});

test('three ignores -> sleeping for 30 days (injected now), not before; a follow resets the streak', () => {
  let s = H.emptyHintState();
  let r;
  for (let i = 1; i <= 2; i++) {
    s = H.noteShown(s, 'price-step', `s${i}`, NOW + i);
    r = H.noteOutcome(s, 'price-step', 'ignored', NOW + i, CONF);
    s = r.state;
    assert.equal(r.slept, false);
    assert.equal(s.hints['price-step'].streak, i);
    assert.equal(H.mayShow({ ...base(), state: s, sessionId: 'new' }).ok, true, `still awake after ${i} ignores`);
  }
  // a follow in between: the streak starts over
  const f = H.noteOutcome(s, 'price-step', 'followed', NOW + 5, CONF);
  assert.equal(f.state.hints['price-step'].streak, 0);
  assert.equal(f.state.hints['price-step'].followed, 1);
  assert.equal(f.slept, false);
  // without it: the third ignore sleeps
  r = H.noteOutcome(s, 'price-step', 'ignored', NOW + 10, CONF);
  assert.equal(r.slept, true);
  const rec = r.state.hints['price-step'];
  assert.equal(rec.sleepUntil, NOW + 10 + 30 * DAY);
  assert.equal(rec.streak, 0);
  assert.equal(rec.ignored, 3);
  assert.equal(H.mayShow({ ...base(), state: r.state, sessionId: 'new', now: NOW + 10 + 30 * DAY - 1 }).reason, 'sleeping');
  assert.equal(H.mayShow({ ...base(), state: r.state, sessionId: 'new', now: NOW + 10 + 30 * DAY }).ok, true);
  // the limit and the days come from the config
  const c2 = { ...CONF, ignoreLimit: 1, sleepDays: 2 };
  const one = H.noteOutcome(H.emptyHintState(), 'price-step', 'ignored', NOW, c2);
  assert.deepEqual([one.slept, one.state.hints['price-step'].sleepUntil], [true, NOW + 2 * DAY]);
  // an id the module does not know changes nothing and does not throw
  assert.deepEqual(H.noteOutcome(H.emptyHintState(), 'nope', 'ignored', NOW, CONF).slept, false);
});

test('the state round-trips; a corrupt, wrong-version, hostile or huge file is the empty state and never throws', () => {
  let s = H.noteShown(H.emptyHintState(), 'price-step', 's1', NOW);
  s = H.noteOutcome(s, 'price-step', 'ignored', NOW, CONF).state;
  const text = H.serializeHintState(s);
  assert.ok(text.length <= 8192);
  assert.deepEqual(H.parseHintState(text), s);
  for (const bad of ['', '{{{', 'null', '[]', '"x"', '{"v":2,"hints":{}}', '{"v":1}', '{"v":1,"hints":7}', undefined, null, 42]) assert.deepEqual(H.parseHintState(bad), H.emptyHintState(), String(bad));
  const hostile = '{"v":1,"hints":{"__proto__":{"shown":9},"price-step":{"shown":"many","followed":-3,"ignored":1.5,"streak":NaN,"sleepUntil":"soon","lastShownAt":null,"lastSession":{"a":1}},"evil":{"shown":5}}}';
  assert.deepEqual(H.parseHintState(hostile), H.emptyHintState());
  const part = H.parseHintState('{"v":1,"hints":{"price-step":{"shown":2,"followed":1,"ignored":1,"streak":1,"sleepUntil":123,"lastShownAt":99,"lastSession":"s9","extra":"/hm/u/secret"}}}');
  assert.deepEqual(part.hints['price-step'], { shown: 2, followed: 1, ignored: 1, streak: 1, sleepUntil: 123, lastShownAt: 99, lastSession: 's9' });
  assert.equal(JSON.stringify(part).includes('secret'), false, 'only the known fields are kept');
  assert.deepEqual(Object.keys(part.hints), H.HINT_IDS, 'only the known ids');
  assert.deepEqual(H.parseHintState('x'.repeat(100000)), H.emptyHintState());
});

test('mergeHintStates: per id the larger counters and the later sleep; the newer show decides the streak and the session', () => {
  const a = { v: 1, hints: { 'price-step': { shown: 3, followed: 1, ignored: 2, streak: 2, sleepUntil: null, lastShownAt: 100, lastSession: 'a' }, 'cold-return': H.emptyHintState().hints['cold-return'] } };
  const b = { v: 1, hints: { 'price-step': { shown: 2, followed: 2, ignored: 0, streak: 0, sleepUntil: 5000, lastShownAt: 200, lastSession: 'b' }, 'cold-return': H.emptyHintState().hints['cold-return'] } };
  const m = H.mergeHintStates(a, b).hints['price-step'];
  assert.deepEqual(m, { shown: 3, followed: 2, ignored: 2, streak: 0, sleepUntil: 5000, lastShownAt: 200, lastSession: 'b' });
  assert.deepEqual(H.mergeHintStates(null, b), b);
  assert.deepEqual(H.mergeHintStates(a, null), a);
});

// Changed in the fix round (review F2): was `priceStepFigure(rows of { prompt, usd }, step)` = usd x (1 - 1/factor) per row; the figure
// is now per token kind (long prices minus base prices), so the function takes usages and the model's pricing (`stepPricing`).
// Hand figures, Haiku 5.5 plain input (base 0.1, long 0.5 per MTok): 99,000 and 100,000 tokens: not above the step, 0;
// 120,000: 120000 x (0.5 - 0.1) / 1e6 = 0.048; 150,000: 150000 x 0.4 / 1e6 = 0.06; the sum is 0.108.
test('priceStepFigure: the extra cost of the requests above the step (long prices minus base prices); none without a pricing; never NaN', () => {
  const p = H.stepPricing(DEFAULTS, 'claude-haiku-5-5');
  const use = (n) => ({ in: n, cr: 0, cw: 0, cw5: 0, cw1: 0, out: 0, think: null });
  const rows = [use(99000), use(120000), use(100000), use(150000)];
  const f = H.priceStepFigure(rows, p);
  assert.ok(Math.abs(f - 0.108) < 1e-12, String(f));
  assert.equal(H.priceStepFigure(rows, null), null);
  assert.equal(H.priceStepFigure([], p), 0);
  assert.equal(H.priceStepFigure([null, { ...use(120000), in: NaN }, { ...use(120000), in: Infinity }], p), 0);
  assert.equal(H.priceStepFigure(rows, { ...p, step: { ...p.step, factor: 1 } }), null, 'a factor of 1 is no step');
  assert.equal(H.priceStepFigure(rows, { ...p, step: { ...p.step, factor: Infinity } }), null);
});

test('priceStepText: the model, the step in k, the factor, an estimate in dollars, the way out; no path, one line', () => {
  const t = H.priceStepText({ modelId:'claude-haiku-5-5', step: { lo: 100000, factor: 5 }, figureUsd: 0.6 });
  assert.equal(t, "usage-saver: this session's requests are above claude-haiku-5-5's price step (100k prompt tokens): they cost 5x, about $0.60 more than below it so far (an estimate). /compact usually brings the context under it.");
  assert.equal(H.priceStepText({ modelId:'claude-x-1', step: { lo: 150000, factor: 2.5 }, figureUsd: 12.345 }).includes('2.5x'), true);
  assert.match(H.priceStepText({ modelId:'claude-x-1', step: { lo: 150000, factor: 2.5 }, figureUsd: 12.345 }), /about \$12\.35 more/);
  assert.equal(H.priceStepText({ modelId:'claude-x-1', step: { lo: 100000, factor: 5 }, figureUsd: NaN }), null);
  assert.equal(H.priceStepText({ modelId:'claude-x-1', step: { lo: 100000, factor: 5 }, figureUsd: 0 }), null, 'no $0 line');
  assert.equal(H.priceStepText({ modelId:'claude-x-1', step: null, figureUsd: 1 }), null);
  assert.equal(/\n/.test(H.priceStepText({ modelId:'a\nb', step: { lo: 100000, factor: 5 }, figureUsd: 1 }) || ''), false);
});

// ---------------------------------------------------------------- the configuration

test('core-config: hints.* values out of range keep their defaults and the message names the key, never the value', () => {
  const secret = 'SECRET-TEXT-9';
  const file = JSON.stringify({ version: 2, hints: { enabled: secret, minUsd: -4, minShare: 3, ignoreLimit: 0.5, sleepDays: 999, off: ['bogus-id', 'price-step'] } });
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText: file, env: {} });
  assert.deepEqual(r.config.hints, { ...H.HINT_DEFAULTS, off: ['price-step'] });
  const text = r.errors.join('\n');
  for (const key of ['hints.enabled', 'hints.minUsd', 'hints.minShare', 'hints.ignoreLimit', 'hints.sleepDays']) assert.ok(text.includes(key), `${key} in:\n${text}`);
  assert.ok(text.includes('bogus-id'), 'the unknown id is named');
  assert.equal(text.includes(secret), false, 'a value of the user is not echoed');
  const good = core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 2, hints: { enabled: false, minUsd: 2, minShare: 0.2, ignoreLimit: 5, sleepDays: 7, off: ['cold-return'] } }), env: {} });
  assert.deepEqual(good.errors, []);
  assert.deepEqual(good.config.hints, { enabled: false, minUsd: 2, minShare: 0.2, ignoreLimit: 5, sleepDays: 7, off: ['cold-return'] });
});

test('core-config (review F3): hints.off that is not a list and hints that is not an object each give an error line; hints false turns hints off', () => {
  const load = (hints) => core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 2, hints }), env: {} });
  const a = load({ off: 'price-step' });
  assert.ok(a.errors.includes('hints.off: must be a list of hint ids; default kept'), a.errors.join(' | '));
  assert.deepEqual(a.config.hints.off, []);
  assert.equal(a.config.hints.enabled, true, 'a bad list leaves the other keys alone');
  const b = load(false);
  assert.equal(b.errors.filter((e) => /^hints: must be an object/.test(e)).length, 1, b.errors.join(' | '));
  assert.match(b.errors.join('\n'), /"enabled": false/, 'the error tells the right spelling');
  assert.equal(b.config.hints.enabled, false, 'false plainly meant off');
  assert.equal(b.config.hints.minUsd, H.HINT_DEFAULTS.minUsd);
  for (const bad of [true, 7, 'off', ['x']]) {
    const c = load(bad);
    assert.ok(c.errors.includes('hints: must be an object; defaults kept'), `${JSON.stringify(bad)}: ${c.errors.join(' | ')}`);
    assert.deepEqual(c.config.hints, H.HINT_DEFAULTS, 'any other shape keeps the defaults');
  }
  const ok = load({ off: ['price-step'] });
  assert.deepEqual(ok.errors, []);
});

let dir;
beforeEach(() => (dir = tmpDir()));
afterEach(() => rm(dir));

test('profile: `set hints.enabled false` is accepted and written; `show` has one plain line about hints, and says so when they are off', () => {
  const out = profile.applyChange('', 'set', { key: 'hints.enabled', value: false });
  assert.equal(JSON.parse(out).hints.enabled, false);
  assert.throws(() => profile.applyChange('', 'set', { key: 'hints', value: false }), /section/);
  const data = path.join(dir, 'data');
  const run = (cfg, env = {}) => {
    fs.mkdirSync(data, { recursive: true });
    if (cfg) fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify(cfg));
    else fs.rmSync(path.join(data, 'config.json'), { force: true });
    return spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'profile.mjs'), '--data', data, 'show'], { encoding: 'utf8', env: isolatedEnv(dir, env) }).stdout;
  };
  const on = run(null).split('\n').filter((l) => /^hints:/.test(l));
  assert.deepEqual(on, ['hints: on (status line only, interactive sessions; shown when the figure is at least max($0.50, 5% of the session); once per session; three ignores -> 30 days)']);
  const off = run({ version: 2, hints: { enabled: false } }).split('\n').filter((l) => /^hints:/.test(l));
  assert.deepEqual(off, ['hints: off (hints.enabled false)']);
  const safe = run({ version: 2, profile: 'safe' }).split('\n').filter((l) => /^hints:/.test(l));
  assert.deepEqual(safe, ['hints: off (safe)']);
  const custom = run({ version: 2, hints: { minUsd: 2, minShare: 0.1, ignoreLimit: 2, sleepDays: 10 } }).split('\n').filter((l) => /^hints:/.test(l));
  assert.deepEqual(custom, ['hints: on (status line only, interactive sessions; shown when the figure is at least max($2.00, 10% of the session); once per session; two ignores -> 10 days)']);
  for (const l of [...on, ...off, ...safe]) assert.equal(/\bW5\b|WP7|state\.json|\d{4}-\d\d-\d\d/.test(l), false, l);
});

// ---------------------------------------------------------------- the mod: where a hint is never shown

const ABOVE = [99000, 120000, 125000];
async function drive(s, e) {
  await start(s, e);
  for (const p of ABOVE) await request(s, { prompt: p });
  await submit(s);
}
const touched = (s) => [s.f.calls['ui.status'] || 0, hintEvents(s).length];

test('baseline of this file: the same requests DO show the line in an interactive STANDARD session', async () => {
  const s = setup({ config: LOW });
  await drive(s);
  assert.equal(shownLines(s).length, 1);
});

test('no hint under `safe`, with the profile `off`, when the plugin is disabled, in `claude -p`, or with hints.enabled false: no status call, no event, no state file', async () => {
  const cases = [
    ['safe profile', { config: { ...LOW, profile: 'safe' } }, undefined],
    ['USAGE_SAVER_SAFE', { config: LOW, env: { USAGE_SAVER_SAFE: '1' } }, undefined],
    ['off profile', { config: { ...LOW, profile: 'off' } }, undefined],
    ['disabled', { config: { ...LOW, disabled: true } }, undefined],
    ['headless -p', { config: LOW }, HEADLESS],
    ['hints.enabled false', { config: { hints: { enabled: false, minUsd: 0.01 } } }, undefined],
  ];
  for (const [name, opts, e] of cases) {
    const s = setup(opts);
    await drive(s, e);
    assert.deepEqual(touched(s), [0, 0], name);
    assert.deepEqual(s.f.statuses, [], name);
    assert.equal(s.f.written[STATE_FILE], undefined, `${name}: no state file`);
    assert.equal(s.f.reads.includes(STATE_FILE), false, `${name}: not even read`);
  }
});

test('`off: ["price-step"]` shows nothing (one skipped event says why); a hint of another id in `off` changes nothing', async () => {
  const s = setup({ config: { hints: { minUsd: 0.01, off: ['price-step'] } } });
  await drive(s);
  assert.deepEqual(s.f.statuses, []);
  assert.deepEqual(hintEvents(s).map((x) => [x.action, x.id, x.reason]), [['skipped', 'price-step', 'off-for-id']]);
  const t = setup({ config: { hints: { minUsd: 0.01, off: ['cold-return'] } } });
  await drive(t);
  assert.equal(shownLines(t).length, 1);
});

// ---------------------------------------------------------------- the mod: nothing reaches the model

test('a shown hint adds no request and no text anywhere else: every hook answer, call count and write equals the run with hints off', async () => {
  const run = async (hintsOn) => {
    const s = setup({ config: { hints: { enabled: hintsOn, minUsd: 0.01 } } });
    const out = [];
    const startRes = await start(s);
    out.push(startRes.returned, startRes.sent);
    for (const p of ABOVE) out.push((await request(s, { prompt: p })).returned);
    out.push(await submit(s));
    out.push(await compactManual(s));
    return { s, out };
  };
  const on = await run(true);
  const off = await run(false);
  assert.equal(shownLines(on.s).length, 1, 'the line was shown in the first run');
  assert.deepEqual(on.out, off.out, 'no hook answer carries the hint (context, additionalContext, systemMessage, prompt)');
  for (const m of ['model.fork', 'agent.spawn', 'session.append', 'session.compact', 'env.set', 'state.set']) assert.equal(on.s.f.calls[m] || 0, off.s.f.calls[m] || 0, m);
  assert.deepEqual(on.s.f.forks, []);
  assert.deepEqual(on.s.f.spawns, []);
  assert.deepEqual(on.s.f.appended, off.s.f.appended);
  assert.equal(JSON.stringify(on.out).includes('price step'), false);
  assert.equal(JSON.stringify(on.out).includes('usage-saver: this session'), false);
  // the written files: only the hint's own state file and its events differ
  const keys = (s) => Object.keys(s.f.written).filter((k) => !/events-mod-|state\/|telemetry\//.test(k)).sort();
  assert.deepEqual(keys(on.s), [...keys(off.s), STATE_FILE].sort());
});

// ---------------------------------------------------------------- the mod: the UI call fails

test('a throwing `$.ui.status` leaves the step\'s result identical; one skipped event `ui`; the call is not repeated every request', async () => {
  const s = setup({ config: LOW, ui: { status: () => { throw new Error('ui exploded'); } } });
  const ref = setup({ config: LOW });
  await start(s);
  await start(ref);
  const a = await request(s, { prompt: 120000 });
  const b = await request(ref, { prompt: 120000 });
  assert.strictEqual(a.returned, a.sent, 'the very result object the engine produced');
  assert.deepEqual(a.returned, b.returned);
  await request(s, { prompt: 121000 });
  await request(s, { prompt: 122000 });
  assert.equal(s.f.calls['ui.status'], 1);
  assert.deepEqual(hintEvents(s).map((x) => [x.action, x.id, x.reason]), [['skipped', 'price-step', 'ui']]);
  assert.equal(stateOf(s), null, 'nothing was shown: no show recorded');
  await submit(s);
  assert.equal(s.f.calls['ui.status'], 1, 'nothing to clear');
});

test('a rejecting `$.ui.status` and a hanging one behave the same; `$.ui` absent (an older Claude Code) too: logged once, the result unchanged', async () => {
  const variants = [
    ['rejects', { ui: { status: () => Promise.reject(new Error('no')) } }],
    ['hangs', { ui: { status: () => new Promise(() => {}) } }],
    ['absent', { ui: false }],
  ];
  for (const [name, opts] of variants) {
    const s = setup({ config: LOW, ...opts });
    await start(s);
    const a = await request(s, { prompt: 120000 });
    await new Promise((r) => setTimeout(r, 40));
    await request(s, { prompt: 121000 });
    assert.strictEqual(a.returned, a.sent, name);
    assert.deepEqual(hintEvents(s).map((x) => [x.action, x.reason]), [['skipped', 'ui']], name);
    assert.equal(stateOf(s), null, name);
  }
});

test('chaos: with each method of `$` broken in turn (ui.status included) a request still returns its result untouched', async () => {
  for (const method of ['ui.status', 'fs.read', 'fs.write', 'session.id', 'settings.read', 'clock.after']) {
    for (const mode of ['throw', 'reject', 'hang', 'garbage']) {
      const s = setup({ config: LOW });
      await start(s);
      const broken = breakMethod(s.f.$, method, mode);
      const e = Object.freeze({ turnId: 't', index: 0, model: HAIKU, effort: 'medium', messageCount: 3 });
      const result = { stopReason: 'end_turn', usage: { input_tokens: 120000, output_tokens: 0 }, toolUses: [] };
      const g = s.hooks['turn.step'](broken, e, async function* () {
        return result;
      });
      let r;
      do r = await g.next();
      while (!r.done);
      assert.strictEqual(r.value, result, `${method} ${mode}`);
      await settle();
    }
  }
});

// ---------------------------------------------------------------- the state file

test('state file: <data>/hints/state.json holds ids, counts and times only; the second write keeps the first\'s counts', async () => {
  const s = setup({ config: LOW });
  await start(s);
  await request(s, { prompt: 120000 });
  const st = stateOf(s);
  assert.equal(st.v, 1);
  assert.deepEqual(Object.keys(st.hints).sort(), ['cold-return', 'price-step']);
  const rec = st.hints['price-step'];
  assert.deepEqual(Object.keys(rec).sort(), ['followed', 'ignored', 'lastSession', 'lastShownAt', 'shown', 'sleepUntil', 'streak']);
  assert.deepEqual([rec.shown, rec.lastShownAt, rec.lastSession], [1, T0, 'sess-1']);
  assert.equal(s.f.written[STATE_FILE].length < 2000, true);
  assert.equal(/[\\/]|claude-haiku|usage-saver/.test(s.f.written[STATE_FILE]), false, 'no path, no model text');
});

test('a missing state file is the empty state (the hint shows); a corrupt one too, and it is rewritten whole', async () => {
  const s = setup({ config: LOW, files: { [STATE_FILE]: '{"v":1,"hints":{"price-step":{"shown":' } });
  await start(s);
  await request(s, { prompt: 120000 });
  assert.equal(shownLines(s).length, 1);
  assert.equal(stateOf(s).hints['price-step'].shown, 1);
});

test('a state file that cannot be read (EACCES) fails open as NO hint, never a throw; the step result is untouched', async () => {
  const s = setup({ config: LOW });
  const real = s.f.$.fs.read;
  const $ = { ...s.f.$, fs: { ...s.f.$.fs, read: (p, ...r) => (String(p).endsWith('hints/state.json') ? Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' })) : real(p, ...r)) } };
  s.f.$ = $;
  await start(s);
  const a = await request(s, { prompt: 120000 });
  assert.strictEqual(a.returned, a.sent);
  assert.deepEqual(s.f.statuses, []);
  assert.deepEqual(hintEvents(s).map((x) => [x.action, x.reason]), [['skipped', 'state']]);
});

test('the same session id in the saved state (a reload) is not shown again; a sleeping state is not shown', async () => {
  const mk = (over) => JSON.stringify({ v: 1, hints: { 'price-step': { shown: 1, followed: 0, ignored: 0, streak: 0, sleepUntil: null, lastShownAt: T0 - 1000, lastSession: 'sess-1', ...over } } });
  const same = setup({ config: LOW, files: { [STATE_FILE]: mk({}) } });
  await start(same);
  await request(same, { prompt: 120000 });
  assert.deepEqual(same.f.statuses, []);
  assert.deepEqual(hintEvents(same).map((x) => x.reason), ['shown-this-session']);
  const asleep = setup({ config: LOW, files: { [STATE_FILE]: mk({ lastSession: 'old', sleepUntil: T0 + DAY }) } });
  await start(asleep);
  await request(asleep, { prompt: 120000 });
  assert.deepEqual(asleep.f.statuses, []);
  assert.deepEqual(hintEvents(asleep).map((x) => x.reason), ['sleeping']);
});

test('a new session after /clear (session.end clear, no session.start) may show again: the once-per-session memory is per session', async () => {
  const s = setup({ config: LOW });
  await start(s);
  await request(s, { prompt: 120000 });
  assert.equal(shownLines(s).length, 1);
  await s.hooks['session.end'](s.f.$, Object.freeze({ sessionId: 'sess-1', reason: 'clear' }), async (x) => x);
  await settle();
  s.f.$.session.id = async () => 'sess-2';
  await request(s, { prompt: 120000 });
  assert.equal(shownLines(s).length, 2);
});

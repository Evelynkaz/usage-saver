// `ttl.main` (keep | 5m | 1h | auto): the cache lifetime of the main conversation. Off in every shipped profile; `5m` / `1h`
// are the user's choice and move the main lifetime and the helpers' lifetime together (or neither); `auto` takes 5m only for
// a headless run that continues a recent batch of runs of the same folder and model, from a small record file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as lc from '../lib/lifecycle.mjs';
import * as policy from '../lib/policy.mjs';
import * as batch from '../lib/batch.mjs';
import { pathHash } from '../lib/telemetry.mjs';
import { ROOT, DEFAULTS } from './helpers.mjs';
import { fake, capture, runStart, runStep, modLines } from './mod-fake.mjs';

const MAIN = 'CLAUDE_CODE_PROMPT_CACHE_TTL';
const HELPER = 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL';
const T0 = Date.parse('2026-11-24T10:00:00Z');
const S = 1000;
const MIN = 60000;
const SALT = '0123456789abcdef0123456789abcdef';
const PROJECT = '/proj';
const P = pathHash(PROJECT, SALT);
const SID = pathHash('sess-1', SALT); // the record's `sid` for the fake session 'sess-1': a salted hash, never the id
const MODEL = 'claude-haiku-5-5';
const RUNS = '/data/state/headless-runs.json';
const headless = Object.freeze({ cwd: '/w', surface: null, isInteractive: false });
const interactive = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const cfgOf = (main, extra = {}) => ({ '/data/config.json': JSON.stringify({ version: 2, ttl: { main }, ...extra }) });
const seed = { '/data/state/telemetry-salt': SALT + '\n' };

let now = T0;
const run = (o) => ({ p: P, m: MODEL, sid: 's1', start: T0 - 600 * S, lastAt: T0 - 580 * S, endAt: T0 - 570 * S, reqs: 3, maxGapMs: 20 * S, ttl: null, auto: false, ...o });
// two earlier runs, each 40 s long, 30 s apart, the newest ended 60 s before `T0`
const BATCH = [run({ sid: 'a', start: T0 - 200 * S, lastAt: T0 - 170 * S, endAt: T0 - 160 * S }), run({ sid: 'b', start: T0 - 130 * S, lastAt: T0 - 100 * S, endAt: T0 - 60 * S })];

function boot({ env = {}, files = {}, settings = {}, e = headless, model = MODEL } = {}) {
  now = T0;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const f = fake({ env: { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u', CLAUDE_PROJECT_DIR: PROJECT, ...env }, files: { ...seed, ...files }, settings, model });
  return { st, hooks, f, e };
}
const start = (b) => runStart(b.hooks, b.f.$, b.e);
const lines = (b) => modLines(b.st, b.f.written);
const setsOf = (b) => Object.fromEntries(b.f.sets);
const step = (b, usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 1000, ephemeral_5m_input_tokens: 1000 }, extra = {}) => runStep(b.hooks, b.f.$, Object.freeze({ turnId: `t${now}`, index: 0, model: MODEL, effort: 'low', messageCount: 3, ...extra }), { usage });
const end = (b, reason = 'prompt_input_exit') => b.hooks['session.end'](b.f.$, Object.freeze({ reason, sessionId: 'sess-1' }), async (x) => x);
const runsOf = (b) => JSON.parse(b.f.written[RUNS]);

// ---------------------------------------------------------------- the knob

test('the knob validates (keep 5m 1h auto), is `keep` in the defaults, STANDARD and STRONG, and the safe profile holds it', () => {
  const k = policy.KNOBS['ttl.main'];
  assert.deepEqual(k.values, ['keep', '5m', '1h', 'auto']);
  for (const v of k.values) assert.equal(policy.checkKnobValue('ttl.main', v), null, v);
  for (const v of ['10m', '', null, true, 'AUTO']) assert.ok(policy.checkKnobValue('ttl.main', v), String(v));
  assert.equal(DEFAULTS.ttl.main, 'keep');
  assert.ok(policy.SAFE_CONSTRAINTS.some((c) => c.knob === 'ttl.main' && c.value === 'keep'));
  for (const profile of ['standard', 'strong']) {
    const cfg = { ...DEFAULTS, profile };
    const shipped = Object.fromEntries(['standard', 'strong'].map((n) => [n, policy.validatePolicy(JSON.parse(fs.readFileSync(path.join(ROOT, 'config', `policy.${n}.json`), 'utf8')), `policy.${n}.json`)]));
    for (const kind of ['main-headless', 'main-interactive']) {
      const res = policy.resolveCell({ cell: policy.makeCell({ model: 'claude-opus-5-5', kind }, cfg), cfg, defaults: DEFAULTS, shipped });
      assert.equal(res.knobs['ttl.main'].value, 'keep', `${profile} ${kind}`);
    }
  }
});

test('the switch is on the allowlist: 5m and 1h only, set right after the window and before the helper; its related names exclude ENABLE_PROMPT_CACHING_1H', () => {
  assert.ok(lc.SWITCH_NAMES.includes(MAIN));
  assert.equal(lc.allowedSwitchValue(MAIN, '5m'), true);
  assert.equal(lc.allowedSwitchValue(MAIN, '1h'), true);
  for (const v of ['auto', 'keep', '24h', '', undefined]) assert.equal(lc.allowedSwitchValue(MAIN, v), false, String(v));
  assert.deepEqual(lc.SET_ORDER.slice(0, 3), ['CLAUDE_CODE_AUTO_COMPACT_WINDOW', MAIN, HELPER]);
  assert.deepEqual([...lc.RELATED[MAIN]].sort(), ['DISABLE_PROMPT_CACHING', 'FORCE_PROMPT_CACHING_5M']);
  assert.ok(lc.desiredSwitches({ 'ttl.main': { value: '1h', source: 'x' } }).some((d) => d.name === MAIN && d.value === '1h'));
  assert.deepEqual(lc.desiredSwitches({ 'ttl.main': { value: 'auto' } }), [], 'auto is resolved before the switches are asked for');
  assert.deepEqual(lc.desiredSwitches({ 'ttl.main': { value: 'keep' } }), []);
});

// ---------------------------------------------------------------- ttlPair (pure)

test('ttlPair: nothing asked, both set, a user main lifetime, a differing helper, ttl.session asking another value', () => {
  const pair = (o) => lc.ttlPair({ mainValue: '5m', sessionKnob: 'keep', env: {}, related: {}, settings: {}, ...o });
  assert.deepEqual(lc.ttlPair({ mainValue: 'keep', env: {}, related: {}, settings: {} }), { main: null, helper: null, skip: null });
  assert.deepEqual(pair({}), { main: '5m', helper: '5m', skip: null });
  assert.deepEqual(pair({ mainValue: '1h' }), { main: '1h', helper: '1h', skip: null });
  // the user's own main lifetime: respected, the helper is not moved either
  for (const o of [{ env: { [MAIN]: '1h' } }, { env: { [MAIN]: '' } }, { settings: { promptCacheTtl: '1h' } }, { settings: { env: { [MAIN]: '5m' } } }, { related: { FORCE_PROMPT_CACHING_5M: '1' } }, { related: { DISABLE_PROMPT_CACHING: '1' } }]) {
    const r = pair(o);
    assert.equal(r.skip, 'user-main', JSON.stringify(o));
    assert.equal(r.helper, null, JSON.stringify(o));
  }
  // ENABLE_PROMPT_CACHING_1H is not the user's lifetime choice (L-b)
  assert.deepEqual(pair({ related: { ENABLE_PROMPT_CACHING_1H: '1' } }), { main: '5m', helper: '5m', skip: null });
  // a helper value of the user that differs: neither
  assert.deepEqual(pair({ env: { [HELPER]: '1h' } }), { main: null, helper: null, skip: 'helpers-differ' });
  assert.deepEqual(pair({ settings: { subagentPromptCacheTtl: '1h' } }), { main: null, helper: null, skip: 'helpers-differ' });
  assert.deepEqual(pair({ env: { [HELPER]: 'sk-secret words' } }), { main: null, helper: null, skip: 'helpers-differ' });
  assert.equal(pair({ env: { [HELPER]: lc.UNKNOWN } }).skip, 'helpers-differ', 'a helper value that cannot be read is not guessed');
  // the same helper value: the main one is set, the helper is the user's already
  assert.deepEqual(pair({ env: { [HELPER]: '5m' } }), { main: '5m', helper: null, skip: null });
  // ttl.session asking another value
  assert.deepEqual(pair({ sessionKnob: '1h' }), { main: null, helper: null, skip: 'helpers-differ' });
  assert.deepEqual(pair({ sessionKnob: '5m' }), { main: '5m', helper: '5m', skip: null });
  // unreadable sources: the main switch decides (unknown), the helper is not moved
  assert.deepEqual(pair({ settings: null }), { main: '5m', helper: null, skip: null });
});

test('ttlPair: a value the plugin itself set is never the user\'s (the prior record says whose it is)', () => {
  const prior = { session: 's1', switches: { [MAIN]: { action: 'set', value: '5m', result: 'set' }, [HELPER]: { action: 'set', value: '5m', result: 'set' } } };
  const env = { [MAIN]: '5m', [HELPER]: '5m' };
  assert.deepEqual(lc.ttlPair({ mainValue: '5m', env, related: {}, settings: {}, prior }), { main: '5m', helper: '5m', skip: null });
  // without the record the same variable is the user's
  assert.equal(lc.ttlPair({ mainValue: '5m', env, related: {}, settings: {}, prior: null }).skip, 'user-main');
  // a record whose value is no longer what the environment holds: the environment's value is somebody else's
  assert.equal(lc.ttlPair({ mainValue: '5m', env: { [MAIN]: '1h' }, related: {}, settings: {}, prior }).skip, 'user-main');
});

test('withTtlPair: helpers-differ takes the main switch out; a pair adds the helper flagged viaMain; a user main adds nothing', () => {
  const desired = [{ name: MAIN, knob: 'ttl.main', value: '5m', rule: 'r' }];
  assert.deepEqual(lc.withTtlPair(desired, { main: null, helper: null, skip: 'helpers-differ' }), []);
  const both = lc.withTtlPair(desired, { main: '5m', helper: '5m', skip: null });
  assert.deepEqual(both.map((d) => [d.name, d.value, !!d.viaMain]), [[MAIN, '5m', false], [HELPER, '5m', true]]);
  assert.deepEqual(lc.withTtlPair(desired, { main: '5m', helper: null, skip: 'user-main' }), desired);
  // an own ttl.session of the same value is taken over by the pair (one decision for both)
  const withSession = lc.withTtlPair([...desired, { name: HELPER, knob: 'ttl.session', value: '5m' }], { main: '5m', helper: '5m', skip: null });
  assert.equal(withSession.filter((d) => d.name === HELPER).length, 1);
});

test('decideSwitches: the helper of ttl.main ignores ENABLE_PROMPT_CACHING_1H and the main variable; the main one logs the user\'s value never', () => {
  const desired = [{ name: MAIN, value: '5m' }, { name: HELPER, value: '5m', viaMain: true }];
  const d = lc.decideSwitches({ desired, env: {}, related: { ENABLE_PROMPT_CACHING_1H: '1', ENABLE_PROMPT_CACHING_1H_BEDROCK: '1' }, settings: {} });
  assert.deepEqual(d.filter((x) => x.name === MAIN || x.name === HELPER).map((x) => x.action), ['set', 'set']);
  // a helper asked by ttl.session alone still respects ENABLE_PROMPT_CACHING_1H
  const own = lc.decideSwitches({ desired: [{ name: HELPER, value: '5m' }], env: {}, related: { ENABLE_PROMPT_CACHING_1H: '1' }, settings: {} }).find((x) => x.name === HELPER);
  assert.equal(own.action, 'respect');
  const user = lc.decideSwitches({ desired, env: { [MAIN]: 'sk-user-secret' }, related: {}, settings: {} }).find((x) => x.name === MAIN);
  assert.equal(user.action, 'respect');
  assert.equal('value' in user, false, 'by name only');
  const st = lc.decideSwitches({ desired, env: {}, related: {}, settings: { promptCacheTtl: '1h' } }).find((x) => x.name === MAIN);
  assert.deepEqual([st.action, st.source, 'value' in st], ['respect', 'settings promptCacheTtl', false]);
  const rel = lc.decideSwitches({ desired, env: {}, related: { FORCE_PROMPT_CACHING_5M: '1' }, settings: {} }).find((x) => x.name === MAIN);
  assert.deepEqual([rel.action, rel.source, 'value' in rel], ['respect', 'env (related): FORCE_PROMPT_CACHING_5M', true], 'an existing related name keeps its logged value');
  const dis = lc.decideSwitches({ desired, env: {}, related: { DISABLE_PROMPT_CACHING: '1' }, settings: {} }).find((x) => x.name === MAIN);
  assert.deepEqual([dis.action, dis.source, 'value' in dis], ['respect', 'env (related): DISABLE_PROMPT_CACHING', false]);
});

// ---------------------------------------------------------------- the session start through the mod

test('ttl.main 5m (and 1h): both variables are set, the main one first after the window, to the same value; nothing set with keep', async () => {
  for (const v of ['5m', '1h']) {
    const b = boot({ files: cfgOf(v) });
    await start(b);
    assert.equal(setsOf(b)[MAIN], v, v);
    assert.equal(setsOf(b)[HELPER], v, v);
    const names = b.f.sets.map((s) => s[0]);
    assert.ok(names.indexOf(MAIN) < names.indexOf(HELPER), names.join());
    assert.ok(names.indexOf(MAIN) <= 1, 'right after the window (STANDARD sets none): first or second');
    const applied = lines(b).find((x) => x.component === 'lifecycle' && x.action === 'applied');
    assert.equal(applied.switches[MAIN], v);
    assert.ok(applied.set.includes(MAIN) && applied.set.includes(HELPER));
  }
  const keep = boot({ files: cfgOf('keep') });
  await start(keep);
  assert.equal(MAIN in setsOf(keep), false);
  const none = boot({});
  await start(none);
  assert.equal(MAIN in setsOf(none), false, 'the shipped default sets nothing');
});

test('a user\'s own main lifetime (the variable, promptCacheTtl, FORCE_PROMPT_CACHING_5M, DISABLE_PROMPT_CACHING) is respected: neither variable is set, logged by name only', async () => {
  const cases = [
    { env: { [MAIN]: '1h' }, source: 'env' },
    { settings: { promptCacheTtl: '1h' }, source: 'settings promptCacheTtl' },
    { env: { FORCE_PROMPT_CACHING_5M: '1' }, source: 'env (related): FORCE_PROMPT_CACHING_5M' },
    { env: { DISABLE_PROMPT_CACHING: '1' }, source: 'env (related): DISABLE_PROMPT_CACHING' },
  ];
  for (const c of cases) {
    const b = boot({ files: cfgOf('5m'), env: c.env || {}, settings: c.settings || {} });
    await start(b);
    assert.deepEqual(b.f.sets.filter((s) => s[0] === MAIN || s[0] === HELPER), [], c.source);
    const r = lines(b).filter((x) => x.component === 'lifecycle' && x.action === 'respected-user-value' && x.name === MAIN);
    assert.equal(r.length, 1, c.source);
    assert.equal(r[0].source, c.source);
    if (c.source === 'env' || c.source === 'settings promptCacheTtl') assert.equal(r[0].value, null, 'the value is never logged');
  }
});

test('a user\'s helper value that differs: neither is set, the reason is helpers-differ; the same value: only the main one is set', async () => {
  const b = boot({ files: cfgOf('5m'), env: { [HELPER]: '1h' } });
  await start(b);
  assert.deepEqual(b.f.sets.filter((s) => s[0] === MAIN || s[0] === HELPER), []);
  const l = lines(b).filter((x) => x.component === 'lifecycle' && x.name === MAIN);
  assert.ok(l.some((x) => x.action === 'not-applied' && x.reason === 'helpers-differ'), JSON.stringify(l));
  const same = boot({ files: cfgOf('5m'), env: { [HELPER]: '5m' } });
  await start(same);
  assert.equal(setsOf(same)[MAIN], '5m');
  assert.equal(HELPER in setsOf(same), false);
  const sess = boot({ files: cfgOf('5m', { ttl: { main: '5m', session: '1h' } }) });
  await start(sess);
  assert.equal(MAIN in setsOf(sess), false, 'ttl.session asks another value');
});

test('ENABLE_PROMPT_CACHING_1H set: an explicit ttl.main still sets both (L-b)', async () => {
  const b = boot({ files: cfgOf('5m'), env: { ENABLE_PROMPT_CACHING_1H: '1' } });
  await start(b);
  assert.equal(setsOf(b)[MAIN], '5m');
  assert.equal(setsOf(b)[HELPER], '5m');
});

// Last notes round F-d: both the user's own main lifetime and ENABLE_PROMPT_CACHING_1H set, `auto`: the respected line names the
// main lifetime (checked first), not ENABLE_PROMPT_CACHING_1H. Nothing is set either way.
test('F-d ttlPair: `auto` with the user\'s own main lifetime AND ENABLE_PROMPT_CACHING_1H names the main lifetime (skip user-main)', () => {
  const pair = (o) => lc.ttlPair({ mainValue: '5m', sessionKnob: 'keep', env: {}, related: {}, settings: {}, auto: true, ...o });
  assert.deepEqual(pair({ env: { [MAIN]: '1h' }, related: { ENABLE_PROMPT_CACHING_1H: '1' } }), { main: '5m', helper: null, skip: 'user-main' });
  assert.deepEqual(pair({ env: { [MAIN]: '1h' } }), { main: '5m', helper: null, skip: 'user-main' }, 'the same without the second variable');
  assert.deepEqual(pair({ related: { ENABLE_PROMPT_CACHING_1H: '1' } }), { main: null, helper: null, skip: 'user-1h', source: 'ENABLE_PROMPT_CACHING_1H' }, 'the second alone is still named');
});

// Fix round F1: `auto` never overrides ANY cache variable the user set, ENABLE_PROMPT_CACHING_1H included (L-b: only an
// explicit 5m / 1h is not blocked by it).
test('F1 ttlPair: `auto` stands back for ENABLE_PROMPT_CACHING_1H (or its Bedrock form, set or unreadable); an explicit value does not', () => {
  const pair = (o) => lc.ttlPair({ mainValue: '5m', sessionKnob: 'keep', env: {}, related: {}, settings: {}, ...o });
  for (const n of ['ENABLE_PROMPT_CACHING_1H', 'ENABLE_PROMPT_CACHING_1H_BEDROCK']) {
    for (const v of ['1', 'true', '0']) assert.deepEqual(pair({ auto: true, related: { [n]: v } }), { main: null, helper: null, skip: 'user-1h', source: n }, `${n}=${v}`);
    assert.deepEqual(pair({ auto: true, related: { [n]: lc.UNKNOWN } }), { main: null, helper: null, skip: 'user-1h', source: n, unreadable: true });
    assert.deepEqual(pair({ related: { [n]: '1' } }), { main: '5m', helper: '5m', skip: null }, 'an explicit value is not blocked');
  }
  assert.deepEqual(pair({ auto: true, related: { ENABLE_PROMPT_CACHING_1H: '' } }), { main: '5m', helper: '5m', skip: null }, 'an empty variable is no choice');
  assert.deepEqual(pair({ auto: true }), { main: '5m', helper: '5m', skip: null });
  assert.deepEqual(lc.withTtlPair([{ name: MAIN, knob: 'ttl.main', value: '5m', rule: 'r' }], { main: null, helper: null, skip: 'user-1h', source: 'ENABLE_PROMPT_CACHING_1H' }), []);
});

test('F1 a -p session with auto and a batch record while ENABLE_PROMPT_CACHING_1H is the user\'s: nothing set, one respected line (names only), the ttl/auto event says keep / user-1h, the record is not-auto', async () => {
  for (const n of ['ENABLE_PROMPT_CACHING_1H', 'ENABLE_PROMPT_CACHING_1H_BEDROCK']) {
    const b = boot({ files: { ...cfgOf('auto'), [RUNS]: JSON.stringify(BATCH) }, env: { [n]: '1' } });
    await start(b);
    assert.equal(MAIN in setsOf(b), false, n);
    assert.equal(HELPER in setsOf(b), false, n);
    const l = lines(b);
    const resp = l.filter((x) => x.component === 'lifecycle' && x.action === 'respected-user-value' && x.name === MAIN);
    assert.equal(resp.length, 1, n);
    assert.equal(resp[0].source, `env (related): ${n}`);
    assert.equal(resp[0].value, null, 'by name, never by value');
    const ev = l.filter((x) => x.component === 'ttl' && x.action === 'auto');
    assert.equal(ev.length, 1);
    assert.deepEqual([ev[0].pick, ev[0].why], ['keep', 'user-1h']);
    assert.equal(b.st.hl.auto, false);
  }
  // unreadable: not guessed, nothing set, said as not applied (never "respected")
  const u = boot({ files: { ...cfgOf('auto'), [RUNS]: JSON.stringify(BATCH) } });
  const real = u.f.$.env.get;
  u.f.$.env.get = (n) => (n === 'ENABLE_PROMPT_CACHING_1H' ? Promise.reject(new Error('x')) : real(n));
  await start(u);
  assert.equal(MAIN in setsOf(u), false);
  assert.equal(lines(u).some((x) => x.action === 'respected-user-value' && x.name === MAIN), false);
  assert.equal(lines(u).find((x) => x.component === 'ttl' && x.action === 'auto').why, 'user-1h');
  // the variable unset: the pick stands
  const ok = boot({ files: { ...cfgOf('auto'), [RUNS]: JSON.stringify(BATCH) } });
  await start(ok);
  assert.equal(setsOf(ok)[MAIN], '5m');
});

test('a value the plugin set itself is not read back as the user\'s: a reload and a /clear keep it, nothing is set twice, nothing respected', async () => {
  const b = boot({ files: cfgOf('5m') });
  await start(b);
  const before = b.f.sets.length;
  // the same process, a reload of the mod: the prior record says the values are the plugin's
  const st2 = mod.resetForTest(() => now);
  const { hooks } = capture();
  await runStart(hooks, b.f.$, b.e);
  const l = modLines(st2, b.f.written).filter((x) => x.component === 'lifecycle');
  assert.equal(l.some((x) => x.action === 'respected-user-value' && (x.name === MAIN || x.name === HELPER)), false, 'the plugin\'s own value is not respected as the user\'s');
  assert.equal(b.f.sets.length, before, 'no value is set again while it is in force');
  assert.equal(b.f.env[MAIN], '5m');
});

test('auto never switches an interactive session, a reload decides nothing new, and a failing `$.env.set` of the main one leaves the helper alone', async () => {
  const i = boot({ files: { ...cfgOf('auto'), [RUNS]: JSON.stringify(BATCH) }, e: interactive });
  await start(i);
  assert.equal(MAIN in setsOf(i), false);
  const ev = lines(i).find((x) => x.component === 'ttl' && x.action === 'auto');
  assert.deepEqual([ev.pick, ev.why], ['keep', 'interactive']);
  assert.equal(i.st.hl, null, 'no record is kept for an interactive session');
  const b = boot({ files: cfgOf('5m') });
  const real = b.f.$.env.set;
  b.f.$.env.set = (n, v) => (n === MAIN ? Promise.reject(new Error('refused')) : real(n, v));
  await start(b);
  assert.equal(MAIN in setsOf(b), false);
  assert.equal(HELPER in setsOf(b), false, 'never one of the two alone');
});

// Fix round F4: the main lifetime set and the helper's set then failing leaves the two different in this session
test('F4 the helper\'s set fails after the main one was set: a problem, a not-applied line with the reason, nothing else changes', async () => {
  for (const how of ['reject', 'refused']) {
    const b = boot({ files: cfgOf('5m') });
    const real = b.f.$.env.set;
    b.f.$.env.set = (n, v) => (n === HELPER ? (how === 'reject' ? Promise.reject(new Error('refused')) : Promise.resolve({ refused: 'no' })) : real(n, v));
    await start(b);
    assert.equal(setsOf(b)[MAIN], '5m', how);
    assert.equal(HELPER in setsOf(b), false, how);
    const l = lines(b).filter((x) => x.component === 'lifecycle' && x.action === 'not-applied' && x.reason === 'helper not set');
    assert.equal(l.length, 1, how);
    assert.equal(l[0].name, HELPER);
    assert.ok(b.st.sessionPlan.problems.some((p) => /not set while .* was/.test(p)), how);
  }
  // the pair set whole: no such line; a user's helper of the same value (only the main is set): no such line
  for (const env of [{}, { [HELPER]: '5m' }]) {
    const b = boot({ files: cfgOf('5m'), env });
    await start(b);
    assert.equal(lines(b).some((x) => x.reason === 'helper not set'), false, JSON.stringify(env));
  }
});

// ---------------------------------------------------------------- the pure batch rule

const pick = (runs, over = {}) => batch.autoPick({ runs, p: P, m: MODEL, now: T0, ...over });

test('autoPick table', () => {
  assert.deepEqual(pick([]), { pick: 'keep', why: 'no-record', chain: 0 });
  assert.deepEqual(pick([run({ p: '1111111111111111' })]).why, 'no-record', 'another folder is no record');
  assert.deepEqual(pick(BATCH), { pick: '5m', why: 'batch', chain: 2 });
  assert.deepEqual(pick([BATCH[1]]), { pick: 'keep', why: 'short-chain', chain: 1 });
  assert.deepEqual(pick(BATCH, { now: T0 + 5 * MIN }), { pick: 'keep', why: 'spaced', chain: 0 }, 'the newest ended 5 minutes ago');
  const inner = [run({ sid: 'a', start: T0 - 400 * S, lastAt: T0 - 340 * S, endAt: T0 - 330 * S, maxGapMs: 6 * MIN }), BATCH[1]];
  assert.deepEqual(pick(inner), { pick: 'keep', why: 'inner-gap', chain: 1 });
  assert.equal(pick([run({ ...BATCH[0], maxGapMs: 5 * MIN }), BATCH[1]]).why, 'inner-gap');
  assert.equal(pick([{ ...BATCH[0], maxGapMs: 6 * MIN }, { ...BATCH[1], maxGapMs: 6 * MIN }]).why, 'inner-gap', 'the newest run paused too long inside');
  assert.deepEqual(pick(BATCH, { m: 'claude-opus-5-5' }), { pick: 'keep', why: 'other-model', chain: 0 });
  // a run in between that came late: the chain stops there
  const gap = [run({ sid: 'a', start: T0 - 900 * S, lastAt: T0 - 880 * S, endAt: T0 - 870 * S }), BATCH[1]];
  assert.deepEqual(pick(gap), { pick: 'keep', why: 'spaced', chain: 1 });
  // warm: the newest wrote 5m and ended 2 minutes ago: one earlier run is enough
  const warm = run({ sid: 'w', start: T0 - 200 * S, lastAt: T0 - 120 * S, endAt: T0 - 110 * S, ttl: '5m' });
  assert.deepEqual(pick([warm]), { pick: '5m', why: 'warm', chain: 1 });
  assert.equal(pick([{ ...warm, ttl: '1h' }]).pick, 'keep', 'a run at 1h is not warm');
  assert.equal(pick([{ ...warm, ttl: '5m', maxGapMs: 6 * MIN }]).pick, 'keep');
  assert.equal(pick([{ ...warm, endAt: null }]).why, 'no-record', 'a run that did not end is not a record');
  // entries older than an hour are gone
  assert.equal(pick(BATCH, { now: T0 + 2 * 3600000 }).why, 'no-record');
});

test('F3 an entry from the future (a clock that stepped back) picks nothing and is not written; one just under a minute ahead stands', () => {
  const future = [run({ sid: 'a', start: T0 + 100 * S, lastAt: T0 + 130 * S, endAt: T0 + 140 * S }), run({ sid: 'b', start: T0 + 170 * S, lastAt: T0 + 200 * S, endAt: T0 + 240 * S })];
  assert.deepEqual(pick(future), { pick: 'keep', why: 'no-record', chain: 0 }, 'two future entries would be a chain');
  // only the end is ahead (a run still open when the clock stepped back): also dropped
  assert.deepEqual(pick([run({ sid: 'a', start: T0 - 100 * S, lastAt: T0 - 90 * S, endAt: T0 + 120 * S }), BATCH[1]]).chain, 1, 'the entry whose end is 2 minutes ahead is not in the chain');
  assert.deepEqual(batch.parseRuns(batch.serializeRuns(future, T0)), [], 'not written either');
  const edge = run({ sid: 'e', lastAt: T0 + 59 * S, endAt: T0 + 60 * S });
  assert.deepEqual(batch.parseRuns(batch.serializeRuns([edge, run({ sid: 'f', lastAt: T0 + 59 * S, endAt: T0 + 61 * S })], T0)).map((e) => e.sid), ['e'], 'a minute ahead is kept, one second more is not');
});

test('parseRuns: garbage, a 1 MB file, a non-array, bad entries -> []; serializeRuns bounds, drops the old, keeps the newest; mergeRuns by session', () => {
  for (const t of ['', 'not json', '{"a":1}', '"x"', '123', 'null', undefined, null, 5, 'x'.repeat(1000000), JSON.stringify(Array(40000).fill(1))]) assert.deepEqual(batch.parseRuns(t), [], String(t).slice(0, 20));
  assert.deepEqual(batch.parseRuns(JSON.stringify([{ p: 'not-hex' }, 3, null, run({ sid: 'ok' })])).map((e) => e.sid), ['ok']);
  assert.deepEqual(batch.parseRuns(JSON.stringify([{ ...run(), start: -1 }, { ...run(), m: 'a/b' }, { ...run(), sid: 'a b' }])), [], 'entries that break the shape are dropped');
  const many = Array.from({ length: 80 }, (_, i) => run({ sid: `s${i}`, endAt: T0 - i * 1000 }));
  const text = batch.serializeRuns(many, T0);
  assert.ok(text.length <= batch.MAX_BYTES, String(text.length));
  const back = batch.parseRuns(text);
  assert.equal(back.length, 32);
  assert.deepEqual(back.map((e) => e.sid), Array.from({ length: 32 }, (_, i) => `s${i}`), 'the newest 32, newest first');
  assert.deepEqual(batch.parseRuns(batch.serializeRuns([run({ sid: 'old', endAt: T0 - 3700 * S }), run({ sid: 'new', endAt: T0 - 3500 * S })], T0)).map((e) => e.sid), ['new']);
  // no path, no text: only the shape's fields, every string short and plain
  const t2 = batch.serializeRuns(many.slice(0, 3), T0);
  assert.doesNotMatch(t2, /\//);
  for (const e of JSON.parse(t2)) assert.deepEqual(Object.keys(e).sort(), ['auto', 'endAt', 'lastAt', 'm', 'maxGapMs', 'p', 'reqs', 'sid', 'start', 'ttl']);
  // merge: by sid, the later end wins, another writer's entry stays
  const a = [run({ sid: 'x', endAt: T0 - 100 * S, reqs: 1 }), run({ sid: 'y' })];
  const merged = batch.mergeRuns(a, [run({ sid: 'x', endAt: T0 - 50 * S, reqs: 9 }), run({ sid: 'z' })]);
  assert.deepEqual(merged.map((e) => e.sid).sort(), ['x', 'y', 'z']);
  assert.equal(merged.find((e) => e.sid === 'x').reqs, 9);
  assert.equal(batch.mergeRuns([run({ sid: 'x', endAt: T0 - 50 * S, reqs: 9 })], [run({ sid: 'x', endAt: T0 - 100 * S, reqs: 1 })]).find((e) => e.sid === 'x').reqs, 9, 'the earlier end does not replace the later one');
});

test('noteRequest and entryOf: the gap is per loop, start to start; lastAt and the written lifetime follow the main loop', () => {
  const hl = batch.newRun({ start: 1000, p: P, m: MODEL });
  batch.noteRequest(hl, { loop: 'main', at: 1000, main: true, ttl: '5m' });
  batch.noteRequest(hl, { loop: 'agent-1', at: 1500, main: false, ttl: '1h' });
  batch.noteRequest(hl, { loop: 'main', at: 61000, main: true, ttl: null });
  batch.noteRequest(hl, { loop: 'agent-1', at: 2500, main: false });
  assert.equal(hl.reqs, 4);
  assert.equal(hl.maxGapMs, 60000, 'the main loop paused 60 s between two requests; the agent loop 1 s');
  assert.equal(hl.lastAt, 61000);
  assert.equal(hl.ttl, '5m', 'what the main requests wrote');
  const e = batch.entryOf(hl, { sid: 'abc', endAt: 70000 });
  assert.deepEqual([e.sid, e.endAt, e.reqs, e.ttl, e.auto], ['abc', 70000, 4, '5m', false]);
});

// ---------------------------------------------------------------- auto through the mod

test('a -p session with ttl.main auto and a seeded record: both variables set to 5m, the ttl/auto event holds the pick', async () => {
  const b = boot({ files: { ...cfgOf('auto'), [RUNS]: JSON.stringify(BATCH) } });
  await start(b);
  assert.equal(setsOf(b)[MAIN], '5m');
  assert.equal(setsOf(b)[HELPER], '5m');
  const ev = lines(b).filter((x) => x.component === 'ttl' && x.action === 'auto');
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0].pick, ev[0].why, ev[0].chain], ['5m', 'batch', 2]);
  assert.deepEqual(Object.keys(ev[0]).filter((k) => !['ts', 'session', 'agent', 'agentType', 'component', 'action'].includes(k)).sort(), ['chain', 'pick', 'why']);
  assert.equal(b.st.hl.auto, true);
});

test('auto: no record, a spaced record, a throwing read, a late start in the budget -> nothing set (keep); the start result is the same', async () => {
  const cases = [
    ['no file', {}, 'no-record'],
    ['spaced', { [RUNS]: JSON.stringify([run({ sid: 'old', start: T0 - 30 * MIN, lastAt: T0 - 29 * MIN, endAt: T0 - 28 * MIN })]) }, 'spaced'],
    ['garbage', { [RUNS]: 'not json' }, 'no-record'],
  ];
  const plain = boot({ files: cfgOf('keep') });
  const base = await start(plain);
  for (const [name, files, why] of cases) {
    const b = boot({ files: { ...cfgOf('auto'), ...files } });
    const r = await start(b);
    assert.equal(MAIN in setsOf(b), false, name);
    const ev = lines(b).find((x) => x.component === 'ttl' && x.action === 'auto');
    assert.deepEqual([ev.pick, ev.why], ['keep', why], name);
    assert.deepEqual([r.sent, r.result], [base.sent, base.result], name);
  }
  // a start with less than 2 s of the session-start budget left: no read at all
  const late = boot({ files: { ...cfgOf('auto'), [RUNS]: JSON.stringify(BATCH) } });
  const model = late.f.$.session.model;
  late.f.$.session.model = async () => {
    now += 1500;
    return model();
  };
  const reads = [];
  const rd = late.f.$.fs.read;
  late.f.$.fs.read = (p, ...rest) => (reads.push(String(p)), rd(p, ...rest));
  await start(late);
  assert.equal(MAIN in setsOf(late), false);
  assert.equal(reads.includes(RUNS), false, 'the record is not read');
  assert.equal(lines(late).find((x) => x.component === 'ttl' && x.action === 'auto').why, 'budget');
  const b = boot({ files: { ...cfgOf('auto'), [RUNS]: JSON.stringify(BATCH) } });
  const read = b.f.$.fs.read;
  assert.ok(base.sent.length);
  b.f.$.fs.read = (p, ...rest) => (String(p) === RUNS ? Promise.reject(new Error('EIO')) : read(p, ...rest));
  const r = await start(b);
  assert.equal(MAIN in setsOf(b), false);
  assert.deepEqual([r.sent, r.result], [base.sent, base.result], 'the start result is otherwise unchanged');
  assert.equal(lines(b).find((x) => x.component === 'ttl' && x.action === 'auto').why, 'read-failed');
});

// Fix round F6: the read and the existence check after a failed read share ONE deadline (the fake clock stands for the time
// the failed read took; no real time is raced).
test('F6 a record read that fails after spending its whole time limit: the existence check is not started (one deadline), the pick is read-failed', async () => {
  const b = boot({ files: { ...cfgOf('auto'), [RUNS]: JSON.stringify(BATCH) } });
  const realRead = b.f.$.fs.read;
  const realExists = b.f.$.fs.exists;
  let existsCalls = 0;
  b.f.$.fs.read = (p, ...rest) => {
    if (String(p) !== RUNS) return realRead(p, ...rest);
    now += 10 * S;
    return Promise.reject(new Error('EIO'));
  };
  b.f.$.fs.exists = (p) => {
    if (String(p) === RUNS) existsCalls++;
    return realExists(p);
  };
  await start(b);
  assert.equal(existsCalls, 0);
  assert.equal(MAIN in setsOf(b), false);
  assert.equal(lines(b).find((x) => x.component === 'ttl' && x.action === 'auto').why, 'read-failed');
  // a read that fails at once leaves the time: the check runs (a missing file is no record, not a failure)
  const c = boot({ files: cfgOf('auto') });
  const r2 = c.f.$.fs.read;
  c.f.$.fs.read = (p, ...rest) => (String(p) === RUNS ? Promise.reject(new Error('ENOENT')) : r2(p, ...rest));
  await start(c);
  assert.equal(lines(c).find((x) => x.component === 'ttl' && x.action === 'auto').why, 'no-record');
});

test('auto reads only the one record file: no telemetry folder listing at session start', async () => {
  const b = boot({ files: { ...cfgOf('auto'), [RUNS]: JSON.stringify(BATCH) } });
  const listed = [];
  const list = b.f.$.fs.list;
  b.f.$.fs.list = (p, ...rest) => (listed.push(String(p)), list(p, ...rest));
  const reads = [];
  const read = b.f.$.fs.read;
  b.f.$.fs.read = (p, ...rest) => (reads.push([String(p), rest[0]]), read(p, ...rest));
  await start(b);
  assert.ok(!listed.some((p) => /telemetry|events|sessions|projects/.test(p)), listed.join());
  const mine = reads.filter(([p]) => p === RUNS);
  assert.equal(mine.length, 1);
  assert.deepEqual(mine[0][1], { offset: 0, length: batch.MAX_BYTES + 1 }, 'the read is bounded');
});

test('every headless main session leaves its record at the end, whatever the knob says; another writer\'s entry stays; the record holds numbers and hashes only', async () => {
  for (const knob of ['keep', 'auto']) {
    const other = run({ sid: 'other', endAt: T0 - 30 * S, lastAt: T0 - 40 * S });
    const b = boot({ files: { ...cfgOf(knob), [RUNS]: JSON.stringify([other]) } });
    await start(b);
    now = T0 + 5 * S;
    await step(b);
    now = T0 + 20 * S;
    await step(b);
    now = T0 + 25 * S;
    await end(b);
    const got = runsOf(b);
    // F10: the entry's `sid` is a salted hash of the session id (the project hash's salt), never a piece of the id
    // (old -> new: the entry was found by the clipped real id 'sess-1')
    assert.deepEqual(got.map((e) => e.sid).sort(), ['other', SID].sort(), knob);
    assert.match(SID, /^[0-9a-f]{16}$/);
    assert.doesNotMatch(b.f.written[RUNS], /sess-1/, 'no piece of the real session id');
    const mine = got.find((e) => e.sid === SID);
    assert.deepEqual([mine.p, mine.m, mine.reqs, mine.start, mine.lastAt, mine.endAt, mine.maxGapMs, mine.ttl, mine.auto], [P, MODEL, 2, T0, T0 + 20 * S, T0 + 25 * S, 15 * S, '5m', false], knob);
    const text = b.f.written[RUNS];
    assert.doesNotMatch(text, /\/proj|\/w\b|sess-1\//, 'no path');
    assert.ok(text.length <= batch.MAX_BYTES);
    assert.equal(b.st.hl, null);
  }
});

test('an interactive session writes no record; a headless session with no request writes none; a throwing write changes nothing else', async () => {
  const i = boot({ files: cfgOf('keep'), e: interactive });
  await start(i);
  await step(i);
  await end(i);
  assert.equal(RUNS in i.f.written, false);
  const e = boot({ files: cfgOf('keep') });
  await start(e);
  await end(e);
  assert.equal(RUNS in e.f.written, false, 'no request: no record');
  const b = boot({ files: cfgOf('keep') });
  const w = b.f.$.fs.write;
  b.f.$.fs.write = (p, ...rest) => (String(p) === RUNS ? Promise.reject(new Error('ENOSPC')) : w(p, ...rest));
  await start(b);
  await step(b);
  const r = await end(b);
  assert.equal(r.reason, 'prompt_input_exit', 'the end goes on');
});

test('a session of an auto batch: the second run of a chain picks 5m from the first run\'s record (end to end, fake clock)', async () => {
  const files = cfgOf('auto');
  const written = {};
  for (let i = 0; i < 3; i++) {
    const b = boot({ files: { ...files, ...written } });
    now = T0 + i * 60 * S;
    await start(b);
    const ev = lines(b).find((x) => x.component === 'ttl' && x.action === 'auto');
    assert.equal(ev.pick, i < 2 ? 'keep' : '5m', `run ${i}: ${ev.why}`);
    assert.equal(MAIN in setsOf(b), i >= 2);
    now += 10 * S;
    await step(b, { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 1000, ephemeral_1h_input_tokens: 1000 }, {});
    now += 10 * S;
    await end(b);
    written[RUNS] = b.f.written[RUNS];
    const sid = `run-${i}`;
    // the fake session id is the same each time: the entries are told apart by renaming this one
    const list = JSON.parse(written[RUNS]);
    list.find((e) => e.sid === SID).sid = sid;
    written[RUNS] = JSON.stringify(list);
  }
});

// ---------------------------------------------------------------- --vs-off

function cfRequests({ session = 's1', n = 40, gapMs = 20 * S, ttl = '5m' }) {
  const out = [];
  let ctx = 30000;
  for (let i = 0; i < n; i++) {
    const grow = i ? 4000 : ctx;
    out.push({ session, agent: null, ts: T0 + i * gapMs, model: 'claude-opus-5-5', in: 10, cr: i ? ctx : 0, cw: grow, cw5: ttl === '5m' ? grow : 0, cw1: ttl === '1h' ? grow : 0, out: 600, think: 100, compact: null });
    ctx += i ? 4000 : 0;
  }
  return out;
}
const appliedTtl = (session, v) => ({ ts: new Date(T0 - 1000).toISOString(), session, agent: null, component: 'lifecycle', action: 'applied', switches: { [MAIN]: v, [HELPER]: v }, set: [MAIN, HELPER], reSet: [], kept: [] });
const subscription = (session) => [{ t: 'limits', session, ts: new Date(T0).toISOString(), rate: [{ kind: 'five_hour', pct: 10 }] }];

test('--vs-off row `main TTL`: 0 and "not set" where no session applied it; non-zero where a session ran at 5m against a 1h account default', async () => {
  const cf = await import('../scripts/counterfactual.mjs');
  const prices = DEFAULTS.stats.pricesPerMTok;
  const text = (v) => cf.formatCounterfactual(v).join('\n');
  const none = cf.counterfactual(cf.inputsFrom({ requests: cfRequests({}), events: [], prices }), {});
  assert.equal(none.levers.mainTtl.central, 0);
  assert.match(text(none), /main TTL\s+\$0\.00 .*0: not set/);
  // the user's own value (not set by the plugin) is not an applied one
  const user = { ...appliedTtl('s1', '5m'), set: [], kept: [] };
  assert.equal(cf.counterfactual(cf.inputsFrom({ requests: cfRequests({}), events: [user], prices }), {}).levers.mainTtl.central, 0);
  // applied at 5m, the account default is 5m too (no subscription window): the same price, 0
  const same = cf.counterfactual(cf.inputsFrom({ requests: cfRequests({}), events: [appliedTtl('s1', '5m')], prices }), {});
  assert.equal(same.levers.mainTtl.central, 0);
  assert.equal(same.counts.mainTtl, 1);
  // applied at 5m, back to back, on a subscription (default 1h): the 5m writes were cheaper than the default's
  const input = cf.inputsFrom({ requests: cfRequests({}), events: [appliedTtl('s1', '5m')], prices, limits: subscription('s1') });
  const v = cf.counterfactual(input, {});
  assert.ok(v.levers.mainTtl.central > 0, String(v.levers.mainTtl.central));
  assert.ok(v.levers.mainTtl.lo <= v.levers.mainTtl.central && v.levers.mainTtl.hi >= v.levers.mainTtl.central);
  const row = /main TTL\s+\+\$([\d.,]+) .*estimate: 1 session\(s\)/.exec(text(v));
  assert.ok(row, text(v));
  // the same session whose runs were 6 minutes apart: at the 1h default there is no lapse, at 5m every request lapses: it costs MORE
  const spaced = cf.counterfactual(cf.inputsFrom({ requests: cfRequests({ gapMs: 6 * MIN, n: 30 }), events: [appliedTtl('s1', '5m')], prices, limits: subscription('s1') }), {});
  assert.ok(spaced.levers.mainTtl.central < 0, `spaced runs cost more at 5m: ${spaced.levers.mainTtl.central}`);
  // another session, which did not apply it, is left as it was written
  const other = cf.inputsFrom({ requests: [...cfRequests({}), ...cfRequests({ session: 's2' })], events: [appliedTtl('s1', '5m')], prices, limits: [...subscription('s1'), ...subscription('s2')] });
  assert.equal(other.loops.filter((L) => L.mainTtl).length, 1);
});

// ---------------------------------------------------------------- the doctor row and `profile cell`

import os from 'node:os';
import { execFileSync } from 'node:child_process';
import * as doctor from '../scripts/doctor.mjs';

// `hbSwitches`: the switches of a mod heartbeat of THIS process (the plugin's own values in force), or null for none
function diag({ cfg = {}, env = {}, events = [], settings = [], hbSwitches = null } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-ttlmain-'));
  try {
    const data = path.join(base, 'data');
    fs.mkdirSync(path.join(data, 'state'), { recursive: true, mode: 0o700 });
    if (events.length) fs.writeFileSync(path.join(data, 'events-mod-x.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const nowMs = Date.now();
    const extra = [];
    if (hbSwitches) {
      const pid = String(process.pid);
      let procStart = null;
      try {
        const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        procStart = s.slice(s.lastIndexOf(')') + 1).trim().split(/\s+/)[19];
      } catch (e) {
        procStart = null;
      }
      fs.writeFileSync(path.join(data, 'state', `mod-pid-${pid}.json`), JSON.stringify({ heartbeat: 1, pid, procStart, session: 'sess-1', atMs: nowMs, outcome: 'applied', events: [...lc.MOD_EVENTS], switches: hbSwitches }));
      env = { CLAUDE_PID: pid, ...env };
      extra.push('--current-session', 'sess-1');
    }
    const d = doctor.diagnose({ args: doctor.parseArgs(['--data', data, '--engine-version', '2.1.999', ...extra]), env: { HOME: '/nonexistent-home', USAGE_SAVER_CONFIG: JSON.stringify({ version: 2, ...cfg }), ...env }, nowMs, settings, selftest: false });
    return d.rows.find((r) => r.check === 'main cache lifetime');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}
const appliedEv = (interactive, v = '5m', session = 'sx') => ({ ts: new Date().toISOString(), session, agent: null, component: 'lifecycle', action: 'applied', interactive, switches: { [MAIN]: v, [HELPER]: v }, set: [MAIN, HELPER] });

test('doctor row `main cache lifetime`: keep says so; 5m states the cost both ways with no dollar figure; auto says what it needs; your own lifetime is named, never its value', () => {
  const keep = diag();
  assert.equal(keep.level, 'ok');
  assert.match(keep.detail, /ttl\.main: keep/);
  const five = diag({ cfg: { ttl: { main: '5m' } } });
  assert.equal(five.level, 'note');
  assert.match(five.detail, /more than 5 minutes after its last request/);
  assert.match(five.detail, /move together/);
  assert.doesNotMatch(five.detail, /\$\d/);
  const auto = diag({ cfg: { ttl: { main: 'auto' } } });
  assert.match(auto.detail, /only for a headless run that continues a batch/);
  assert.match(auto.detail, /never switched/);
  const user = diag({ cfg: { ttl: { main: '5m' } }, env: { CLAUDE_CODE_PROMPT_CACHE_TTL: 'sk-secret-1h', ENABLE_PROMPT_CACHING_1H: '1' } });
  assert.match(user.detail, /your own main lifetime is set \(CLAUDE_CODE_PROMPT_CACHE_TTL \(env\)\)/);
  assert.match(user.detail, /ENABLE_PROMPT_CACHING_1H is set .*not blocked by it/);
  assert.doesNotMatch(user.detail, /sk-secret/);
  assert.doesNotMatch(JSON.stringify(user), /internal|WP\d|review|round/i);
});

// Fix round F2: inside a session where the plugin itself set the lifetime, the value in the environment is the plugin's
// (the heartbeat says so), not the user's: for the main name and for the helper name. A different value is still the user's.
test('F2 doctor row: a main / helper variable equal to the plugin\'s own value in force (heartbeat) is not "your own"; another value is', () => {
  const own = { [MAIN]: { action: 'set', value: '5m', result: 'set', rule: 'r' }, [HELPER]: { action: 'set', value: '5m', result: 'set', rule: 'r' } };
  const mine = diag({ cfg: { ttl: { main: '5m' } }, env: { [MAIN]: '5m', [HELPER]: '5m' }, hbSwitches: own });
  assert.doesNotMatch(mine.detail, /your own main lifetime/);
  assert.doesNotMatch(mine.detail, /your own helper lifetime/);
  // without the heartbeat the same environment is the user's (both)
  const theirs = diag({ cfg: { ttl: { main: '5m' } }, env: { [MAIN]: '5m', [HELPER]: '5m' } });
  assert.match(theirs.detail, /your own main lifetime is set \(CLAUDE_CODE_PROMPT_CACHE_TTL \(env\)\)/);
  assert.match(theirs.detail, /your own helper lifetime is set \(CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL \(env\)\)/);
  // a value that is not the one the plugin set is the user's even with the heartbeat
  const other = diag({ cfg: { ttl: { main: '5m' } }, env: { [MAIN]: '1h', [HELPER]: '1h' }, hbSwitches: own });
  assert.match(other.detail, /your own main lifetime is set/);
  assert.match(other.detail, /your own helper lifetime is set/);
});

test('F1 doctor row: the sentence about ENABLE_PROMPT_CACHING_1H says `auto` respects it', () => {
  const r = diag({ cfg: { ttl: { main: 'auto' } }, env: { ENABLE_PROMPT_CACHING_1H: '1' } });
  assert.match(r.detail, /ENABLE_PROMPT_CACHING_1H is set .*an explicit ttl\.main value is not blocked by it; auto respects it/);
});

test('doctor row `main cache lifetime`: WARN when ttl.main is 5m and interactive sessions ran with it; the picks and the headless gaps are counted', () => {
  // (old -> new: the two lines were both session 'sx'; a reload writes a second line for the SAME session, so the two are
  // now two sessions, 's1' and 's2')
  const warn = diag({ cfg: { ttl: { main: '5m' } }, events: [appliedEv(true, '5m', 's1'), appliedEv(false, '5m', 's2')] });
  assert.equal(warn.level, 'warn');
  assert.match(warn.detail, /1 interactive session\(s\) ran with a 5-minute main cache/);
  assert.match(warn.detail, /the plugin set the lifetime in 2 session\(s\) at 5m/);
  assert.ok(warn.fix);
  const quiet = diag({ cfg: { ttl: { main: '5m' } }, events: [appliedEv(false)] });
  assert.equal(quiet.level, 'note');
  const picks = diag({ cfg: { ttl: { main: 'auto' } }, events: [{ ts: new Date().toISOString(), session: 'a', component: 'ttl', action: 'auto', pick: '5m', why: 'batch', chain: 2 }, { ts: new Date().toISOString(), session: 'b', component: 'ttl', action: 'auto', pick: 'keep', why: 'spaced', chain: 0 }] });
  assert.match(picks.detail, /auto picks \(last 7 days\): 5m\/batch 1, keep\/spaced 1/);
  const rows = doctor.mainTtlRows({ asks: { headless: 'keep', interactive: 'keep' }, headless: { runs: 4, withPrevious: 3, under4: 2, from4to60: 1, over60: 0, innerOver4: 1 } });
  assert.match(rows[0].detail, /your headless runs \(last 7 days\): 4; 2 of 3 started within 4 minutes of the end of the previous one, 1 after 4 to 60 minutes, 0 after more than an hour; 1 paused over 4 minutes inside/);
  assert.equal(rows.length, 1);
});

// Fix round F5 (I6): the first request of a run that applied the lifetime. Public prices of claude-opus-5-5 ($ per million
// tokens): cache read 0.20, 5-minute write 5.00, 1-hour write 8.00. One request per run, 300,000 prompt tokens, no output,
// so only the first request is priced; the account has a subscription window (default 1h).
//   with the plugin (5m):   300,000 x 5.00 / 1e6 = $1.50 written at 5 minutes (when nothing was read from the cache)
//   no plugin, nothing shared:  300,000 x 8.00 / 1e6 = $2.40 written at 1 hour  -> lever +$0.90 (the old "first write saved")
//   no plugin, shared with the run that ended 20 minutes before (inside 1 hour): 300,000 x 0.20 / 1e6 = $0.06 read
//                                                                   -> lever 0.06 - 1.50 = -$1.44 (a LOSS: 5 minutes had lapsed)
//   30 seconds apart: the real first request of the 5m run already READ the previous run's cache (300,000 x 0.20 = $0.06),
//   the no-plugin world reads it too -> the two worlds are the same: lever $0.00
//   API key (default 5 minutes): the run 20 minutes apart is past the default lifetime, nothing shared -> 5m vs 5m: $0.00
const firstReq = (session, { read = false, ts = T0 } = {}) => [{ session, agent: null, ts, model: 'claude-opus-5-5', in: 0, cr: read ? 300000 : 0, cw: read ? 0 : 300000, cw5: read ? 0 : 300000, cw1: 0, out: 0, think: 0, compact: null }];
const sidHash = (s) => pathHash(s, SALT);
const rec = (sid, startOffsetMs, durMs) => run({ sid: sidHash(sid), m: 'claude-opus-5-5', start: T0 + startOffsetMs, lastAt: T0 + startOffsetMs + durMs, endAt: T0 + startOffsetMs + durMs + 1000, reqs: 1, maxGapMs: 0 });

test('F5 --vs-off main TTL: two runs 20 minutes apart show a LOSS for the second; 30 seconds apart 0; a single run is "at most" and says what it leaves out; an API key shares nothing', async () => {
  const cf = await import('../scripts/counterfactual.mjs');
  const prices = DEFAULTS.stats.pricesPerMTok;
  const text = (v) => cf.formatCounterfactual(v).join('\n');
  const mainTtl = (o) => cf.counterfactual(cf.inputsFrom({ prices, sidOf: sidHash, ...o }), {});
  // two runs 20 minutes apart: s1 at T0 - 20 min (ended 1 s after its last request), s2 at T0
  const runs20 = [rec('s1', -20 * MIN, 0), rec('s2', 0, 0)];
  const two = [...firstReq('s1', { ts: T0 - 20 * MIN }), ...firstReq('s2')];
  const sub = [...subscription('s1'), ...subscription('s2')];
  const ev2 = [appliedTtl('s2', '5m')];
  const v20 = mainTtl({ requests: two, events: ev2, limits: sub, runs: runs20 });
  assert.equal(v20.levers.mainTtl.central, -1.44, 'hand figure 0.06 - 1.50');
  assert.equal(v20.levers.mainTtl.lo, -1.44);
  assert.equal(v20.levers.mainTtl.hi, 0.9, 'the range runs up to "nothing shared": +0.90');
  assert.match(text(v20), /main TTL\s+-\$1\.44 .*share a first prompt with an earlier run/);
  assert.doesNotMatch(text(v20), /at most/);
  // without the record the same two runs give the old figure, with "at most" and the sentence
  const bare = mainTtl({ requests: two, events: ev2, limits: sub });
  assert.equal(bare.levers.mainTtl.central, 0.9);
  assert.match(text(bare), /main TTL\s+\+\$0\.90 .*at most, estimate: 1 session\(s\).*the first request of each run is priced as a new write in both worlds: a run that would have read the previous run's 1-hour cache is not in this figure/);
  // a record with only the run itself (no earlier run) cannot link either
  assert.match(text(mainTtl({ requests: two, events: ev2, limits: sub, runs: [rec('s2', 0, 0)] })), /at most, estimate/);
  // two runs 30 seconds apart: the real first request read the cache already: the same in both worlds
  const runs30 = [rec('s1', -30 * S, 0), rec('s2', 0, 0)];
  const v30 = mainTtl({ requests: [...firstReq('s1', { ts: T0 - 30 * S }), ...firstReq('s2', { read: true })], events: ev2, limits: sub, runs: runs30 });
  assert.equal(v30.levers.mainTtl.central, 0);
  assert.equal(v30.levers.mainTtl.hi, 0);
  // a single run (one session, one entry): the old figure, at most
  const one = mainTtl({ requests: firstReq('s2'), events: ev2, limits: sub, runs: [rec('s2', 0, 0)] });
  assert.equal(one.levers.mainTtl.central, 0.9);
  assert.match(text(one), /at most/);
  // an API key (no subscription window: default 5 minutes): 20 minutes apart nothing is shared, 5m against 5m
  const key = mainTtl({ requests: two, events: ev2, runs: runs20 });
  assert.equal(key.levers.mainTtl.central, 0);
  assert.equal(key.counts.mainTtlShared, 0);
  // the earlier run of ANOTHER model or folder is not linked
  const other = mainTtl({ requests: two, events: ev2, limits: sub, runs: [{ ...rec('s1', -20 * MIN, 0), m: 'claude-haiku-5-5' }, rec('s2', 0, 0)] });
  assert.equal(other.levers.mainTtl.central, 0.9);
  // a session that never applied it: no new key in the JSON, the lever is 0
  const never = mainTtl({ requests: two, events: [], limits: sub, runs: runs20 });
  assert.equal(never.levers.mainTtl.central, 0);
  assert.equal('mainTtlUnlinked' in never.counts, false);
  assert.match(text(never), /main TTL\s+\$0\.00 .*0: not set/);
});

// Last notes round F-c: the shared part of two runs is the SMALLER of the two first prompts. Same prices as above.
// First run's first prompt 100,000 tokens, second run's 300,000, 20 minutes apart, account default 1 hour:
//   with the plugin (5m): 300,000 x 5.00 / 1e6 = $1.50 written at 5 minutes
//   no plugin: the shared 100,000 (the smaller) are READ, 100,000 x 0.20 / 1e6 = $0.02; the other 200,000 are written at 1 hour,
//              200,000 x 8.00 / 1e6 = $1.60; together $1.62 -> lever 1.62 - 1.50 = +$0.12
//   (a mutant that shares the LARGER first prompt reads 300,000 = $0.06 -> -$1.44)
//   nothing shared (the upper end): 300,000 x 8.00 / 1e6 = $2.40 -> 2.40 - 1.50 = +$0.90
const sizedFirstReq = (session, size, ts) => [{ session, agent: null, ts, model: 'claude-opus-5-5', in: 0, cr: 0, cw: size, cw5: size, cw1: 0, out: 0, think: 0, compact: null }];

test('F-c --vs-off main TTL: the shared part of two runs is the smaller first prompt (100,000 against 300,000: +0.12, up to +0.90)', async () => {
  const cf = await import('../scripts/counterfactual.mjs');
  const prices = DEFAULTS.stats.pricesPerMTok;
  const requests = [...sizedFirstReq('s1', 100000, T0 - 20 * MIN), ...sizedFirstReq('s2', 300000, T0)];
  const v = cf.counterfactual(cf.inputsFrom({ requests, events: [appliedTtl('s2', '5m')], limits: [...subscription('s1'), ...subscription('s2')], runs: [rec('s1', -20 * MIN, 0), rec('s2', 0, 0)], prices, sidOf: sidHash }), {});
  assert.equal(v.levers.mainTtl.central, 0.12, 'hand figure 0.02 + 1.60 - 1.50');
  assert.equal(v.levers.mainTtl.lo, 0.12);
  assert.equal(v.levers.mainTtl.hi, 0.9, 'nothing shared: 2.40 - 1.50');
});

// Last notes round F-a: the record file keeps entries for about an hour, so a report made later must link two runs from the
// sessions the report itself selected (main-headless, same model, same project hash; the earlier one's last request within the
// account's default lifetime before this one's first request). Same figures as the F5 linked case: -$1.44, up to +$0.90.
test('F-a --vs-off main TTL: with an empty record file the selected sessions link; the record file stays the fallback; unlike sessions do not link', async () => {
  const cf = await import('../scripts/counterfactual.mjs');
  const prices = DEFAULTS.stats.pricesPerMTok;
  const text = (v) => cf.formatCounterfactual(v).join('\n');
  const two = [...firstReq('s1', { ts: T0 - 20 * MIN }), ...firstReq('s2')];
  const sub = [...subscription('s1'), ...subscription('s2')];
  const ev2 = [appliedTtl('s2', '5m')];
  const headlessKinds = new Map([['s1|main', 'main-headless'], ['s2|main', 'main-headless']]);
  const same = new Map([['s1', P], ['s2', P]]);
  const mainTtl = (o) => cf.counterfactual(cf.inputsFrom({ requests: two, events: ev2, limits: sub, prices, sidOf: sidHash, runs: [], ...o }), {});
  const v = mainTtl({ kinds: headlessKinds, projects: same });
  assert.equal(v.levers.mainTtl.central, -1.44, 'the same loss as the linked record case');
  assert.equal(v.levers.mainTtl.hi, 0.9);
  assert.equal(v.counts.mainTtlShared, 1);
  assert.match(text(v), /main TTL\s+-\$1\.44 .*share a first prompt with an earlier run/);
  assert.doesNotMatch(text(v), /at most/);
  assert.doesNotMatch(JSON.stringify(v) + text(v), new RegExp(`${P}|/proj`), 'no project identifier in any output');
  // each condition alone: another project, an interactive earlier session, no project known, a pause past the default lifetime
  for (const [name, o] of [['another project', { kinds: headlessKinds, projects: new Map([['s1', 'f'.repeat(16)], ['s2', P]]) }], ['interactive earlier session', { kinds: new Map([['s1|main', 'main-interactive'], ['s2|main', 'main-headless']]), projects: same }], ['no projects', { kinds: headlessKinds }]]) {
    const u = mainTtl(o);
    assert.equal(u.levers.mainTtl.central, 0.9, name);
    assert.match(text(u), /at most/, name);
  }
  const late = [...firstReq('s1', { ts: T0 - 61 * MIN }), ...firstReq('s2')];
  const l = mainTtl({ requests: late, kinds: headlessKinds, projects: same });
  assert.equal(l.levers.mainTtl.central, 0.9, 'earlier run 61 minutes before: past the 1-hour default, nothing shared');
  assert.doesNotMatch(text(l), /at most/, 'but the run is linked (an earlier run exists)');
  // the record file is the fallback when the selected sessions do not link
  const viaRecord = mainTtl({ runs: [rec('s1', -20 * MIN, 0), rec('s2', 0, 0)] });
  assert.equal(viaRecord.levers.mainTtl.central, -1.44);
});

// Last notes round F-b: where the lever's row says "at most" for any run, the assumptions gain one line saying the saving includes it.
test('F-b --vs-off main TTL: the "at most" row adds one assumption line; linked runs and a knob never applied do not', async () => {
  const cf = await import('../scripts/counterfactual.mjs');
  const prices = DEFAULTS.stats.pricesPerMTok;
  const LINE = 'the saving includes main TTL at most (see its row)';
  const two = [...firstReq('s1', { ts: T0 - 20 * MIN }), ...firstReq('s2')];
  const sub = [...subscription('s1'), ...subscription('s2')];
  const mainTtl = (o) => cf.counterfactual(cf.inputsFrom({ requests: two, events: [appliedTtl('s2', '5m')], limits: sub, prices, sidOf: sidHash, ...o }), {});
  const lines = (v) => cf.formatCounterfactual(v).filter((l) => l.includes(LINE));
  const bare = mainTtl({});
  assert.deepEqual(bare.assumptions.filter((a) => a === LINE), [LINE], 'one line in the JSON');
  assert.deepEqual(lines(bare), [`  assumes: ${LINE}`], 'one line in the text');
  const linked = mainTtl({ runs: [rec('s1', -20 * MIN, 0), rec('s2', 0, 0)] });
  assert.deepEqual(linked.assumptions.filter((a) => a === LINE), []);
  assert.deepEqual(lines(linked), []);
  const never = mainTtl({ events: [] });
  assert.deepEqual(never.assumptions.filter((a) => a === LINE), []);
  assert.deepEqual(lines(never), []);
});

// Fix round F7: distinct sessions (a reload writes another applied line for the same session)
test('F7 doctor row: a reload\'s second applied line is not a second session; two lifetimes in one session count once each', () => {
  const a = diag({ cfg: { ttl: { main: '5m' } }, events: [appliedEv(true, '5m', 's1'), appliedEv(true, '5m', 's1'), appliedEv(false, '5m', 's2'), appliedEv(false, '5m', 's2')] });
  assert.match(a.detail, /the plugin set the lifetime in 2 session\(s\) at 5m in the last 7 days/);
  assert.match(a.detail, /1 interactive session\(s\) ran with a 5-minute main cache/);
  const b = diag({ cfg: { ttl: { main: '1h' } }, events: [appliedEv(false, '1h', 's1'), appliedEv(false, '1h', 's1'), appliedEv(false, '5m', 's3')] });
  assert.match(b.detail, /1 session\(s\) at 5m, 1 at 1h/);
});

// Fix round F4 (doctor): the two lifetimes differ in a session where the helper's set failed
test('F4 doctor row: says in how many sessions the main lifetime was set and the helpers\' was not (the environment cannot be unset)', () => {
  const ev = (session) => ({ ts: new Date().toISOString(), session, agent: null, component: 'lifecycle', action: 'not-applied', name: HELPER, knob: 'ttl.main', reason: 'helper not set' });
  const r = diag({ cfg: { ttl: { main: '5m' } }, events: [ev('s1'), ev('s1'), ev('s2')] });
  assert.match(r.detail, /2 session\(s\) set the main lifetime but not the helpers': the two differ there until the session ends \(an environment variable cannot be unset\)/);
  assert.doesNotMatch(diag({ cfg: { ttl: { main: '5m' } } }).detail, /but not the helpers/);
});

// Fix round F12 (ruled: keep, and say it)
test('F12 doctor row: says ttl.session\'s own helper value is kept where the two move together or neither', () => {
  const r = diag({ cfg: { ttl: { main: '5m' } } });
  assert.match(r.detail, /move together to one value, or neither does \(a helper value that ttl\.session asks for is kept as it is\)/);
});

// Fix round F11: a cut by the file cap is partial too
test('F11 adviceRecords: the file cap cutting the list sets `partial`; a list that fits does not', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-adv-'));
  try {
    const tdir = path.join(base, 'telemetry', 'sess-a');
    fs.mkdirSync(tdir, { recursive: true });
    for (const n of ['a.jsonl', 'b.jsonl']) fs.writeFileSync(path.join(tdir, n), JSON.stringify({ t: 'req', session: 'sess-a', ts: new Date().toISOString(), ok: true, model: 'claude-haiku-5-5', in: 1, cr: 0, cw: 1, out: 1 }) + '\n');
    assert.equal(doctor.adviceRecords(base, Date.now(), { maxFiles: 1 }).partial, true, 'two files, a cap of one');
    assert.equal(doctor.adviceRecords(base, Date.now(), { maxFiles: 2 }).partial, false, 'two files, a cap of two');
    assert.equal(doctor.adviceRecords(base, Date.now()).partial, false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('profile cell shows ttl.main with the knob\'s value and where it came from', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-ttlcell-'));
  try {
    const out = (cfg) => execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'profile.mjs'), 'cell'], { env: { PATH: process.env.PATH, HOME: '/nonexistent-home', USAGE_SAVER_DATA_DIR: path.join(base, 'data'), USAGE_SAVER_CONFIG: JSON.stringify({ version: 2, ...cfg }) }, encoding: 'utf8' });
    assert.match(out({}), /ttl\.main\s+keep\s+default/);
    assert.match(out({ ttl: { main: '5m' } }), /ttl\.main\s+5m\s+/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- statics

test('static: the mod has one literal read and one literal set line for the main lifetime; no model, effort or thinking write; lib/batch.mjs imports nothing', () => {
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  assert.equal([...src.matchAll(/\$\.env\.get\('CLAUDE_CODE_PROMPT_CACHE_TTL'\)/g)].length, 1);
  assert.equal([...src.matchAll(/\$\.env\.set\('CLAUDE_CODE_PROMPT_CACHE_TTL'/g)].length, 1);
  assert.equal([...src.matchAll(/\$\.env\.get\('DISABLE_PROMPT_CACHING'\)/g)].length, 1);
  assert.doesNotMatch(src, /\bst\.hl\s*=\s*\$\b/);
  const b = fs.readFileSync(path.join(ROOT, 'lib', 'batch.mjs'), 'utf8');
  assert.equal([...b.matchAll(/^import /gm)].length, 0);
  assert.doesNotMatch(b, /\bfs\b|\$\.|process\./);
});

// `prefix.skillChars` (a number 8000..200000, or null = off): a cap on the size of the skill listing in the first prompt, by the
// variable SLASH_COMMAND_TOOL_CHAR_BUDGET: the second named exception of the hard rule. Null in every shipped profile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as lc from '../lib/lifecycle.mjs';
import * as policy from '../lib/policy.mjs';
import * as cf from '../scripts/counterfactual.mjs';
import * as doctor from '../scripts/doctor.mjs';
import { DEFAULTS, ROOT } from './helpers.mjs';
import { shippedPolicies } from './policy-grid.mjs';
import { fake, capture, runStart, modLines } from './mod-fake.mjs';
import { ENV_ALLOWLIST, FORBIDDEN_ENV, HARD_RULE_EXCEPTIONS, forbiddenOk } from './hard-rule-matrix.mjs';

const NAME = 'SLASH_COMMAND_TOOL_CHAR_BUDGET';
const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const INTERACTIVE = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const SHIPPED = shippedPolicies();
const cfgFile = (extra, profile = 'standard') => ({ '/data/config.json': JSON.stringify({ version: 2, profile, ...extra }) });

async function start({ env = {}, settings = {}, profile = 'standard', config = { prefix: { skillChars: 12000 } }, model = 'claude-opus-5-5' } = {}) {
  const st = mod.resetForTest(() => 1_000_000);
  const f = fake({ env: { ...ENV, ...env }, model, settings, files: cfgFile(config, profile) });
  const { hooks } = capture();
  await runStart(hooks, f.$, INTERACTIVE);
  const lines = modLines(st, f.written);
  return { f, lines, applied: lines.find((x) => x.component === 'lifecycle' && x.action === 'applied'), sets: f.sets.filter(([n]) => n === NAME) };
}

// ---------------------------------------------------------------- the knob

test('the knob validates (8000..200000 or null), is null in the defaults and in every cell of STANDARD, STRONG and safe, and safe holds it', () => {
  const k = policy.KNOBS['prefix.skillChars'];
  assert.deepEqual([k.min, k.max, k.nullOff], [8000, 200000, true]);
  for (const v of [8000, 12000, 200000, null]) assert.equal(policy.checkKnobValue('prefix.skillChars', v), null, String(v));
  for (const v of [7999, 200001, 0, -1, 12000.5, '12000', true, NaN]) assert.ok(policy.checkKnobValue('prefix.skillChars', v), String(v));
  assert.equal(DEFAULTS.prefix.skillChars, null);
  assert.ok(policy.SAFE_CONSTRAINTS.some((c) => c.knob === 'prefix.skillChars' && c.value === null));
  for (const profile of ['standard', 'strong', 'safe']) {
    const cfg = { ...DEFAULTS, profile };
    for (const kind of ['main-headless', 'main-interactive', 'subagent-oneshot', 'teammate']) {
      for (const model of ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-fable-5-2']) {
        const res = policy.resolveCell({ cell: policy.makeCell({ model, kind }, cfg), cfg, defaults: DEFAULTS, shipped: SHIPPED });
        if (res.active) assert.equal(res.knobs['prefix.skillChars'].value, null, `${profile} ${kind} ${model}`);
      }
    }
  }
  // the user's own value resolves under standard and strong, and safe holds it null
  const own = (profile) => {
    const cfg = { ...DEFAULTS, profile, prefix: { ...DEFAULTS.prefix, skillChars: 12000 } };
    return policy.resolveCell({ cell: policy.makeCell({ model: 'claude-opus-5-5', kind: 'main-interactive' }, cfg), cfg, defaults: DEFAULTS, shipped: SHIPPED, explicit: { 'prefix.skillChars': 'config.json' } }).knobs['prefix.skillChars'].value;
  };
  assert.equal(own('standard'), 12000);
  assert.equal(own('strong'), 12000);
  assert.equal(own('safe'), null);
});

// ---------------------------------------------------------------- the switch and the exception list

test('the switch: an integer 8000..200000 as a string and nothing else; the related setting skillListingBudgetFraction; named by name only', () => {
  const sw = lc.SWITCHES.find((x) => x.name === NAME);
  assert.ok(sw);
  assert.equal(sw.knob, 'prefix.skillChars');
  assert.deepEqual(sw.settings, ['skillListingBudgetFraction']);
  assert.deepEqual([sw.fixed, sw.exception, sw.nameOnly], [true, true, true]);
  assert.equal(sw.env(12000), '12000');
  for (const v of [null, undefined, 7999, 200001, 12000.5, '12000', true]) assert.equal(sw.env(v), null, String(v));
  for (const s of ['8000', '12000', '99999', '100000', '200000']) assert.equal(lc.allowedSwitchValue(NAME, s), true, s);
  for (const s of ['7999', '200001', '08000', '012000', '1e4', '12000.5', '+12000', ' 12000', '12000 ', '', 'max', '-12000', undefined, 12000]) assert.equal(lc.allowedSwitchValue(NAME, s), false, String(s));
  assert.deepEqual(lc.desiredSwitches({ 'prefix.skillChars': { value: 12000, source: 'config.json' } }).map((d) => [d.name, d.value]), [[NAME, '12000']]);
  assert.deepEqual(lc.desiredSwitches({ 'prefix.skillChars': { value: null } }), []);
});

test('the named exceptions are two, each with its value rule and its reason, in the code and (independently) in the hard-rule matrix; forbiddenOk checks both', () => {
  assert.equal(lc.HARD_RULE_EXCEPTIONS.length, 2);
  assert.ok(Object.isFrozen(lc.HARD_RULE_EXCEPTIONS));
  assert.deepEqual(lc.HARD_RULE_EXCEPTIONS.map((x) => x.name), ['CLAUDE_CODE_MODEL_CAPABILITIES', NAME]);
  assert.deepEqual(HARD_RULE_EXCEPTIONS.map((x) => x.name), lc.HARD_RULE_EXCEPTIONS.map((x) => x.name));
  for (const x of lc.HARD_RULE_EXCEPTIONS) {
    assert.match(x.valueRule, /\S/);
    assert.match(x.reason, /\S/);
    assert.ok(FORBIDDEN_ENV.test(x.name), `${x.name} is a forbidden-pattern name`);
  }
  // the code's check and the matrix's own agree on a table of values
  for (const [name, v, ok] of [['CLAUDE_CODE_MODEL_CAPABILITIES', '-mid_conv_system', true], ['CLAUDE_CODE_MODEL_CAPABILITIES', '12000', false], [NAME, '8000', true], [NAME, '200000', true], [NAME, '7999', false], [NAME, '200001', false], [NAME, '-mid_conv_system', false], [NAME, 'x', false]]) {
    assert.equal(forbiddenOk(name, v), ok, `matrix ${name}=${v}`);
    assert.equal(lc.HARD_RULE_EXCEPTIONS.find((x) => x.name === name).allows(v), ok, `code ${name}=${v}`);
    assert.equal(lc.allowedSwitchValue(name, v), ok, `switch ${name}=${v}`);
  }
  assert.equal(forbiddenOk('CLAUDE_CODE_SUBAGENT_MODEL', '12000'), false);
  assert.equal(forbiddenOk('MAX_THINKING_TOKENS', '12000'), false);
  assert.equal(forbiddenOk('SLASH_COMMAND_TOOL_CHAR_BUDGET_X', '12000'), false);
  assert.deepEqual(ENV_ALLOWLIST.filter((n) => FORBIDDEN_ENV.test(n)), HARD_RULE_EXCEPTIONS.map((x) => x.name));
});

test('static: the variable is read by exactly one literal line and set by exactly one literal line, both in the mod, and no other file touches it', () => {
  const reads = [];
  const sets = [];
  const others = [];
  for (const dir of ['hooks', 'lib', 'scripts']) {
    for (const f of fs.readdirSync(path.join(ROOT, dir)).filter((x) => x.endsWith('.mjs'))) {
      const code = fs.readFileSync(path.join(ROOT, dir, f), 'utf8').replace(/^\s*\/\/.*$/gm, '');
      for (const line of code.split('\n')) {
        if (/\benv\s*\.\s*get\s*\(\s*'SLASH_COMMAND_TOOL_CHAR_BUDGET'\s*\)/.test(line)) reads.push(`${dir}/${f}`);
        if (/\benv\s*\.\s*set\s*\(\s*'SLASH_COMMAND_TOOL_CHAR_BUDGET'\s*,\s*value\s*\)/.test(line)) sets.push(`${dir}/${f}`);
        if (/\benv\s*\.\s*(get|set)\s*\(\s*[^'\s)]/.test(line) && line.includes(NAME)) others.push(`${dir}/${f}: ${line.trim()}`);
      }
    }
  }
  assert.deepEqual(reads, ['hooks/mod.mjs']);
  assert.deepEqual(sets, ['hooks/mod.mjs']);
  assert.deepEqual(others, []);
});

test('static: the set line re-checks the range itself: the lines before it in the mod refuse anything but an integer 8000 to 200000', () => {
  const lines = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8').split('\n');
  const i = lines.findIndex((l) => /\benv\s*\.\s*set\s*\(\s*'SLASH_COMMAND_TOOL_CHAR_BUDGET'\s*,\s*value\s*\)/.test(l));
  assert.ok(i > 1);
  assert.match(lines[i - 2], /case 'SLASH_COMMAND_TOOL_CHAR_BUDGET':/);
  const check = lines[i - 1];
  assert.match(check, /if \(!\/\^\[1-9\]\\d\{3,5\}\$\/\.test\(value\) \|\| Number\(value\) < 8000 \|\| Number\(value\) > 200000\) return \{ refused:/);
  // the same bounds as the exception's own check
  assert.equal(HARD_RULE_EXCEPTIONS.at(-1).allows('7999'), false);
  assert.equal(HARD_RULE_EXCEPTIONS.at(-1).allows('200001'), false);
  assert.equal(HARD_RULE_EXCEPTIONS.at(-1).allows('8000'), true);
});

// ---------------------------------------------------------------- the mod

test('knob set (12000): the variable is set once with that value, under STANDARD and STRONG, for any model (I4); the event names it', async () => {
  for (const profile of ['standard', 'strong']) {
    for (const model of ['claude-opus-5-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-newmodel-9']) {
      const r = await start({ profile, model });
      assert.deepEqual(r.sets, [[NAME, '12000']], `${profile} ${model}`);
      assert.equal(r.applied.switches[NAME], '12000');
      assert.ok(r.applied.set.includes(NAME));
    }
  }
});

test('knob null (the default): nothing set, nothing logged about it', async () => {
  const r = await start({ config: {} });
  assert.deepEqual(r.sets, []);
  assert.equal(JSON.stringify(r.lines).includes(NAME), false);
});

test('your values win: the variable (any value, empty too) or skillListingBudgetFraction in your settings stops the plugin; respected by name, never by value', async () => {
  for (const c of [{ env: { [NAME]: '30000' } }, { env: { [NAME]: '' } }, { env: { [NAME]: 'sk-secret-text' } }, { settings: { skillListingBudgetFraction: 0.05 } }]) {
    const r = await start(c);
    assert.deepEqual(r.sets, [], JSON.stringify(c));
    const respected = r.lines.filter((x) => x.component === 'lifecycle' && x.action === 'respected-user-value' && x.name === NAME);
    assert.equal(respected.length, 1, JSON.stringify(c));
    assert.equal(respected[0].value, null, 'by name only (the value field is null)');
    assert.doesNotMatch(JSON.stringify(r.lines), /30000|sk-secret|0\.05/);
  }
});

test('safe holds the knob null: nothing is set even when the config asks (and the doctor row stays quiet)', async () => {
  const r = await start({ profile: 'safe' });
  assert.deepEqual(r.sets, []);
});

test('a value outside 8000..200000 in the config is refused by the config check and sets nothing', async () => {
  for (const v of [7999, 200001, 12000.5, '12000']) {
    const r = await start({ config: { prefix: { skillChars: v } } });
    assert.deepEqual(r.sets, [], String(v));
  }
});

test('setSwitch re-checks the value before the engine: a bad value never reaches $.env.set', async () => {
  const f = fake({ env: {} });
  for (const v of ['7999', '200001', 'max', '', undefined, '12000.5']) assert.ok((await mod.setSwitch(f.$, NAME, v)).refused, String(v));
  assert.deepEqual(f.sets, []);
  assert.deepEqual(await mod.setSwitch(f.$, NAME, '8000'), {});
  assert.deepEqual(f.sets, [[NAME, '8000']]);
});

// ---------------------------------------------------------------- the doctor row

test('doctor: the `listing caps` row names the knob where the plugin set it, says it is yours where you set it, and is absent when nothing applies', () => {
  const hb = { pid: '1', switches: { [NAME]: { action: 'set', value: '12000', rule: 'config.json', result: 'set' } } };
  const rowOf = (o) => doctor.environmentNotes(o).find((x) => x.check === 'listing caps');
  const mine = rowOf({ env: { [NAME]: '12000' }, hb });
  assert.equal(mine.level, 'note');
  assert.match(mine.detail, /^SLASH_COMMAND_TOOL_CHAR_BUDGET set by usage-saver \(the opt-in knob prefix\.skillChars, 12000 characters\): the model is told less about skills \(skills past the cap are listed by name only or left out, as Claude Code does it\)/);
  const yours = rowOf({ env: { [NAME]: '30000' } });
  assert.match(yours.detail, /is yours \(env\)/);
  assert.doesNotMatch(yours.detail, /30000/);
  const frac = rowOf({ settings: [{ label: 'user', env: {}, skillListingBudgetFraction: 0.05 }] });
  assert.match(frac.detail, /skillListingBudgetFraction is set in your settings \(user\)/);
  assert.equal(rowOf({}), undefined);
});

// ---------------------------------------------------------------- --vs-off

const M = 60000;
const T = Date.UTC(2026, 10, 26, 12, 0, 0);
const MODEL = 'claude-opus-5-5';
const reqs = (session, n = 30) => Array.from({ length: n }, (_, i) => ({ session, agent: 'main', ts: T + i * M, model: MODEL, in: 10, cr: 30000 + i * 3000, cw: 1000, cw5: 0, cw1: 1000, out: 100, uses: [] }));
const listing = (session, tokens) => ({ ts: new Date(T).toISOString(), session, agent: null, component: 'prefix', action: 'listing', attachments: { skill_listing: tokens } });
const capped = (session) => ({ ts: new Date(T).toISOString(), session, agent: null, component: 'lifecycle', action: 'applied', switches: { [NAME]: '12000' }, set: [NAME] });
const plain = (session) => ({ ts: new Date(T).toISOString(), session, agent: null, component: 'lifecycle', action: 'applied', switches: { CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'off' }, set: ['CLAUDE_CODE_TOTAL_TOKENS_REMINDER'] });
const verdict = (events, sessions) => {
  const prices = DEFAULTS.stats.pricesPerMTok;
  const requests = sessions.flatMap((s) => reqs(s));
  const input = cf.inputsFrom({ requests, events, prices, hiddenUsd: 0 });
  const v = cf.counterfactual(input, { actualUsd: cf.scenario(input, cf.CENTRAL).usd });
  return { input, v, text: cf.formatCounterfactual(v).join('\n') };
};

test('--vs-off `listing caps`: the listing of the capped sessions against the median of your own sessions without the cap (the probe\'s -1,124 / -2,519 / -3,776 tokens at 16k / 12k / 8k)', () => {
  const events = [plain('U1'), listing('U1', 6000), plain('U2'), listing('U2', 6000), capped('C16'), listing('C16', 6000 - 1124), capped('C12'), listing('C12', 6000 - 2519), capped('C8'), listing('C8', 6000 - 3776)];
  const { input, v, text } = verdict(events, ['U1', 'U2', 'C16', 'C12', 'C8']);
  const by = Object.fromEntries(input.loops.map((L) => [L.session, L.listingTokens]));
  assert.deepEqual(by, { U1: 0, U2: 0, C16: 1124, C12: 2519, C8: 3776 });
  assert.equal(v.listingCapped, 3);
  assert.equal(v.listingMeasured, 3);
  assert.ok(v.levers.listing.central > 0, 'the cap saved something in the replay');
  assert.match(text, /^ {4}listing caps +\+?\$[\d.]+ .*estimate: 3 session\(s\) with the cap/m);
  // a bigger gap saves more
  const big = verdict([plain('U1'), listing('U1', 6000), capped('C8'), listing('C8', 2224)], ['U1', 'C8']);
  const small = verdict([plain('U1'), listing('U1', 6000), capped('C16'), listing('C16', 4876)], ['U1', 'C16']);
  assert.ok(big.v.levers.listing.central > small.v.levers.listing.central);
});

test('--vs-off `listing caps`: no session of yours without the cap: "not measured here" and 0; the cap in no session: 0', () => {
  const none = verdict([capped('C12'), listing('C12', 3481)], ['C12']);
  assert.equal(none.v.levers.listing.central, 0);
  assert.equal(none.v.listingMeasured, 0);
  assert.match(none.text, /listing caps +\$?0\.00? .*1 session\(s\) with the cap, not measured here/m);
  const unset = verdict([plain('U1'), listing('U1', 6000)], ['U1']);
  assert.equal(unset.v.levers.listing.central, 0);
  assert.match(unset.text, /listing caps .*not set in any session: 0/m);
  // a capped session whose listing is not smaller than yours (nothing was cut) adds nothing
  const same = verdict([plain('U1'), listing('U1', 3000), capped('C12'), listing('C12', 3000)], ['U1', 'C12']);
  assert.equal(same.v.levers.listing.central, 0);
});

test('--vs-off `listing caps`: a value above Claude Code\'s default makes the listing LONGER: that keeps its sign (a cost), the row says so', () => {
  const longer = verdict([plain('U1'), listing('U1', 6000), capped('C200'), listing('C200', 9000)], ['U1', 'C200']);
  const by = Object.fromEntries(longer.input.loops.map((L) => [L.session, L.listingTokens]));
  assert.deepEqual(by, { U1: 0, C200: -3000 });
  assert.equal(longer.v.listingMeasured, 1);
  assert.ok(longer.v.levers.listing.central < 0, 'a longer listing is a cost, not 0');
  assert.match(longer.text, /listing caps +-\$[\d.]+ /m);
  assert.match(longer.text, /a value above Claude Code's default makes the listing longer/);
});

test('--vs-off `listing caps`: the baseline leaves out sessions where the variable was the user\'s own (the plugin respected it)', () => {
  const respected = (session) => ({ ts: new Date(T).toISOString(), session, agent: null, component: 'lifecycle', action: 'respected-user-value', name: NAME, knob: 'prefix.skillChars', source: 'env', value: '9000' });
  // U1 is a plain session with a 6000 listing; U2 carries the user's own small listing budget: it is not a listing without a budget
  const withOwn = verdict([plain('U1'), listing('U1', 6000), respected('U2'), listing('U2', 2000), capped('C12'), listing('C12', 3481)], ['U1', 'U2', 'C12']);
  assert.equal(Object.fromEntries(withOwn.input.loops.map((L) => [L.session, L.listingTokens])).C12, 2519, 'the median is U1\'s 6000 alone');
  const without = verdict([plain('U1'), listing('U1', 6000), capped('C12'), listing('C12', 3481)], ['U1', 'C12']);
  assert.equal(Object.fromEntries(without.input.loops.map((L) => [L.session, L.listingTokens])).C12, 2519);
});

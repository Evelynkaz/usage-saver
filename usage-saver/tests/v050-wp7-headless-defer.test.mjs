// WP7 W3 (A3 headless deferral): a `claude -p` main session defers the same three tools an interactive one does
// (Workflow, ScheduleWakeup, ListAgents; the plugin's DEFER_TOOLS that exist in -p). Measured live for this change
// (live test): -4,384 prompt tokens on every request, cost 0.947 (0.916-0.980) of the plugin without it on Haiku,
// ToolSearch never called, all checks passed. The rule `headless-main` is gone; a user's own value still wins; `safe` keeps off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as core from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import * as diet from '../lib/diet.mjs';
import * as acc from '../lib/accounting.mjs';
import * as profile from '../scripts/profile.mjs';
import * as mod from '../hooks/mod.mjs';
import { ROOT, DEFAULTS } from './helpers.mjs';
import { shippedPolicies, knownCells } from './policy-grid.mjs';
import { fake, capture, runStart, runStep, modLines } from './mod-fake.mjs';

const SHIPPED = shippedPolicies();
const MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-mythos-5-2', 'claude-opus-4-8'];
const KINDS = ['main-interactive', 'main-headless', 'subagent-oneshot', 'subagent-resumed', 'subagent-background', 'teammate'];

function resolve(facts, { profile: prof = 'standard', fileText = null, overlay = null, env = {} } = {}) {
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText, env: { USAGE_SAVER_PROFILE: prof, ...env } });
  const cell = policy.makeCell(facts, r.config);
  return policy.resolveCell({ cell, cfg: r.config, defaults: r.defaults, explicit: r.explicit, shipped: SHIPPED, overlay });
}
const diet_ = (res) => res.knobs['prefix.toolDiet'];

test('the rule headless-main is gone from STANDARD; the diet of main-headless is defer from standard:base on every shipped model', () => {
  assert.ok(!SHIPPED.standard.rules.some((r) => r.id === 'headless-main'));
  assert.ok(!SHIPPED.strong.rules.some((r) => r.id === 'headless-main'));
  for (const model of MODELS) {
    for (const prof of ['standard', 'strong']) {
      const k = diet_(resolve({ model, kind: 'main-headless' }, { profile: prof }));
      assert.equal(k.value, 'defer', `${model} ${prof}`);
      assert.equal(k.source, 'standard:base', `${model} ${prof}`);
    }
  }
});

test('safe keeps the diet off for a headless main; so do `off` and a user config key (the user value wins and says so)', () => {
  for (const model of MODELS) assert.equal(diet_(resolve({ model, kind: 'main-headless' }, { profile: 'safe' })).value, 'off', model);
  const own = diet_(resolve({ model: 'claude-haiku-5-5', kind: 'main-headless' }, { fileText: JSON.stringify({ version: 2, prefix: { toolDiet: 'off' } }) }));
  assert.equal(own.value, 'off');
  assert.equal(own.source, 'config.json');
  const rule = policy.validatePolicy({ version: 1, rules: [{ id: 'mine', when: { kind: ['main-headless'] }, set: { 'prefix.toolDiet': 'off' } }] }, 'policy.json');
  const viaRule = diet_(resolve({ model: 'claude-sonnet-5-5', kind: 'main-headless' }, { overlay: rule }));
  assert.deepEqual([viaRule.value, viaRule.source], ['off', 'policy.json:mine']);
  assert.equal(diet_(resolve({ model: 'claude-sonnet-5-5', kind: 'main-interactive' }, { overlay: rule })).value, 'defer', 'only the headless kind');
});

test('a user overlay that names the old rule id headless-main still validates and wins', () => {
  const ov = policy.validatePolicy({ version: 1, rules: [{ id: 'headless-main', when: { kind: ['main-headless'] }, set: { 'prefix.toolDiet': 'off' } }] }, 'policy.json');
  const r = diet_(resolve({ model: 'claude-haiku-5-5', kind: 'main-headless' }, { overlay: ov }));
  assert.deepEqual([r.value, r.source], ['off', 'policy.json:headless-main']);
});

test('profile cell --kind main-headless shows defer', () => {
  const r = resolve({ model: 'claude-haiku-5-5', kind: 'main-headless' });
  assert.match(policy.formatCell(r, { steps: {} }), /prefix\.toolDiet[^\n]*defer/);
});

test('the base rule basis records the headless result', () => {
  const base = SHIPPED.standard.rules.find((r) => r.id === 'base');
  assert.match(base.basis, /-p defers the same tools/);
});

test('known-cells fixture: every main-headless cell of STANDARD and STRONG defers, and the fixture equals the grid', () => {
  const cells = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'v050-known-cells.json'), 'utf8'));
  assert.deepEqual(cells, JSON.parse(JSON.stringify(knownCells())));
  let headless = 0;
  for (const list of Object.values(cells)) {
    for (const c of list) {
      if (!/ main-headless /.test(c.key)) continue;
      headless++;
      assert.equal(c.knobs['prefix.toolDiet'], 'defer', c.key);
    }
  }
  assert.ok(headless > 0, 'the fixture has headless main cells');
});

// ---------------------------------------------------------------- through the mod: a -p fake session

const ENGINE = Object.freeze({ plugin: 'engine', tier: 'core' });
const deepFreeze = (o) => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
};
const TOOLS = {
  Agent: [3047, false], Artifact: [21848, false], AskUserQuestion: [2083, false], Bash: [2038, false], Edit: [360, false], ListAgents: [1433, false],
  Read: [790, false], ReportFindings: [574, false], ScheduleWakeup: [3148, false], SendFeedback: [3467, false], Skill: [1417, false],
  ToolSearch: [952, false], Workflow: [3496, false], Write: [240, false],
};

function setup({ profileName = 'standard', interactive = false } = {}) {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const files = {};
  if (profileName !== null) files['/data/config.json'] = profile.applyChange(null, profileName);
  const fk = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data' }, files, model: 'claude-haiku-5-5' });
  return { st, hooks, interactive, ...fk };
}

async function place(s) {
  const placed = {};
  for (const tool of Object.keys(TOOLS)) {
    const e = deepFreeze({ tool, description: 'D'.repeat(TOOLS[tool][0]), provider: ENGINE });
    const result = { description: e.description };
    const returned = await s.hooks['tool.describe'](s.$, e, async () => result);
    placed[tool] = returned === result ? 'same' : returned.isDeferred === true ? 'deferred' : 'changed';
  }
  return placed;
}

test('a -p session defers exactly DEFER_TOOLS (Workflow, ScheduleWakeup, ListAgents are the ones -p has) and nothing else (ReportFindings never); placement equals the interactive one', async () => {
  const p = setup({ interactive: false });
  await runStart(p.hooks, p.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: false }));
  const placedP = await place(p);
  const deferredP = Object.keys(placedP).filter((t) => placedP[t] !== 'same').sort();
  assert.deepEqual(deferredP, Object.keys(TOOLS).filter((t) => diet.DEFER_TOOLS.includes(t)).sort());
  assert.ok(['Workflow', 'ScheduleWakeup', 'ListAgents'].every((t) => placedP[t] === 'deferred'));
  assert.equal(placedP.ReportFindings, 'same');
  assert.equal(placedP.ToolSearch, 'same');
  assert.equal(placedP.AskUserQuestion, 'same');
  const i = setup({ interactive: true });
  await runStart(i.hooks, i.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: true }));
  assert.deepEqual(await place(i), placedP, 'the same placement in both kinds of session');
});

test('a -p session under safe and with a user diet off keeps every tool in front', async () => {
  const s = setup({ profileName: 'safe', interactive: false });
  await runStart(s.hooks, s.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: false }));
  assert.ok(Object.values(await place(s)).every((v) => v === 'same'));
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const fk = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data' }, files: { '/data/config.json': JSON.stringify({ version: 2, prefix: { toolDiet: 'off' } }) }, model: 'claude-haiku-5-5' });
  await runStart(hooks, fk.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: false }));
  assert.ok(Object.values(await place({ hooks, $: fk.$ })).every((v) => v === 'same'));
  assert.ok(st);
});

test('a prefix/diet event with estSavedTokens > 0 for a headless main, placement defer', async () => {
  const s = setup({ interactive: false });
  await runStart(s.hooks, s.$, deepFreeze({ cwd: '/w', surface: null, isInteractive: false }));
  await place(s);
  for (const tool of Object.keys(TOOLS)) await s.hooks['tool.offer'](s.$, deepFreeze({ tool, provider: ENGINE }), async () => ({ isOffered: true }));
  const usage = { input_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 12000, output_tokens: 5 };
  await runStep(s.hooks, s.$, deepFreeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage });
  const ev = modLines(s.st, s.written).filter((x) => x.component === 'prefix' && x.action === 'diet' && x.loop === 'main');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].placement, 'defer');
  assert.ok(ev[0].estSavedTokens > 0);
  assert.deepEqual([...ev[0].pool.deferred].sort(), ['Artifact', 'ListAgents', 'ScheduleWakeup', 'SendFeedback', 'Workflow']);
  assert.ok(!ev[0].pool.deferred.includes('ReportFindings'));
  assert.equal(ev[0].sharedPrefixBase, diet.SHARED_PREFIX_TOKENS['main-headless']);
});

test('dietRow of a -p main (live test numbers): first request reads 7,654 against sharedPrefixBase 12,067, saved 4,384: net positive from request 2', () => {
  const prices = DEFAULTS.stats.pricesPerMTok;
  const req = (i, over = {}) => ({ session: 's', agent: 'main', ts: 1000 + i, model: 'claude-haiku-5-5', in: 2, cr: 7654, cw: 100, cw1: 100, cw5: 0, out: 50, uses: [], ...over });
  const ev = { component: 'prefix', action: 'diet', session: 's', agent: null, ts: 1000, loop: 'main', estSavedTokens: 4384, sharedPrefixBase: 12067, pool: { deferred: ['Workflow', 'ScheduleWakeup', 'ListAgents'] } };
  const mk = (n) => Array.from({ length: n }, (_, i) => req(i, i ? {} : { cr: 7654 }));
  const one = acc.dietRow(ev, mk(1), prices);
  const two = acc.dietRow(ev, mk(2), prices);
  assert.equal(one.usdSaved, 0, 'one request saves nothing');
  assert.ok(two.usdSaved - two.usdCounter > 0, `net after 2 requests ${two.usdSaved - two.usdCounter}`);
  const six = acc.dietRow(ev, mk(6), prices);
  assert.ok(six.usdSaved - six.usdCounter > two.usdSaved - two.usdCounter);
});

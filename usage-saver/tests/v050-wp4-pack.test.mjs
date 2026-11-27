// 0.5.0 WP4 (SPEC-0.5.0 section 4, R4.1, R4.3, R4.4; plan D1-D5): the hunter pack is one switch,
// rules.packs.hunter.enabled, default false. Its config-level values are one defaults block merged in
// core.resolveConfig UNDER the user's own layers. FF = fails first on the tree as WP3 left it.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as core from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import * as h from '../lib/handlers.mjs';
import * as io from '../lib/node-io.mjs';
import * as mod from '../hooks/mod.mjs';
import { ROOT, DEFAULTS, HUNTER_ON, HUNTER_DEFAULTS, tmpDir, rm, write, clone, hookInput } from './helpers.mjs';
import { fake, capture, runStart } from './mod-fake.mjs';

const V046 = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'v046', 'defaults.json'), 'utf8'));
const ON_TEXT = JSON.stringify(HUNTER_ON);
const resolve = (fileText, extra = {}) => core.resolveConfig({ defaults: DEFAULTS, fileText, env: {}, ...extra });
const ENV_ON = { version: 2, rules: { packs: { hunter: { enabled: true } } } };

let base;
beforeEach(() => (base = tmpDir()));
afterEach(() => rm(base));

test('FF T1 defaults: the switch is off, the pack\'s values sit in one block, the generic values stand beside it', () => {
  const pack = DEFAULTS.rules.packs.hunter;
  assert.deepEqual(Object.keys(pack).sort(), ['agentRegex', 'defaults', 'enabled', 'modelRegex', 'nameRegex']);
  assert.deepEqual([pack.enabled, pack.agentRegex, pack.nameRegex, pack.modelRegex], [false, '', '', '']);
  assert.deepEqual(pack.defaults, {
    'rules.packs.hunter.agentRegex': '^hunter-finder$',
    'rules.packs.hunter.modelRegex': 'mythos',
    'shape.bash.markers': ['POC:', 'CONTROL:'],
    'shape.neverTrim.dirs': ['src', 'src-latest'],
    'spawnGuard.agentNameRegex': 'hunter-[a-z].*',
  });
  assert.deepEqual(Object.keys(pack.defaults).sort(), [...core.HUNTER_PACK_PATHS].sort(), 'the block\'s paths are the frozen allow-list');
  assert.equal(Object.isFrozen(core.HUNTER_PACK_PATHS), true);
  for (const p of ['rules.packs.hunter.agentRegex', 'rules.packs.hunter.modelRegex', 'spawnGuard.agentNameRegex']) assert.equal(policy.checkSafeRegex(pack.defaults[p], 200, { allowEmptyMatch: true }), null, p);
  assert.equal(policy.checkKnobValue('shape.bash.markers', pack.defaults['shape.bash.markers']), null);
  assert.ok(Array.isArray(pack.defaults['shape.neverTrim.dirs']) && pack.defaults['shape.neverTrim.dirs'].every((x) => typeof x === 'string' && x !== ''));
  assert.deepEqual(DEFAULTS.shape.bash.markers, ['SAFETY-STOP:']);
  assert.deepEqual(DEFAULTS.shape.neverTrim.dirs, ['src']);
  assert.equal(DEFAULTS.spawnGuard.agentNameRegex, '');
  assert.equal(DEFAULTS.spawnGuard.enabled, true);
  assert.deepEqual(DEFAULTS.resume.refuseExemptPrefixes, V046.resume.refuseExemptPrefixes, 'R4.4: the four prefixes stay');
  // no hunter-specific word in defaults.json outside the pack block and the model tables
  const rest = clone(DEFAULTS);
  delete rest.rules.packs.hunter;
  delete rest.models;
  delete rest.stats;
  const text = JSON.stringify(rest);
  for (const w of ['hunter', 'mythos', 'src-latest', 'POC:']) assert.equal(text.includes(w), false, w);
});

test('FF T2 pack on (config.json or USAGE_SAVER_CONFIG): the effective defaults and config equal 0.4.6\'s; sources hold pack:hunter; explicit holds only the switch', () => {
  for (const via of ['file', 'env']) {
    const r = via === 'file' ? resolve(ON_TEXT) : resolve(undefined, { envConfigText: ON_TEXT });
    assert.deepEqual(r.errors, [], via);
    const want = V046.rules.packs.hunter;
    assert.equal(r.config.rules.packs.hunter.enabled, true);
    assert.deepEqual([r.config.rules.packs.hunter.agentRegex, r.config.rules.packs.hunter.nameRegex, r.config.rules.packs.hunter.modelRegex], [want.agentRegex, want.nameRegex, want.modelRegex], via);
    assert.deepEqual(r.config.shape.neverTrim.dirs, V046.shape.neverTrim.dirs, via);
    assert.equal(r.config.spawnGuard.agentNameRegex, V046.spawnGuard.agentNameRegex, via);
    assert.deepEqual(r.config.shape.bash.markers, V046.shape.bash.markers, via);
    assert.deepEqual(r.defaults.shape.bash.markers, V046.shape.bash.markers, `${via}: the knob base is the effective one`);
    assert.deepEqual(r.defaults.shape.neverTrim.dirs, V046.shape.neverTrim.dirs);
    assert.ok(r.sources.includes('pack:hunter'), via);
    assert.equal(r.sources.indexOf('pack:hunter'), r.sources.indexOf('defaults') + 1, via);
    assert.deepEqual(Object.keys(r.explicit).filter((k) => k !== 'version'), ['rules.packs.hunter.enabled'], `${via}: explicit holds the user's keys only, no pack value`);
  }
  const off = resolve(undefined);
  assert.equal(off.sources.includes('pack:hunter'), false);
  assert.deepEqual(off.defaults.shape.bash.markers, ['SAFETY-STOP:']);
  assert.deepEqual(off.config.shape.neverTrim.dirs, ['src']);
  for (const [file, id] of [['policy.standard.json', 'hunter-pack'], ['policy.strong.json', 'r025-strong-pack']]) {
    const rule = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', file), 'utf8')).rules.find((x) => x.id === id);
    assert.deepEqual(rule.when.packEnabled, ['hunter'], id);
    assert.deepEqual(rule.when.pack, ['hunter'], id);
    assert.match(rule.basis, /^Hunter pack \(rules\.packs\.hunter\.enabled, off by default\): /, id);
  }
});

test('FF T3 the user wins: their own values beat the pack\'s, with the pack on', () => {
  const mine = { version: 2, rules: { packs: { hunter: { enabled: true, modelRegex: '' } } }, shape: { neverTrim: { dirs: ['x'] }, bash: { markers: ['DONE R'] } }, spawnGuard: { agentNameRegex: 'my-[a-z].*' } };
  const r = resolve(JSON.stringify(mine));
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.config.shape.neverTrim.dirs, ['x']);
  assert.deepEqual(r.config.shape.bash.markers, ['DONE R']);
  assert.equal(r.config.spawnGuard.agentNameRegex, 'my-[a-z].*');
  assert.equal(r.config.rules.packs.hunter.modelRegex, '', 'an explicit empty pattern is the user\'s');
  assert.equal(r.config.rules.packs.hunter.agentRegex, '^hunter-finder$', 'what the user did not set stays the pack\'s');
  // the environment layer is above config.json
  const e = resolve(ON_TEXT, { envConfigText: JSON.stringify({ shape: { neverTrim: { dirs: ['e'] } } }) });
  assert.deepEqual(e.config.shape.neverTrim.dirs, ['e']);
  // an explicit false stays off, whatever the other layer says first
  const off = resolve(ON_TEXT, { envConfigText: JSON.stringify({ rules: { packs: { hunter: { enabled: false } } } }) });
  assert.equal(off.config.rules.packs.hunter.enabled, false);
  assert.deepEqual(off.config.shape.neverTrim.dirs, ['src']);
  assert.equal(off.config.spawnGuard.agentNameRegex, '');
});

test('FF T4 a non-boolean switch is one error and the pack stays off; a user-written pack defaults block is refused with an error naming the key', () => {
  const bad = resolve(JSON.stringify({ version: 2, rules: { packs: { hunter: { enabled: 'yes' } } } }));
  assert.equal(bad.errors.filter((x) => /rules\.packs\.hunter\.enabled/.test(x)).length, 1);
  assert.equal(bad.config.rules.packs.hunter.enabled, false);
  assert.deepEqual(bad.config.shape.neverTrim.dirs, ['src']);
  const blk = resolve(JSON.stringify({ version: 2, rules: { packs: { hunter: { enabled: true, defaults: { x: 1 } } } } }));
  const errs = blk.errors.filter((x) => /rules\.packs\.hunter\.defaults/.test(x));
  assert.equal(errs.length, 1);
  assert.match(errs[0], /the pack's own values; set the key itself \(for example shape\.neverTrim\.dirs\); ignored/);
  assert.deepEqual(blk.config.rules.packs.hunter.defaults, DEFAULTS.rules.packs.hunter.defaults, 'nothing merged');
  assert.equal(blk.config.rules.packs.hunter.enabled, true);
  // through node-io: no thrown error, readErrors stays empty
  const data = path.join(base, 'data');
  write(path.join(data, 'config.json'), JSON.stringify({ version: 2, rules: { packs: { hunter: { enabled: 'yes' } } } }));
  const loaded = io.loadConfig({ dataDir: data, env: {} });
  assert.deepEqual(loaded.readErrors, []);
});

test('FF T5 pack off: an empty guard pattern is no config error, the PreToolUse guard passes without reading a definition, a user pattern alone turns it on', () => {
  const r = resolve(undefined);
  assert.deepEqual(r.errors, []);
  assert.equal(r.config.spawnGuard.agentNameRegex, '');
  const ws = path.join(base, 'ws');
  const cfgDir = path.join(base, 'cfg');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(path.join(cfgDir, 'agents'), { recursive: true });
  write(path.join(cfgDir, 'agents', 'hunter-verifier.md'), 'x');
  write(path.join(cfgDir, 'agents', 'mine-a.md'), 'x');
  const ctx = (cfg) => {
    const data = path.join(base, 'data');
    if (cfg) write(path.join(data, 'config.json'), JSON.stringify(cfg));
    return h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir, home: base });
  };
  const call = (c, prompt) => h.runHook('pre-agent', hookInput({ cwd: ws, tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt } }), c);
  assert.deepEqual(call(ctx(null), 'You are hunter-verifier.'), {}, 'off: the hunter pattern is not there');
  const own = call(ctx({ version: 2, spawnGuard: { agentNameRegex: 'mine-[a-z].*' } }), 'You are mine-a.');
  assert.equal(own.hookSpecificOutput.permissionDecision, 'deny', 'a user pattern alone turns the guard on');
  const on = call(ctx(HUNTER_ON), 'You are hunter-verifier.');
  assert.equal(on.hookSpecificOutput.permissionDecision, 'deny', 'on: the 0.4.6 guard');
});

test('FF T6 pack off: makeCell has no pack and no hunter evidence; on: the pack and the evidence; gridCells has no hunter cell off and the 12 (last) on', () => {
  const off = resolve(undefined).config;
  const on = resolve(ON_TEXT).config;
  const facts = { agentType: 'hunter-finder', kind: 'subagent-oneshot', model: 'claude-mythos-5-2', hunterText: true };
  assert.deepEqual([policy.makeCell(facts, off).packs, policy.makeCell(facts, off).hunterEvidence], [[], null]);
  assert.deepEqual([policy.makeCell(facts, on).packs, policy.makeCell(facts, on).hunterEvidence], [['hunter'], true]);
  const offGrid = policy.gridCells(off);
  const onGrid = policy.gridCells(on);
  assert.equal(offGrid.some((c) => /^hunter-/.test(c.agentType || '')), false);
  assert.equal(onGrid.length - offGrid.length, 12);
  const fx = (c) => JSON.stringify([c.model, c.kind, c.effort, c.ctx, c.agentType, c.teams]);
  assert.deepEqual(onGrid.slice(0, offGrid.length).map(fx), offGrid.map(fx), 'the pack cells come last, in the 0.4.6 order');
  assert.equal(onGrid.slice(offGrid.length).every((c) => /^hunter-/.test(c.agentType)), true);
});

test('FF T7 `pack` is a profile write action; a cut command that names it counts as a write', () => {
  assert.ok(core.PROFILE_WRITE_ACTIONS.includes('pack'));
  assert.equal(core.commandWrites('profile', 'pack hunter on'), true);
  assert.equal(core.commandWrites('profile', 'PACK'), true);
  assert.equal(core.commandWrites('profile', 'show'), false);
});

test('FF T8 the knob base handed to resolveCell is the effective one: node-io.loadConfig and the mod\'s getConfig give a pack-on base cell the POC:/CONTROL: markers, source default', async () => {
  const data = path.join(base, 'data');
  write(path.join(data, 'config.json'), ON_TEXT);
  const loaded = io.loadConfig({ dataDir: data, env: {} });
  const cell = policy.makeCell({ model: 'claude-opus-5-5', kind: 'main-interactive' }, loaded.config);
  const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'policy.standard.json'), 'utf8'));
  const res = policy.resolveCell({ cell, cfg: loaded.config, defaults: loaded.defaults, explicit: loaded.explicit, shipped: { standard: policy.validatePolicy(shipped, 'standard') }, overlay: null });
  assert.deepEqual(res.knobs['shape.bash.markers'].value, ['POC:', 'CONTROL:']);
  assert.equal(res.knobs['shape.bash.markers'].source, 'default');
  // the mod
  const st = mod.resetForTest(() => 1_000_000);
  const f = fake({ env: { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' }, files: { '/data/config.json': ON_TEXT } });
  await runStart(capture().hooks, f.$);
  assert.deepEqual(st.defaults.shape.bash.markers, ['POC:', 'CONTROL:']);
  assert.deepEqual(st.cfg.shape.neverTrim.dirs, ['src', 'src-latest']);
  const st2 = mod.resetForTest(() => 1_000_000);
  const g = fake({ env: { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' } });
  await runStart(capture().hooks, g.$);
  assert.deepEqual(st2.defaults.shape.bash.markers, ['SAFETY-STOP:']);
  void HUNTER_DEFAULTS;
});

test('F4 a pack block value of the wrong kind or one the validator rejects is skipped with one error line; the rest of the block and of the plugin applies', () => {
  const withBlock = (over) => {
    const d = clone(DEFAULTS);
    Object.assign(d.rules.packs.hunter.defaults, over);
    return d;
  };
  for (const [over, path_, why] of [
    [{ 'shape.bash.markers': 'POC:' }, 'shape.bash.markers', /expected array, got string/],
    [{ 'shape.neverTrim.dirs': { a: 1 } }, 'shape.neverTrim.dirs', /expected array, got object/],
    [{ 'spawnGuard.agentNameRegex': 7 }, 'spawnGuard.agentNameRegex', /expected string, got number/],
    [{ 'shape.bash.markers': [''] }, 'shape.bash.markers', /markers/],
  ]) {
    const r = core.resolveConfig({ defaults: withBlock(over), fileText: ON_TEXT, env: {} });
    const line = r.errors.filter((e) => e.startsWith(`rules.packs.hunter.defaults.${path_}: `));
    assert.equal(line.length, 1, JSON.stringify([over, r.errors]));
    assert.match(line[0], why);
    assert.match(line[0], /; skipped$/);
    assert.equal(r.errors.length, 1, 'no other error');
    assert.deepEqual(policy.getPath(r.config, path_), policy.getPath(DEFAULTS, path_), 'the generic value stays');
    assert.equal(r.config.rules.packs.hunter.agentRegex, '^hunter-finder$', 'the rest of the block applies');
    assert.equal(r.config.rules.packs.hunter.enabled, true);
  }
});

test('F5 the mod\'s in-memory agent gets its hunter evidence on the first spawn of a process (config not loaded yet), with the pack on', async () => {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: { USAGE_SAVER_DATA_DIR: '/data' }, files: { '/data/config.json': ON_TEXT } });
  await hooks['agent.spawn'](f.$, { tool_use_id: 'toolu_a1', subagentType: 'teammate', name: 'm1-parser', isTeammate: true, prompt: 'You are member m1 (agent a1), a hunter-finder on an authorized Acme bug bounty hunt.', description: 'd' }, async () => ({ model: 'claude-mythos-5-2', agentId: 'a1' }));
  assert.equal(st.agents.get('a1').hunter, true, 'a seat with hunter words');
  await hooks['agent.spawn'](f.$, { tool_use_id: 'toolu_a2', subagentType: 'teammate', name: 'm1-frontend', isTeammate: true, prompt: 'Fix the login form.', description: 'd' }, async () => ({ model: 'claude-opus-5-5', agentId: 'a2' }));
  assert.equal(st.agents.get('a2').hunter, false, 'a seat name alone is not evidence');
});

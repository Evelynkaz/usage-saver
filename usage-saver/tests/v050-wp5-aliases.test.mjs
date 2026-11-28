// 0.5.0 WP5 round 1 (SPEC-0.5.0 section 5, R5.1; WP5-PLAN D1, D12): the aliases `opus`, `sonnet`, `haiku`, `fable`
// (and `best`, `default`, `opusplan`, `<alias>[1m]`) resolve to the newest id of the family on the first-party route,
// on the command-hooks path and in `profile cell`. In the mod an alias word is not resolved (the mod reads none of the
// environment names an alias depends on): the session's model is not yet known.
// FF = fails first on the pre-round tree; REG = regression pin, passes before and after (named in the title).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as mod from '../hooks/mod.mjs';
import * as policy from '../lib/policy.mjs';
import * as core from '../lib/core.mjs';
import * as h from '../lib/handlers.mjs';
import * as profile from '../scripts/profile.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, isolatedEnv } from './helpers.mjs';
import { fake, capture, runStart, modLines } from './mod-fake.mjs';
import { shippedPolicies } from './policy-grid.mjs';

const M = DEFAULTS.models;
const NEWEST = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5', fable: 'claude-fable-5-2' };
const USE = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CODE_USE_GATEWAY'];
const cfgOf = (profileName) => core.resolveConfig({ defaults: DEFAULTS, env: { USAGE_SAVER_PROFILE: profileName } }).config;

test('FF aliasModel, first party: the four families, best and default (as opus), opusplan (as sonnet), [1m] and [2m] stripped; mythos, junk and empty are not aliases', () => {
  for (const [a, id] of Object.entries(NEWEST)) assert.equal(policy.aliasModel(a, M, {}), id, a);
  assert.equal(policy.aliasModel('best', M, {}), 'claude-opus-5-5');
  assert.equal(policy.aliasModel('default', M, {}), 'claude-opus-5-5');
  assert.equal(policy.aliasModel('opusplan', M, {}), 'claude-sonnet-5-5');
  assert.equal(policy.aliasModel('Sonnet[1m]', M, {}), 'claude-sonnet-5-5');
  assert.equal(policy.aliasModel('opus[2m]', M, {}), 'claude-opus-5-5');
  assert.equal(policy.aliasModel('sonnet', M), 'claude-sonnet-5-5', 'no environment given: first party');
  for (const x of ['mythos', 'claude-opus-5-5', '', '  ', null, undefined, 'opus-4', 'sonnet-5']) assert.equal(policy.aliasModel(x, M, {}), null, String(x));
  assert.deepEqual(policy.ALIASES_TO_NEWEST.slice().sort(), ['fable', 'haiku', 'opus', 'sonnet']);
});

test('FF aliasModel takes the newest id of the family the table holds, never an older family member while a newer one exists', () => {
  const older = Object.fromEntries(Object.entries(M).filter(([k]) => k !== 'claude-sonnet-5-5'));
  assert.equal(policy.aliasModel('sonnet', older, {}), 'claude-sonnet-5');
  assert.equal(policy.aliasModel('sonnet', {}, {}), null, 'a table with no sonnet: unknown');
  assert.equal(policy.aliasModel('sonnet', null, {}), null);
});

test('FF aliasModel and a gateway: a base URL other than the first-party one (compared after trim and lower case, trailing slash allowed) makes an alias unknown', () => {
  for (const url of ['https://api.anthropic.com', 'https://api.anthropic.com/', ' HTTPS://API.ANTHROPIC.COM/ ', '']) assert.equal(policy.aliasModel('sonnet', M, { ANTHROPIC_BASE_URL: url }), 'claude-sonnet-5-5', JSON.stringify(url));
  for (const url of ['https://proxy.example', 'http://localhost:4000', 'https://api.anthropic.com.evil.example']) assert.equal(policy.aliasModel('sonnet', M, { ANTHROPIC_BASE_URL: url }), null, url);
});

test('FF aliasModel and the seven provider switches: each, truthy (1 / true / yes / on), makes every alias unknown; 0 / false / empty do not', () => {
  assert.deepEqual(policy.ALIAS_UNKNOWN_ENV, USE);
  for (const name of USE) {
    for (const v of ['1', 'true', 'YES', 'on']) for (const a of ['sonnet', 'opus', 'haiku', 'fable', 'best', 'default', 'opusplan']) assert.equal(policy.aliasModel(a, M, { [name]: v }), null, `${name}=${v} ${a}`);
    for (const v of ['0', 'false', '', 'no']) assert.equal(policy.aliasModel('sonnet', M, { [name]: v }), 'claude-sonnet-5-5', `${name}=${v}`);
  }
});

test('FF aliasModel: the user\'s ANTHROPIC_DEFAULT_<FAMILY>_MODEL wins everywhere (best and default follow OPUS, opusplan follows SONNET), also on Bedrock and behind a gateway', () => {
  const e = { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-8', ANTHROPIC_DEFAULT_SONNET_MODEL: 'us.anthropic.claude-sonnet-4-6-v1:0' };
  for (const a of ['opus', 'best', 'default']) assert.equal(policy.aliasModel(a, M, e), 'claude-opus-4-8', a);
  assert.equal(policy.aliasModel('opusplan', M, e), 'claude-sonnet-4-6');
  assert.equal(policy.aliasModel('sonnet[1m]', M, e), 'claude-sonnet-4-6');
  assert.equal(policy.aliasModel('sonnet', M, { ...e, CLAUDE_CODE_USE_BEDROCK: '1' }), 'claude-sonnet-4-6', 'the mapping wins on Bedrock');
  assert.equal(policy.aliasModel('opus', M, { ...e, ANTHROPIC_BASE_URL: 'https://proxy.example' }), 'claude-opus-4-8', 'and behind a gateway');
  assert.equal(policy.aliasModel('haiku', M, e), 'claude-haiku-5-5', 'no mapping for haiku: newest');
  assert.equal(policy.aliasModel('sonnet', M, { ANTHROPIC_DEFAULT_SONNET_MODEL: 'opus' }), 'claude-sonnet-5-5', 'a mapping that is itself an alias word is no mapping');
  assert.deepEqual(Object.values(policy.ALIAS_ENV).sort(), ['ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL']);
});

test('FF modelRef with an alias: the id is the newest of the family and the 1M flag comes from the suffix; an unresolved alias word stays the word (unknown)', () => {
  assert.deepEqual(policy.modelRef('sonnet[1m]', M, {}), { id: 'claude-sonnet-5-5', oneM: true });
  assert.deepEqual(policy.modelRef('opus', M, {}), { id: 'claude-opus-5-5', oneM: false });
  assert.deepEqual(policy.modelRef('sonnet', M, { CLAUDE_CODE_USE_BEDROCK: '1' }), { id: 'sonnet', oneM: false });
  assert.deepEqual(policy.modelRef('claude-opus-4-6[1m]', M, {}), { id: 'claude-opus-4-6', oneM: true });
  assert.equal(policy.aliasWordOf('Opus[1m]'), 'opus');
  assert.equal(policy.aliasWordOf('opusplan'), 'opusplan');
  assert.equal(policy.aliasWordOf('mythos'), null);
  assert.equal(policy.aliasWordOf('claude-opus-5-5'), null);
});

test('FF hooks path: mainModelOf resolves the alias (source names it), carries oneM, and leaves an unresolved alias as the word', () => {
  const ctxOf = (env) => h.makeContext({ env, dataDir: '/nonexistent', cfgDir: '/nonexistent', home: '/nonexistent' });
  assert.deepEqual(h.mainModelOf(ctxOf({ ANTHROPIC_MODEL: 'sonnet' }), {}, M), { model: 'claude-sonnet-5-5', source: 'ANTHROPIC_MODEL (alias sonnet)', oneM: false });
  assert.deepEqual(h.mainModelOf(ctxOf({ ANTHROPIC_MODEL: 'haiku[1m]' }), {}, M), { model: 'claude-haiku-5-5', source: 'ANTHROPIC_MODEL (alias haiku[1m])', oneM: true });
  assert.deepEqual(h.mainModelOf(ctxOf({ ANTHROPIC_MODEL: 'best' }), {}, M), { model: 'claude-opus-5-5', source: 'ANTHROPIC_MODEL (alias best)', oneM: false });
  assert.deepEqual(h.mainModelOf(ctxOf({ ANTHROPIC_MODEL: 'claude-opus-4-6[1m]' }), {}, M), { model: 'claude-opus-4-6[1m]', source: 'ANTHROPIC_MODEL', oneM: true });
  assert.deepEqual(h.mainModelOf(ctxOf({ ANTHROPIC_MODEL: 'sonnet', CLAUDE_CODE_USE_BEDROCK: '1' }), {}, M), { model: 'sonnet', source: 'ANTHROPIC_MODEL', oneM: false }, 'not resolved on Bedrock');
  assert.deepEqual(h.mainModelOf(ctxOf({ ANTHROPIC_MODEL: 'sonnet', ANTHROPIC_BASE_URL: 'https://proxy.example' }), {}, M), { model: 'sonnet', source: 'ANTHROPIC_MODEL', oneM: false }, 'not resolved behind a gateway');
  assert.deepEqual(h.mainModelOf(ctxOf({}), {}, M), { model: null, source: null, oneM: false });
});

test('FF hooks path: a session on `sonnet` has Sonnet 5.5\'s class (r05) and STRONG\'s full rules text; an unresolved alias has the unknown model\'s', () => {
  const shipped = shippedPolicies();
  const strong = core.resolveConfig({ defaults: DEFAULTS, env: { USAGE_SAVER_PROFILE: 'strong' } });
  const cellFor = (env) => {
    const ctx = h.makeContext({ env, dataDir: '/nonexistent', cfgDir: '/nonexistent', home: '/nonexistent' });
    const m = h.mainModelOf(ctx, {}, strong.config.models);
    return policy.makeCell({ model: m.model, oneM: m.oneM, kind: 'main-interactive', kindGroup: 'main' }, strong.config);
  };
  const level = (cell) => policy.resolveCell({ cell, cfg: strong.config, defaults: strong.defaults, explicit: strong.explicit, shipped, overlay: null }).knobs['rules.level'].value;
  const ok = cellFor({ ANTHROPIC_MODEL: 'sonnet' });
  assert.deepEqual([ok.model, ok.class, ok.classSource, level(ok)], ['claude-sonnet-5-5', 'r05', 'table', 'full']);
  const lite = cellFor({ ANTHROPIC_MODEL: 'sonnet', ANTHROPIC_BASE_URL: 'https://proxy.example' });
  assert.deepEqual([lite.model, lite.classSource], ['sonnet', 'unknown-model']);
});

test('FF profile cell: cellFromFlags resolves an alias with the script\'s environment and says so; opusplan names plan mode; an unresolved alias names the variable, never its value', () => {
  const cfg = cfgOf('standard');
  const r = (model, env) => profile.cellFromFlags({ model }, cfg, env);
  let x = r('sonnet', {});
  assert.deepEqual([x.cell.model, x.cell.class, x.cell.oneM], ['claude-sonnet-5-5', 'r05', false]);
  assert.deepEqual(x.notes, ['--model sonnet: resolved to claude-sonnet-5-5 (first-party alias)']);
  x = r('opus[1m]', {});
  assert.deepEqual([x.cell.model, x.cell.oneM], ['claude-opus-5-5', true]);
  x = r('opusplan', {});
  assert.equal(x.cell.model, 'claude-sonnet-5-5');
  assert.deepEqual(x.notes, ['--model opusplan: resolved to claude-sonnet-5-5 (plan mode runs on claude-opus-5-5)']);
  x = r('best', {});
  assert.equal(x.cell.model, 'claude-opus-5-5');
  x = r('sonnet', { CLAUDE_CODE_USE_BEDROCK: '1' });
  assert.equal(x.cell.classSource, 'unknown-model');
  assert.deepEqual(x.notes, ['--model sonnet: not resolved (CLAUDE_CODE_USE_BEDROCK is set): unknown']);
  x = r('sonnet', { ANTHROPIC_BASE_URL: 'https://secret-proxy.example/path' });
  assert.deepEqual(x.notes, ['--model sonnet: not resolved (ANTHROPIC_BASE_URL is set): unknown']);
  assert.ok(!JSON.stringify(x).includes('secret-proxy'), 'a value never reaches the output');
  x = r('claude-opus-5-5', {});
  assert.deepEqual(x.notes, [], 'a plain id has no note');
  x = r('mythos', {});
  assert.equal(x.cell.classSource, 'unknown-model');
});

test('FF profile cell as a command: --model haiku shows Haiku 5.5\'s cell with the note; the command reads the process environment', () => {
  const base = tmpDir('ms-wp5-alias-');
  try {
    const run = (extra) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'profile.mjs'), '--data', path.join(base, 'data'), 'cell', '--model', 'haiku'], { encoding: 'utf8', env: isolatedEnv(base, { ANTHROPIC_BASE_URL: '', ...extra }) });
    const a = run({});
    assert.equal(a.status, 0, a.stderr);
    assert.match(a.stdout, /^note: --model haiku: resolved to claude-haiku-5-5 \(first-party alias\)$/m);
    assert.match(a.stdout, /^cell: model claude-haiku-5-5 \(haiku, class r10\)/m);
    const b = run({ ANTHROPIC_BASE_URL: 'https://proxy.example' });
    assert.match(b.stdout, /^note: --model haiku: not resolved \(ANTHROPIC_BASE_URL is set\): unknown$/m);
    assert.match(b.stdout, /model haiku \(haiku, class unknown: not learned yet: class rules wait for its first priced requests\)/); // WP5 round 3: was "class r10: not in the models table, safest class"
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- the mod: an alias word is not resolved there

const DATA = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const headless = Object.freeze({ cwd: '/w', surface: null, isInteractive: false });
async function start(f, e = headless) {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const r = await runStart(hooks, f.$, e);
  const lines = modLines(st, f.written);
  return { st, r, lines, applied: lines.find((x) => x.component === 'lifecycle' && x.action === 'applied'), errors: lines.filter((x) => x.component === 'error') };
}

test('FF mod: a bare alias word from $.session.model() is a model that is not yet known (model null, the word and the 1M flag logged), with no environment read for it', async () => {
  for (const [word, alias, oneM] of [['haiku', 'haiku', undefined], ['sonnet[1m]', 'sonnet', true], ['opusplan', 'opusplan', undefined], ['best', 'best', undefined], ['default', 'default', undefined], ['Fable', 'fable', undefined]]) {
    const f = fake({ env: DATA, model: word });
    const r = await start(f);
    assert.equal(r.errors.length, 0, JSON.stringify(r.errors));
    assert.ok(r.applied, word);
    assert.equal(r.applied.model, null, `${word}: not resolved in the mod`);
    assert.equal(r.applied.modelAlias, alias, word);
    assert.equal(r.applied.modelOneM, oneM, word);
    assert.equal(r.applied.cell.class, policy.SAFEST_CLASS, `${word}: the unknown model's class`);
    assert.equal(r.st.sessionPlan.model, null);
    assert.equal(r.st.sessionPlan.modelAlias, alias);
  }
});

test('FF mod: an id with [1m] keeps its class and logs the flag; a plain id logs no alias and no flag', async () => {
  let r = await start(fake({ env: DATA, model: 'claude-opus-4-6[1m]' }));
  assert.equal(r.applied.model, 'claude-opus-4-6[1m]');
  assert.equal(r.applied.modelOneM, true);
  assert.equal(r.applied.modelAlias, undefined);
  assert.equal(r.applied.cell.class, 'r10');
  r = await start(fake({ env: DATA, model: 'claude-sonnet-5-5' }));
  assert.equal(r.applied.cell.class, 'r05');
  assert.equal(r.applied.modelAlias, undefined);
  assert.equal(r.applied.modelOneM, undefined);
});

// WP5 round 3 (D2, D3) changed this test: an alias word under STRONG is an unknown main model (class unknown) and the window
// was left to Claude Code with the reason "an alias the mod does not resolve"; now STRONG's base window applies to every
// model (Claude Code caps it), so the window is set and the reason is the plain "the main session cell".
test('FF mod, STRONG: an alias word under STRONG is an unknown main model (class unknown); STRONG\'s base window still applies to it', async () => {
  const f = fake({ env: DATA, model: 'sonnet', files: { '/data/config.json': JSON.stringify({ version: 2, profile: 'strong' }) } });
  const r = await start(f);
  assert.equal(r.applied.cell.class, 'unknown');
  assert.deepEqual(r.applied.window, { tokens: 433000, source: 'env' });
  // (fix round 3 F7, test changed from the plain 'the main session cell': the applied event keeps the fact that the
  // model was an alias word the mod did not resolve, as 0.4.6's log did)
  assert.equal(r.applied.windowReason, 'the main session cell (the model is the alias word sonnet, which the mod does not resolve)');
  assert.equal(r.applied.modelAlias, 'sonnet');
  const g = fake({ env: DATA, model: 'claude-sonnet-5-5', files: { '/data/config.json': JSON.stringify({ version: 2, profile: 'strong' }) } });
  assert.equal((await start(g)).applied.window !== null, true, 'a resolved id still gets STRONG\'s window');
});

test('REG static: the mod reads no alias environment name and calls neither aliasModel nor modelRef nor seedWindow; setSwitch is called only by applySession and the cold cut', () => {
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  assert.doesNotMatch(src, /\$\.env\.get\('(ANTHROPIC_DEFAULT_|CLAUDE_CODE_USE_|ANTHROPIC_BASE_URL)/);
  assert.doesNotMatch(src, /\b(aliasModel|modelRef|seedWindow)\(/);
  assert.doesNotMatch(src, /\bseedWindow\b/);
  const lines = src.split('\n');
  const callers = [];
  let fn = null;
  lines.forEach((l) => {
    const d = /^(?:export )?(?:async )?function\*? ([A-Za-z0-9_]+)\(/.exec(l);
    if (d) fn = d[1];
    if (/\bsetSwitch\(/.test(l) && !/function setSwitch/.test(l)) callers.push(fn);
  });
  // applySession decides the process switches once at session.start (D12); the other three are the cold cut's own
  // lower-and-restore of the window (arm, re-stub lowering, restore); round X5: autocompactStepBack unsets the window when the
  // person types /autocompact <value> (the one set path, with undefined).
  assert.deepEqual([...new Set(callers)].sort(), ['applySession', 'autocompactStepBack', 'coldArm', 'coldRestore', 'restubLowerWindow']);
});

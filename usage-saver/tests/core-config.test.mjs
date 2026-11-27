import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as c from '../lib/core.mjs';
import { DEFAULTS, clone, HUNTER_DEFAULTS } from './helpers.mjs';

test('defaults (config v2): profile standard; no effort section (0.5.0 never changes effort); the hunter pack targets hunter-finder plus Mythos agents', () => {
  assert.equal(DEFAULTS.version, 2);
  assert.equal(DEFAULTS.profile, 'standard');
  assert.equal('effort' in DEFAULTS, false, 'effort, thinking and model are never changed: no governor section');
  // 0.5.0 WP4: the pack is off by default and its values live in the block's defaults (HUNTER_DEFAULTS is the pack on).
  assert.deepEqual(DEFAULTS.rules.packs.hunter, { enabled: false, agentRegex: '', nameRegex: '', modelRegex: '', defaults: { 'rules.packs.hunter.agentRegex': '^hunter-finder$', 'rules.packs.hunter.modelRegex': 'mythos', 'shape.bash.markers': ['POC:', 'CONTROL:'], 'shape.neverTrim.dirs': ['src', 'src-latest'], 'spawnGuard.agentNameRegex': 'hunter-[a-z].*' } });
  assert.deepEqual(HUNTER_DEFAULTS.rules.packs.hunter, { enabled: false, agentRegex: '^hunter-finder$', nameRegex: '', modelRegex: 'mythos', defaults: DEFAULTS.rules.packs.hunter.defaults });
  assert.deepEqual([DEFAULTS.rules.enabled, DEFAULTS.rules.oncePerAgent, DEFAULTS.rules.text, DEFAULTS.rules.textFile], [true, true, '', '']);
  assert.equal(DEFAULTS.shape.read.minLines, 400);
  assert.equal(DEFAULTS.shape.read.minChars, 24000);
  assert.equal(DEFAULTS.shape.bash.minChars, 12000, 'the built-in constant is 0.2.x; STANDARD sets 8000 from step B3');
  // B3 review F12: the universal default; re/ and bin/ are in the team/hunter example config.
  assert.deepEqual(DEFAULTS.shape.neverTrim.dirs, ['src'], '0.5.0: src-latest/ is the hunter pack\'s');
  assert.deepEqual(HUNTER_DEFAULTS.shape.neverTrim.dirs, ['src', 'src-latest']);
  // B3: Read shaping for every kind: every Markdown and JSON document (0.2.x listed hunter files by name);
  // the hooks-only refusal is off; spills go to the session scratchpad when Claude Code names one.
  // B3 review F10: Markdown only by default; JSON is opt-in.
  assert.deepEqual(DEFAULTS.shape.read.include, ['**/*.md', '**/*.markdown', '**/*.mdx']);
  for (const f of ['/hm/u/.claude/skills/hunter/HUNTING.md', '/w/notes/README.markdown']) assert.ok(c.matchesAnyGlob(f, DEFAULTS.shape.read.include, {}, 'posix'), f);
  // B3 review F10: JSON (data files an agent may rewrite) is opt-in.
  for (const f of ['/w/report-schema.json', '/w/coverage-ledger.json', '/w/findings.json']) assert.ok(!c.matchesAnyGlob(f, DEFAULTS.shape.read.include, {}, 'posix'), f);
  assert.equal(DEFAULTS.shape.read.refusalFallback, false);
  assert.equal(DEFAULTS.shape.bash.useSessionScratchpad, true);
  const r = c.resolveConfig({ defaults: DEFAULTS, env: {} });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.notes, []);
  assert.deepEqual(r.explicit, {}, 'nothing is explicit without a user file or switch');
});

test('mergeConfig: deep merge, arrays replace, type mismatches and unknown keys are reported; explicit keys are recorded', () => {
  const errors = [];
  const explicit = {};
  const m = c.mergeConfig(DEFAULTS, { shape: { read: { minLines: 100, include: ['**/*.md'] }, bash: { minChars: 'big' } }, bogus: 1 }, errors, '', explicit, 'config.json');
  assert.equal(m.shape.read.minLines, 100);
  assert.deepEqual(m.shape.read.include, ['**/*.md']);
  assert.equal(m.shape.read.minChars, DEFAULTS.shape.read.minChars);
  assert.equal(m.shape.bash.minChars, DEFAULTS.shape.bash.minChars);
  assert.ok(errors.some((e) => e.startsWith('shape.bash.minChars: expected a number')), errors.join(' | '));
  assert.ok(errors.some((e) => e.startsWith('bogus')));
  assert.deepEqual(explicit, { 'shape.read.minLines': 'config.json', 'shape.read.include': 'config.json' });
  assert.equal(DEFAULTS.shape.read.minLines, 400, 'defaults are not mutated');
});

test('mergeConfig: knobs take any valid value of the knob (null = off), and only those', () => {
  const errors = [];
  const explicit = {};
  const m = c.mergeConfig(DEFAULTS, { window: { tokens: 300000 }, rotate: { noteAtContext: 250000, adviceAtContext: null }, rules: { level: 'strong', longAgentLines: ['patch-data-files'] } }, errors, '', explicit, 'config.json');
  assert.deepEqual(errors, []);
  assert.equal(m.window.tokens, 300000);
  assert.equal(m.rotate.noteAtContext, 250000);
  assert.equal(m.rotate.adviceAtContext, null);
  assert.equal(m.rules.level, 'strong');
  assert.deepEqual(Object.keys(explicit).sort(), ['rotate.adviceAtContext', 'rotate.noteAtContext', 'rules.level', 'rules.longAgentLines', 'window.tokens']);
  const bad = [];
  c.mergeConfig(DEFAULTS, { window: { tokens: 50 }, rules: { level: 'ultra', strongLines: ['tools', 'tools'] }, shape: { bash: { markers: ['ok', ''] } }, compaction: { minFreedShare: 0.1 } }, bad, '', {}, 'config.json');
  for (const p of ['window.tokens: out of range', 'rules.level: expected one of', 'rules.strongLines: an entry is listed twice', 'shape.bash.markers: "" is not a prefix', 'compaction.minFreedShare: out of range']) assert.ok(bad.some((e) => e.startsWith(p)), `${p}: ${bad.join(' | ')}`);
});

test('mergeConfig: the price map and the models table merge entry by entry (0.4.5 FL2: the price map was replaced as a whole)', () => {
  const errors = [];
  const m = c.mergeConfig(DEFAULTS, { stats: { pricesPerMTok: { 'my-model': { input: 1, output: 2, cacheWrite5m: 1, cacheWrite1h: 2, cacheRead: 0.1 } } }, models: { 'claude-opus-6': { family: 'opus', class: 'r05' }, 'claude-haiku-4-5': null } }, errors);
  assert.deepEqual(m.stats.pricesPerMTok['my-model'], { input: 1, output: 2, cacheWrite5m: 1, cacheWrite1h: 2, cacheRead: 0.1 });
  assert.deepEqual(m.stats.pricesPerMTok['claude-opus-5-5'], DEFAULTS.stats.pricesPerMTok['claude-opus-5-5'], 'the shipped entries stay');
  assert.deepEqual(errors, []);
  assert.deepEqual(m.models['claude-opus-6'], { family: 'opus', class: 'r05' });
  assert.equal(m.models['claude-haiku-4-5'], undefined, 'null removes one entry');
  assert.deepEqual(m.models['claude-opus-5-5'], DEFAULTS.models['claude-opus-5-5'], 'the other entries stay'); // 0.5.0 WP5: the shipped entry carries its window
});

test('mergeConfig: a non-object override is rejected', () => {
  const errors = [];
  const m = c.mergeConfig(DEFAULTS, [1, 2], errors);
  assert.deepEqual(m, DEFAULTS);
  assert.equal(errors.length, 1);
});

test('resolveConfig: file, env JSON and env switches apply in order; explicit names where each key came from', () => {
  const r = c.resolveConfig({
    defaults: DEFAULTS,
    fileText: JSON.stringify({ version: 2, shape: { bash: { minChars: 5000 } } }),
    envConfigText: JSON.stringify({ shape: { bash: { minChars: 7000 } } }),
    env: { USAGE_SAVER_PROFILE: 'strong' },
  });
  assert.equal(r.config.profile, 'strong');
  assert.equal(r.config.shape.bash.minChars, 7000);
  assert.deepEqual(r.sources, ['defaults', 'config.json', 'USAGE_SAVER_CONFIG', 'USAGE_SAVER_PROFILE']);
  assert.deepEqual(r.errors, []);
  assert.equal(r.explicit['shape.bash.minChars'], 'USAGE_SAVER_CONFIG');
  assert.equal(r.explicit.profile, 'USAGE_SAVER_PROFILE');
});

test('resolveConfig: USAGE_SAVER_DISABLE accepts 1/true/yes/on only', () => {
  for (const v of ['1', 'true', 'YES', 'on']) assert.equal(c.resolveConfig({ defaults: DEFAULTS, env: { USAGE_SAVER_DISABLE: v } }).config.disabled, true, v);
  for (const v of ['0', 'false', '', 'no']) assert.equal(c.resolveConfig({ defaults: DEFAULTS, env: { USAGE_SAVER_DISABLE: v } }).config.disabled, false, v);
});

test('resolveConfig: broken config.json is ignored with an error, defaults stay', () => {
  const r = c.resolveConfig({ defaults: DEFAULTS, fileText: '{ not json', env: {} });
  assert.deepEqual(r.config, DEFAULTS);
  assert.ok(r.errors[0].startsWith('config.json:'));
  assert.ok(r.errors[0].endsWith('; ignored'));
  const r2 = c.resolveConfig({ defaults: DEFAULTS, envConfigText: '{bad', env: {} });
  assert.ok(r2.errors[0].startsWith('USAGE_SAVER_CONFIG:'));
});

test('resolveConfig: BOM in config.json is accepted', () => {
  const r = c.resolveConfig({ defaults: DEFAULTS, fileText: '\uFEFF{"profile":"strong"}', env: {} });
  assert.equal(r.config.profile, 'strong');
});

test('validateConfig: bad profiles, bad levels, bad regex and non-positive thresholds fall back', () => {
  const cfg = clone(DEFAULTS);
  cfg.profile = 'turbo';
  cfg.rules.packs.hunter.agentRegex = '(';
  cfg.shape.read.minLines = 0;
  cfg.shape.bash.headLines = -1;
  const errors = [];
  const v = c.validateConfig(cfg, DEFAULTS, errors);
  assert.equal(v.profile, 'off', 'an unknown profile turns the plugin off');
  assert.equal(v.shape.read.minLines, 400);
  assert.equal(v.shape.bash.headLines, 40);
  assert.ok(errors.some((e) => e.startsWith('rules.packs.hunter.agentRegex')));
  assert.equal(v.rules.packs.hunter.agentRegex, '', 'a pattern that cannot run matches nothing');
  assert.equal(errors.length, 4, errors.join(' | '));
});

test('a profile from the file: unknown turns the plugin off, with an error; "safe" is a profile since B8', () => {
  const bad = c.resolveConfig({ defaults: DEFAULTS, fileText: '{"profile":"turbo"}', env: {} });
  assert.equal(bad.config.profile, 'off');
  assert.equal(c.leversOn(bad.config), false, 'inert');
  assert.match(bad.errors[0], /^profile: "turbo" not one of off, standard, strong, safe; using "off" \(the plugin is inert\)$/);
  const removed = c.resolveConfig({ defaults: DEFAULTS, fileText: '{"profile":"balanced"}', env: {} });
  assert.equal(removed.config.profile, 'off');
  assert.match(removed.errors[0], /^profile: "balanced" effort profile "balanced": it was removed/);
  // B8: the safe profile (class B components off) is a profile of its own.
  const safe = c.resolveConfig({ defaults: DEFAULTS, fileText: '{"profile":"safe"}', env: {} });
  assert.equal(safe.config.profile, 'safe');
  assert.deepEqual(safe.errors, []);
  assert.equal(c.safeMode(safe.config), true);
  assert.equal(c.leversOn(safe.config), true);
});

test('parseJsonText reports errors instead of throwing', () => {
  assert.equal(c.parseJsonText('{"a":1}').value.a, 1);
  assert.ok(c.parseJsonText('{').error);
  assert.ok(c.parseJsonText(null).error);
});

test('the removed profile "balanced" is refused with the 2.1.328 reason: from a file and from the environment the plugin is inert (never advice to use lean)', () => {
  const file = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ profile: 'balanced' }), env: {} });
  const env = c.resolveConfig({ defaults: DEFAULTS, env: { USAGE_SAVER_PROFILE: 'Balanced' } });
  assert.equal(file.config.profile, 'off');
  assert.equal(env.config.profile, 'off', 'an unknown plugin profile in the env: inert');
  for (const r of [file, env]) {
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0], /effort profile "balanced": it was removed: on Claude Code 2\.1\.328 a subagent keeps the effort of its first request/);
    assert.doesNotMatch(r.errors[0], /lean/);
  }
  assert.match(env.errors[0], /^USAGE_SAVER_PROFILE: .*; using "off" \(the plugin is inert\)$/);
  assert.equal(c.removedProfileMessage('lean'), null);
  // B8: safe joins the profiles.
  assert.deepEqual(c.PROFILES, ['off', 'standard', 'strong', 'safe']);
});

test('F8 (v2): a mistyped USAGE_SAVER_PROFILE turns the plugin off (cautious) with an error; good ones apply; lean is a note, not a profile', () => {
  const bad = c.resolveConfig({ defaults: DEFAULTS, env: { USAGE_SAVER_PROFILE: 'leen' } });
  assert.equal(bad.config.profile, 'off');
  // (0.4.6 fix 3, CB N1: the text of an unknown value is not quoted)
  assert.deepEqual(bad.errors, ['USAGE_SAVER_PROFILE: the value set is not one of off, standard, strong, safe; using "off" (the plugin is inert)']);
  const off = c.resolveConfig({ defaults: DEFAULTS, env: { USAGE_SAVER_PROFILE: ' OFF ' } });
  assert.equal(off.config.profile, 'off');
  // 0.5.0: lean was the 0.2.x switch of the effort governor, which is gone: a note, the profile as configured.
  const lean = c.resolveConfig({ defaults: DEFAULTS, fileText: '{"profile":"strong"}', env: { USAGE_SAVER_PROFILE: 'lean' } });
  assert.equal(lean.config.profile, 'strong');
  assert.deepEqual(lean.errors, []);
  assert.match(lean.notes[0], /USAGE_SAVER_PROFILE=lean is ignored, 0\.5\.0 has no effort governor/);
});

test('leversOn: the plugin must be enabled and its profile not off', () => {
  const cfg = (over) => ({ ...clone(DEFAULTS), ...over });
  assert.equal(c.leversOn(cfg({})), true);
  assert.equal(c.leversOn(cfg({ profile: 'off' })), false);
  assert.equal(c.leversOn(cfg({ disabled: true })), false);
});


test('rules.text, rules.textFile and the pack model route: types, empty values, relative paths, bad regex', () => {
  const r = c.resolveConfig({ defaults: DEFAULTS, envConfigText: JSON.stringify({ rules: { textFile: '/abs/c1.txt', text: 'x', packs: { hunter: { modelRegex: '' } } } }), env: {} });
  assert.equal(r.config.rules.textFile, '/abs/c1.txt');
  assert.equal(r.config.rules.text, 'x');
  assert.equal(r.config.rules.packs.hunter.modelRegex, '');
  assert.deepEqual(r.errors, []);
  const w = c.resolveConfig({ defaults: DEFAULTS, envConfigText: JSON.stringify({ rules: { textFile: 'rel/c1.txt', oncePerAgent: 'yes', packs: { hunter: { modelRegex: '(' } } } }), env: {} });
  assert.ok(w.errors.some((e) => e.startsWith('rules.textFile: "rel/c1.txt" is not an absolute path')));
  assert.ok(w.errors.some((e) => e.startsWith('rules.oncePerAgent: expected boolean')));
  assert.ok(w.errors.some((e) => /^rules\.packs\.hunter\.modelRegex: "\(" is not a pattern the plugin runs \(`\(` .*\); it matches nothing$/.test(e)), w.errors.join(' | ')); // B3 review F6
  assert.equal(w.config.rules.packs.hunter.modelRegex, '');
  assert.equal(w.config.rules.oncePerAgent, true);
  assert.equal(c.resolveConfig({ defaults: DEFAULTS, envConfigText: JSON.stringify({ rules: { textFile: 'C:\\b\\c1.txt' } }), env: {} }).errors.length, 0, 'a Windows absolute path is absolute');
});

test('models table and rules.byModel are validated entry by entry', () => {
  const r = c.resolveConfig({
    defaults: DEFAULTS,
    fileText: JSON.stringify({ models: { 'claude-opus-6': { family: 'opus', class: 'r05' }, 'claude-x': { family: 'gpt', class: 'r05' }, 'Claude-Opus-7[1m]': { family: 'opus', class: 'r05' } }, rules: { byModel: { opus: 'full', 'claude-mythos-5-2': 'strong', fable: 'mega' } } }),
    env: {},
  });
  assert.deepEqual(r.config.models['claude-opus-6'], { family: 'opus', class: 'r05' });
  // 0.5.0 WP5 D2: `family` is optional; one that is not a family word is taken from the id, with a note. The entry stays.
  assert.deepEqual(r.config.models['claude-x'], { class: 'r05' });
  assert.ok(r.errors.some((e) => e.startsWith('models.claude-x.family: "gpt"')), r.errors.join(' | '));
  assert.equal(r.config.models['Claude-Opus-7[1m]'], undefined);
  assert.deepEqual(r.config.rules.byModel, { opus: 'full', 'claude-mythos-5-2': 'strong' });
  assert.equal(r.errors.length, 3, r.errors.join(' | '));
});

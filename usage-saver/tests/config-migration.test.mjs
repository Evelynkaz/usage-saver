// config v1 -> v2 (PLAN A3): v1 files keep working, read as version 2 in memory, losslessly. Every v1
// key lands at its v2 place with the same value; a v1 `effort.profile: "lean"` stays an explicit
// opt-in and a v1 file without it gets no governor (0.5.0: the section is dropped with a note); corrupted v1 files are reported under the name the
// user wrote and never stop the plugin; the hooks behave the same on a v1 file and its v2 twin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as c from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import * as h from '../lib/handlers.mjs';
import * as profile from '../scripts/profile.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, bigOutput, hookInput, readEvents } from './helpers.mjs';

// The 0.2.1 shipped defaults (config version 1; its default effort profile was lean).
const V1 = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'config-v1-0.2.1-defaults.json'), 'utf8'));

// Every leaf path of a JSON object (arrays and the free price map are leaves).
function leaves(obj, prefix = '') {
  const out = [];
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v) && p !== 'stats.pricesPerMTok') out.push(...leaves(v, p));
    else out.push(p);
  }
  return out;
}
// Where a v1 leaf lives in v2.
function v2PathOf(p) {
  if (c.V1_MOVES[p]) return c.V1_MOVES[p];
  if (p.startsWith('spill.')) return `shape.bash.${p.slice(6)}`;
  return p;
}

test('lossless: every leaf of the 0.2.1 defaults lands at its v2 place with the same value; nothing else is added', () => {
  const m = c.migrateConfig(V1, 'config.json');
  assert.equal(m.migrated, true);
  assert.deepEqual(m.errors, []);
  const paths = leaves(V1).filter((p) => p !== 'version');
  assert.ok(paths.length > 40, `${paths.length} leaves`);
  for (const p of paths) assert.deepEqual(policy.getPath(m.value, v2PathOf(p)), policy.getPath(V1, p), `${p} -> ${v2PathOf(p)}`);
  // No v2 leaf without a v1 source (besides version).
  const back = new Set(paths.map(v2PathOf));
  for (const p of leaves(m.value)) if (p !== 'version') assert.ok(back.has(p), `${p} came from nowhere`);
  assert.equal(m.value.version, 2);
  // Every v2 place exists in the v2 defaults with the same type, so the hooks read it.
  // (the retired effort section is carried by the migration and dropped, with a note, by resolveConfig)
  for (const p of back) if (!p.startsWith('effort.')) assert.notEqual(policy.getPath(DEFAULTS, p), undefined, `${p} is a v2 key`);
});

test('a v1 file and its v2 twin resolve to the same effective config and the same explicit keys', () => {
  const v1 = { version: 1, agentRegex: '^hunter-', targetModelRegex: 'mythos|fable', inject: { oncePerAgent: false, text: 'my notes' }, outline: { minLines: 300, excludeDirs: ['src', 'vendor'] }, spill: { minChars: 9000, persisted: { headLines: 7 } }, spawnGuard: { enabled: false } };
  const v2 = { version: 2, rules: { oncePerAgent: false, text: 'my notes', packs: { hunter: { agentRegex: '^hunter-', modelRegex: 'mythos|fable' } } }, shape: { read: { minLines: 300 }, neverTrim: { dirs: ['src', 'vendor'] }, bash: { minChars: 9000, persisted: { headLines: 7 } } }, spawnGuard: { enabled: false } };
  const a = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify(v1), env: {} });
  const b = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify(v2), env: {} });
  assert.deepEqual(a.config, b.config);
  assert.deepEqual(a.explicit, b.explicit);
  assert.deepEqual(a.errors, []);
  assert.equal(a.notes.length, 1);
  assert.match(a.notes[0], /^config\.json: a version 1 file read as version 2 in memory \(8 keys moved\); \/usage-saver:profile rewrites the file as version 2 on its next change$/);
  assert.deepEqual(b.notes, []);
  // v1 files with no version number are recognised by their keys.
  const noVersion = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ spill: { minChars: 9000 } }), env: {} });
  assert.equal(noVersion.config.shape.bash.minChars, 9000);
  assert.match(noVersion.notes[0], /version 1 keys \(spill\)/);
});

test('the retired effort section across the migration: a v1 file (the 0.2.1 defaults say lean) reads without it, with one note and no error; v1 off is silent', () => {
  const lean = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify(V1), env: {} });
  assert.equal('effort' in lean.config, false, 'the 0.2.1 defaults copied into config.json said lean: dropped');
  assert.equal('effort.profile' in lean.explicit, false);
  assert.deepEqual(lean.errors, []);
  assert.equal(lean.notes.filter((n) => /0\.5\.0 has no effort governor/.test(n)).length, 1);
  assert.equal(lean.config.profile, 'standard', 'v1 had no plugin profile: the default');
  const off = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 1, effort: { profile: 'off' } }), env: {} });
  assert.deepEqual(off.errors, []);
  assert.equal(off.notes.filter((n) => /effort governor/.test(n)).length, 0);
  const none = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 1, inject: { enabled: true } }), env: {} });
  assert.equal('effort' in none.config, false);
  // The profile command rewrites a v1 file as v2 and keeps the leftover section (`unset effort` removes it).
  const rewritten = JSON.parse(profile.applyChange(JSON.stringify(V1), 'standard'));
  assert.equal(rewritten.version, 2);
  assert.equal(rewritten.shape.bash.minChars, V1.spill.minChars);
  assert.equal('inject' in rewritten || 'spill' in rewritten || 'outline' in rewritten || 'agentRegex' in rewritten, false);
  assert.equal('effort' in JSON.parse(profile.applyChange(JSON.stringify(rewritten), 'unset', { key: 'effort' })), false);
});

test('corrupted v1 files: wrong types, unknown keys, bad regexes and broken JSON are reported under the name written; the rest still applies', () => {
  const cases = [
    [{ version: 1, inject: 'yes', spill: { minChars: 9000 } }, ['config.json: inject: expected object, got string; default kept'], (cfg) => assert.equal(cfg.shape.bash.minChars, 9000)],
    [{ version: 1, outline: [1, 2], spill: 'big' }, ['config.json: outline: expected object, got array; default kept', 'config.json: spill: expected object, got string; default kept'], (cfg) => assert.equal(cfg.shape.read.minLines, 400)],
    [{ version: 1, inject: { enabled: 'no', fancy: 1 } }, ['config.json: inject.fancy: unknown key ignored', 'rules.enabled: expected boolean, got string; default kept'], (cfg) => assert.equal(cfg.rules.enabled, true)],
    [{ version: 1, spill: { minChars: -5, headLines: 'x' } }, ['shape.bash.minChars: out of range: 1..100000000; default kept', 'shape.bash.headLines: expected number, got string; default kept'], (cfg) => assert.equal(cfg.shape.bash.minChars, 12000)],
    [{ version: 1, agentRegex: '(', targetModelRegex: 7 }, ['rules.packs.hunter.modelRegex: expected string, got number; default kept', /^rules\.packs\.hunter\.agentRegex: "\(" is not a pattern the plugin runs \(`\(` .*\); it matches nothing$/], (cfg) => assert.equal(cfg.rules.packs.hunter.modelRegex, '')],
    [{ version: 1, effort: { profile: 'balanced' } }, [], (cfg) => assert.equal('effort' in cfg, false)],
    [{ version: 1, bogus: true, effort: { navigationTools: [] } }, ['bogus: unknown key ignored'], () => {}],
    [{ version: 2, spill: { minChars: 9000 }, shape: { bash: { minChars: 7000 } } }, [], (cfg, r) => {
      assert.equal(cfg.shape.bash.minChars, 7000, 'the v2 spelling wins');
      assert.ok(r.notes.some((n) => /spill\.minChars \(version 1\) and shape\.bash\.minChars \(version 2\) both given; shape\.bash\.minChars kept/.test(n)));
    }],
    [{ version: 1 }, [], (cfg) => assert.deepEqual(cfg, DEFAULTS)],
    [{ version: 7, profile: 'strong' }, ['version: 7 is not 2; read as version 2'], (cfg) => assert.equal(cfg.profile, 'strong')],
  ];
  for (const [obj, wantErrors, check] of cases) {
    const r = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify(obj), env: {} });
    assert.equal(r.errors.length, wantErrors.length, `${JSON.stringify(obj)}: ${r.errors.join(' | ')}`);
    wantErrors.forEach((w, i) => (w instanceof RegExp ? assert.match(r.errors[i], w) : assert.equal(r.errors[i], w)));
    check(r.config, r);
  }
  for (const text of ['{"version":1, "spill":', '[1,2]', '"v1"', '\u0000']) {
    const r = c.resolveConfig({ defaults: DEFAULTS, fileText: text, env: {} });
    assert.equal(r.config.profile, 'standard', JSON.stringify(text));
    assert.equal(r.errors.length, 1, `${JSON.stringify(text)}: ${r.errors.join(' | ')}`);
  }
  assert.throws(() => profile.applyChange(JSON.stringify({ version: 1, inject: 'yes' }), 'strong'), /cannot be moved/, 'the profile command never rewrites a v1 file it cannot move');
});

test('the hooks act the same on a v1 config.json and on its v2 twin (C1 text, C3 threshold, targeting by a v1 agentRegex)', () => {
  const base = tmpDir();
  try {
    const run = (cfgObj, name, input) => {
      const data = path.join(base, `d-${Math.random().toString(36).slice(2)}`);
      write(path.join(data, 'config.json'), JSON.stringify(cfgObj));
      const out = h.runHook(name, input, h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base }));
      return { out, events: readEvents(data) };
    };
    const v1 = { version: 1, agentRegex: '^hunter-', inject: { text: 'v1 notes' }, spill: { minChars: 16000 } };
    const v2 = { version: 2, rules: { text: 'v1 notes', packs: { hunter: { agentRegex: '^hunter-' } } }, shape: { bash: { minChars: 16000 } } };
    const start = hookInput({ agent_type: 'hunter-verifier', hook_event_name: 'SubagentStart', cwd: base });
    const a = run(v1, 'subagent-start', start);
    const b = run(v2, 'subagent-start', start);
    assert.equal(a.out.hookSpecificOutput.additionalContext, 'v1 notes', 'v1 agentRegex ^hunter- targets a verifier; v1 inject.text is the text');
    assert.deepEqual(a.out, b.out);
    const output = bigOutput(200);
    assert.ok(output.length > 12000 && output.length < 16000, `${output.length}`);
    const bash = hookInput({ agent_type: 'hunter-finder', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: 'make' }, tool_response: { stdout: output, stderr: '', interrupted: false }, cwd: base });
    assert.deepEqual(run(v1, 'post-bash', bash).out, {}, 'under the v1 threshold of 16000: passes');
    assert.deepEqual(run(v2, 'post-bash', bash).out, {});
    assert.ok(h.runHook('post-bash', bash, h.makeContext({ env: { USAGE_SAVER_DATA_DIR: path.join(base, 'plain') }, cfgDir: path.join(base, 'cfg'), home: base })).hookSpecificOutput, 'the default 12000 spills it (the check is not vacuous)');
    const ss = run(v1, 'session-start', hookInput({ hook_event_name: 'SessionStart', source: 'startup', agent_id: undefined, cwd: base }));
    const ev = ss.events.find((e) => e.component === 'session');
    assert.match(ev.configNotes[0], /version 1 file read as version 2/, 'session-start logs the migration');
    assert.deepEqual(ev.configErrors, []);
  } finally {
    rm(base);
  }
});

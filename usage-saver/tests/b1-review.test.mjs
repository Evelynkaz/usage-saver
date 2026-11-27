// B1 review fixes F1-F12 (the build notes "B1 review fixes"): one test or more per finding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as core from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import * as h from '../lib/handlers.mjs';
import * as mod from '../hooks/mod.mjs';
import * as profile from '../scripts/profile.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, readEvents, hookInput, isolatedEnv, timed } from './helpers.mjs';
import { fake, capture, runStart, runStep, modLines } from './mod-fake.mjs';

const SCRIPT = path.join(ROOT, 'scripts', 'profile.mjs');
const runScript = (base, data, args, { stdin, env = {} } = {}) => {
  const r = spawnSync(process.execPath, [SCRIPT, '--data', data, ...args], { encoding: 'utf8', input: stdin, cwd: base, env: isolatedEnv(base, env) });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

// ---------------------------------------------------------------- F1

// Superseded by B4 review F2: the heredoc was not safe (a line of the arguments equal to its delimiter
// ended it and the next line ran as shell: probe). The mod now serves the command with no shell
// (tests/b4-review.test.mjs); the command file is a show-only fallback whose `!` line takes no argument.
test('F1 (after B4 review F2): the command file\'s line takes no argument; run by bash as Claude Code runs it, it shows, with the fallback note, and writes nothing', () => {
  const base = tmpDir('ms-f1-');
  try {
    const data = path.join(base, 'data');
    fs.mkdirSync(data, { recursive: true });
    const cmd = fs.readFileSync(path.join(ROOT, 'commands', 'profile.md'), 'utf8');
    const lines = [...cmd.matchAll(/^!`([\s\S]*?)`$/gm)].map((m) => m[1]);
    assert.equal(lines.length, 1);
    assert.doesNotMatch(lines[0], /\$ARGUMENTS|\$\d/);
    const text = lines[0].replace('${CLAUDE_PLUGIN_ROOT}', ROOT).replace('${CLAUDE_PLUGIN_DATA}', data);
    const r = spawnSync('bash', ['-c', text], { encoding: 'utf8', cwd: base, env: isolatedEnv(base) });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^usage-saver enabled; profile: standard/m);
    assert.match(r.stdout, /fallback of \/usage-saver:profile .*arguments are never handed to a shell/);
    for (const f of fs.readdirSync(base)) assert.ok(['data', 'home'].includes(f), `no stray file: ${f}`);
    assert.deepEqual(fs.readdirSync(data), [], 'nothing written');
  } finally {
    rm(base);
  }
});

test('F1: --args-stdin splits one line (double and single quotes group, nothing is expanded); an open quote is an error; band ids are shell-safe in the usage text', () => {
  assert.deepEqual(profile.splitArgs('cell --ctx >700k --name "a b"'), ['cell', '--ctx', '>700k', '--name', 'a b']);
  assert.deepEqual(profile.splitArgs("set-cell --name '^m[1-5]-' rules.level=full"), ['set-cell', '--name', '^m[1-5]-', 'rules.level=full']);
  assert.deepEqual(profile.splitArgs('x "q\\"x" $HOME'), ['x', 'q"x', '$HOME']);
  assert.deepEqual(profile.splitArgs('  '), []);
  assert.throws(() => profile.splitArgs('a "b'), /open " quote/);
  const base = tmpDir('ms-f1b-');
  try {
    const data = path.join(base, 'data');
    fs.mkdirSync(data, { recursive: true });
    const r = runScript(base, data, ['--args-stdin'], { stdin: 'cell --kind teammate --ctx 0-50k\n' });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /ctx 0-50k/);
    const empty = runScript(base, data, ['--args-stdin'], { stdin: '\n' });
    assert.equal(empty.code, 0);
    assert.match(empty.out, /^usage-saver enabled; profile: standard/m, 'no arguments: show');
    assert.equal(runScript(base, data, ['--args-stdin'], { stdin: 'cell --name "x\n' }).code, 1);
  } finally {
    rm(base);
  }
  assert.match(profile.USAGE, /0-50k 50-100k 100-200k 200-400k 400-700k 700k\+/);
  assert.match(profile.USAGE, /0-10 11-30 31-100 101-300 300\+/);
  assert.doesNotMatch(profile.USAGE, /<50k|>700k|<=10|>300/);
  assert.throws(() => profile.ruleFromArgs({ kind: 'teammate,' }, ['rules.level=full'], new Set()), /empty item/);
  assert.throws(() => profile.ruleFromArgs({ ctx: '' }, ['rules.level=full'], new Set()), /empty item/);
});

// ---------------------------------------------------------------- F2

test('F2: every user pattern is checked: a rule condition or a config pattern that can backtrack without bound is reported and matches nothing', () => {
  // (B3 review F6 project decision: user patterns use the safe-subset matcher; groups, ?, {n,m}, letter escapes and quantifiers on anything but . are refused)
  for (const [src, why] of [['(a|aa)+$', /`\(`/], ['(x|xy){2,}', /`\(`/], ['(a+)+b', /`\(`/], ['\\1', /letter and digit escapes/], ['(', /`\(`/], ['x'.repeat(201), /longer than 200/]]) {
    assert.match(policy.checkSafeRegex(src, 200, { allowEmptyMatch: true }) || '', why, src);
  }
  for (const ok of ['^hunter-finder$', 'review|verif|critic', '^m[1-5]-', 'mythos|fable', '.*', '^hunter-.*$']) assert.equal(policy.checkSafeRegex(ok, 200, { allowEmptyMatch: true }), null, ok);
  // Rule conditions: the rule is dropped (matches nothing).
  const v = policy.validatePolicy({ rules: [{ id: 'evil', when: { name: '(a|aa)+$' }, set: { 'rules.level': 'full' } }, { id: 'fine', when: { name: '^m1-' }, set: { 'rules.level': 'full' } }] }, 'policy.json');
  assert.deepEqual(v.rules.map((r) => r.id), ['fine']);
  assert.match(v.errors[0], /"name": "\(a\|aa\)\+\$" is not a pattern the plugin runs \(`\(`/);
  // Config patterns: reported, and made to match nothing.
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 2, rules: { packs: { hunter: { agentRegex: '(a|aa)+$', nameRegex: '(x+)+', modelRegex: 'mythos' } } }, exclude: { agentRegex: '(b|bb)*c', modelRegex: '(' } }), env: {} });
  for (const p of ['rules.packs.hunter.agentRegex', 'rules.packs.hunter.nameRegex']) assert.ok(r.errors.some((e) => e.startsWith(`${p}: `) && /it matches nothing/.test(e)), `${p}: ${r.errors.join(' | ')}`);
  // B6 review F3: an exclusion that cannot run excludes EVERYTHING (not nothing), with the error.
  for (const p of ['exclude.agentRegex', 'exclude.modelRegex']) assert.ok(r.errors.some((e) => e.startsWith(`${p}: `) && /every agent and model is excluded until it is fixed/.test(e)), `${p}: ${r.errors.join(' | ')}`);
  assert.equal(r.config.exclude.all, true);
  assert.equal(r.config.rules.packs.hunter.agentRegex, '');
  assert.equal(r.config.rules.packs.hunter.nameRegex, '');
  assert.equal(r.config.rules.packs.hunter.modelRegex, 'mythos', 'a safe pattern stays');
  assert.equal(r.config.exclude.agentRegex, '');
  assert.equal(core.targetMatch({ agentType: ['a'.repeat(40) + '!'], name: ['x'.repeat(40) + '!'], model: 'claude-opus-5-5' }, r.config), null, 'no route matches');
  // The evil string runs in microseconds now (the pattern is gone), on the mod's request path too.
  const cell = policy.makeCell({ model: 'claude-opus-5-5', kind: 'teammate', name: 'a'.repeat(40) + '!' }, r.config);
  // 0.4.5 fix round 2 (FS12): the idle bound; over it the loaded bound and one re-run (tests/helpers.mjs timed)
  timed(200, 'resolveCell on the evil name', () => policy.resolveCell({ cell, cfg: r.config, defaults: DEFAULTS, shipped: {}, overlay: v }));
});

// ---------------------------------------------------------------- F3, F4, F7

test('F3: reset and reset --all work on a policy.json that cannot be read (kept as .bak, reported); reset <id> still parses it and refuses', () => {
  const base = tmpDir('ms-f3-');
  try {
    const data = path.join(base, 'data');
    const pol = write(path.join(data, 'policy.json'), '{this is not json');
    assert.equal(runScript(base, data, ['reset', 'cell-1']).code, 1, 'reset <id> needs a readable file');
    const r = runScript(base, data, ['reset']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /removed .*policy\.json \(it could not be read as a policy file\); the old file is .*policy\.json\.bak/);
    assert.equal(fs.existsSync(pol), false);
    assert.equal(fs.readFileSync(pol + '.bak', 'utf8'), '{this is not json');
    write(pol, '{"rules": 7}');
    write(path.join(data, 'config.json'), JSON.stringify({ version: 2, window: { tokens: 300000 }, disabled: false }));
    const all = runScript(base, data, ['reset', '--all']);
    assert.equal(all.code, 0, all.err);
    assert.match(all.out, /could not be read as a policy file/);
    assert.match(all.out, /removed every knob key/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8')), { version: 2, disabled: false });
    write(pol, JSON.stringify({ version: 1, rules: [{ id: 'a', set: { 'rules.level': 'full' } }, { id: 'b', set: { 'rules.level': 'lite' } }] }));
    assert.match(runScript(base, data, ['reset']).out, /removed every per-cell rule \(2\)/);
  } finally {
    rm(base);
  }
});

test('F4: off and disable work on a config.json that is not JSON or holds a v1 key that cannot move: kept as config.json.broken.bak, a minimal valid config written, said so; other changes still refuse', () => {
  for (const [label, text] of [['not JSON', '{broken'], ['a JSON list', '[1]'], ['an unmovable v1 key', JSON.stringify({ version: 1, inject: 'not an object' })]]) {
    for (const action of ['off', 'disable']) {
      const base = tmpDir('ms-f4-');
      try {
        const data = path.join(base, 'data');
        const cfg = write(path.join(data, 'config.json'), text);
        const r = runScript(base, data, [action]);
        assert.equal(r.code, 0, `${label} ${action}: ${r.err}`);
        assert.match(r.out, /config\.json could not be changed .*; it is kept as .*config\.json\.broken\.bak/);
        assert.equal(fs.readFileSync(cfg + '.broken.bak', 'utf8'), text);
        const now = core.resolveConfig({ defaults: DEFAULTS, fileText: fs.readFileSync(cfg, 'utf8'), env: {} });
        assert.deepEqual(now.errors, [], `${label}: the new file is valid`);
        assert.equal(core.leversOn(now.config), false, `${label} ${action}: the plugin is off`);
        assert.equal(action === 'off' ? now.config.profile : now.config.disabled, action === 'off' ? 'off' : true);
        assert.equal(runScript(base, data, ['standard']).code, 0, 'and it can be switched back on');
      } finally {
        rm(base);
      }
    }
  }
  const base = tmpDir('ms-f4b-');
  try {
    const data = path.join(base, 'data');
    write(path.join(data, 'config.json'), '{broken');
    assert.equal(runScript(base, data, ['strong']).code, 1, 'any other change keeps refusing a broken file');
    assert.equal(fs.readFileSync(path.join(data, 'config.json'), 'utf8'), '{broken');
  } finally {
    rm(base);
  }
});

test('F7: set-cell with a name or type regex: no preview cell built from the regex, a note says how to preview', () => {
  const base = tmpDir('ms-f7-');
  try {
    const data = path.join(base, 'data');
    fs.mkdirSync(data, { recursive: true });
    const r = runScript(base, data, ['set-cell', '--name', '^m[1-5]-', '--kind', 'teammate', 'rules.level=full']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /\(name\/type regex condition: preview not shown; use `cell --name <real name>`\)/);
    assert.doesNotMatch(r.out, /\^m\[1-5\]-\)/, 'the regex is not shown as an agent name');
    const plain = runScript(base, data, ['set-cell', '--kind', 'subagent-oneshot', 'rules.level=full']);
    assert.doesNotMatch(plain.out, /preview not shown/);
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- F5

test('F5: the mod reports a policy.json that is there but not JSON (policy/cell problems; session.start applies nothing)', async () => {
  const f = fake({ env: { USAGE_SAVER_DATA_DIR: '/data', HOME: '/h' }, files: { '/data/policy.json': '{not json' } });
  const st = mod.resetForTest(() => 1_000_000);
  const pol = await mod.getPolicies(f.$, Object.assign(st, { dataDir: '/data' }), 1_000_000);
  assert.equal(pol.overlay.rejected, true);
  assert.match(pol.overlay.errors[0], /^policy\.json: .*; ignored$/);
  const st2 = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  await runStart(hooks, f.$, Object.freeze({ cwd: '/w', surface: null, isInteractive: false }));
  await runStep(hooks, f.$, Object.freeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'low', messageCount: 3 }));
  const lines = modLines(st2, f.written);
  const cell = lines.find((x) => x.component === 'policy' && x.action === 'cell');
  assert.ok(cell.problems.some((p) => /^policy\.json: .*; ignored$/.test(p)), JSON.stringify(cell.problems));
  assert.deepEqual(f.sets, []);
  // An empty policy.json is no overlay (not an error).
  const e = fake({ env: { USAGE_SAVER_DATA_DIR: '/data', HOME: '/h' }, files: { '/data/policy.json': '  ' } });
  const st3 = mod.resetForTest(() => 1_000_000);
  st3.dataDir = '/data';
  assert.equal((await mod.getPolicies(e.$, st3, 1_000_000)).overlay, null);
});

// ---------------------------------------------------------------- F6, F8, F12

test('F8 + F12: an unknown profile (config.json or env) makes the plugin inert with an error event; USAGE_SAVER_PROFILE=off is logged as inert-by-env and shown by the profile command', () => {
  const cases = [
    ['config.json turbo', { file: '{"version":2,"profile":"turbo"}' }, { error: /^profile: "turbo" not one of/, inertByEnv: false }],
    ['config.json balanced', { file: '{"version":2,"profile":"balanced"}' }, { error: /^profile: "balanced" effort profile "balanced": it was removed/, inertByEnv: false }],
    ['env turbo', { env: { USAGE_SAVER_PROFILE: 'turbo' } }, { error: /^USAGE_SAVER_PROFILE: the value set is not one of/, inertByEnv: true }],
    ['env off', { env: { USAGE_SAVER_PROFILE: 'off' } }, { error: null, inertByEnv: true }],
    ['env strong', { env: { USAGE_SAVER_PROFILE: 'strong' } }, { error: null, inertByEnv: false, on: true }],
  ];
  for (const [label, given, want] of cases) {
    const base = tmpDir('ms-f8-');
    try {
      const data = path.join(base, 'data');
      if (given.file) write(path.join(data, 'config.json'), given.file);
      const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...(given.env || {}) }, cfgDir: path.join(base, 'cfg'), home: base });
      const out = h.runHook('session-start', hookInput({ cwd: base, agent_id: undefined, hook_event_name: 'SessionStart', source: 'startup' }), ctx);
      // B2: an active plugin sends the main session's rules text at SessionStart; an inert one nothing.
      if (want.on) assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart', label);
      else assert.deepEqual(out, {}, label);
      const ev = readEvents(data);
      const start = ev.find((e) => e.component === 'session' && e.action === 'start');
      assert.equal(start.profile, want.on ? 'strong' : 'off', label);
      const err = ev.find((e) => e.component === 'error' && e.action === 'profile');
      if (want.error) assert.match(err && err.message, want.error, label);
      else assert.equal(err, undefined, label);
      const inert = ev.find((e) => e.component === 'session' && e.action === 'inert-by-env');
      assert.equal(!!inert, want.inertByEnv, label);
      if (inert) assert.match(inert.reason, /the plugin is inert for this session/);
    } finally {
      rm(base);
    }
  }
  const base = tmpDir('ms-f12-');
  try {
    const data = path.join(base, 'data');
    fs.mkdirSync(data, { recursive: true });
    const show = runScript(base, data, ['show'], { env: { USAGE_SAVER_PROFILE: 'off' } });
    assert.match(show.out, /^inert: USAGE_SAVER_PROFILE=off in the environment/m);
    assert.doesNotMatch(runScript(base, data, ['show']).out, /^inert:/m);
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- F9, F10, F11

test('F9: a 0.2.x spill/outline minChars below 1000 migrates as it was (no error, same value)', () => {
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 1, spill: { minChars: 500 }, outline: { minChars: 2 } }), env: {} });
  assert.deepEqual(r.errors, []);
  assert.equal(r.config.shape.bash.minChars, 500);
  assert.equal(r.config.shape.read.minChars, 2);
  assert.equal(policy.checkKnobValue('shape.bash.minChars', 1), null);
  assert.match(policy.checkKnobValue('shape.bash.minChars', 0), /out of range/);
});

test('F10: STANDARD trims the skill listing for agent kinds only; main keeps it', () => {
  const shipped = { standard: policy.validatePolicy(JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'policy.standard.json'), 'utf8')), 'standard') };
  const cfg = { ...DEFAULTS, profile: 'standard' };
  for (const kind of policy.KINDS) {
    const r = policy.resolveCell({ cell: policy.makeCell({ model: 'claude-opus-5-5', kind }, cfg), cfg, defaults: DEFAULTS, shipped });
    assert.equal(r.knobs['prefix.skillListing'].value, kind.startsWith('main') ? 'keep' : 'names-only', kind);
    if (!kind.startsWith('main')) assert.equal(r.knobs['prefix.skillListing'].source, 'standard:skill-listing-agents');
  }
});

test('F11: while the plugin is off, PreCompact writes no state and SessionStart prunes nothing; plugin-root.json is still written (the mod finds config.json through it)', () => {
  const base = tmpDir('ms-f11-');
  try {
    const data = path.join(base, 'data');
    write(path.join(data, 'config.json'), '{"version":2,"profile":"off"}');
    const old = write(path.join(data, 'spill', 'old.txt'), 'x');
    fs.utimesSync(old, new Date(0), new Date(0));
    const ctx = () => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base });
    h.runHook('session-start', hookInput({ cwd: base, agent_id: undefined, hook_event_name: 'SessionStart', source: 'startup' }), ctx());
    assert.ok(fs.existsSync(old), 'nothing pruned while off');
    assert.ok(fs.existsSync(path.join(data, 'plugin-root.json')));
    h.runHook('compact', hookInput({ cwd: base, hook_event_name: 'PreCompact', trigger: 'auto' }), ctx());
    // B5 review F8/F15: under off telemetry stays on, so the state folder holds only the telemetry salt.
    assert.deepEqual(fs.existsSync(path.join(data, 'state')) ? fs.readdirSync(path.join(data, 'state')) : [], ['telemetry-salt'], 'no compaction note while off');
    // On: both act.
    write(path.join(data, 'config.json'), '{"version":2,"profile":"standard"}');
    h.runHook('session-start', hookInput({ cwd: base, agent_id: undefined, hook_event_name: 'SessionStart', source: 'startup' }), ctx());
    assert.equal(fs.existsSync(old), false, 'pruned when on');
    h.runHook('compact', hookInput({ cwd: base, hook_event_name: 'PreCompact', trigger: 'auto' }), ctx());
    assert.ok(fs.existsSync(path.join(data, 'state')));
  } finally {
    rm(base);
  }
});

// manifest: the packaging is consistent and the mod follows the authoring rules a mod must follow to
// load at all (PLAN §2 M0.1, R2-14: a mod that breaks them silently does not load). Also the seams the
// reliability plan relies on: core.mjs imports no Node built-in (the mod imports it), handlers.mjs
// reaches files, environment and clock only through ctx.io, and no test reads outside the plugin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as h from '../lib/handlers.mjs';
import * as io from '../lib/node-io.mjs';
import * as lc from '../lib/lifecycle.mjs';
import { ROOT } from './helpers.mjs';

const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const json = (...p) => JSON.parse(read(...p));
const EVENTS = json('tests', 'fixtures', 'cc-2.1.330-events.json');
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/([^:'"`])\/\/.*$/gm, '$1');

test('plugin.json parses, names the plugin, carries a semver version and no hosts', () => {
  const p = json('.claude-plugin', 'plugin.json');
  assert.equal(p.name, 'usage-saver');
  assert.match(p.version, /^\d+\.\d+\.\d+(-[\w.]+)?$/);
  assert.equal(typeof p.description, 'string');
  assert.deepEqual(p.network, { hosts: [] }, 'the plugin talks to no host');
});

test('hooks.json: every module and script exists, every handler is in HANDLERS, every event is a Claude Code hook event', () => {
  const hj = json('hooks', 'hooks.json');
  for (const m of hj.modules) assert.ok(fs.existsSync(path.join(ROOT, 'hooks', m)), `module ${m}`);
  const used = new Set();
  for (const [event, groups] of Object.entries(hj.hooks)) {
    assert.ok(EVENTS.commandHookEvents.includes(event), `${event} is a command-hook event of ${EVENTS.claudeCodeVersion}`);
    for (const g of groups) {
      if (g.matcher !== undefined) assert.doesNotThrow(() => new RegExp(g.matcher), `matcher ${g.matcher}`);
      for (const hk of g.hooks) {
        assert.equal(hk.type, 'command');
        assert.equal(hk.command, 'node');
        assert.ok(Number.isFinite(hk.timeout) && hk.timeout > 0 && hk.timeout <= 60, 'a finite timeout');
        assert.equal(hk.args[0], '${CLAUDE_PLUGIN_ROOT}/scripts/hook.mjs');
        assert.ok(fs.existsSync(path.join(ROOT, 'scripts', 'hook.mjs')));
        assert.ok(hk.args[1] in h.HANDLERS, `handler ${hk.args[1]} exists`);
        used.add(hk.args[1]);
        // hook.mjs prints nothing for `compact`: it must be the PreCompact handler only.
        if (hk.args[1] === 'compact') assert.equal(event, 'PreCompact');
        // The heartbeat check runs in the background: the mod's session.start comes only after every
        // synchronous SessionStart hook returned. Only it (and B5's SubagentStop counter) may be async; its
        // timeout covers its polling.
        if (hk.args[1] === 'mod-check') {
          assert.equal(event, 'SessionStart');
          assert.equal(hk.async, true, 'mod-check is an async hook');
          const c = h.makeContext({ env: {} }).modCheck;
          assert.ok(hk.timeout * 1000 > c.polls * c.pollMs + 5000, 'its timeout outlasts its polling');
        } else if (hk.args[1] === 'subagent-stop') {
          // B5: the hidden-fork counter only observes; it runs in the background and outputs nothing.
          assert.equal(event, 'SubagentStop');
          assert.equal(hk.async, true, 'subagent-stop is an async hook');
        } else assert.equal(hk.async, undefined, `${hk.args[1]}: synchronous`);
      }
    }
  }
  assert.deepEqual([...used].sort(), Object.keys(h.HANDLERS).sort(), 'no handler without a hook');
  assert.match(read('scripts', 'hook.mjs'), /const silent = name === 'compact';/);
});

test('commands: each command file has frontmatter with a description, and every script it names exists', () => {
  for (const f of fs.readdirSync(path.join(ROOT, 'commands'))) {
    const t = read('commands', f);
    assert.match(t, /^---\r?\n[\s\S]*?description:\s*\S[\s\S]*?\r?\n---/, `${f}: frontmatter with a description`);
    for (const m of t.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([\w./-]+)/g)) assert.ok(fs.existsSync(path.join(ROOT, m[1])), `${f}: ${m[1]} exists`);
  }
});

test('config/defaults.json parses and every file the manifests name is inside the plugin', () => {
  json('config', 'defaults.json');
  for (const f of ['policy.standard.json', 'policy.strong.json']) json('config', f);
  json('config', 'examples', 'team-workflow.overlay.json');
  json('config', 'examples', 'max-measured.overlay.json');
  const files = ['.claude-plugin/plugin.json', '.claude-plugin/icon.png', 'hooks/hooks.json', 'hooks/mod.mjs', 'lib/core.mjs', 'lib/policy.mjs', 'lib/lifecycle.mjs', 'lib/telemetry.mjs', 'lib/diet.mjs', 'lib/accounting.mjs', 'lib/handlers.mjs', 'lib/node-io.mjs', 'lib/compat.mjs', 'lib/selftest.mjs', 'scripts/hook.mjs', 'scripts/stats.mjs', 'scripts/profile.mjs', 'scripts/doctor.mjs', 'commands/doctor.md', 'lib/ledger.mjs', 'lib/keepalive.mjs', 'lib/coldcut.mjs', 'scripts/agents.mjs', 'scripts/audit.mjs', 'commands/agents.md', 'commands/handoff.md', 'commands/audit.md', 'types/contract.d.ts', 'config/policy.standard.json', 'config/policy.strong.json', 'README.md', 'LICENSE'];
  for (const f of files) assert.ok(fs.existsSync(path.join(ROOT, f)), f);
});

test('mod authoring rules (M0.1): register is a top-level const arrow; each on() names a literal event of the shipped list and a top-level function; no .catch handlers', () => {
  const src = stripComments(read('hooks', 'mod.mjs'));
  const reg = /export const register = \((\w+)\) => \{([\s\S]*?)\n\};/.exec(src);
  assert.ok(reg, 'export const register = (on) => { ... };');
  const on = reg[1];
  const body = reg[2].trim().split('\n').map((l) => l.trim()).filter(Boolean);
  const topFns = new Set([...src.matchAll(/^(?:export )?async function\*? (\w+)\(|^(?:export )?function\*? (\w+)\(/gm)].map((m) => m[1] || m[2]));
  const events = [];
  for (const line of body) {
    const m = new RegExp(`^${on}\\((['"])([\\w.]+)\\1, (\\w+)\\);$`).exec(line);
    assert.ok(m, `each line of register is ${on}('<literal event>', <top-level function>): ${line}`);
    // B8: `classic.<Event>` observes a classic (command) hook event of the same list (d.ts ClassicEventName).
    const classic = /^classic\.(\w+)$/.exec(m[2]);
    if (classic) assert.ok(EVENTS.commandHookEvents.includes(classic[1]), `${m[2]}: ${classic[1]} is a command hook event of ${EVENTS.claudeCodeVersion}`);
    else assert.ok(EVENTS.modEvents.includes(m[2]), `${m[2]} is an engine event of ${EVENTS.claudeCodeVersion}`);
    assert.ok(topFns.has(m[3]), `${m[3]} is a top-level function`);
    events.push([m[2], m[3]]);
  }
  assert.ok(events.length >= 1);
  // The heartbeat names the registered events (lib/lifecycle.mjs MOD_EVENTS): the same list, in order.
  assert.deepEqual(events.map(([e]) => e), [...lc.MOD_EVENTS]);
  assert.doesNotMatch(src, /\.catch\(/, 'no .catch handler on a registration (M0.6)');
  // turn.step streams: its hook is an async generator that delegates with yield* next(...).
  const step = events.find(([e]) => e === 'turn.step');
  if (step) {
    assert.match(src, new RegExp(`async function\\* ${step[1]}\\(`), 'turn.step hook is async function*');
    assert.match(src, /yield\* next\(/);
  }
  // $.env.set: a literal name per call, one call per line.
  for (const line of src.split('\n')) {
    const n = (line.match(/\$\.env\.set\(/g) || []).length;
    assert.ok(n <= 1, 'one $.env.set per line');
    if (n) assert.match(line, /\$\.env\.set\((['"])[A-Z0-9_]+\1,/, 'literal env name');
  }
});

test('imports: the mod imports only ../lib/core.mjs, ../lib/shape.mjs, ../lib/diet.mjs, ../lib/policy.mjs, ../lib/lifecycle.mjs and ../lib/telemetry.mjs; core.mjs imports only the pure policy.mjs, which imports nothing; lifecycle.mjs imports only core.mjs and policy.mjs; telemetry.mjs only core.mjs and policy.mjs; none touches Node or process', () => {
  const imports = (src) => [...src.matchAll(/^(?:import|export)[^;]*?from '([^']+)';/gm)].map((m) => m[1]);
  const modSrc = read('hooks', 'mod.mjs');
  // B3: shape.mjs (the Read head + outline plan) joins the mod's imports.
  // B6: diet.mjs (the tool-pool diet's decisions) joins them.
  // B8: compat.mjs (component states, verdicts, the breaker) joins them.
  // B7: compact.mjs (the compaction answer: stubs, invariants, acceptance; pure, imports nothing).
  // B9: ledger.mjs (the agent ledger and the advice texts; pure, imports only telemetry.mjs).
  // B9b / B9c: keepalive.mjs (pure: telemetry.mjs and policy.mjs) and coldcut.mjs (pure: telemetry.mjs).
  // 0.4.0: foreground.mjs (items 3, 4: the fan-out and subagent-Bash decisions; pure, imports nothing).
  // 0.5.0 WP5 round 4a: modelcard.mjs (the learned model cards: pure; core, policy and telemetry only).
  assert.deepEqual(imports(modSrc), ['../lib/core.mjs', '../lib/shape.mjs', '../lib/diet.mjs', '../lib/policy.mjs', '../lib/compact.mjs', '../lib/ledger.mjs', '../lib/keepalive.mjs', '../lib/coldcut.mjs', '../lib/foreground.mjs', '../lib/lifecycle.mjs', '../lib/telemetry.mjs', '../lib/compat.mjs', '../lib/modelcard.mjs', '../lib/hints.mjs', '../lib/batch.mjs']);
  const fgs = stripComments(read('lib', 'foreground.mjs'));
  assert.doesNotMatch(fgs, /^import |^export [^;]* from /m, 'foreground.mjs imports nothing');
  assert.doesNotMatch(fgs, /\brequire\(|\bprocess\.|node:|\bimport\(|\bDate\.now\(|\$\./, 'foreground.mjs: pure (no engine, no clock)');
  const kal = stripComments(read('lib', 'keepalive.mjs'));
  // 0.4.6 fix 1 (RL F3): + ledger.mjs (goneNow; pure, imports only telemetry.mjs).
  assert.deepEqual([...new Set(imports(kal))], ['./telemetry.mjs', './policy.mjs', './ledger.mjs'], 'keepalive.mjs imports only telemetry.mjs, policy.mjs and ledger.mjs');
  assert.doesNotMatch(kal, /\brequire\(|\bprocess\.|node:|\bimport\(|\bDate\.now\(|\$\./, 'keepalive.mjs: pure (no engine, no clock)');
  const cld = stripComments(read('lib', 'coldcut.mjs'));
  assert.deepEqual([...new Set(imports(cld))], ['./telemetry.mjs'], 'coldcut.mjs imports only telemetry.mjs');
  assert.doesNotMatch(cld, /\brequire\(|\bprocess\.|node:|\bimport\(|\bDate\.now\(|\$\./, 'coldcut.mjs: pure (no engine, no clock)');
  const ldg = fs.readFileSync(path.join(ROOT, 'lib', 'ledger.mjs'), 'utf8');
  assert.deepEqual([...new Set(imports(ldg))], ['./telemetry.mjs'], 'ledger.mjs imports only telemetry.mjs');
  assert.doesNotMatch(ldg.replace(/^\s*\/\/.*$/gm, ''), /\bprocess\.|node:|\$\./, 'ledger.mjs is pure');
  const cpt = stripComments(read('lib', 'compact.mjs'));
  assert.doesNotMatch(cpt, /^import |^export [^;]* from /m, 'compact.mjs imports nothing');
  assert.doesNotMatch(cpt, /\brequire\(|\bprocess\.|node:|\bimport\(|\bDate\.now\(|\$\./, 'compact.mjs: pure (no engine, no clock)');
  // B8: compat.mjs is pure: core only.
  const cmp = stripComments(read('lib', 'compat.mjs'));
  assert.deepEqual([...new Set(imports(cmp))], ['./core.mjs'], 'compat.mjs imports only core.mjs');
  assert.doesNotMatch(cmp, /\brequire\(|\bprocess\.|node:|\bimport\(/, 'compat.mjs: pure');
  const core = stripComments(read('lib', 'core.mjs'));
  assert.deepEqual([...new Set(imports(core))], ['./policy.mjs'], 'core.mjs imports only policy.mjs');
  const pol = stripComments(read('lib', 'policy.mjs'));
  assert.doesNotMatch(pol, /^import |^export [^;]* from /m, 'policy.mjs imports nothing');
  const life = stripComments(read('lib', 'lifecycle.mjs'));
  assert.deepEqual([...new Set(imports(life))], ['./core.mjs', './policy.mjs'], 'lifecycle.mjs imports only core.mjs and the pure policy.mjs (0.5.0 WP3: teammateWindowCell uses makeCell)');
  // B2: rules.mjs (the rule-text composer) is pure as well and imports nothing.
  const rul = stripComments(read('lib', 'rules.mjs'));
  assert.doesNotMatch(rul, /^import |^export [^;]* from /m, 'rules.mjs imports nothing');
  // B5: telemetry.mjs (record builders, shared by the mod and stats) is pure: core and policy only.
  const tel = stripComments(read('lib', 'telemetry.mjs'));
  assert.deepEqual([...new Set(imports(tel))].sort(), ['./core.mjs', './policy.mjs']);
  // B3: shape.mjs (noise folding, the Bash view, the Read plan) is pure: core only.
  const shp = stripComments(read('lib', 'shape.mjs'));
  assert.deepEqual([...new Set(imports(shp))], ['./core.mjs'], 'shape.mjs imports only core.mjs');
  // B6: diet.mjs is pure and imports nothing.
  const dt = stripComments(read('lib', 'diet.mjs'));
  assert.doesNotMatch(dt, /^import |^export [^;]* from /m, 'diet.mjs imports nothing');
  for (const [name, src] of [['core.mjs', core], ['policy.mjs', pol], ['lifecycle.mjs', life], ['rules.mjs', rul], ['telemetry.mjs', tel], ['shape.mjs', shp], ['diet.mjs', dt]]) assert.doesNotMatch(src, /\brequire\(|\bprocess\.|node:|\bimport\(/, `${name}: pure`);
});

test('ctx.io seam: handlers.mjs reaches the file system, environment and clock only through ctx.io', () => {
  const src = stripComments(read('lib', 'handlers.mjs'));
  const imports = [...src.matchAll(/^import[\s\S]*?from '([^']+)';/gm)].map((m) => m[1]).sort();
  // B8: compat.mjs (component states) and selftest.mjs (the SessionStart canary's golden fixtures).
  // B7: compact.mjs (the PreCompact instructions and the keep-file text).
  // 0.4.0 item 6: reattach.mjs (the re-attach block and the constraint registry; pure, imports nothing).
  // 0.5.0 WP5 round 3: modelcard.mjs (pure: the learned class of a model's card file, read through ctx.io).
  assert.deepEqual(imports, ['./compact.mjs', './compat.mjs', './core.mjs', './lifecycle.mjs', './modelcard.mjs', './node-io.mjs', './policy.mjs', './reattach.mjs', './rules.mjs', './selftest.mjs', './shape.mjs', './telemetry.mjs', 'node:path']);
  const rat = stripComments(read('lib', 'reattach.mjs'));
  assert.doesNotMatch(rat, /^import |^export [^;]* from ['"]/m, 'reattach.mjs imports nothing');
  assert.doesNotMatch(rat, /\brequire\(|\bprocess\.|node:|\bimport\(|\bDate\.now\(|\$\./, 'reattach.mjs: pure');
  for (const bad of [/\bfs\./, /\bos\./, /\bprocess\.(env|cwd|platform)/, /\bDate\.now\(/, /\bnew Date\(\)/, /\bctx\.now\(/, /\bctx\.env\b/]) assert.doesNotMatch(src, bad, `handlers.mjs: ${bad}`);
  // Every io.* helper the handlers call gets ctx.io passed in.
  for (const m of src.matchAll(/(?<!\.)\bio\.(\w+)\(([^;]*)\)/g)) {
    // (sha256 is pure hashing; the context builders take the io object explicitly.)
    if (['nodeIo', 'resolveDataDir', 'configDir', 'loadConfig', 'sha256'].includes(m[1])) continue;
    // (B2: the loaders take an options object, `{ ..., io: ctx.io }`.)
    // (B4 review F9: pruneOld takes a keep predicate after ctx.io.)
    assert.match(m[2], /ctx\.io\)?\s*$|ctx\.io\)|\bio: ctx\.io \}$|ctx\.io, \w+$/, `io.${m[1]}(...) passes ctx.io`);
  }
  // The real I/O object carries every operation the chaos suite breaks.
  // (B2 review F9: readBytes, a bounded peek into a transcript.)
  // (B5 review F8: randomHex, the telemetry salt.)
  // (B8: readlink, /proc/<CLAUDE_PID>/exe for the Claude Code version.)
  assert.deepEqual([...io.IO_OPERATIONS].sort(), ['appendText', 'cwd', 'env', 'homedir', 'mkdirp', 'now', 'pidAlive', 'randomHex', 'readBytes', 'readStdin', 'readText', 'readdir', 'readlink', 'remove', 'rename', 'setTimes', 'sleep', 'stat', 'writeText', 'lstat'].sort()); // B7 review F14: lstat
});

test('no-external: tests read nothing outside the plugin folder and the temp folder (fixtures live in tests/fixtures)', () => {
  const dir = path.join(ROOT, 'tests');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.mjs'))) {
    const src = stripComments(fs.readFileSync(path.join(dir, f), 'utf8'));
    assert.doesNotMatch(src, /os\.homedir\(\)/, `${f}: no home folder`);
    assert.doesNotMatch(src, /process\.env\.(HOME|USERPROFILE|CLAUDE_CONFIG_DIR|CLAUDE_PLUGIN_DATA)/, `${f}: no real config or data folder`);
    if (f !== 'helpers.mjs') assert.doesNotMatch(src, /\{ \.\.\.process\.env/, `${f}: child processes get isolatedEnv()`);
    assert.doesNotMatch(src, /path\.(?:resolve|join)\(ROOT, '\.\.'/, `${f}: no path above the plugin folder (the marketplace check is plugin-v3/tools/check-marketplace.mjs)`);
  }
});

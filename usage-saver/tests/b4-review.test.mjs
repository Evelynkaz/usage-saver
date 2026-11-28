// B4 review fixes F1-F10 (B4 review fixes): one test or more per finding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as mod from '../hooks/mod.mjs';
import * as lc from '../lib/lifecycle.mjs';
import * as policy from '../lib/policy.mjs';
import * as h from '../lib/handlers.mjs';
import * as io from '../lib/node-io.mjs';
import * as profile from '../scripts/profile.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, readEvents, isolatedEnv, timed } from './helpers.mjs';
import { fake, capture, runStart, modLines } from './mod-fake.mjs';

const DATA = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const interactive = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
const headless = Object.freeze({ cwd: '/w', surface: null, isInteractive: false });
const SCRIPT = path.join(ROOT, 'scripts', 'profile.mjs');
// 0.5.0 (WP3): STANDARD sets no window; the tests that need the plugin's own one get it from the keep-window example overlay.
const KEEP = { '/data/policy.json': fs.readFileSync(path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json'), 'utf8') };

async function start(f, e = headless, now = 1_000_000) {
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const before = f.sets.length;
  const r = await runStart(hooks, f.$, e);
  assert.equal(r.sent[0], e, 'next gets the identical event');
  const lines = modLines(st, f.written);
  return { st, lines, sets: Object.fromEntries(f.sets.slice(before)), life: lines.filter((x) => x.component === 'lifecycle') };
}

function runScript(base, data, args, { env = {}, stdin } = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, '--data', data, ...args], { encoding: 'utf8', cwd: base, env: isolatedEnv(base, env), input: stdin, timeout: 30000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

// ---------------------------------------------------------------- F1

test('F1: off and disable say that switches already set stay until the process exits; USAGE says so; show lists what is in force in this process vs what the config asks for', () => {
  const base = tmpDir('ms-b4f1-');
  try {
    const data = path.join(base, 'data');
    fs.mkdirSync(data, { recursive: true });
    for (const action of ['off', 'disable']) {
      const r = runScript(base, data, [action]);
      assert.equal(r.code, 0, r.err);
      assert.ok(r.out.includes(profile.SWITCHES_STAY_NOTE), action);
    }
    assert.match(profile.SWITCHES_STAY_NOTE, /compaction window, countdown, suggestions, away recap, subagent TTL, progress summaries, mid-conversation system rows\) stay in force in running Claude Code sessions until that process exits; restart it to drop them/);
    // B5 review F15 reworded the off / disable lines; the restart note stays.
    assert.match(profile.USAGE, /Switches already set in a\s+running process stay until it exits/);
    assert.match(profile.USAGE, /switches already set stay until restart/);
    fs.rmSync(path.join(data, 'config.json'));
    // 0.5.0 (WP3): STANDARD sets no window; the config asks for it through the keep-window example overlay.
    fs.copyFileSync(path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json'), path.join(data, 'policy.json'));
    // A process (CLAUDE_PID 4242) whose mod set three switches and respected the user's TTL.
    write(path.join(data, 'state', 'mod-pid-4242.json'), JSON.stringify({ heartbeat: 1, pid: '4242', session: 's', atMs: 1, model: 'claude-haiku-5-5', isInteractive: false, switches: {
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: { action: 'set', value: '333000', result: 'set', rule: 'standard:r10-window' },
      CLAUDE_CODE_TOTAL_TOKENS_REMINDER: { action: 'set', value: 'off', result: 'set', rule: 'standard:base' },
      CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: { action: 'set', value: 'false', result: 'set', rule: 'standard:base' },
      CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: { action: 'respect', source: 'env', value: '1h' },
      // 0.4.0 item 1.
      CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES: { action: 'set', value: '1', result: 'set', rule: 'standard:v040-levers' },
    } }));
    const env = { CLAUDE_PID: '4242', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '333000', CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'off', CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false', CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '1h', CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES: '1' };
    const on = runScript(base, data, ['show'], { env });
    assert.equal(on.code, 0, on.err);
    assert.match(on.out, /CLAUDE_CODE_AUTO_COMPACT_WINDOW = 333000 {2}set by this plugin \(standard:r10-window\)/);
    assert.match(on.out, /CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL = 1h {2}yours \(env\): left alone/);
    assert.match(on.out, /CLAUDE_CODE_ENABLE_AWAY_SUMMARY = \(unset\) {2}not set/);
    assert.match(on.out, /the config now asks for: CLAUDE_CODE_AUTO_COMPACT_WINDOW=333000, CLAUDE_CODE_TOTAL_TOKENS_REMINDER=off, CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false, CLAUDE_CODE_ENABLE_AWAY_SUMMARY=0, CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES=1/);
    assert.match(on.out, /CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES = 1 {2}set by this plugin \(standard:v040-levers\)/);
    assert.match(on.out, /CLAUDE_CODE_MODEL_CAPABILITIES = \(unset\) {2}not set/);
    assert.match(on.out, /differs: CLAUDE_CODE_ENABLE_AWAY_SUMMARY\./);
    runScript(base, data, ['off']);
    const off = runScript(base, data, ['show'], { env });
    assert.match(off.out, /the config now asks for: nothing \(profile off\)/);
    assert.match(off.out, /differs: CLAUDE_CODE_AUTO_COMPACT_WINDOW, CLAUDE_CODE_TOTAL_TOKENS_REMINDER, CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES\. A running process keeps what its start decided/);
    const none = runScript(base, data, ['show']);
    assert.match(none.out, /this Claude Code process: unknown \(no CLAUDE_PID/);
  } finally {
    rm(base);
  }
  const readme = ''; // public copy: the old README is not shipped
  const sec = readme.slice(readme.indexOf('### Session switches'), readme.indexOf('### The policy table'));
  // public copy: a pin of the old README (removed)
  // public copy: a pin of the old README (removed)
  // public copy: a pin of the old README (removed)
  // public copy: a pin of the old README (removed)
});

// ---------------------------------------------------------------- F2

const ATTACKS = [
  'x` !`echo PWNED1`',
  'x\nUSAGE_SAVER_ARGS\necho PWNED2 > pwned2',
  'show $(touch pwned3)',
  'show `touch pwned4`',
  'cell --name "a`b`c" ; touch pwned5',
  `set-cell --name ${'a'.repeat(100000)} rules.level=full`,
];

function commandFake(runImpl) {
  const f = fake({ env: DATA, hookEnv: { CLAUDE_PID: '4242', CLAUDE_PLUGIN_DATA: '/data' } });
  const runs = [];
  f.$.process.run = async (argv, init) => {
    runs.push({ argv, init });
    return runImpl ? runImpl(argv, init) : { exitCode: 0, stdout: 'shown\n', stderr: '' };
  };
  return { f, runs };
}

test('F2: the mod serves /usage-saver:profile: argv without a shell, the arguments verbatim on stdin, the answer shown to the person only; other commands pass unchanged', async () => {
  mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  for (const args of ATTACKS) {
    const { f, runs } = commandFake();
    let nexted = 0;
    const r = await hooks['command.run'](f.$, Object.freeze({ command: 'usage-saver:profile', args, origin: { kind: 'composer' } }), async () => (nexted++, { text: 'markdown ran' }));
    assert.equal(nexted, 0, 'the markdown command never runs');
    assert.deepEqual(r, { text: 'shown', isTextDisplayOnly: true, exitCode: 0 });
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0].argv, ['node', '/plugin/scripts/profile.mjs', '--plugin-data', '/data', '--args-stdin']);
    assert.ok(!runs[0].argv.some((a) => /^(ba|z|)sh$|^-c$/.test(a)), 'no shell in the vector');
    assert.equal(runs[0].init.stdin, args, 'the arguments, byte for byte');
    assert.equal(runs[0].init.env.CLAUDE_PID, '4242');
  }
  // Another command: passed on unchanged, nothing run.
  const { f, runs } = commandFake();
  const other = Object.freeze({ command: 'compact', args: 'x', origin: { kind: 'composer' } });
  const seen = [];
  const res = { text: 'compacted' };
  assert.equal(await hooks['command.run'](f.$, other, async (e) => (seen.push(e), res)), res);
  assert.equal(seen[0], other, 'the identical event');
  assert.equal(runs.length, 0);
  assert.equal(mod.PROFILE_COMMAND, 'usage-saver:profile');
});

test('F2: a failing run answers with the reason (no markdown fallback, nothing through a shell) and is logged; the exit code is the script\'s, bounded to 0-255', async () => {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const { f } = commandFake(() => Promise.reject(new Error('spawn node ENOENT')));
  let nexted = 0;
  const r = await hooks['command.run'](f.$, Object.freeze({ command: 'usage-saver:profile', args: 'show', origin: { kind: 'composer' } }), async () => (nexted++, {}));
  assert.equal(nexted, 0);
  assert.equal(r.exitCode, 1);
  assert.equal(r.isTextDisplayOnly, true);
  assert.match(r.text, /could not run \(spawn node ENOENT\)\. Nothing ran through a shell/);
  const errs = modLines(st, f.written).filter((x) => x.component === 'error');
  assert.equal(errs[0].action, 'command.run');
  const { f: f2 } = commandFake(() => ({ exitCode: 300, stdout: '', stderr: 'boom\n' }));
  assert.deepEqual(await hooks['command.run'](f2.$, Object.freeze({ command: 'usage-saver:profile', args: '' }), async () => ({})), { text: 'boom', isTextDisplayOnly: true, exitCode: 1 });
});

test('F2: the attack strings, handed to the real script the way the mod hands them (argv, stdin, no shell), run nothing and write nothing', () => {
  const base = tmpDir('ms-b4f2-');
  try {
    const data = path.join(base, 'data');
    fs.mkdirSync(data, { recursive: true });
    for (const args of ATTACKS) {
      const t0 = Date.now();
      const r = spawnSync('node', [SCRIPT, '--plugin-data', data, '--args-stdin'], { input: args, encoding: 'utf8', cwd: base, env: isolatedEnv(base), timeout: 30000 });
      assert.ok(Date.now() - t0 < 15000, 'answers fast, also on a very long input');
      assert.notEqual(r.status, null, 'exited');
      assert.doesNotMatch(r.stdout + r.stderr, /PWNED\d/, 'no echo ran');
    }
    for (const f of fs.readdirSync(base)) assert.ok(['data', 'home'].includes(f), `no stray file: ${f}`);
    assert.deepEqual(fs.readdirSync(data), [], 'nothing written (every attack is refused as arguments)');
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- F3

test('F3: a reload re-sets only what was in force at session start; a fixed switch (TTL, countdown) only after a confirmed set', () => {
  const prior = { session: 's1', switches: {
    CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: { action: 'set', value: '1h', result: 'not-set', note: 'the session-start deadline passed first' },
    CLAUDE_CODE_TOTAL_TOKENS_REMINDER: { action: 'set', value: 'off', result: 'unconfirmed' },
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: { action: 'set', value: '433000', result: 'unconfirmed' },
    CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: { action: 'set', value: 'false', result: 'denied' },
    CLAUDE_CODE_ENABLE_AWAY_SUMMARY: { action: 'kept', value: '0', result: 'set' },
  } };
  const d = Object.fromEntries(lc.decideSwitches({ env: {}, settings: {}, prior, sessionId: 's1' }).map((x) => [x.name, x]));
  assert.deepEqual([d.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL.action, d.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL.note], ['carried', 'not in force at session start'], 'TTL 1h never set at start: not set by a reload');
  assert.equal(d.CLAUDE_CODE_TOTAL_TOKENS_REMINDER.action, 'carried', 'a fixed switch needs a confirmed set');
  assert.equal(d.CLAUDE_CODE_AUTO_COMPACT_WINDOW.action, 're-set', 'unconfirmed is enough for the window');
  assert.equal(d.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION.action, 'carried');
  assert.equal(d.CLAUDE_CODE_ENABLE_AWAY_SUMMARY.action, 're-set', 'kept from earlier, in force');
  // `kept` carries the result of the set that put the value in force, so a fixed switch stays re-settable.
  const kept = lc.decideSwitches({ env: { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '1h' }, settings: {}, prior: { session: 's1', switches: { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: { action: 'set', value: '1h', result: 'set' } } }, sessionId: 's1' }).find((x) => x.name === 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL');
  assert.deepEqual([kept.action, kept.result], ['kept', 'set']);
  const again = lc.decideSwitches({ env: {}, settings: {}, prior: { session: 's1', switches: { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: kept } }, sessionId: 's1' }).find((x) => x.name === 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL');
  assert.equal(again.action, 're-set');
});

// ---------------------------------------------------------------- F4

test('F4: a repeated group holding an alternation or a quantifier is refused at any nesting depth (and, B3 review F6, every group and quantifier but .* / .+)', () => {
  // (B3 review F6 project decision: user patterns use the safe-subset matcher; groups, ?, {n,m}, letter escapes and quantifiers on anything but . are refused)
  for (const bad of ['((a|aa))+$', '(?:(?:a|aa))+$', '((a)|(aa))+$', '((a+))+$', '(a+)+', '(x*y)*', '(a|aa)+$', '(x|xy){2,}', '(a{2})+', '(?<n>a+)+', '(a|b)*?', '(((x|y)))*', '(a|aa)?', '(ab)+', '^\\s*(POC|CONTROL):', 'hunter-[a-z][a-z0-9-]*', '[(|+]+']) {
    assert.ok(policy.checkSafeRegex(bad, 200, { allowEmptyMatch: true }), bad);
  }
  for (const ok of ['^hunter-finder$', 'review|verif|critic', '^m[1-5]-', 'hunter-[a-z].*', '[(|+]', '\\(a|b\\)', '[|+].+']) {
    assert.equal(policy.checkSafeRegex(ok, 200, { allowEmptyMatch: true }), null, ok);
  }
});

test('F4: every pattern the shipped files and the example overlay use matches 200-char adversarial names in under 50 ms', () => {
  const pats = new Set();
  const walk = (o, key) => {
    if (typeof o === 'string' && /Regex$|^agentType$|^name$/.test(key || '') && o !== '') pats.add(o);
    else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) walk(v, k);
  };
  walk(DEFAULTS);
  for (const f of ['policy.standard.json', 'policy.strong.json', path.join('examples', 'team-workflow.overlay.json'), path.join('examples', 'max-measured.overlay.json')]) walk(JSON.parse(fs.readFileSync(path.join(ROOT, 'config', f), 'utf8')));
  assert.ok(pats.size >= 7, [...pats].join(' '));
  const names = ['a'.repeat(200), 'hunter-'.repeat(28) + 'xxxx', '-'.repeat(200), 'review'.repeat(33) + 'xx', 'm1-'.repeat(66) + 'xx', ' '.repeat(199) + '!', 'POC'.repeat(66) + 'xx', 'mythos'.repeat(33) + 'xx', 'aa|'.repeat(66) + 'xx'];
  for (const p of pats) {
    assert.equal(policy.checkSafeRegex(p, 200, { allowEmptyMatch: true }), null, `${p} is accepted`);
    // B3 review F6: run by the safe matcher (never a RegExp).
    // 0.4.5 fix round 2 (FS12): the idle bound; over it the loaded bound and one re-run (tests/helpers.mjs timed)
    for (const n of names) timed(50, `${p} on ${n.slice(0, 12)}...`, () => policy.regexTest(p, n));
  }
});

// ---------------------------------------------------------------- F5, F6, F7, F8, F10 through the real mod

test('F5: a value another live Claude Code process set with this plugin is tagged inherited (logged), not respected as the user\'s, and left alone', async () => {
  const other = { heartbeat: 1, pid: '777', session: 'parent', atMs: 1, switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: { action: 'set', value: '333000', result: 'set' }, CLAUDE_CODE_TOTAL_TOKENS_REMINDER: { action: 'set', value: 'off', result: 'set' } } };
  const f = fake({ env: { ...DATA, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '333000', CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'off' }, files: { ...KEEP, '/data/state/mod-pid-777.json': JSON.stringify(other) } });
  const r = await start(f);
  assert.deepEqual(Object.keys(r.sets).sort(), ['CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES', 'CLAUDE_CODE_ENABLE_AWAY_SUMMARY', 'CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION']);
  const inh = r.life.filter((x) => x.action === 'inherited');
  assert.deepEqual(inh.map((x) => `${x.name}:${x.source}`), ['CLAUDE_CODE_AUTO_COMPACT_WINDOW:process 777', 'CLAUDE_CODE_TOTAL_TOKENS_REMINDER:process 777']);
  assert.equal(r.life.filter((x) => x.action === 'respected-user-value').length, 0);
  // A value that differs from the other process's is the user's.
  const g = fake({ env: { ...DATA, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250000' }, files: { ...KEEP, '/data/state/mod-pid-777.json': JSON.stringify(other) } });
  const s = await start(g);
  assert.deepEqual(s.life.filter((x) => x.action === 'respected-user-value').map((x) => x.name), ['CLAUDE_CODE_AUTO_COMPACT_WINDOW']);
  // A process /proc shows gone does not count (here /proc works: this process's own stat is readable).
  const procFiles = { ...KEEP, '/proc/4242/stat': '4242 (claude) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 99999 0 0', '/data/state/mod-pid-777.json': JSON.stringify(other) };
  const k = fake({ env: { ...DATA, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '333000' }, files: procFiles });
  assert.deepEqual((await start(k)).life.filter((x) => x.action === 'respected-user-value').map((x) => x.name), ['CLAUDE_CODE_AUTO_COMPACT_WINDOW'], 'pid 777 has no /proc entry: gone, so the value is the user\'s');
  assert.deepEqual(lc.otherProcessValues({ heartbeats: [{ pid: '777', hb: other, alive: null }, { pid: '4242', hb: other, alive: true }], ownPid: '4242', env: { CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'off' } }), { CLAUDE_CODE_TOTAL_TOKENS_REMINDER: '777' });
});

test('F6: CLAUDE_AUTOCOMPACT_PCT_OVERRIDE / DISABLE_AUTO_COMPACT keep the window, the prompt-cache TTL variables keep the TTL (the user\'s choice, source env (related))', async () => {
  for (const [name, value] of [['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', '70'], ['DISABLE_AUTO_COMPACT', '1']]) {
    const r = await start(fake({ env: { ...DATA, [name]: value }, files: KEEP }));
    assert.equal(r.sets.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined, name);
    assert.deepEqual(r.life.filter((x) => x.action === 'respected-user-value').map((x) => x.source), [`env (related): ${name}`]);
  }
  for (const name of ['ENABLE_PROMPT_CACHING_1H', 'ENABLE_PROMPT_CACHING_1H_BEDROCK', 'FORCE_PROMPT_CACHING_5M']) {
    const r = await start(fake({ env: { ...DATA, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1', [name]: '1' }, files: KEEP }), interactive);
    assert.equal(r.sets.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL, undefined, name);
    assert.ok(r.life.some((x) => x.action === 'respected-user-value' && x.source === `env (related): ${name}`), name);
  }
  assert.deepEqual([...lc.RELATED_NAMES].sort(), ['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'CLAUDE_CODE_DISABLE_1M_CONTEXT', 'CLAUDE_CODE_PROMPT_CACHE_TTL', 'DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT', 'DISABLE_PROMPT_CACHING', 'ENABLE_PROMPT_CACHING_1H', 'ENABLE_PROMPT_CACHING_1H_BEDROCK', 'FORCE_PROMPT_CACHING_5M']);
  // Each is read by a literal $.env.get on its own line (authoring rule M0.1), and never set (0.5.0 `ttl.main`: but the
  // main cache lifetime variable, which the plugin sets itself from that knob by one literal line of its own).
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  for (const n of lc.RELATED_NAMES) {
    assert.equal(src.split('\n').filter((l) => l.includes(`$.env.get('${n}')`)).length, 1, n);
    if (n !== 'CLAUDE_CODE_PROMPT_CACHE_TTL') assert.ok(!src.includes(`$.env.set('${n}'`), n);
  }
});

// 0.5.0 WP5 D3 (round 3): was "a main model the table does not know, or none, leaves the window unset (not-applied, "the main
// model is not known")". No model is refused for its name: the policy's own value for the cell applies (433000 here: the
// overlay's base rule; an unknown model matches no class rule), Claude Code caps it at the model's window.
test('F7: a main model the price table does not know, or none, gets the policy\'s base window for its cell (433000 here), reason "the main session cell"; a known one gets its value', async () => {
  for (const model of ['claude-unknown-9', null]) {
    const r = await start(fake({ env: DATA, model, files: KEEP }));
    assert.equal(r.sets.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '433000', String(model));
    assert.equal(r.life.find((x) => x.action === 'applied').windowReason, 'the main session cell');
    assert.equal(r.life.find((x) => x.action === 'not-applied' && x.name === 'CLAUDE_CODE_AUTO_COMPACT_WINDOW'), undefined);
    assert.equal(r.sets.CLAUDE_CODE_TOTAL_TOKENS_REMINDER, 'off', 'the other switches still apply');
  }
  assert.equal((await start(fake({ env: DATA, model: 'claude-opus-5-5', files: KEEP }))).sets.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '433000');
});

test('F10: with agent teams on the process window is the teammate value of the long-agent classes (433000), even under an r10 main; the reason is logged', async () => {
  const teams = await start(fake({ env: { ...DATA, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' }, model: 'claude-haiku-5-5', files: KEEP }), interactive);
  assert.equal(teams.sets.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '433000');
  const applied = teams.life.find((x) => x.action === 'applied');
  assert.equal(applied.windowReason, 'agent teams on: the teammate window of the long-agent classes (r025)');
  assert.equal(applied.rules.CLAUDE_CODE_AUTO_COMPACT_WINDOW, 'policy.json:keep-window-0.4.6'); // 0.5.0: was standard:base
  const solo = await start(fake({ env: DATA, model: 'claude-haiku-5-5', files: KEEP }), interactive);
  assert.equal(solo.sets.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '333000');
  assert.equal(solo.life.find((x) => x.action === 'applied').windowReason, 'the main session cell');
  const userSet = await start(fake({ env: { ...DATA, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000' }, files: KEEP }), interactive);
  assert.equal(userSet.sets.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined, 'a user value still wins');
  // Unknown main model with teams on: the teammate value does not depend on it.
  assert.equal((await start(fake({ env: { ...DATA, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' }, model: null, files: KEEP }), interactive)).sets.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '433000');
  // An overlay rule for teammates moves it.
  const ov = await start(fake({ env: { ...DATA, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' }, files: { '/data/policy.json': JSON.stringify({ version: 1, rules: [{ id: 'mates', when: { kind: ['teammate'] }, set: { 'window.tokens': 500000 } }] }) } }), interactive);
  assert.equal(ov.sets.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '500000');
  assert.deepEqual(lc.windowChoice({ mainCell: { classSource: 'table' }, mainKnobs: { 'window.tokens': { value: 333000, source: 'r' } }, teams: false, teammateKnobs: null }), { value: 333000, rule: 'r', reason: 'the main session cell' });
});

test('F8: the process heartbeat holds the process start time (/proc/<pid>/stat field 22); mod-check compares it; freshness applies at resume too', async () => {
  const stat = '4242 (claude (x) y) S 1 4242 4242 0 -1 4194560 100 0 0 0 5 3 0 0 20 0 12 0 8675309 123456 789';
  assert.equal(lc.procStartOf(stat), '8675309');
  assert.equal(lc.procStartOf('garbage'), null);
  assert.equal(lc.procStartOf(null), null);
  const f = fake({ env: DATA, files: { '/proc/4242/stat': stat } });
  await start(f);
  assert.equal(JSON.parse(f.written['/data/state/mod-pid-4242.json']).procStart, '8675309');
  const hb = { heartbeat: 1, pid: '4242', atMs: 1000, procStart: '8675309', session: 's' };
  assert.equal(lc.heartbeatAlive(hb, { pid: '4242', procStart: '8675309', source: 'startup', sinceMs: 999999 }), true, 'the same process, however old the record');
  assert.equal(lc.heartbeatAlive(hb, { pid: '4242', procStart: '1', source: 'compact' }), false, 'a reused pid: another process');
  assert.equal(lc.heartbeatAlive({ ...hb, procStart: null }, { pid: '4242', procStart: null, source: 'resume', sinceMs: 999999 }), false, 'resume: freshness when start times are unknown');
  assert.equal(lc.heartbeatAlive({ ...hb, procStart: null }, { pid: '4242', procStart: null, source: 'compact', sinceMs: 999999 }), true);
  // Through the hook: a heartbeat with another start time is not this process.
  const base = tmpDir('ms-b4f8-');
  try {
    const data = path.join(base, 'data');
    write(path.join(data, 'state', 'mod-pid-4242.json'), JSON.stringify({ ...hb, atMs: 2_000_000, procStart: '1' }));
    const ioWith = (statText) => ({ ...io.nodeIo(), readText: (file) => (file === '/proc/4242/stat' ? statText : io.nodeIo().readText(file)) });
    const run = (statText) => h.runHook('mod-check', { session_id: 'sess-1', hook_event_name: 'SessionStart', source: 'compact', cwd: base }, h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, CLAUDE_PID: '4242' }, cfgDir: path.join(base, 'cfg'), home: base, now: () => 1_000_000, modCheck: { polls: 0, pollMs: 0 }, io: ioWith(statText) }));
    run(stat);
    run(stat.replace('8675309', '1'));
    assert.deepEqual(readEvents(data).filter((e) => e.component === 'lifecycle').map((e) => `${e.action}:${e.procStartMatched ?? ''}`), ['mod-missing:', 'mod-alive:true']);
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- F9

test('F9: the session-start prune keeps an old heartbeat of a live process and removes one of a dead process', () => {
  const base = tmpDir('ms-b4f9-');
  try {
    const data = path.join(base, 'data');
    const old = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    const live = write(path.join(data, 'state', `mod-pid-${process.pid}.json`), '{}');
    const dead = write(path.join(data, 'state', 'mod-pid-4194303.json'), '{}');
    const other = write(path.join(data, 'state', 'old-session', 'x.json'), '{}');
    for (const p of [live, dead, path.dirname(other)]) fs.utimesSync(p, old, old);
    const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base, io: { pidAlive: (pid) => String(pid) === String(process.pid) } });
    h.runHook('session-start', { session_id: 's', hook_event_name: 'SessionStart', source: 'startup', cwd: base }, ctx);
    assert.equal(fs.existsSync(live), true, 'a live process keeps its heartbeat');
    assert.equal(fs.existsSync(dead), false);
    assert.equal(fs.existsSync(path.dirname(other)), false);
    assert.equal(io.nodeIo().pidAlive(process.pid), true);
    assert.equal(io.nodeIo().pidAlive(4194303), false);
  } finally {
    rm(base);
  }
});

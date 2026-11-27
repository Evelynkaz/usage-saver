// B3 Bash shaping through the real PostToolUse hook: source views are never trimmed (the rule, tested
// command by command, for every kind); thresholds per policy cell (STANDARD 8k for every kind, STRONG tight
// 4k for agents only, overlays, profile off, kinds, exclude, blocked policy); G5 marker lines (the default and
// the example team overlay); stderr head and tail; the spill folder chain (config, agent scratch, session
// scratchpad, data) and its chaos (an unwritable scratchpad, nothing writable: the output passes unchanged).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as h from '../lib/handlers.mjs';
import * as c from '../lib/core.mjs';
import { ROOT, tmpDir, rm, write, readEvents, spillFileOf, withHunter } from './helpers.mjs';

let base;
let data;
let pad;
beforeEach(() => {
  base = tmpDir('ms-shape-');
  data = path.join(base, 'data');
  pad = path.join(base, 'sess', 'scratchpad');
  fs.mkdirSync(pad, { recursive: true });
  // The teammate's record, as the mod writes it at the spawn (the hooks read its kind and name from it).
  // 0.4.1 review (Opus F7): its spawn text named the hunter workflow (`hunter`).
  write(c.agentRecordPath(data, 'sess-1', 't1'), JSON.stringify(c.agentRecord({ sessionId: 'sess-1', agentId: 't1', subagentType: 'teammate', name: 'm1-parser', model: 'claude-opus-5-5', isTeammate: true, kind: 'teammate', hunter: true })));
});
afterEach(() => {
  try {
    fs.chmodSync(pad, 0o700);
  } catch (e) {
    // gone already
  }
  rm(base);
});

// 0.5.0 WP4: the hunter pack is off unless a case sets packOn (G5's pack-on assertions).
let packOn = false;
afterEach(() => {
  packOn = false;
});
const cfgText = (config) => (packOn ? JSON.stringify(withHunter(config)) : config === undefined ? undefined : JSON.stringify(config));
const ctxWith = (env = {}, config) => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...(cfgText(config) === undefined ? {} : { USAGE_SAVER_CONFIG: cfgText(config) }), ...env }, cfgDir: path.join(base, 'cfg'), home: base, now: () => 1_000_000 });
const KINDS = {
  main: { agent_id: undefined, agent_type: undefined },
  subagent: { agent_id: 'g1', agent_type: 'general-purpose' },
  teammate: { agent_id: 't1', agent_type: 'm1-parser' },
};
let n = 0;
const bash = (command, stdout, { who = 'subagent', stderr = '', env = {}, config, extra = {} } = {}) =>
  h.runHook('post-bash', { session_id: 'sess-1', cwd: base, scratchpad_dir: pad, tool_name: 'Bash', tool_use_id: `toolu_${++n}`, tool_input: { command }, tool_response: { stdout, stderr, interrupted: false, isImage: false }, ...KINDS[who], ...extra }, ctxWith(env, config));
const spillEvents = () => readEvents(data).filter((e) => e.component === 'spill');
const acted = (out) => !!(out && out.hookSpecificOutput && out.hookSpecificOutput.updatedToolOutput);

// `lines` lines of `width` chars each (no noise, no evidence): a plain log.
const log = (lines, width = 60) => Array.from({ length: lines }, (_, i) => `entry ${String(i).padStart(5, '0')} ${'.'.repeat(Math.max(0, width - 12))}`).join('\n') + '\n';
const code = log(600, 70).replace(/entry/g, 'int f');

// ---------------------------------------------------------------- source views (the rule)

test('source views are never trimmed, for every kind: viewers of source files, git output that shows code, diffs of source, searches over source', () => {
  const VIEWS = [
    'cat lib/vault.c',
    "sed -n '1,400p' app/server.py",
    'head -n 500 web/index.ts',
    'nl -ba Makefile',
    "awk 'NR<900' contracts/Token.sol",
    'tail -n 300 deploy/k8s.yaml',
    'less README.patch',
    'git diff',
    'git diff HEAD~3 -- lib/',
    'git -C /repo show HEAD',
    'git show HEAD:docs/guide.md',
    'git log -p -5',
    'git blame lib/vault.c',
    'git stash show -p',
    'git cat-file -p 1a2b3c',
    'git format-patch -1 --stdout',
    'diff -u old/vault.c new/vault.c',
    'diff -r old/ new/',
    'grep -rn withdraw .',
    'rg -n "fn withdraw"',
    'cd src && cat main.rs',
    'objdump -d ./mocked',
    'timeout 60 cat lib/vault.go',
  ];
  for (const who of Object.keys(KINDS)) {
    for (const cmd of VIEWS) {
      assert.equal(c.isSourceViewCommand(cmd, ['src', 'src-latest', 're', 'bin'], 'posix'), true, cmd);
      assert.deepEqual(bash(cmd, code, { who }), {}, `${who}: ${cmd}`);
    }
  }
  const skips = spillEvents().filter((e) => e.action === 'skip-source-view');
  assert.equal(skips.length, VIEWS.length * 3);
  assert.ok(skips.every((e) => typeof e.commandHash === 'string' && !('command' in e)), 'the command is never logged');
});

test('not source views (spilled when long): documents, logs, builds, tests, listings, git history without patches', () => {
  for (const cmd of ['cat notes/brief.md', 'cat build.log', 'make test', 'npm test 2>&1', 'pytest -q', 'cargo build', 'find . -name "*.o"', 'ls -laR', 'git log --oneline -200', 'git status', 'diff a.txt b.txt', 'journalctl -n 900']) {
    assert.equal(c.isSourceViewCommand(cmd, ['src'], 'posix'), false, cmd);
    assert.ok(acted(bash(cmd, log(900))), cmd);
  }
});

// ---------------------------------------------------------------- thresholds per cell

test('thresholds per cell: STANDARD 8k for main, subagents and teammates; STRONG tight 4k for agents, 8k for main', () => {
  const under = log(125, 63); // 8,000 chars
  const over = log(160, 63);
  assert.ok(under.length <= 8000 && over.length > 8000);
  for (const who of Object.keys(KINDS)) {
    assert.deepEqual(bash('make', under, { who }), {}, `${who}: at or under 8k passes`);
    assert.ok(acted(bash('make', over, { who })), `${who}: over 8k spills`);
  }
  const mid = log(90, 60); // ~5.4k
  const strong = { version: 2, profile: 'strong' };
  for (const who of ['subagent', 'teammate']) assert.ok(acted(bash('make', mid, { who, config: strong })), `STRONG ${who}: tight 4k`);
  assert.deepEqual(bash('make', mid, { who: 'main', config: strong }), {}, 'STRONG main: not tight (8k)');
  assert.deepEqual(bash('make', mid, { who: 'subagent' }), {}, 'STANDARD subagent: 8k');
  const evs = spillEvents().filter((e) => e.action === 'spill');
  const tightEv = evs.find((e) => e.tight === true);
  assert.equal(tightEv.threshold, 4000);
  assert.equal(tightEv.sources['shape.bash.tight'], 'strong:agents-tight');
  assert.equal(evs[0].threshold, 8000);
  assert.equal(evs[0].sources['shape.bash.minChars'], 'standard:base');
  // The cell is recorded: main (its variant unknown without the entry point), the subagent without an agent
  // record (taken as a one-shot), the teammate by its record.
  assert.deepEqual(evs.slice(0, 3).map((e) => e.cell.kind), ['main', 'subagent-oneshot', 'teammate']);
  // No spill under 8k for a main session, in either profile.
  assert.ok(evs.filter((e) => e.cell.kind === 'main').every((e) => e.chars > 8000));
});

test('thresholds per cell: profile off, disabled, kinds off, exclude, Bash shaping off, an overlay per name, noise off; the main kind from the entry point', () => {
  const big = log(400);
  assert.deepEqual(bash('make', big, { config: { version: 2, profile: 'off' } }), {});
  assert.deepEqual(bash('make', big, { env: { USAGE_SAVER_DISABLE: '1' } }), {});
  assert.deepEqual(bash('make', big, { config: { version: 2, kinds: { subagent: false } } }), {}, 'subagent off');
  assert.ok(acted(bash('make', big, { who: 'main', config: { version: 2, kinds: { subagent: false } } })), 'main still on');
  assert.deepEqual(bash('make', big, { who: 'teammate', config: { version: 2, exclude: { agentRegex: '^m1-' } } }), {});
  assert.deepEqual(bash('make', big, { config: { version: 2, shape: { bash: { enabled: false } } } }), {});
  write(path.join(data, 'policy.json'), JSON.stringify({ version: 1, rules: [{ id: 'wide', when: { kind: ['teammate'], name: '^m1-' }, set: { 'shape.bash.minChars': 50000 } }] }));
  assert.deepEqual(bash('make', big, { who: 'teammate' }), {}, 'the overlay raised m1-* to 50k');
  assert.ok(acted(bash('make', big, { who: 'subagent' })), 'others keep 8k');
  fs.rmSync(path.join(data, 'policy.json'));
  const noisy = Array.from({ length: 450 }, () => 'WARN: same line').join('\n') + '\n';
  assert.ok(acted(bash('make', noisy)), 'noise on (STANDARD): folded');
  assert.deepEqual(bash('make', noisy, { config: { version: 2, shape: { noise: false } } }), {}, 'noise off and under 8k: unchanged');
  const out = bash('make', big, { who: 'main', env: { CLAUDE_CODE_ENTRYPOINT: 'cli' } });
  assert.ok(acted(out));
  assert.equal(spillEvents().at(-1).cell.kind, 'main-interactive');
});

test('a policy layer or config.json that cannot be read: nothing is shaped, and the session gets one error', () => {
  write(path.join(data, 'policy.json'), '{ not json');
  assert.deepEqual(bash('make', log(400)), {});
  assert.deepEqual(bash('make', log(400), { who: 'main' }), {});
  const errs = readEvents(data).filter((e) => e.component === 'error' && e.action === 'shape-blocked');
  assert.equal(errs.length, 1);
});

// ---------------------------------------------------------------- G5 markers, stderr, interrupted

test('G5: marker lines survive a spill preview: POC:/CONTROL: by default; the example team overlay adds PATHCHECK, SAFETY-STOP, DONE R<n>, HANDOFF R<n>', () => {
  packOn = true;
  const L = [];
  for (let i = 1; i <= 700; i++) {
    if (i === 200) L.push('POC: drained 1000000');
    if (i === 300) L.push('PATHCHECK: withdraw() reached through /api/v1/withdraw');
    if (i === 400) L.push('SAFETY-STOP: refused to write outside scratch');
    if (i === 500) L.push('DONE R2 zone parser');
    if (i === 550) L.push('HANDOFF R3 next: m2-parser');
    if (i === 600) L.push('CONTROL: honest path 0');
    L.push(`run ${i} ${'.'.repeat(50)}`);
  }
  const text = L.join('\n');
  const view = (out) => out.hookSpecificOutput.updatedToolOutput.stdout;
  const markerSection = (v) => v.split('--- marker lines (line: text) ---\n')[1].split('\n---')[0];
  // With the hunter pack switched off, the team seat gets the default markers only.
  const plain = view(bash('./poc.sh', text, { who: 'teammate', config: { version: 2, rules: { packs: { hunter: { enabled: false, agentRegex: '^hunter-finder$', nameRegex: '', modelRegex: 'mythos' } } } } }));
  // 0.5.0 WP4: the default list without the pack is SAFETY-STOP: only (was POC:/CONTROL:, which the pack now brings).
  assert.match(markerSection(plain), /^402: SAFETY-STOP: refused to write outside scratch$/m);
  assert.doesNotMatch(markerSection(plain), /POC:|CONTROL:/, 'POC:/CONTROL: come from the hunter pack');
  assert.doesNotMatch(markerSection(plain), /PATHCHECK/, 'not a marker by default');
  const onMarks = markerSection(view(bash('./poc.sh', text)));
  assert.match(onMarks, /^200: POC: drained/m);
  assert.match(onMarks, /^605: CONTROL: honest path 0$/m);
  // 0.4.1 item 4: with the hunter pack enabled (the default), a team seat (m1..m5, r5-) gets the workflow's markers from
  // STANDARD itself.
  const seat = markerSection(view(bash('./poc.sh', text, { who: 'teammate' })));
  for (const re of [/^301: PATHCHECK:/m, /^402: SAFETY-STOP:/m, /^503: DONE R2 zone parser$/m, /^554: HANDOFF R3 next: m2-parser$/m]) assert.match(seat, re);
  assert.equal(spillEvents().at(-1).sources['shape.bash.markers'], 'standard:hunter-team-members');
  // Review Opus F7: another team's m1- seat (its spawn text without hunter words) keeps the default markers.
  write(c.agentRecordPath(data, 'sess-1', 't2'), JSON.stringify(c.agentRecord({ sessionId: 'sess-1', agentId: 't2', subagentType: 'teammate', name: 'm1-frontend', model: 'claude-opus-5-5', isTeammate: true, kind: 'teammate', hunter: false })));
  const other = markerSection(view(bash('./poc.sh', text, { extra: { agent_id: 't2', agent_type: 'm1-frontend' } })));
  assert.doesNotMatch(other, /PATHCHECK/, 'no hunter evidence: default markers');
  fs.copyFileSync(path.join(ROOT, 'config', 'examples', 'team-workflow.overlay.json'), path.join(data, 'policy.json'));
  const team = view(bash('./poc.sh', text, { who: 'teammate' }));
  const m = markerSection(team);
  for (const re of [/^200: POC:/m, /^301: PATHCHECK:/m, /^402: SAFETY-STOP:/m, /^503: DONE R2 zone parser$/m, /^554: HANDOFF R3 next: m2-parser$/m, /^605: CONTROL:/m]) assert.match(m, re);
  assert.equal(spillEvents().at(-1).sources['shape.bash.markers'], 'policy.json:team-members');
  // A verifier (hunter-* type) of the same workflow gets them too; a generic subagent keeps the default.
  const ver = view(bash('./poc.sh', text, { extra: { agent_id: 'v1', agent_type: 'hunter-verifier' } }));
  assert.match(markerSection(ver), /^301: PATHCHECK:/m);
  assert.doesNotMatch(markerSection(view(bash('./poc.sh', text))), /PATHCHECK/);
  // Without the overlay (0.4.1 item 4): a hunter-* agent still gets them from STANDARD.
  fs.rmSync(path.join(data, 'policy.json'));
  assert.match(markerSection(view(bash('./poc.sh', text, { extra: { agent_id: 'v2', agent_type: 'hunter-critic' } }))), /^301: PATHCHECK:/m);
  assert.equal(spillEvents().at(-1).sources['shape.bash.markers'], 'standard:hunter-workflow-markers');
});

test('stderr: its first and last lines are kept in the preview with their line numbers; an interrupted command passes whole', () => {
  const stderr = Array.from({ length: 200 }, (_, i) => `note ${i} from the compiler ${'w'.repeat(40)}`).join('\n') + '\nerror: linking failed with status 1\n';
  const out = bash('cargo build', log(500), { stderr });
  const v = out.hookSpecificOutput.updatedToolOutput.stdout;
  const file = spillFileOf(v);
  assert.match(v, /--- stderr: first and last lines not shown elsewhere \(line: text\) ---/);
  assert.match(v, /^502: note 0 from the compiler/m, 'the first stderr line (after --- stderr ---)');
  assert.match(v, /error: linking failed with status 1$/m, 'the last stderr line');
  assert.equal(out.hookSpecificOutput.updatedToolOutput.stderr, '', 'stderr is inside the preview and the file');
  const ev = spillEvents().at(-1);
  assert.equal(fs.readFileSync(file, 'utf8'), c.combineOutput(log(500), stderr));
  assert.equal(ev.stderrChars, stderr.length);
  const r = h.runHook('post-bash', { session_id: 'sess-1', ...KINDS.subagent, cwd: base, tool_name: 'Bash', tool_use_id: 'ti', tool_input: { command: 'sleep 9; make' }, tool_response: { stdout: log(500), stderr, interrupted: true } }, ctxWith());
  assert.deepEqual(r, {});
  assert.equal(spillEvents().at(-1).action, 'skip-interrupted');
});

// ---------------------------------------------------------------- where the file goes, and chaos

test('the spill file goes to the session scratchpad Claude Code names (never created by the plugin), else the data folder', () => {
  const first = bash('make', log(400));
  assert.ok(acted(first));
  let ev = spillEvents().at(-1);
  assert.equal(ev.where, 'scratchpad');
  assert.equal(path.dirname(spillFileOf(first.hookSpecificOutput.updatedToolOutput.stdout)), path.join(pad, 'usage-saver-spill'));
  // A scratchpad that does not exist, or a relative one: the data folder; nothing created there.
  const gone = path.join(base, 'nope', 'scratchpad');
  assert.ok(acted(bash('make', log(400), { extra: { scratchpad_dir: gone } })));
  ev = spillEvents().at(-1);
  assert.equal(ev.where, 'data');
  assert.equal(fs.existsSync(gone), false, 'the plugin never creates a scratchpad');
  assert.ok(acted(bash('make', log(400), { extra: { scratchpad_dir: 'rel/scratchpad' } })));
  assert.equal(spillEvents().at(-1).where, 'data');
  // useSessionScratchpad off: the data folder.
  assert.ok(acted(bash('make', log(400), { config: { version: 2, shape: { bash: { useSessionScratchpad: false } } } })));
  assert.equal(spillEvents().at(-1).where, 'data');
});

test('chaos: an unwritable scratchpad falls back to the data folder; with nothing writable the output passes unchanged and the error is logged', { skip: process.getuid && process.getuid() === 0 ? 'root ignores file modes' : false }, () => {
  fs.chmodSync(pad, 0o500);
  const out = bash('make', log(400));
  assert.ok(acted(out));
  const ev = spillEvents().at(-1);
  assert.equal(ev.where, 'data');
  const file = spillFileOf(out.hookSpecificOutput.updatedToolOutput.stdout);
  assert.equal(fs.readFileSync(file, 'utf8'), log(400));
  // The data folder's spill folder of this session is read-only too: nowhere to write.
  const dataSpill = path.dirname(file);
  fs.chmodSync(dataSpill, 0o500);
  try {
    const before = spillEvents().length;
    assert.deepEqual(bash('make', log(400)), {}, 'pass-through, unchanged');
    assert.equal(spillEvents().length, before, 'no spill event');
    const err = readEvents(data).filter((e) => e.component === 'error').at(-1);
    assert.equal(err.action, 'post-bash');
    assert.match(err.message, /EACCES|permission/i);
  } finally {
    fs.chmodSync(dataSpill, 0o700);
  }
});

// B8 reliability kit in the command hooks (lib/handlers.mjs): safe mode, the circuit breaker (a failure =
// one file; the trip = one exclusive file, one event, one notice), the SessionStart canary on a new version
// (power-on self-test; a broken install switches its component off), the notice line (systemMessage, shown
// once), hooks-only mode (mod-missing -> a mark; agents' texts drop the outline line), component states.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as h from '../lib/handlers.mjs';
import * as compat from '../lib/compat.mjs';
import { ROOT, tmpDir, rm, write, readEvents, bigOutput, hookInput, HUNTER_ON } from './helpers.mjs';

const OUT = bigOutput(600);
// 0.5.0 WP4: the hunter pack is off unless a case sets packOn (the spawn guard cases).
let packOn = false;
afterEach(() => {
  packOn = false;
});
// The full level carries the outline line (lite does not).
const FULL = JSON.stringify({ rules: { level: 'full' } });
function env0(extra = {}) {
  const base = tmpDir('ms-rel-');
  const data = path.join(base, 'data');
  fs.mkdirSync(data, { recursive: true });
  return { base, data, ...extra };
}
const ctxOf = (t, { env = {}, now, io, root } = {}) => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: t.data, ...(packOn ? { USAGE_SAVER_CONFIG: JSON.stringify(HUNTER_ON) } : {}), ...env }, cfgDir: path.join(t.base, 'cfg'), home: t.base, modCheck: { polls: 0, pollMs: 0 }, ...(now ? { now } : {}), ...(io ? { io } : {}), ...(root ? { root } : {}) });
const bash = (t, extra = {}) => hookInput({ cwd: t.base, session_id: 'sess-1', agent_id: undefined, agent_type: undefined, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: `toolu_${Math.random().toString(36).slice(2)}`, tool_input: { command: 'make test' }, tool_response: { stdout: OUT, stderr: '', interrupted: false }, ...extra });
const startIn = (t, extra = {}) => hookInput({ cwd: t.base, session_id: 'sess-1', agent_id: undefined, agent_type: undefined, hook_event_name: 'SessionStart', source: 'startup', model: 'claude-haiku-5-5', ...extra });
// A Claude Code process whose /proc/<pid>/exe names a version (the readlink of the hooks).
const atVersion = (v) => ({ readlink: (p) => (p === '/proc/4242/exe' ? `/hm/u/.local/share/claude/versions/${v}` : (() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); })()) });
const withIo = (ctx, over) => ((ctx.io = { ...ctx.io, ...over }), ctx);

test('safe mode in the hooks: the spawn guard and the Read refusal fallback are off; rules and spill act', () => {
  packOn = true;
  const t = env0();
  try {
    write(path.join(t.base, 'cfg', 'agents', 'hunter-verifier.md'), '---\nname: hunter-verifier\n---\n');
    const guard = hookInput({ cwd: t.base, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'You are hunter-verifier.' } });
    assert.equal(h.runHook('pre-agent', guard, ctxOf(t, { env: { USAGE_SAVER_PROFILE: 'standard' } })).hookSpecificOutput.permissionDecision, 'deny', 'control: standard denies');
    assert.deepEqual(h.runHook('pre-agent', { ...guard, session_id: 'sess-2' }, ctxOf(t, { env: { USAGE_SAVER_PROFILE: 'safe' } })), {}, 'safe: no guard');
    assert.deepEqual(h.runHook('pre-agent', { ...guard, session_id: 'sess-3' }, ctxOf(t, { env: { USAGE_SAVER_SAFE: '1' } })), {}, 'USAGE_SAVER_SAFE=1 over standard: no guard');
    const doc = write(path.join(t.base, 'GUIDE.md'), Array.from({ length: 900 }, (_, i) => (i % 30 === 0 ? `## Section ${i / 30}` : `line ${i} ${'x'.repeat(60)}`)).join('\n'));
    const read = hookInput({ cwd: t.base, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: doc } });
    const fb = JSON.stringify({ shape: { read: { refusalFallback: true } } });
    assert.equal(h.runHook('pre-read', read, ctxOf(t, { env: { USAGE_SAVER_CONFIG: fb } })).hookSpecificOutput.permissionDecision, 'deny', 'control: the fallback acts');
    assert.deepEqual(h.runHook('pre-read', { ...read, session_id: 'x2' }, ctxOf(t, { env: { USAGE_SAVER_CONFIG: fb, USAGE_SAVER_PROFILE: 'safe' } })), {}, 'safe: no Read refusal');
    const rules = h.runHook('session-start', startIn(t, { session_id: 'safe-1' }), ctxOf(t, { env: { USAGE_SAVER_PROFILE: 'safe' } }));
    assert.match(rules.hookSpecificOutput.additionalContext, /usage-saver plugin/, 'rules (class A) sent');
    const sp = h.runHook('post-bash', bash(t, { session_id: 'safe-1' }), ctxOf(t, { env: { USAGE_SAVER_PROFILE: 'safe' } }));
    assert.match(sp.hookSpecificOutput.updatedToolOutput.stdout, /^\[usage-saver\]/, 'spill (class A) acts');
  } finally {
    rm(t.base);
  }
});

test('circuit breaker in the hooks: three spill failures in a session (class A) -> one trip file, one event, one notice; then spill is off for that session only, logged once; it expires', () => {
  const t = env0();
  try {
    // Every spill folder fails: the hook throws "no spill folder could be written" -> runHook counts it.
    const failing = { writeText: (f, text, flag) => (path.basename(String(f)).startsWith('bash-') ? (() => { throw Object.assign(new Error('ENOSPC: no space'), { code: 'ENOSPC' }); })() : fs.writeFileSync(f, text, { encoding: 'utf8', flag: flag || 'w' })) };
    for (let i = 0; i < 3; i++) assert.deepEqual(h.runHook('post-bash', bash(t), withIo(ctxOf(t), failing)), {}, `failure ${i + 1}: the output passes unchanged`);
    const dir = path.join(t.data, 'state', 'sess-1', 'breaker', 'spill');
    assert.equal(fs.readdirSync(dir).filter(compat.isErrorFile).length, 3, 'one file per failure');
    const trip = JSON.parse(fs.readFileSync(path.join(dir, 'tripped.json'), 'utf8'));
    assert.equal(trip.errors, 3);
    assert.equal(trip.reason, 'ENOSPC', 'a code, never the message');
    const ev = readEvents(t.data);
    assert.equal(ev.filter((e) => e.component === 'breaker' && e.action === 'tripped' && e.componentId === 'spill').length, 1);
    assert.equal(fs.readdirSync(path.join(t.data, 'notices')).length, 1, 'a notice for the next session start');
    // Healthy disk again, same session: spill off (logged once); another session: on.
    assert.deepEqual(h.runHook('post-bash', bash(t), ctxOf(t)), {});
    assert.deepEqual(h.runHook('post-bash', bash(t), ctxOf(t)), {});
    const offs = readEvents(t.data).filter((e) => e.action === 'skip-off');
    assert.equal(offs.length, 1, `skip-off logged once per session: ${JSON.stringify(readEvents(t.data).map((e) => e.component + '/' + e.action))}`);
    assert.match(h.runHook('post-bash', bash(t, { session_id: 'sess-2' }), ctxOf(t)).hookSpecificOutput.updatedToolOutput.stdout, /^\[usage-saver\]/, 'another session is not affected');
    // The rules text of that session no longer promises saved output (spill off), and 25 h later the trip has expired.
    const later = ctxOf(t, { now: () => Date.now() + 25 * 3600 * 1000 });
    assert.match(h.runHook('post-bash', bash(t), later).hookSpecificOutput.updatedToolOutput.stdout, /^\[usage-saver\]/, 'expired: spill acts again');
  } finally {
    rm(t.base);
  }
});

test('circuit breaker, class B: two failures of the spawn guard trip it; a hook that cannot record its failure still passes the call', () => {
  packOn = true;
  const t = env0();
  try {
    write(path.join(t.base, 'cfg', 'agents', 'hunter-verifier.md'), '---\nname: hunter-verifier\n---\n');
    const guard = hookInput({ cwd: t.base, session_id: 'sess-1', hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'You are hunter-verifier.' } });
    // Two recorded failures (what runHook does with any exception of the handler).
    h.recordFailure(ctxOf(t), guard, 'spawn-guard', 'error');
    assert.equal(fs.existsSync(path.join(t.data, 'state', 'sess-1', 'breaker', 'spawn-guard', 'tripped.json')), false, 'one failure: not yet');
    h.recordFailure(ctxOf(t), guard, 'spawn-guard', 'error');
    assert.equal(fs.existsSync(path.join(t.data, 'state', 'sess-1', 'breaker', 'spawn-guard', 'tripped.json')), true, 'two (class B): tripped');
    assert.deepEqual(h.runHook('pre-agent', guard, ctxOf(t)), {}, 'the guard is off for the session');
    assert.equal(h.runHook('pre-agent', { ...guard, session_id: 'sess-9' }, ctxOf(t)).hookSpecificOutput.permissionDecision, 'deny', 'not in another session');
    // An unwritable state folder: nothing recorded, nothing thrown.
    const ro = withIo(ctxOf(t), { writeText: () => { throw Object.assign(new Error('EROFS'), { code: 'EROFS' }); }, mkdirp: () => { throw Object.assign(new Error('EROFS'), { code: 'EROFS' }); } });
    assert.equal(h.recordFailure(ro, { ...guard, session_id: 'sess-ro' }, 'spawn-guard', 'error'), null);
  } finally {
    rm(t.base);
  }
});

test('SessionStart canary: a version not seen before runs the self-test once (seen, selftest, canary/version-change); a broken install switches its component off on that version', () => {
  const t = env0();
  try {
    const c1 = withIo(ctxOf(t, { env: { CLAUDE_PID: '4242', USAGE_SAVER_CONFIG: FULL } }), atVersion('2.1.331'));
    const out = h.runHook('session-start', startIn(t), c1);
    assert.match(out.hookSpecificOutput.additionalContext, /usage-saver plugin/);
    const dir = path.join(t.data, 'compat', '2.1.331');
    assert.ok(fs.existsSync(path.join(dir, 'seen.json')));
    const stt = JSON.parse(fs.readFileSync(path.join(dir, 'selftest.json'), 'utf8'));
    assert.equal(stt.ok, true, JSON.stringify(stt.checks.filter((c) => !c.ok)));
    assert.equal(stt.checks.length, 20); // B7: + compaction-instructions, compaction-stub, window-skip; B9: + stale-wake-advice, refuse-once-rule, agent-note-rule; B9b/B9c: + keepalive-gate, cold-cut-gate // 0.5.0 WP4: + rules-generic
    const ev = readEvents(t.data).filter((e) => e.component === 'canary' && e.action === 'version-change');
    assert.equal(ev.length, 1);
    assert.deepEqual(ev[0].knownGood, [], '2.1.331: nothing known good, verify on first use');
    h.runHook('session-start', startIn(t, { session_id: 'sess-2' }), withIo(ctxOf(t, { env: { CLAUDE_PID: '4242', USAGE_SAVER_CONFIG: FULL } }), atVersion('2.1.331')));
    assert.equal(readEvents(t.data).filter((e) => e.action === 'version-change').length, 1, 'once per version');
    // A copy of the plugin whose lite text is damaged: the rules fixture fails on the new version.
    const copy = path.join(t.base, 'plugin');
    fs.cpSync(ROOT, copy, { recursive: true, filter: (src) => !src.includes(`${path.sep}tests${path.sep}`) && !src.endsWith(`${path.sep}tests`) });
    fs.writeFileSync(path.join(copy, 'config', 'rules', 'lite.txt'), 'damaged\n');
    const c3 = withIo(ctxOf(t, { env: { CLAUDE_PID: '4242' }, root: copy }), atVersion('2.1.999'));
    const o3 = h.runHook('session-start', startIn(t, { session_id: 'sess-3' }), c3);
    const tr = JSON.parse(fs.readFileSync(path.join(t.data, 'compat', '2.1.999', 'rules.tripped.json'), 'utf8'));
    assert.equal(tr.check, 'selftest');
    assert.equal(o3.hookSpecificOutput, undefined, 'rules off on that version: no text from a broken install');
    assert.match(o3.systemMessage || '', /switched off after a failed check: rules \(on Claude Code 2\.1\.999: selftest\)/, 'the person is told once');
    // The next start shows no notice again (taken), and rules stay off on that version until reset.
    const o4 = h.runHook('session-start', startIn(t, { session_id: 'sess-4' }), withIo(ctxOf(t, { env: { CLAUDE_PID: '4242' }, root: copy }), atVersion('2.1.999')));
    assert.equal(o4.systemMessage, undefined);
    assert.equal(o4.hookSpecificOutput, undefined);
  } finally {
    rm(t.base);
  }
});

test('notices: shown as ONE systemMessage line at the next session start (never at a compaction or for an agent), then removed; garbage notices are dropped', () => {
  const t = env0();
  try {
    const nd = path.join(t.data, 'notices');
    write(path.join(nd, '1-tool-remove.json'), JSON.stringify(compat.makeNotice({ id: 'tool-remove', scope: 'version', version: '2.1.331', reason: 'removed-tool-called', nowMs: 1 })));
    write(path.join(nd, '2-read.json'), 'garbage');
    const compact = h.runHook('session-start', startIn(t, { source: 'compact' }), ctxOf(t));
    assert.equal(compact.systemMessage, undefined, 'not at a compaction');
    const out = h.runHook('session-start', startIn(t, { session_id: 'n1' }), ctxOf(t));
    assert.match(out.systemMessage, /^usage-saver: switched off after a failed check: tool-remove \(on Claude Code 2\.1\.331: removed-tool-called\)/);
    assert.ok(out.hookSpecificOutput.additionalContext, 'the rules text still goes with it');
    assert.deepEqual(fs.readdirSync(nd), [], 'taken');
    assert.equal(h.runHook('session-start', startIn(t, { session_id: 'n2' }), ctxOf(t)).systemMessage, undefined, 'once');
  } finally {
    rm(t.base);
  }
});

test('hooks-only mode: mod-missing leaves a mark; agents of that session get no outline line (Read shaping is the mod\'s); a live heartbeat later removes the mark', () => {
  const t = env0();
  try {
    const mc = hookInput({ cwd: t.base, session_id: 'sess-1', agent_id: undefined, agent_type: undefined, hook_event_name: 'SessionStart', source: 'startup' });
    const before = h.runHook('subagent-start', hookInput({ cwd: t.base, session_id: 'sess-1', agent_id: 'ag1', agent_type: 'general-purpose' }), ctxOf(t, { env: { CLAUDE_PID: '4242', USAGE_SAVER_CONFIG: FULL } }));
    assert.match(before.hookSpecificOutput.additionalContext, /whole-file Read of a large document/, 'control: the outline line');
    h.runHook('mod-check', mc, ctxOf(t, { env: { CLAUDE_PID: '4242', USAGE_SAVER_CONFIG: FULL } }));
    const miss = readEvents(t.data).find((e) => e.action === 'mod-missing');
    assert.ok(miss);
    assert.deepEqual(miss.hooksOnly.off, ['read', 'switches', 'window', 'telemetry', 'tool-defer', 'tool-remove', 'skill-listing', 'compaction-stub', 'window-skip', 'advice', 'agent-note', 'refuse-once', 'keepalive', 'cold-cut', 'foreground', 'foreground-bash', 'connector-drop']); // B9: the three lifecycle components are the mod's; B9b / B9c two more; 0.4.0 the foreground rewrites; 0.4.1 the connector drop
    assert.ok(fs.existsSync(path.join(t.data, 'state', 'sess-1', 'hooks-only.json')));
    const after = h.runHook('subagent-start', hookInput({ cwd: t.base, session_id: 'sess-1', agent_id: 'ag2', agent_type: 'general-purpose' }), ctxOf(t, { env: { CLAUDE_PID: '4242', USAGE_SAVER_CONFIG: FULL } }));
    assert.doesNotMatch(after.hookSpecificOutput.additionalContext, /whole-file Read/, 'hooks-only: no outline line for agents');
    assert.match(after.hookSpecificOutput.additionalContext, /usage-saver plugin/, 'rules still sent');
    // The mod comes alive (a heartbeat of this process): the mark goes, the line is back.
    write(path.join(t.data, 'state', 'mod-pid-4242.json'), JSON.stringify({ heartbeat: 1, pid: '4242', session: 'sess-1', atMs: Date.now() + 5000, outcome: 'applied', switches: {} }));
    h.runHook('mod-check', { ...mc, source: 'resume' }, ctxOf(t, { env: { CLAUDE_PID: '4242', USAGE_SAVER_CONFIG: FULL } }));
    assert.equal(fs.existsSync(path.join(t.data, 'state', 'sess-1', 'hooks-only.json')), false);
    const back = h.runHook('subagent-start', hookInput({ cwd: t.base, session_id: 'sess-1', agent_id: 'ag3', agent_type: 'general-purpose' }), ctxOf(t, { env: { CLAUDE_PID: '4242', USAGE_SAVER_CONFIG: FULL } }));
    assert.match(back.hookSpecificOutput.additionalContext, /whole-file Read of a large document/);
  } finally {
    rm(t.base);
  }
});

test('engine version for the hooks: /proc/<CLAUDE_PID>/exe first, then the heartbeat; the inherited CLAUDE_CODE_EXECPATH is never used', () => {
  const t = env0();
  try {
    const c = withIo(ctxOf(t, { env: { CLAUDE_PID: '4242', CLAUDE_CODE_EXECPATH: '/x/versions/2.1.330' } }), atVersion('2.1.331'));
    assert.equal(h.engineVersion(c), '2.1.331');
    write(path.join(t.data, 'state', 'mod-pid-4242.json'), JSON.stringify({ heartbeat: 1, pid: '4242', atMs: 1, engine: { version: '2.1.329' } }));
    const noProc = withIo(ctxOf(t, { env: { CLAUDE_PID: '4242', CLAUDE_CODE_EXECPATH: '/x/versions/2.1.330' } }), { readlink: () => { throw new Error('no /proc'); } });
    assert.equal(h.engineVersion(noProc), '2.1.329');
    assert.equal(h.engineVersion(ctxOf(t, { env: { CLAUDE_CODE_EXECPATH: '/x/versions/2.1.330' } })), null, 'no pid: unknown (never the outer EXECPATH)');
  } finally {
    rm(t.base);
  }
});

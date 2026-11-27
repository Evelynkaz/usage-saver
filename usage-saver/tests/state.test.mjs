// B8 state suite (PLAN §9 R3 `state`, R2 "missing or corrupt = absent"): every state file the hooks and the
// mod read, missing, empty, truncated, binary, a directory, unreadable, or of an old or future schema ->
// the call passes or acts as with no state, never a throw; parallel hook processes on one session leave a
// consistent log, exactly one exclusive marker (spawn guard, version canary, breaker trip); a full disk and
// a read-only data folder pass every call through unchanged (nothing lost).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import * as h from '../lib/handlers.mjs';
import * as compat from '../lib/compat.mjs';
import * as mod from '../hooks/mod.mjs';
import * as profile from '../scripts/profile.mjs';
import { ROOT, tmpDir, rm, write, readEvents, bigOutput, bigMarkdown, hookInput, isolatedEnv, HUNTER_ON } from './helpers.mjs';
import { fake, capture, runStart, runSpawn, runStep, runTool } from './mod-fake.mjs';

const OUT = bigOutput(600);
// 0.5.0 WP4: the hunter pack is off unless a case sets packOn (the spawn guard cases).
let packOn = false;
afterEach(() => {
  packOn = false;
});
const CORRUPT = {
  empty: (f) => write(f, ''),
  truncated: (f) => write(f, '{"v":1,"at":17'),
  binary: (f) => fs.writeFileSync(f, Buffer.from([0, 255, 254, 0x7b, 0x22])),
  directory: (f) => fs.mkdirSync(f, { recursive: true }),
  'old schema': (f) => write(f, JSON.stringify({ v: 0, heartbeat: 0, at: 1, atMs: 1, untilMs: 9e15, component: 'spill', verdict: 'tripped' })),
  'future schema': (f) => write(f, JSON.stringify({ v: 99, heartbeat: 99, atMs: 1, untilMs: 9e15, component: 'spill', verdict: 'tripped' })),
  unreadable: (f) => {
    write(f, '{"v":1}');
    fs.chmodSync(f, 0o000);
  },
};
const ctxOf = (data, base, env = {}) => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, CLAUDE_PID: '4242', ...(packOn ? { USAGE_SAVER_CONFIG: JSON.stringify(HUNTER_ON) } : {}), ...env }, cfgDir: path.join(base, 'cfg'), home: base, modCheck: { polls: 0, pollMs: 0 } });
const at = (ctx, v = '2.1.331') => ((ctx.io = { ...ctx.io, readlink: (p) => (p === '/proc/4242/exe' ? `/x/versions/${v}` : (() => { throw new Error('ENOENT'); })()) }), ctx);

// The files, relative to the data folder, and the call whose answer must stay what it is without them.
const STATE_FILES = [
  ['state/sess-1/main/inject-once.json', 'rules-main'],
  ['state/sess-1/ag1/inject-once.json', 'rules-agent'],
  ['state/sess-1/ag1/compacted.json', 'rules-agent'],
  ['state/sess-1/agents/ag1.json', 'rules-agent'],
  ['state/mod-pid-4242.json', 'rules-agent'],
  ['state/sess-1/mod.json', 'rules-agent'],
  ['state/sess-1/hooks-only.json', 'rules-agent'],
  ['state/telemetry-salt', 'spill'],
  ['compat/2.1.331/seen.json', 'rules-main'],
  ['compat/2.1.331/spill.tripped.json', 'spill'],
  ['compat/2.1.331/rules.tripped.json', 'rules-main'],
  ['state/sess-1/breaker/spill/tripped.json', 'spill'],
  ['state/sess-1/breaker/rules/tripped.json', 'rules-agent'],
  ['state/sess-1/breaker/spawn-guard/tripped.json', 'guard'],
  ['notices/1-spill.json', 'rules-main'],
  ['plugin-root.json', 'rules-main'],
];
const CALLS = {
  'rules-main': ['session-start', (base) => hookInput({ cwd: base, agent_id: undefined, agent_type: undefined, hook_event_name: 'SessionStart', source: 'startup', model: 'claude-haiku-5-5' }), (o) => /usage-saver plugin/.test(o.hookSpecificOutput && o.hookSpecificOutput.additionalContext)],
  'rules-agent': ['subagent-start', (base) => hookInput({ cwd: base, agent_id: 'ag1', agent_type: 'general-purpose', hook_event_name: 'SubagentStart' }), (o) => /usage-saver plugin/.test(o.hookSpecificOutput && o.hookSpecificOutput.additionalContext)],
  spill: ['post-bash', (base) => hookInput({ cwd: base, agent_id: undefined, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_s', tool_input: { command: 'make' }, tool_response: { stdout: OUT, stderr: '', interrupted: false } }), (o) => /^\[usage-saver\]/.test(o.hookSpecificOutput && o.hookSpecificOutput.updatedToolOutput && o.hookSpecificOutput.updatedToolOutput.stdout)],
  guard: ['pre-agent', (base) => hookInput({ cwd: base, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'You are hunter-verifier.' } }), (o) => o.hookSpecificOutput && o.hookSpecificOutput.permissionDecision === 'deny'],
};

test('state files: each one missing, empty, truncated, binary, a directory, unreadable, old or future schema -> the call acts exactly as with no state (corrupt = absent), never a throw', () => {
  packOn = true;
  const rows = [];
  for (const [rel, call] of STATE_FILES) {
    for (const [mode, corrupt] of Object.entries(CORRUPT)) {
      const base = tmpDir('ms-state-');
      const data = path.join(base, 'data');
      try {
        write(path.join(base, 'cfg', 'agents', 'hunter-verifier.md'), '---\nname: hunter-verifier\n---\n');
        const file = path.join(data, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        corrupt(file);
        const [handler, input, acted] = CALLS[call];
        let out;
        assert.doesNotThrow(() => (out = h.runHook(handler, input(base), at(ctxOf(data, base)))), `${rel} ${mode}`);
        assert.ok(out && typeof out === 'object', `${rel} ${mode}`);
        // Corrupt = absent: the component acts (a trip or a marker that cannot be read is no trip, no marker).
        // (A once marker has no schema: any JSON object there means "the text was sent", so the old and
        // future shapes are markers and the repeat is skipped, as designed.)
        const marker = rel.endsWith('inject-once.json') && (mode === 'old schema' || mode === 'future schema');
        if (marker) assert.deepEqual(out, {}, `${rel} (${mode}): a marker, the text is not sent twice`);
        else if (!acted(out)) rows.push(`${rel} (${mode}) -> ${JSON.stringify(out).slice(0, 80)}`);
      } finally {
        try {
          fs.chmodSync(path.join(data, rel), 0o644);
        } catch (e) {
          // a directory or gone
        }
        rm(base);
      }
    }
  }
  // Documented exceptions: a once marker that is a directory or unreadable cannot tell "sent before", so the
  // text is sent (acts); none expected here. A heartbeat or hooks-only mark changes only the outline line.
  assert.deepEqual(rows, [], 'every corrupt state file is treated as absent');
});

test('state files the mod reads (diet.json, the effort decision, the Read marker, the process heartbeat, verdicts, breakers): corrupt = absent, the event passes or acts as fresh', async () => {
  for (const [mode, text] of Object.entries({ empty: '', truncated: '{"v":1,"mode":', binary: '\u0000ÿ', 'old schema': '{"v":0,"mode":"keep-list"}', 'future schema': '{"v":99,"heartbeat":99,"atMs":1,"untilMs":9e15,"component":"read","verdict":"tripped"}', array: '[]' })) {
    const files = {
      '/data/config.json': profile.applyChange(null, 'strong'),
      '/w/GUIDE.md': bigMarkdown(30, 25),
      '/data/state/sess-1/ag1/diet.json': text,
      '/data/state/sess-1/agents/ag1.effort.json': text,
      '/data/state/mod-pid-4242.json': text,
      '/data/state/sess-1/breaker/read/tripped.json': text,
      '/data/compat/2.1.330/read.tripped.json': text,
      '/data/state/telemetry-salt': text,
    };
    mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    const f = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data' }, files, dirs: { '/data/state/sess-1/breaker': [{ name: 'read', kind: 'dir' }], '/data/state/sess-1/breaker/read': [{ name: 'tripped.json', kind: 'file' }], '/data/compat/2.1.330': [{ name: 'read.tripped.json', kind: 'file' }] } });
    const s = await runStart(hooks, f.$);
    // B6 review F2: the first render tells which tools the engine keeps in front.
    await hooks['tool.describe'](f.$, Object.freeze({ tool: 'Skill', description: 'x'.repeat(300), provider: { plugin: 'engine', tier: 'core' } }), async () => ({ description: 'x' }));
    assert.equal(s.sent[0], s.e, mode);
    assert.equal(s.returned, s.result, mode);
    await runSpawn(hooks, f.$, Object.freeze({ tool_use_id: 't1', subagentType: 'general-purpose', prompt: 'p', description: 'd', background: false, fork: false }), { agentId: 'ag1', model: 'claude-haiku-5-5' });
    const off = await hooks['tool.offer'](f.$, Object.freeze({ tool: 'Skill', provider: { plugin: 'engine', tier: 'core' }, agentId: 'ag1', subagentType: 'general-purpose' }), async () => ({ isOffered: true }));
    assert.equal(off.isOffered, false, `${mode}: a corrupt diet.json is no decision: decided fresh (STRONG removes)`);
    const r = await runTool(hooks, f.$, Object.freeze({ tool: 'Read', file_path: '/w/GUIDE.md' }));
    assert.equal(r.sent[0].limit, 80, `${mode}: a corrupt trip record is no trip: Read shaping acts`);
    const e = Object.freeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'xhigh', messageCount: 3, agentId: 'ag1' });
    const st = await runStep(hooks, f.$, e);
    assert.equal(st.sent[0], e, `${mode}: a corrupt effort decision never changes a request`);
  }
});

function runHookProcess(base, data, name, input, env = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'scripts', 'hook.mjs'), name], { env: isolatedEnv(base, { USAGE_SAVER_DATA_DIR: data, ...(packOn ? { USAGE_SAVER_CONFIG: JSON.stringify(HUNTER_ON) } : {}), ...env }) });
    let out = '';
    p.stdout.on('data', (c) => (out += c));
    p.on('close', (code) => resolve({ code, out }));
    p.stdin.end(JSON.stringify(input));
  });
}

test('20 parallel hook processes on one session: a consistent log (every line parses), exactly one spawn-guard deny (exclusive marker), one rules text per agent', async () => {
  packOn = true;
  const base = tmpDir('ms-state-');
  const data = path.join(base, 'data');
  try {
    write(path.join(base, 'home', '.claude', 'agents', 'hunter-verifier.md'), '---\nname: hunter-verifier\n---\n');
    const guard = { session_id: 'par-1', cwd: base, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'You are hunter-verifier.' } };
    const res = await Promise.all(Array.from({ length: 20 }, () => runHookProcess(base, data, 'pre-agent', guard)));
    assert.ok(res.every((r) => r.code === 0));
    assert.equal(res.filter((r) => r.out.includes('"deny"')).length, 1, 'exactly one deny: the marker is created exclusively');
    const agents = await Promise.all(Array.from({ length: 20 }, (_, i) => runHookProcess(base, data, 'subagent-start', { session_id: 'par-1', agent_id: `a${i}`, agent_type: 'general-purpose', cwd: base, hook_event_name: 'SubagentStart' })));
    assert.ok(agents.every((r) => r.code === 0 && /usage-saver plugin/.test(r.out)));
    const lines = fs.readFileSync(path.join(data, 'events.jsonl'), 'utf8').split('\n').filter(Boolean);
    for (const l of lines) assert.doesNotThrow(() => JSON.parse(l), 'every log line is whole');
    for (let i = 0; i < 20; i++) assert.ok(fs.existsSync(path.join(data, 'state', 'par-1', `a${i}`, 'inject-once.json')), `one once marker per agent (a${i})`);
    assert.equal(lines.map((l) => JSON.parse(l)).filter((e) => e.component === 'rules' && e.action === 'injected').length, 20);
  } finally {
    rm(base);
  }
});

test('20 parallel failing hooks on one session: 20 failure files, exactly one breaker trip (file and event); 20 parallel starts on a new version: exactly one canary', async () => {
  const base = tmpDir('ms-state-');
  const data = path.join(base, 'data');
  try {
    // The spill folders cannot be written (the data folder's spill path is a file, no scratchpad): every
    // post-bash throws "no spill folder" inside the hook, which counts as a spill failure.
    write(path.join(data, 'spill'), 'a file where the folder belongs');
    const input = (i) => ({ session_id: 'par-2', cwd: base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: `toolu_${i}`, tool_input: { command: 'make' }, tool_response: { stdout: OUT, stderr: '', interrupted: false } });
    const res = await Promise.all(Array.from({ length: 20 }, (_, i) => runHookProcess(base, data, 'post-bash', input(i))));
    assert.ok(res.every((r) => r.code === 0 && r.out === '{}'), 'every output passes unchanged');
    const dir = path.join(data, 'state', 'par-2', 'breaker', 'spill');
    // At least the threshold's worth of failures was recorded; once the trip is visible a later process skips
    // the component instead of failing again (so fewer than 20 is the breaker working).
    const errs = fs.readdirSync(dir).filter(compat.isErrorFile).length;
    assert.ok(errs >= compat.THRESHOLD.A && errs <= 20, `${errs} failure files`);
    assert.ok(fs.existsSync(path.join(dir, 'tripped.json')));
    const ev = fs.readFileSync(path.join(data, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(ev.filter((e) => e.component === 'breaker' && e.action === 'tripped').length, 1, 'exactly one trip');
    // A new version seen by 20 session starts at once (the version from the process heartbeat: no /proc entry
    // for this pid): one seen.json, one self-test, one canary event.
    const pid = '999999';
    write(path.join(data, 'state', `mod-pid-${pid}.json`), JSON.stringify({ heartbeat: 1, pid, atMs: Date.now(), engine: { version: '2.1.555' } }));
    const starts = await Promise.all(Array.from({ length: 20 }, (_, i) => runHookProcess(base, data, 'session-start', { session_id: `par-3-${i}`, cwd: base, hook_event_name: 'SessionStart', source: 'startup', model: 'claude-haiku-5-5' }, { CLAUDE_PID: pid })));
    assert.ok(starts.every((r) => r.code === 0 && /usage-saver plugin/.test(r.out)));
    const ev2 = fs.readFileSync(path.join(data, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(ev2.filter((e) => e.component === 'canary' && e.action === 'version-change' && e.version === '2.1.555').length, 1, 'exactly one canary per version');
    assert.ok(JSON.parse(fs.readFileSync(path.join(data, 'compat', '2.1.555', 'selftest.json'), 'utf8')).ok);
  } finally {
    rm(base);
  }
});

test('disk full (every write ENOSPC) and a read-only data folder: every handler passes the call through or acts without state; post-bash never loses output', () => {
  const base = tmpDir('ms-state-');
  const data = path.join(base, 'data');
  try {
    const enospc = () => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    };
    const inputs = {
      'session-start': hookInput({ cwd: base, agent_id: undefined, hook_event_name: 'SessionStart', source: 'startup', model: 'claude-haiku-5-5' }),
      'subagent-start': hookInput({ cwd: base, agent_id: 'ag1', agent_type: 'general-purpose', hook_event_name: 'SubagentStart' }),
      'post-bash': hookInput({ cwd: base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_d', tool_input: { command: 'make' }, tool_response: { stdout: OUT, stderr: '', interrupted: false } }),
      'mod-check': hookInput({ cwd: base, agent_id: undefined, hook_event_name: 'SessionStart', source: 'startup' }),
      compact: hookInput({ cwd: base, hook_event_name: 'PreCompact', trigger: 'auto' }),
      'pre-agent': hookInput({ cwd: base, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'x' } }),
    };
    for (const [name, input] of Object.entries(inputs)) {
      const ctx = at(ctxOf(data, base));
      ctx.io = { ...ctx.io, writeText: enospc, appendText: enospc, mkdirp: enospc, rename: enospc };
      let out;
      assert.doesNotThrow(() => (out = h.runHook(name, input, ctx)), name);
      if (name === 'post-bash') assert.deepEqual(out, {}, 'no spill file can be written: the output passes whole');
      if (name.endsWith('-start')) assert.match(out.hookSpecificOutput.additionalContext, /usage-saver plugin/, `${name}: the text still goes (its marker is lost only)`);
    }
    // Read-only data folder, real file system.
    fs.mkdirSync(data, { recursive: true });
    fs.chmodSync(data, 0o500);
    for (const [name, input] of Object.entries(inputs)) {
      const out = h.runHook(name, input, at(ctxOf(data, base)));
      assert.ok(out && typeof out === 'object', name);
      if (name === 'post-bash') assert.deepEqual(out, {});
    }
  } finally {
    try {
      fs.chmodSync(data, 0o700);
    } catch (e) {
      // gone
    }
    rm(base);
  }
});

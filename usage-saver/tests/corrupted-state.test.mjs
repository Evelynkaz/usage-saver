// B8 corrupted-state run, end to end (PLAN §9 R7.8: "doctor green in a fresh session; then with a
// deliberately corrupted state folder and a broken config.json: still green or yellow, never a broken
// session"). One data folder with every kind of damage; every command hook as a real process, the mod's
// hooks on that folder's files, then the doctor as a process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as mod from '../hooks/mod.mjs';
import { ROOT, tmpDir, rm, write, bigOutput, isolatedEnv } from './helpers.mjs';
import { fake, capture, runStart, runSpawn, runStep, runTool } from './mod-fake.mjs';

function corrupt(data) {
  write(path.join(data, 'config.json'), '{broken');
  write(path.join(data, 'policy.json'), '[1,2');
  write(path.join(data, 'state', 'telemetry-salt'), 'zzzz');
  fs.writeFileSync(path.join(data, 'state', 'mod-pid-1.json'), Buffer.from([0, 255, 1]));
  write(path.join(data, 'state', 'sess-c', 'breaker', 'spill'), 'a file where a folder belongs');
  write(path.join(data, 'state', 'sess-c', 'main', 'inject-once.json'), '{"at":');
  fs.mkdirSync(path.join(data, 'state', 'sess-c', 'ag1', 'inject-once.json'), { recursive: true });
  write(path.join(data, 'state', 'sess-c', 'agents', 'ag1.json'), '\u0000');
  write(path.join(data, 'compat', '2.1.331', 'seen.json'), 'garbage');
  write(path.join(data, 'compat', '2.1.331', 'read.tripped.json'), '{"v":1,"component":"read"');
  write(path.join(data, 'compat', '2.1.331', 'rules.verified.json'), '{"v":99}');
  write(path.join(data, 'notices', '1-spill.json'), '{"v":1,"component":"spill","scope":"session","reason":"ENOSPC","atMs":1}');
  write(path.join(data, 'notices', '2-read.json'), 'garbage');
  fs.writeFileSync(path.join(data, 'events.jsonl'), Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 7919) % 256)));
  write(path.join(data, 'telemetry'), 'a file');
  write(path.join(data, 'spill'), 'a file');
  write(path.join(data, 'plugin-root.json'), '[');
}

test('corrupted state + broken config.json and policy.json: every command hook exits 0 with valid JSON (no rules or shaping while the config is unknown), the mod passes everything by identity, the doctor is YELLOW with fix lines in under 2 s', () => {
  const base = tmpDir('ms-corrupt-');
  const data = path.join(base, 'data');
  try {
    corrupt(data);
    const env = isolatedEnv(base, { USAGE_SAVER_DATA_DIR: data });
    const OUT = bigOutput(600);
    const calls = [
      ['session-start', { session_id: 'sess-c', cwd: base, hook_event_name: 'SessionStart', source: 'startup', model: 'claude-haiku-5-5' }],
      ['mod-check', { session_id: 'sess-c', cwd: base, hook_event_name: 'SessionStart', source: 'startup' }],
      ['subagent-start', { session_id: 'sess-c', agent_id: 'ag1', agent_type: 'general-purpose', cwd: base, hook_event_name: 'SubagentStart' }],
      ['post-bash', { session_id: 'sess-c', cwd: base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_c', tool_input: { command: 'make' }, tool_response: { stdout: OUT, stderr: '', interrupted: false } }],
      ['pre-read', { session_id: 'sess-c', cwd: base, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(base, 'GUIDE.md') } }],
      ['pre-agent', { session_id: 'sess-c', cwd: base, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'x' } }],
      ['compact', { session_id: 'sess-c', cwd: base, hook_event_name: 'PreCompact', trigger: 'auto' }],
      ['subagent-stop', { session_id: 'sess-c', agent_id: 'ag1', agent_type: '', cwd: base, hook_event_name: 'SubagentStop' }],
    ];
    for (const [name, input] of calls) {
      const p = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hook.mjs'), name], { input: JSON.stringify(input), encoding: 'utf8', env: { ...env, ...(name === 'mod-check' ? {} : {}) }, timeout: 40000 });
      assert.equal(p.status, 0, `${name}: ${p.stderr}`);
      if (name === 'compact') assert.equal(p.stdout, '');
      else {
        const out = JSON.parse(p.stdout);
        // The user's config cannot be read: no rules text, no spill (what they asked for is unknown).
        assert.equal(out.hookSpecificOutput, undefined, `${name}: nothing acts while config.json is broken`);
        if (name === 'session-start') assert.match(out.systemMessage, /switched off after a failed check: spill/, 'the valid notice is still shown, the garbage one dropped');
      }
    }
    assert.equal(fs.readdirSync(path.join(data, 'notices')).length, 0, 'notices taken');
    // The doctor: YELLOW (config and policy), never RED, fix lines, under 2 s.
    const t0 = Date.now();
    const d = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'doctor.mjs'), '--data', data, '--engine-version', '2.1.331', '--current-session', 'sess-c', '--json'], { encoding: 'utf8', env, timeout: 20000 });
    assert.ok(Date.now() - t0 < 2000 + 500, 'the doctor finishes in about 2 s at most (process start included)');
    assert.equal(d.status, 0, d.stderr);
    const rep = JSON.parse(d.stdout);
    assert.equal(rep.overall, 'YELLOW');
    assert.ok(rep.rows.find((r) => r.check === 'config').fix);
    assert.ok(rep.rows.find((r) => r.check === 'policy').fix);
    assert.ok(rep.ms < 2000);
  } finally {
    rm(base);
  }
});

test('corrupted state, the mod side: the same folder\'s files behind a fake engine: session start, spawn, request, Read pass by identity (config unknown: nothing acts)', async () => {
  const base = tmpDir('ms-corrupt-');
  const data = path.join(base, 'data');
  try {
    corrupt(data);
    const files = {};
    const walk = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, ent.name);
        if (ent.isDirectory()) walk(p);
        else files[`/data/${path.relative(data, p).split(path.sep).join('/')}`] = fs.readFileSync(p, 'latin1');
      }
    };
    walk(data);
    mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    const f = fake({ env: { HOME: '/h', USAGE_SAVER_DATA_DIR: '/data' }, files: { ...files, '/w/GUIDE.md': '# a\n' + 'x\n'.repeat(2000) } });
    const s = await runStart(hooks, f.$);
    assert.equal(s.sent[0], s.e);
    assert.equal(s.returned, s.result);
    assert.equal(f.sets.length, 0, 'no switch while config.json is broken');
    const sp = await runSpawn(hooks, f.$, Object.freeze({ tool_use_id: 't', subagentType: 'general-purpose', prompt: 'p', description: 'd', background: false, fork: false }), { agentId: 'ag1', model: 'claude-haiku-5-5' });
    assert.equal(sp.returned, sp.result);
    const e = Object.freeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3, agentId: 'ag1' });
    const st = await runStep(hooks, f.$, e);
    assert.equal(st.sent[0], e);
    const r = await runTool(hooks, f.$, Object.freeze({ tool: 'Read', file_path: '/w/GUIDE.md' }));
    assert.equal(r.sent[0].limit, undefined, 'Read not shaped while the config is unknown');
  } finally {
    rm(base);
  }
});

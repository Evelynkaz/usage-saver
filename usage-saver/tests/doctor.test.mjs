// B8 /usage-saver:doctor (scripts/doctor.mjs, PLAN §9 R5): green on a fresh data folder; yellow with exact
// fix lines on a tripped component, a broken config.json or policy.json, hooks-only mode; red only for a
// broken install or the hard rule; never throws on a corrupted state folder; under 2 s; no model call;
// `reset` clears trips and breakers; codes only, never a message or a secret.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as doctor from '../scripts/doctor.mjs';
import * as compat from '../lib/compat.mjs';
import * as lc from '../lib/lifecycle.mjs';
import { ROOT, tmpDir, rm, write, isolatedEnv, HUNTER_ON } from './helpers.mjs';

const run = (data, extra = [], env = {}) => doctor.diagnose({ args: doctor.parseArgs(['--data', data, ...extra]), env: { HOME: '/nonexistent-home', ...env } });
const levelOf = (d, check) => (d.rows.find((r) => r.check === check) || {}).level;

test('doctor on a fresh data folder: GREEN, every row ok or note, the components table, under 2 s, nothing written but a removed probe', () => {
  const base = tmpDir('ms-doc-');
  const data = path.join(base, 'data');
  fs.mkdirSync(data, { mode: 0o700 });
  try {
    const t0 = Date.now();
    const d = run(data, ['--engine-version', '2.1.330']);
    assert.ok(Date.now() - t0 < 2000, 'under 2 s');
    assert.equal(d.overall, 'GREEN', JSON.stringify(d.rows.filter((r) => r.level !== 'ok')));
    for (const check of ['node', 'claude code', 'plugin files', 'data folder', 'config', 'policy', 'profile', 'hard rule', 'self-test', 'errors (7 days)', 'doctor']) assert.ok(d.rows.some((r) => r.check === check), check);
    assert.equal(d.components.length, compat.COMPONENT_IDS.length);
    assert.equal(d.components.find((c) => c.id === 'spill').status, 'known-good');
    assert.deepEqual(fs.readdirSync(data), [], 'the writability probe is removed');
    const text = doctor.formatDoctor(d);
    assert.match(text, /^usage-saver doctor: GREEN \(Claude Code 2\.1\.330\)/);
    assert.match(text, /self-test\s+20\/20 golden fixtures/);
    // An unlisted version: still GREEN; the components say they verify on first use.
    const n = run(data, ['--engine-version', '2.1.331']);
    assert.equal(n.overall, 'GREEN');
    assert.equal(levelOf(n, 'verify on first use'), 'note');
    assert.equal(n.components.find((c) => c.id === 'tool-defer').status, 'unverified');
  } finally {
    rm(base);
  }
});

test('doctor: a tripped component, a breaker and a not-effective one are YELLOW with the exact reset line; reset clears them (this version and session, or --all-versions)', () => {
  const base = tmpDir('ms-doc-');
  const data = path.join(base, 'data');
  try {
    const now = Date.now();
    write(compat.verdictPath(data, '2.1.331', 'tool-remove', 'tripped'), JSON.stringify(compat.makeVerdict({ id: 'tool-remove', version: '2.1.331', verdict: 'tripped', nowMs: now, check: 'removed-tool-called' })));
    write(compat.verdictPath(data, '2.1.331', 'window', 'not-effective'), JSON.stringify(compat.makeVerdict({ id: 'window', version: '2.1.331', verdict: 'not-effective', nowMs: now, check: 'breakdown-read-back' })));
    write(compat.breakerTripPath(data, 'sess-1', 'spill'), JSON.stringify(compat.makeBreakerTrip({ id: 'spill', session: 'sess-1', nowMs: now, errors: 3, reason: 'ENOSPC' })));
    write(path.join(compat.breakerDir(data, 'sess-1', 'spill'), compat.errorFileName(now, 'a')), '{}');
    const d = run(data, ['--engine-version', '2.1.331', '--current-session', 'sess-1']);
    assert.equal(d.overall, 'YELLOW');
    for (const [id, status] of [['tool-remove', 'tripped'], ['window', 'not-effective'], ['spill', 'breaker']]) {
      const row = d.rows.find((r) => r.check === `component ${id}`);
      assert.ok(row, id);
      assert.equal(row.level, 'warn');
      assert.match(row.detail, new RegExp(`^${status}:`));
      assert.equal(row.fix.split(' ')[0] + ' ' + row.fix.split(' ')[1] + ' ' + row.fix.split(' ')[2], `/usage-saver:doctor reset ${id}`);
    }
    assert.equal(d.components.find((c) => c.id === 'spill').errors, 1);
    const out = doctor.reset({ dataDir: data, version: '2.1.331', session: 'sess-1', targets: ['tool-remove', 'spill'], all: false, allVersions: false });
    assert.ok(out.some((l) => /removed tripped of tool-remove on Claude Code 2\.1\.331/.test(l)));
    assert.ok(out.some((l) => /cleared the circuit breaker of spill in session sess-1/.test(l)));
    const after = run(data, ['--engine-version', '2.1.331', '--current-session', 'sess-1']);
    assert.equal(after.components.find((c) => c.id === 'tool-remove').status, 'unverified', 'verifies again on first use');
    assert.equal(after.components.find((c) => c.id === 'spill').status, 'unverified');
    assert.equal(after.components.find((c) => c.id === 'window').status, 'not-effective', 'not named: kept');
    doctor.reset({ dataDir: data, version: null, session: null, targets: [], all: true, allVersions: true });
    assert.equal(run(data, ['--engine-version', '2.1.331']).overall, 'GREEN');
  } finally {
    rm(base);
  }
});

test('doctor: broken config.json / policy.json are YELLOW (never a broken session) with the fix line; the hard rule broken is RED and exits 1', () => {
  const base = tmpDir('ms-doc-');
  const data = path.join(base, 'data');
  try {
    write(path.join(data, 'config.json'), '{broken');
    write(path.join(data, 'policy.json'), '[1,');
    const d = run(data, ['--engine-version', '2.1.330']);
    assert.equal(d.overall, 'YELLOW');
    assert.match(d.rows.find((r) => r.check === 'config').fix, /^fix the JSON of config\.json in the data folder, or move it away \(the profile defaults then apply\)$/);
    assert.match(d.rows.find((r) => r.check === 'policy').fix, /^\/usage-saver:profile reset --all/);
    fs.rmSync(path.join(data, 'config.json'));
    fs.rmSync(path.join(data, 'policy.json'));
    // A request record of this session sent with another effort than asked, governor off: RED.
    write(path.join(data, 'telemetry', 'sess-1', 'l-0.jsonl'), JSON.stringify({ t: 'req', v: 1, effort: 'high', effortAsked: 'xhigh' }) + '\n' + JSON.stringify({ t: 'req', v: 1, effort: 'medium', effortAsked: 'medium' }) + '\n');
    const red = run(data, ['--engine-version', '2.1.330', '--current-session', 'sess-1']);
    assert.equal(red.overall, 'RED');
    assert.match(red.rows.find((r) => r.check === 'hard rule').detail, /^1 of 2 requests/);
    const p = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'doctor.mjs'), '--data', data, '--current-session', 'sess-1', '--engine-version', '2.1.330'], { encoding: 'utf8', env: isolatedEnv(base) });
    assert.equal(p.status, 1, 'red exits 1');
    assert.match(p.stdout, /^usage-saver doctor: RED/);
  } finally {
    rm(base);
  }
});

test('doctor inside a session: the mod heartbeat of this process (ok) or hooks-only (warn, with what runs and what is off)', () => {
  const base = tmpDir('ms-doc-');
  const data = path.join(base, 'data');
  try {
    const pid = String(process.pid);
    const d0 = run(data, ['--engine-version', '2.1.330', '--current-session', 'sess-1'], { CLAUDE_PID: pid });
    assert.equal(levelOf(d0, 'mod'), 'warn', 'no heartbeat');
    write(path.join(data, 'state', 'sess-1', 'hooks-only.json'), JSON.stringify({ v: 1, atMs: Date.now() }));
    // 0.5.0 WP4: with the hunter pack on (off: "spawn guard (idle: no name pattern)")
    const d1 = run(data, ['--engine-version', '2.1.330', '--current-session', 'sess-1'], { CLAUDE_PID: pid, USAGE_SAVER_CONFIG: JSON.stringify(HUNTER_ON) });
    const row = d1.rows.find((r) => r.check === 'mod');
    assert.match(row.detail, /^hooks-only mode in this session: .*Running: rules, Bash spill, spawn guard\. Off: read, switches, window, telemetry, tool-defer, tool-remove, skill-listing, compaction-stub, window-skip, advice, agent-note, refuse-once, keepalive, cold-cut, foreground, foreground-bash, connector-drop/);
    assert.match(row.fix, /claude plugin validate --strict/);
    assert.equal(d1.components.find((c) => c.id === 'read').status, 'hooks-only');
    let procStart = null;
    try {
      const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      procStart = s.slice(s.lastIndexOf(')') + 1).trim().split(/\s+/)[19];
    } catch (e) {
      procStart = null;
    }
    write(path.join(data, 'state', `mod-pid-${pid}.json`), JSON.stringify({ heartbeat: 1, pid, procStart, session: 'sess-1', atMs: Date.now(), outcome: 'applied', events: [...lc.MOD_EVENTS], switches: {} }));
    const d2 = run(data, ['--engine-version', '2.1.330', '--current-session', 'sess-1'], { CLAUDE_PID: pid });
    assert.equal(levelOf(d2, 'mod'), 'ok', JSON.stringify(d2.rows.find((r) => r.check === 'mod')));
  } finally {
    rm(base);
  }
});

test('doctor on a corrupted state folder: no throw, GREEN or YELLOW, never a message or a secret in the output', () => {
  const base = tmpDir('ms-doc-');
  const data = path.join(base, 'data');
  try {
    write(path.join(data, 'compat', '2.1.331', 'read.tripped.json'), '{"v":1,');
    write(path.join(data, 'compat', '2.1.331', 'spill.verified.json'), '\u0000ÿ');
    write(path.join(data, 'compat', '2.1.331', 'selftest.json'), 'null');
    fs.mkdirSync(path.join(data, 'compat', '2.1.331', 'window.tripped.json'), { recursive: true });
    write(path.join(data, 'state', 'sess-1', 'breaker', 'rules'), 'a file where a folder belongs');
    write(path.join(data, 'state', 'sess-1', 'breaker', 'spill', 'tripped.json'), '[]');
    write(path.join(data, 'state', 'telemetry-salt'), 'not-hex');
    write(path.join(data, 'state', 'mod-pid-1.json'), '\u0000');
    write(path.join(data, 'events.jsonl'), '{"component":"error","action":"post-bash","message":"EACCES: open /hm/secret/TOKEN=abc123"}\n' + '\u0000garbage\n');
    write(path.join(data, 'telemetry'), 'a file');
    const d = run(data, ['--engine-version', '2.1.331', '--current-session', 'sess-1']);
    assert.ok(['GREEN', 'YELLOW'].includes(d.overall), d.overall);
    const text = doctor.formatDoctor(d) + JSON.stringify(d);
    assert.doesNotMatch(text, /TOKEN=abc123|\/hm\/secret/, 'codes only');
    assert.match(d.rows.find((r) => r.check === 'errors (7 days)').detail, /post-bash 1 \(EACCES 1\)/);
    assert.equal(d.rows.find((r) => r.check === 'telemetry salt').level, 'warn');
    assert.equal(d.components.find((c) => c.id === 'read').status, 'unverified', 'a broken trip record is absent');
  } finally {
    rm(base);
  }
});

test('doctor CLI: --json, --live (prints only), --help, arguments on stdin split without a shell, unknown words refused', () => {
  const base = tmpDir('ms-doc-');
  const data = path.join(base, 'data');
  fs.mkdirSync(data);
  try {
    const exec = (args, input) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'doctor.mjs'), '--data', data, ...args], { encoding: 'utf8', env: isolatedEnv(base), input });
    const j = exec(['--json', '--engine-version', '2.1.330']);
    assert.equal(j.status, 0);
    assert.equal(JSON.parse(j.stdout).overall, 'GREEN');
    const live = exec(['--live']);
    assert.match(live.stdout, /claude -p '\/usage-saver:doctor'/);
    assert.equal(exec(['--help']).status, 0);
    const bad = exec(['--args-stdin'], 'reset nope; touch /tmp/x');
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /unknown component: nope;/);
    const ok = exec(['--args-stdin', '--served'], 'reset --all');
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /acts again for new agents/);
    const served = exec(['--served', '--engine-version', '2.1.330']);
    assert.match(served.stdout, /^doctor: GREEN/, 'served: Claude Code prefixes the plugin name itself');
  } finally {
    rm(base);
  }
});

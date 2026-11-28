// 0.4.0 item 11: the doctor's environment notes (report only) and the 2.1.332 compat entry. Every row these
// checks add is `ok` or `note`: none of them turns the doctor YELLOW or RED, set or unset, from the environment, from
// a settings env block, or from a heartbeat that says the plugin set the variable itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as doctor from '../scripts/doctor.mjs';
import * as compat from '../lib/compat.mjs';
import * as lc from '../lib/lifecycle.mjs';
import { tmpDir, rm, write } from './helpers.mjs';

const CHECKS = ['telemetry off', 'todo tools', 'capabilities', 'cache TTL', 'environment'];
const notes = (o) => doctor.environmentNotes(o);
const rowOf = (rows, check) => rows.find((r) => r.check === check);
const ALL_ENV = {
  DISABLE_TELEMETRY: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_CODE_ENABLE_TODO_TOOLS: '1',
  CLAUDE_CODE_MODEL_CAPABILITIES: '-mid_conv_system',
  CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '1h',
};
const hbSet = (extra = {}) => ({ pid: '4242', switches: { CLAUDE_CODE_MODEL_CAPABILITIES: { action: 'set', value: '-mid_conv_system', rule: 'v040-levers' }, ...extra } });

test('environment notes, unset: one ok row, nothing else', () => {
  const rows = notes({ env: { HOME: '/x', DISABLE_TELEMETRY: '0', CLAUDE_CODE_ENABLE_TODO_TOOLS: 'false', CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '5m' }, settings: [], hb: null });
  assert.deepEqual(rows.map((r) => [r.level, r.check]), [['ok', 'environment']]);
});

test('environment notes, set in the process env: a note each, never warn or fail, with the measured facts', () => {
  const rows = notes({ env: ALL_ENV, settings: [], hb: null });
  for (const r of rows) assert.ok(['ok', 'note'].includes(r.level), JSON.stringify(r));
  const tel = rowOf(rows, 'telemetry off');
  assert.equal(tel.level, 'note');
  assert.match(tel.detail, /^DISABLE_TELEMETRY=1 \(env\), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \(env\): /);
  assert.match(tel.detail, /INTL-27/);
  assert.match(tel.detail, /disk cache/);
  const todo = rowOf(rows, 'todo tools');
  assert.match(todo.detail, /2 rows, 2,266 bytes per 30 requests/);
  assert.match(todo.detail, /CLAUDE_CODE_TODO_REMINDER_MODE=off keeps the tools and drops the rows/);
  const cap = rowOf(rows, 'capabilities');
  assert.equal(cap.level, 'note', 'no heartbeat: the value is not the plugin\'s');
  assert.match(cap.detail, /is yours \(the value the plugin would set\): the plugin never writes over it, so its switch cache\.midConvSystem \(-mid_conv_system\) is off/);
  const ttl = rowOf(rows, 'cache TTL');
  assert.match(ttl.detail, /=1h \(env\)/);
  // (no figure from one account's traffic in a text every user reads)
  assert.match(ttl.detail, /a different split \(1h for the lead and teammates and 5m for subagents and forks\) can cost a little less or more depending on your own traffic: check it against your own records/);
  assert.doesNotMatch(ttl.detail, /%|measured mix/);
  assert.match(ttl.detail, /experimental\.cacheTtl/);
  assert.match(ttl.detail, /beats an agent's own cacheTtl/);
  assert.equal(rowOf(rows, 'environment'), undefined);
  // The reminder mode off: said so, no reminder figures.
  const quiet = rowOf(notes({ env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1', CLAUDE_CODE_TODO_REMINDER_MODE: 'off' } }), 'todo tools');
  assert.match(quiet.detail, /CLAUDE_CODE_TODO_REMINDER_MODE=off \(env\) drops their reminder rows$/);
});

test('environment notes, set in a settings env block: the settings file is named as the source', () => {
  const settings = [
    { label: 'project', env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: 'true' } },
    { label: 'user', env: { CLAUDE_CODE_MODEL_CAPABILITIES: '-advisor', CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' }, subagentPromptCacheTtl: '1h' },
  ];
  const rows = notes({ env: {}, settings, hb: null });
  assert.match(rowOf(rows, 'telemetry off').detail, /^CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=true \(settings env \(project\)\)/);
  assert.match(rowOf(rows, 'todo tools').detail, /=1 \(settings env \(user\)\)/);
  const cap = rowOf(rows, 'capabilities');
  assert.equal(cap.level, 'note');
  assert.match(cap.detail, /^CLAUDE_CODE_MODEL_CAPABILITIES=-advisor \(settings env \(user\)\) is yours: /);
  assert.match(rowOf(rows, 'cache TTL').detail, /\(settings subagentPromptCacheTtl \(user\)\)/);
  // The process env holds what settings put there: the same value names the settings block; another value is the env's.
  const both = notes({ env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1', DISABLE_TELEMETRY: '1' }, settings: [{ label: 'user', env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1', DISABLE_TELEMETRY: 'yes' } }] });
  assert.match(rowOf(both, 'todo tools').detail, /\(settings env \(user\)\)/);
  assert.match(rowOf(both, 'telemetry off').detail, /^DISABLE_TELEMETRY=1 \(env\)/);
  // An empty value the user set is still the user's (decideSwitches respects it): shown as "".
  assert.match(rowOf(notes({ env: { CLAUDE_CODE_MODEL_CAPABILITIES: '' } }), 'capabilities').detail, /^CLAUDE_CODE_MODEL_CAPABILITIES="" \(env\) is yours: /);
});

test('environment notes, the heartbeat says the plugin set it (the opt-in knob): a note that this process is unchanged; a respected user value stays a note', () => {
  const mine = rowOf(notes({ env: { CLAUDE_CODE_MODEL_CAPABILITIES: '-mid_conv_system' }, hb: hbSet() }), 'capabilities');
  assert.deepEqual([mine.level, mine.detail], ['note', 'CLAUDE_CODE_MODEL_CAPABILITIES set by usage-saver (-mid_conv_system, the opt-in knob cache.midConvSystem off): Claude Code read its capabilities before the plugin loaded, so this process is unchanged and only processes it starts inherit it; for the effect (verify P2) set the variable yourself before Claude Code starts (shell profile or settings env)']);
  // A doctor run outside that process sees no session env: the heartbeat alone says so.
  assert.equal(rowOf(notes({ env: {}, hb: hbSet() }), 'capabilities').level, 'note');
  // A decision that did not take (denied, failed) is not in force: the value is not called the plugin's.
  const denied = notes({ env: {}, hb: { pid: '1', switches: { CLAUDE_CODE_MODEL_CAPABILITIES: { action: 'set', value: '-mid_conv_system', result: 'denied' } } } });
  assert.deepEqual(denied.map((r) => r.check), ['environment']);
  // The user's value, respected at the process start.
  const yours = rowOf(notes({ env: { CLAUDE_CODE_MODEL_CAPABILITIES: '-mid_conv_system' }, hb: { pid: '1', switches: { CLAUDE_CODE_MODEL_CAPABILITIES: { action: 'respect', source: 'env' } } } }), 'capabilities');
  assert.equal(yours.level, 'note');
  assert.match(yours.detail, /is yours .*left it alone at this process start$/);
  // Any other value in the env than the one the heartbeat set is not the plugin's.
  assert.equal(rowOf(notes({ env: { CLAUDE_CODE_MODEL_CAPABILITIES: '-advisor' }, hb: hbSet() }), 'capabilities').level, 'note');
  // The plugin's own 1h TTL (teams-ttl) still gets the re-pricing note, named as the plugin's.
  const ttl = rowOf(notes({ env: { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '1h' }, hb: hbSet({ CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: { action: 'set', value: '1h', rule: 'teams-ttl' } }) }), 'cache TTL');
  assert.equal(ttl.level, 'note');
  assert.match(ttl.detail, /=1h \(set by this plugin \(ttl\.session, agent teams\)\)/);
  assert.equal(lc.HARD_RULE_EXCEPTIONS[0].value, '-mid_conv_system');
});

test('settingsEnvSources: managed, project local, project, user in that order; a broken or env-less file is skipped', () => {
  const base = tmpDir('ms-doc40-');
  try {
    const proj = path.join(base, 'proj');
    const cfg = path.join(base, 'cfg');
    write(path.join(proj, '.claude', 'settings.local.json'), JSON.stringify({ env: { DISABLE_TELEMETRY: '1' } }));
    write(path.join(proj, '.claude', 'settings.json'), '{"env": ');
    write(path.join(cfg, 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' }, subagentPromptCacheTtl: '1h', model: 'not read' }));
    const s = doctor.settingsEnvSources({ CLAUDE_CONFIG_DIR: cfg, CLAUDE_PROJECT_DIR: proj }, '/elsewhere', 'linux').filter((x) => x.label !== 'managed');
    assert.deepEqual(s, [
      { label: 'project local', env: { DISABLE_TELEMETRY: '1' } },
      { label: 'user', env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' }, subagentPromptCacheTtl: '1h' },
    ]);
    assert.deepEqual(doctor.settingsEnvSources({}, 'relative/dir', 'linux').filter((x) => x.label !== 'managed'), [], 'no home, no absolute project: nothing');
  } finally {
    rm(base);
  }
});

const run = (data, extra, env, settings) => doctor.diagnose({ args: doctor.parseArgs(['--data', data, ...extra]), env: { HOME: '/nonexistent-home', ...env }, settings });

test('diagnose: every variable set (env, settings env, a heartbeat that set the exception) stays GREEN; the rows are ok or note', () => {
  const base = tmpDir('ms-doc40-');
  const data = path.join(base, 'data');
  fs.mkdirSync(data, { mode: 0o700 });
  try {
    const unset = run(data, ['--engine-version', '2.1.330'], {}, []);
    assert.equal(unset.overall, 'GREEN', JSON.stringify(unset.rows.filter((r) => r.level !== 'ok')));
    assert.equal(unset.rows.find((r) => r.check === 'environment').level, 'ok');
    const set = run(data, ['--engine-version', '2.1.330'], ALL_ENV, [{ label: 'user', env: { CLAUDE_CODE_TODO_REMINDER_MODE: 'off' } }]);
    assert.equal(set.overall, 'GREEN', JSON.stringify(set.rows.filter((r) => r.level !== 'ok' && r.level !== 'note')));
    for (const c of CHECKS.slice(0, 4)) assert.equal(set.rows.find((r) => r.check === c).level, 'note', c);
    // Inside a session whose mod heartbeat says the plugin set the exception.
    const pid = String(process.pid);
    let procStart = null;
    try {
      const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      procStart = st.slice(st.lastIndexOf(')') + 1).trim().split(/\s+/)[19];
    } catch (e) {
      procStart = null;
    }
    write(path.join(data, 'state', `mod-pid-${pid}.json`), JSON.stringify({ heartbeat: 1, pid, procStart, session: 'sess-1', atMs: Date.now(), outcome: 'applied', events: [...lc.MOD_EVENTS], switches: hbSet().switches }));
    const inSession = run(data, ['--engine-version', '2.1.332', '--current-session', 'sess-1'], { CLAUDE_PID: pid, CLAUDE_CODE_MODEL_CAPABILITIES: '-mid_conv_system' }, []);
    assert.notEqual(inSession.overall, 'RED');
    const cap = inSession.rows.find((r) => r.check === 'capabilities');
    assert.deepEqual([cap.level, cap.detail], ['note', 'CLAUDE_CODE_MODEL_CAPABILITIES set by usage-saver (-mid_conv_system, the opt-in knob cache.midConvSystem off): Claude Code read its capabilities before the plugin loaded, so this process is unchanged and only processes it starts inherit it; for the effect (verify P2) set the variable yourself before Claude Code starts (shell profile or settings env)']);
    for (const r of inSession.rows.filter((x) => CHECKS.includes(x.check))) assert.ok(['ok', 'note'].includes(r.level), JSON.stringify(r));
    // The settings files are read when the caller passes none (CLAUDE_CONFIG_DIR, CLAUDE_PROJECT_DIR).
    const cfg = path.join(base, 'cfg');
    write(path.join(cfg, 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } }));
    const files = run(data, ['--engine-version', '2.1.330'], { CLAUDE_CONFIG_DIR: cfg, CLAUDE_PROJECT_DIR: path.join(base, 'no-project') }, null);
    assert.equal(files.overall, 'GREEN');
    assert.match(files.rows.find((r) => r.check === 'telemetry off').detail, /^CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \(settings env \(user\)\)/);
    assert.match(doctor.formatDoctor(set), /\nNOTE  telemetry off\s+DISABLE_TELEMETRY=1 \(env\)/);
  } finally {
    rm(base);
  }
});

test('compat 2.1.332: in the table, no known-good component (2.1.331 lists none), the measured-same probes only; the doctor says so', () => {
  const k = compat.KNOWN['2.1.332'];
  assert.ok(k);
  assert.deepEqual(k.components, []);
  assert.equal(k.facts.sameAs, '2.1.331');
  assert.deepEqual(Object.keys(k.facts.same).sort(), ['P11', 'P13', 'P14', 'P2a', 'P2b', 'P3', 'P4', 'P5']);
  for (const x of ['modEvents', 'sessionStartOrder', 'classicObservers', 'toolOfferFor']) assert.ok(k.facts.notMeasured.includes(x), x);
  assert.equal(k.facts.modEvents, undefined, 'not diffed: not claimed');
  for (const id of compat.COMPONENT_IDS) assert.equal(compat.knownGood('2.1.332', id), false, id);
  const s = compat.componentState({ id: 'spill', version: '2.1.332', verdicts: {} });
  assert.equal(s.status, 'unverified');
  assert.match(s.reason, /not on the known-good list of Claude Code 2\.1\.332/);
  const base = tmpDir('ms-doc40-');
  const data = path.join(base, 'data');
  fs.mkdirSync(data, { mode: 0o700 });
  try {
    const d = run(data, ['--engine-version', '2.1.332'], {}, []);
    assert.equal(d.overall, 'GREEN');
    assert.match(d.rows.find((r) => r.check === 'claude code').detail, /^2\.1\.332 .*in the compat table without known-good components/);
  } finally {
    rm(base);
  }
});

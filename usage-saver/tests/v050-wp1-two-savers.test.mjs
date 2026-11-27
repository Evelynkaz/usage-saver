// 0.5.0 WP1 step 3c.8 (R1.5, D9, M4): usage-saver stays inert in a session that also loads the old plugin. Detection:
// (1) enabledPlugins names the old plugin true in the highest scope that names it, and the registry lists it;
// (2) a --plugin-dir whose manifest carries the old name; (3) a heartbeat of the old plugin for THIS process (same pid
// and process start time). Effect: acts as DISABLED (no rules, no shaping, no switches, no telemetry), one guard event
// (hooks) and one lifecycle event (mod), and a RED doctor row. Every read fails open. The old name is built from pieces.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as h from '../lib/handlers.mjs';
import * as mod from '../hooks/mod.mjs';
import * as core from '../lib/core.mjs';
import * as io from '../lib/node-io.mjs';
import * as lifecycle from '../lib/lifecycle.mjs';
import * as doctor from '../scripts/doctor.mjs';
import { DEFAULTS, tmpDir, rm, write, readEvents, bigOutput, hookInput } from './helpers.mjs';
import { fake, capture, runStart, runStep, modLines } from './mod-fake.mjs';

const OLDP = `mythos${'-'}saver`;
const KEY = `${OLDP}@market-local`;
const resolve = (extra = {}) => core.resolveConfig({ defaults: DEFAULTS, env: {}, ...extra });
const layer = (label, enabledPlugins) => ({ label, enabledPlugins });

// ---------------------------------------------------------------- the decision (pure)

test('otherSaverOf: the highest scope that names the key decides; true counts only when the registry lists it (or cannot be read)', () => {
  assert.equal(core.otherSaverOf({}), null);
  assert.equal(core.otherSaverOf({ layers: [] }), null);
  const user = core.otherSaverOf({ layers: [layer('user', { [KEY]: true })] });
  assert.equal(user.id, KEY);
  assert.match(user.via, /user/);
  // a higher scope's false overrides a lower scope's true
  assert.equal(core.otherSaverOf({ layers: [layer('cli --settings', { [KEY]: false }), layer('user', { [KEY]: true })] }), null);
  // a higher scope's true wins over a lower scope's false
  assert.equal(core.otherSaverOf({ layers: [layer('project', { [KEY]: true }), layer('user', { [KEY]: false })] }).id, KEY);
  // a scope that does not name the key does not decide
  assert.equal(core.otherSaverOf({ layers: [layer('project', { other: false }), layer('user', { [KEY]: true })] }).id, KEY);
  // the key is decided per key: the first key is off, a second old key is on
  const KEY2 = `${OLDP}@other-market`;
  assert.equal(core.otherSaverOf({ layers: [layer('a', { [KEY]: false, [KEY2]: true })] }).id, KEY2);
  // the registry: not listed -> an enabled but uninstalled plugin does not load
  assert.equal(core.otherSaverOf({ layers: [layer('user', { [KEY]: true })], installed: [] }), null);
  assert.equal(core.otherSaverOf({ layers: [layer('user', { [KEY]: true })], installed: ['x@y'] }), null);
  assert.equal(core.otherSaverOf({ layers: [layer('user', { [KEY]: true })], installed: [KEY] }).id, KEY);
  assert.equal(core.otherSaverOf({ layers: [layer('user', { [KEY]: true })], installed: null }).id, KEY, 'registry unreadable: the settings alone decide');
  // only a boolean true counts; only the old plugin's id matches
  for (const v of ['true', 1, null, {}, 'yes']) assert.equal(core.otherSaverOf({ layers: [layer('user', { [KEY]: v })] }), null, String(v));
  assert.equal(core.otherSaverOf({ layers: [layer('user', { [`${OLDP}-extra@m`]: true, 'usage-saver@m': true, [`x${OLDP}@m`]: true })] }), null);
  assert.equal(core.otherSaverOf({ layers: [null, 5, { label: 'x' }, layer('user', { [KEY]: true })] }).id, KEY, 'junk layers are skipped');
});

test('otherSaverOf: a --plugin-dir manifest named like the old plugin, and a heartbeat of this process', () => {
  const dir = core.otherSaverOf({ pluginDirNames: ['x', OLDP] });
  assert.equal(dir.via, '--plugin-dir');
  assert.equal(core.otherSaverOf({ pluginDirNames: ['usage-saver', 'other'] }), null);
  assert.equal(core.otherSaverOf({ pluginDirNames: 'not a list' }), null);
  const hb = core.otherSaverOf({ heartbeat: true });
  assert.equal(hb.via, 'heartbeat');
  assert.equal(core.otherSaverOf({ heartbeat: false }), null);
  assert.equal(core.otherSaverOf({ heartbeat: 'yes' }), null, 'only true');
  // settings come first when several signals hold
  assert.match(core.otherSaverOf({ layers: [layer('user', { [KEY]: true })], pluginDirNames: [OLDP], heartbeat: true }).via, /user/);
});

test('resolveConfig: otherSaver disables the plugin (not off), labelled two-savers, with one note; unset changes nothing', () => {
  const base = resolve();
  const r = resolve({ otherSaver: { id: KEY, via: 'user settings.json' } });
  assert.equal(r.config.disabled, true);
  assert.equal(r.config.profile, base.config.profile, 'disabled, not off: the profile stays (under off telemetry would run)');
  assert.equal(r.explicit.disabled, 'two-savers');
  assert.ok(r.sources.includes('two-savers'));
  assert.equal(r.notes.filter((n) => n.includes('two-savers') || n.includes(KEY)).length, 1, r.notes.join('|'));
  for (const none of [undefined, null]) {
    const q = resolve({ otherSaver: none });
    assert.deepEqual(q, base);
    assert.equal(q.config.disabled, false);
  }
});

// ---------------------------------------------------------------- the reads of the hooks path (node-io)

let procStartSelf = null;
try {
  procStartSelf = lifecycle.procStartOf(fs.readFileSync('/proc/self/stat', 'utf8'));
} catch (e) {
  procStartSelf = null;
}
const needProc = { skip: procStartSelf === null ? '/proc is not readable here' : false };

function world() {
  const base = tmpDir('ms-two-');
  const cfgDir = path.join(base, 'cfg');
  const proj = path.join(base, 'proj');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  const managed = path.join(base, 'managed-settings.json');
  const settings = (obj) => write(path.join(cfgDir, 'settings.json'), JSON.stringify(obj));
  const registry = (keys) => write(path.join(cfgDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: Object.fromEntries(keys.map((k) => [k, [{ scope: 'user', version: '1.0.0' }]])) }));
  const inputs = (opts = {}) => io.otherSaverInputs({ env: { CLAUDE_CONFIG_DIR: cfgDir, ...(opts.env || {}) }, cwd: proj, cfgDir, osPlatform: 'linux', sessionId: 'sess-1', managedSettings: managed, ...opts.rest, io: opts.io || io.NODE_IO });
  const decide = (opts) => core.otherSaverOf(inputs(opts));
  return { base, cfgDir, proj, managed, settings, registry, inputs, decide };
}
const withCmdline = (pid, args) => ({ ...io.NODE_IO, readBytes: (f, o, n) => (f === `/proc/${pid}/cmdline` ? args.join('\0') + '\0' : io.NODE_IO.readBytes(f, o, n)) });

test('otherSaverInputs: user settings true + registry lists it -> detected; not listed -> not; registry missing or broken -> settings alone decide', () => {
  const w = world();
  try {
    assert.equal(w.decide(), null, 'nothing on disk');
    w.settings({ enabledPlugins: { [KEY]: true } });
    assert.equal(w.decide().id, KEY, 'registry missing: settings alone decide');
    write(path.join(w.cfgDir, 'plugins', 'installed_plugins.json'), '{not json');
    assert.equal(w.decide().id, KEY, 'registry unreadable');
    w.registry(['x@y']);
    assert.equal(w.decide(), null, 'enabled but not installed');
    w.registry([KEY]);
    assert.equal(w.decide().id, KEY);
    w.settings({ enabledPlugins: { [KEY]: false } });
    assert.equal(w.decide(), null, 'false');
    write(path.join(w.cfgDir, 'settings.json'), 'garbage{');
    assert.equal(w.decide(), null, 'unreadable settings: no other saver, no throw');
    w.settings({ enabledPlugins: { [KEY]: true } });
    // project scopes count, and the project's false beats the user's true
    write(path.join(w.proj, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { [KEY]: false } }));
    assert.equal(w.decide(), null, 'project settings.json false beats user true');
    write(path.join(w.proj, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { [KEY]: true } }));
    assert.equal(w.decide().id, KEY, 'settings.local.json true beats project false');
    // the managed scope is the highest of all
    write(w.managed, JSON.stringify({ enabledPlugins: { [KEY]: false } }));
    assert.equal(w.decide(), null, 'managed false beats the rest');
    // a folder where a settings file should be: fail open
    fs.rmSync(w.managed);
    fs.mkdirSync(w.managed);
    assert.equal(w.decide().id, KEY);
  } finally {
    rm(w.base);
  }
});

test('otherSaverInputs: --settings (inline JSON or a file) of the process is the scope above project and user', needProc, () => {
  const w = world();
  try {
    w.settings({ enabledPlugins: { [KEY]: true } });
    w.registry([KEY]);
    const pid = '4242';
    const env = { CLAUDE_PID: pid };
    assert.equal(w.decide({ env, io: withCmdline(pid, ['claude', '--settings', JSON.stringify({ enabledPlugins: { [KEY]: false } })]) }), null, 'inline false wins over user true');
    assert.equal(w.decide({ env, io: withCmdline(pid, ['claude', `--settings=${JSON.stringify({ enabledPlugins: { [KEY]: false } })}`]) }), null, '--settings=...');
    const f = write(path.join(w.base, 'extra.json'), JSON.stringify({ enabledPlugins: { [KEY]: false } }));
    assert.equal(w.decide({ env, io: withCmdline(pid, ['claude', '--settings', f]) }), null, 'a file path');
    write(path.join(w.proj, 'rel.json'), JSON.stringify({ enabledPlugins: { [KEY]: false } }));
    assert.equal(w.decide({ env, io: withCmdline(pid, ['claude', '--settings', 'rel.json']) }), null, 'a relative path is read from the working folder');
    assert.equal(w.decide({ env, io: withCmdline(pid, ['claude', '--settings', '{"enabledPlugins":{}}']) }).id, KEY, 'a scope that does not name the key leaves the user true');
    assert.equal(w.decide({ env, io: withCmdline(pid, ['claude', '--settings', '/no/such.json']) }).id, KEY, 'unreadable --settings file: fail open to the other scopes');
    assert.equal(w.decide({ env: {}, io: withCmdline(pid, ['claude', '--settings', JSON.stringify({ enabledPlugins: { [KEY]: false } })]) }).id, KEY, 'no CLAUDE_PID: the command line is not read');
    const e = { ...io.NODE_IO, readBytes: (p, o, n) => (p === `/proc/${pid}/cmdline` ? (() => { throw new Error('EACCES'); })() : io.NODE_IO.readBytes(p, o, n)) };
    assert.equal(w.decide({ env, io: e }).id, KEY, 'unreadable cmdline: fail open');
  } finally {
    rm(w.base);
  }
});

test('otherSaverInputs: --plugin-dir whose manifest is named like the old plugin', () => {
  const w = world();
  try {
    const pid = '4242';
    const env = { CLAUDE_PID: pid };
    const old = path.join(w.base, 'copy-of-old');
    write(path.join(old, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: OLDP, version: '0.4.6' }));
    const mine = path.join(w.base, 'mine');
    write(path.join(mine, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'usage-saver', version: '0.5.0' }));
    assert.equal(w.decide({ env, io: withCmdline(pid, ['claude', '--plugin-dir', old]) }).via, '--plugin-dir');
    assert.equal(w.decide({ env, io: withCmdline(pid, ['claude', `--plugin-dir=${old}`]) }).via, '--plugin-dir');
    assert.equal(w.decide({ env, io: withCmdline(pid, ['claude', '--plugin-dir', mine, '--plugin-dir', old]) }).via, '--plugin-dir', 'any of several');
    assert.equal(w.decide({ env, io: withCmdline(pid, ['claude', '--plugin-dir', mine]) }), null, 'usage-saver itself is not another saver');
    assert.equal(w.decide({ env, io: withCmdline(pid, ['claude', '--plugin-dir', '/no/such/dir']) }), null, 'no manifest: fail open');
    write(path.join(w.base, 'bad', '.claude-plugin', 'plugin.json'), '{nope');
    assert.equal(w.decide({ env, io: withCmdline(pid, ['claude', '--plugin-dir', path.join(w.base, 'bad')]) }), null, 'broken manifest');
    assert.equal(w.decide({ env: {}, io: withCmdline(pid, ['claude', '--plugin-dir', old]) }), null, 'no CLAUDE_PID');
  } finally {
    rm(w.base);
  }
});

function heartbeatFile(w, { pid, procStart, plugin = OLDP, folder = `${OLDP}-local`, sid = null }) {
  const hb = { heartbeat: lifecycle.HEARTBEAT_VERSION, plugin, pid, procStart, session: 'sess-1', atMs: Date.now() };
  const file = sid ? path.join(w.cfgDir, 'plugins', 'data', folder, 'state', core.shortId(sid), 'mod.json') : path.join(w.cfgDir, 'plugins', 'data', folder, 'state', `mod-pid-${core.shortId(pid)}.json`);
  return write(file, JSON.stringify(hb));
}

test('otherSaverInputs: a heartbeat of the old plugin counts only for THIS process (same pid and process start time)', needProc, () => {
  const w = world();
  try {
    const pid = String(process.pid);
    const env = { CLAUDE_PID: pid };
    assert.equal(w.decide({ env }), null, 'no heartbeat');
    heartbeatFile(w, { pid, procStart: procStartSelf });
    const hit = w.decide({ env });
    assert.equal(hit.via, 'heartbeat');
    assert.equal(w.decide({ env: {} }), null, 'no CLAUDE_PID: nothing to match');
    assert.equal(w.decide({ env: { CLAUDE_PID: '1' } }), null, 'a heartbeat of another pid does not count');
    fs.rmSync(path.join(w.cfgDir, 'plugins'), { recursive: true });
    heartbeatFile(w, { pid, procStart: String(Number(procStartSelf) + 1) });
    assert.equal(w.decide({ env }), null, 'same pid, other start time: an earlier process of the session (a resume after the upgrade)');
    fs.rmSync(path.join(w.cfgDir, 'plugins'), { recursive: true });
    heartbeatFile(w, { pid, procStart: null });
    assert.equal(w.decide({ env }), null, 'start time unknown: fail open');
    fs.rmSync(path.join(w.cfgDir, 'plugins'), { recursive: true });
    heartbeatFile(w, { pid: Number(pid), procStart: procStartSelf, folder: `${OLDP}-inline` });
    assert.equal(w.decide({ env }).via, 'heartbeat', 'a numeric pid and any folder of the old prefix');
    fs.rmSync(path.join(w.cfgDir, 'plugins'), { recursive: true });
    heartbeatFile(w, { pid, procStart: procStartSelf, folder: 'usage-saver-local' });
    assert.equal(w.decide({ env }), null, 'a folder of usage-saver is not the old plugin');
    fs.rmSync(path.join(w.cfgDir, 'plugins'), { recursive: true });
    heartbeatFile(w, { pid, procStart: procStartSelf, plugin: 'usage-saver' });
    assert.equal(w.decide({ env }), null, 'our own heartbeat in an old-named folder is not another saver');
    fs.rmSync(path.join(w.cfgDir, 'plugins'), { recursive: true });
    write(path.join(w.cfgDir, 'plugins', 'data', `${OLDP}-local`, 'state', `mod-pid-${pid}.json`), '{broken');
    assert.equal(w.decide({ env }), null, 'a broken heartbeat file');
  } finally {
    rm(w.base);
  }
});

test('otherSaverInputs: every read failing gives no other saver and never throws', () => {
  const w = world();
  try {
    w.settings({ enabledPlugins: { [KEY]: true } });
    const boom = new Proxy(io.NODE_IO, { get: (t, k) => (['readText', 'readdir', 'readBytes', 'stat', 'readlink', 'lstat'].includes(k) ? () => { throw new Error('EIO'); } : t[k]) });
    const out = w.inputs({ env: { CLAUDE_PID: '4242' }, io: boom });
    assert.equal(core.otherSaverOf(out), null);
    assert.doesNotThrow(() => io.otherSaverInputs({}));
    assert.equal(core.otherSaverOf(io.otherSaverInputs({ env: {}, cfgDir: null, io: boom })), null);
  } finally {
    rm(w.base);
  }
});

// ---------------------------------------------------------------- the hooks

function hooksWorld({ enabled = true, registered = true, pid = null } = {}) {
  const w = world();
  const dataDir = path.join(w.base, 'data');
  if (enabled !== null) w.settings({ enabledPlugins: { [KEY]: enabled } });
  if (registered) w.registry(Array.isArray(registered) ? registered : [KEY]);
  const env = { USAGE_SAVER_DATA_DIR: dataDir, ...(pid ? { CLAUDE_PID: pid } : {}) };
  const ctx = h.makeContext({ env, cfgDir: w.cfgDir, home: w.base, managedSettings: w.managed });
  const input = (fields) => hookInput({ cwd: w.proj, ...fields });
  return { ...w, dataDir, ctx, input };
}
const startInput = (w) => w.input({ agent_id: undefined, agent_type: undefined, hook_event_name: 'SessionStart', source: 'startup' });
const bashInput = (w, id = 't1') => w.input({ tool_name: 'Bash', tool_use_id: id, tool_input: { command: 'node gen.js' }, tool_response: { stdout: bigOutput(400), stderr: '', interrupted: false, isImage: false } });

test('hooks: another saver on -> no rules text at SessionStart or SubagentStart, no spill, no telemetry, one guard/two-savers event per session', () => {
  const w = hooksWorld();
  try {
    const start = h.runHook('session-start', startInput(w), w.ctx);
    assert.equal(start.hookSpecificOutput, undefined, 'no rules text');
    assert.deepEqual(h.runHook('subagent-start', w.input({ hook_event_name: 'SubagentStart' }), w.ctx), {});
    assert.deepEqual(h.runHook('post-bash', bashInput(w), w.ctx), {}, 'the output is passed through');
    assert.deepEqual(h.runHook('post-bash', bashInput(w, 't2'), w.ctx), {});
    // a second hook process (a fresh context) of the same session reaches the same answer and adds no second event
    const again = h.makeContext({ env: w.ctx.io.env, cfgDir: w.cfgDir, home: w.base, managedSettings: w.managed });
    assert.deepEqual(h.runHook('post-bash', bashInput(w, 't3'), again), {});
    assert.equal(fs.existsSync(path.join(w.dataDir, 'spill')), false, 'no spill folder');
    assert.equal(fs.existsSync(path.join(w.dataDir, 'telemetry')), false, 'no telemetry');
    const ev = readEvents(w.dataDir).filter((e) => e.component === 'guard' && e.action === 'two-savers');
    assert.equal(ev.length, 1, JSON.stringify(readEvents(w.dataDir).map((e) => `${e.component}/${e.action}`)));
    assert.equal(ev[0].id, KEY);
    assert.match(ev[0].via, /user/);
    assert.ok(fs.existsSync(path.join(w.dataDir, 'state', core.shortId('sess-1'), 'two-savers.json')), 'the once-marker');
    // a session with another id gets its own event
    const other = h.makeContext({ env: w.ctx.io.env, cfgDir: w.cfgDir, home: w.base, managedSettings: w.managed });
    h.runHook('session-start', w.input({ session_id: 'sess-2', agent_id: undefined, agent_type: undefined, hook_event_name: 'SessionStart', source: 'startup' }), other);
    assert.equal(readEvents(w.dataDir).filter((e) => e.component === 'guard' && e.action === 'two-savers').length, 2);
  } finally {
    rm(w.base);
  }
});

test('hooks: a heartbeat of this process disables the hooks too', needProc, () => {
  const w = hooksWorld({ enabled: null, registered: false, pid: String(process.pid) });
  try {
    assert.notEqual(h.runHook('session-start', startInput(w), w.ctx).hookSpecificOutput, undefined, 'no heartbeat yet: rules text');
    heartbeatFile(w, { pid: String(process.pid), procStart: procStartSelf });
    const ctx = h.makeContext({ env: w.ctx.io.env, cfgDir: w.cfgDir, home: w.base, managedSettings: w.managed });
    assert.deepEqual(h.runHook('post-bash', bashInput(w), ctx), {});
    assert.equal(readEvents(w.dataDir).filter((e) => e.component === 'guard' && e.action === 'two-savers' && e.via === 'heartbeat').length, 1);
  } finally {
    rm(w.base);
  }
});

test('hooks: nothing detected -> rules text, spill and no guard event, exactly as before (the old plugin off, not installed, or absent)', () => {
  for (const opts of [{ enabled: false }, { enabled: true, registered: ['x@y'] }, { enabled: null, registered: false }]) {
    const w = hooksWorld(opts);
    try {
      assert.match(h.runHook('session-start', startInput(w), w.ctx).hookSpecificOutput.additionalContext, /^Notes from the usage-saver plugin\./);
      const out = h.runHook('post-bash', bashInput(w), w.ctx);
      assert.ok(out.hookSpecificOutput.updatedToolOutput.stdout.includes('AddressSanitizer'), JSON.stringify(opts));
      assert.equal(readEvents(w.dataDir).filter((e) => e.action === 'two-savers').length, 0);
      assert.equal(fs.existsSync(path.join(w.dataDir, 'state', core.shortId('sess-1'), 'two-savers.json')), false);
    } finally {
      rm(w.base);
    }
  }
});

test('hooks: a settings file that cannot be read leaves the plugin working', () => {
  const w = hooksWorld({ enabled: null, registered: false });
  try {
    write(path.join(w.cfgDir, 'settings.json'), '{broken');
    assert.match(h.runHook('session-start', startInput(w), w.ctx).hookSpecificOutput.additionalContext, /^Notes from the usage-saver plugin\./);
  } finally {
    rm(w.base);
  }
});

// ---------------------------------------------------------------- the mod

const MOD_ENV = { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data' };
const SETTINGS_FILE = '/hm/u/.claude/settings.json';
const REGISTRY_FILE = '/hm/u/.claude/plugins/installed_plugins.json';
const registryText = (keys) => JSON.stringify({ version: 2, plugins: Object.fromEntries(keys.map((k) => [k, [{ scope: 'user' }]])) });
const statText = (start) => `4242 (claude) S ${Array(18).fill('0').join(' ')} ${start}`;
const events = (st, f) => modLines(st, f.written);
const sentEvent = Object.freeze({ turnId: 't1', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 5 });

async function modRun({ files = {}, env = MOD_ENV, dirs = {}, settings = {}, hookEnv, cwd } = {}) {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env, files, dirs, settings, ...(hookEnv ? { hookEnv } : {}), ...(cwd ? { cwd } : {}) });
  await runStart(hooks, f.$);
  return { st, f, hooks };
}

test('mod: another saver on -> no switch set, requests pass by identity, no telemetry record, one lifecycle/two-savers event', async () => {
  const { st, f, hooks } = await modRun({ files: { [SETTINGS_FILE]: JSON.stringify({ enabledPlugins: { [KEY]: true } }), [REGISTRY_FILE]: registryText([KEY]) } });
  assert.equal(st.cfg.disabled, true);
  assert.equal(st.explicit.disabled, 'two-savers');
  assert.deepEqual(f.sets, [], 'no switch set');
  const r = await runStep(hooks, f.$, sentEvent);
  assert.strictEqual(r.sent[0], sentEvent, 'the request goes through by identity');
  await mod.flushTelemetryForTest(f.$);
  assert.deepEqual(Object.keys(f.written).filter((k) => k.startsWith('/data/telemetry/')), [], 'no telemetry');
  const ev = events(st, f).filter((l) => l.component === 'lifecycle' && l.action === 'two-savers');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].id, KEY);
  assert.match(ev[0].via, /user/);
  assert.deepEqual(Object.keys(ev[0]).sort(), ['action', 'agent', 'agentType', 'component', 'id', 'session', 'ts', 'via'], 'names and scope only');
});

test('mod: one event per session however many times the config is re-read', async () => {
  let now = 1_000_000;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const f = fake({ env: MOD_ENV, files: { [SETTINGS_FILE]: JSON.stringify({ enabledPlugins: { [KEY]: true } }), [REGISTRY_FILE]: registryText([KEY]) } });
  await runStart(hooks, f.$);
  for (let i = 0; i < 3; i++) {
    now += 10000;
    await runStep(hooks, f.$, sentEvent);
  }
  assert.equal(events(st, f).filter((l) => l.action === 'two-savers').length, 1);
});

test('mod: the detection table (user true, registry, a scope above it, plugin-dir, heartbeat of this process only)', async () => {
  const on = { [SETTINGS_FILE]: JSON.stringify({ enabledPlugins: { [KEY]: true } }), [REGISTRY_FILE]: registryText([KEY]) };
  const off = async (files, extra = {}) => (await modRun({ files, ...extra })).st.cfg.disabled;
  assert.equal(await off(on), true, 'user true');
  assert.equal(await off({ [SETTINGS_FILE]: on[SETTINGS_FILE] }), true, 'registry missing: settings alone');
  assert.equal(await off({ ...on, [REGISTRY_FILE]: registryText(['x@y']) }), false, 'not installed');
  assert.equal(await off({ ...on, [SETTINGS_FILE]: JSON.stringify({ enabledPlugins: { [KEY]: false } }) }), false, 'false');
  assert.equal(await off({ ...on, [SETTINGS_FILE]: '{broken' }), false, 'broken settings: fail open');
  assert.equal(await off({ ...on, '/proj/.claude/settings.local.json': JSON.stringify({ enabledPlugins: { [KEY]: false } }) }, { env: { ...MOD_ENV, CLAUDE_PROJECT_DIR: '/proj' } }), false, 'a higher scope false wins over user true');
  const cmd = (...a) => ({ '/proc/4242/cmdline': a.join('\0') + '\0' });
  assert.equal(await off({ ...on, ...cmd('claude', '--settings', JSON.stringify({ enabledPlugins: { [KEY]: false } })) }), false, '--settings false wins over user true');
  assert.equal(await off({ '/old/.claude-plugin/plugin.json': JSON.stringify({ name: OLDP }), ...cmd('claude', '--plugin-dir', '/old') }), true, '--plugin-dir');
  assert.equal(await off({ '/mine/.claude-plugin/plugin.json': JSON.stringify({ name: 'usage-saver' }), ...cmd('claude', '--plugin-dir', '/mine') }), false, 'our own --plugin-dir');
});

test('mod: a heartbeat of the old plugin counts only for this very process', async () => {
  const folder = `${OLDP}-local`;
  const dirs = { '/hm/u/.claude/plugins/data': [{ name: folder, kind: 'dir' }] };
  const hbFile = `/hm/u/.claude/plugins/data/${folder}/state/mod-pid-4242.json`;
  const hb = (over = {}) => JSON.stringify({ heartbeat: lifecycle.HEARTBEAT_VERSION, plugin: OLDP, pid: '4242', procStart: '111', atMs: 1, ...over });
  const run = async (files) => (await modRun({ files, dirs })).st.cfg.disabled;
  assert.equal(await run({ [hbFile]: hb(), '/proc/4242/stat': statText('111') }), true, 'same pid and start time');
  assert.equal(await run({ [hbFile]: hb(), '/proc/4242/stat': statText('222') }), false, 'same pid, another start time: an earlier process');
  assert.equal(await run({ [hbFile]: hb({ pid: '999' }), '/proc/4242/stat': statText('111') }), false, 'another pid');
  assert.equal(await run({ [hbFile]: hb({ procStart: null }), '/proc/4242/stat': statText('111') }), false, 'start time unknown');
  assert.equal(await run({ [hbFile]: hb(), }), false, 'this process start time unreadable: fail open');
  assert.equal(await run({ [hbFile]: '{bad', '/proc/4242/stat': statText('111') }), false, 'broken heartbeat');
  assert.equal(await run({ [hbFile]: hb({ plugin: 'usage-saver' }), '/proc/4242/stat': statText('111') }), false, 'our own heartbeat');
  assert.equal(await run({}), false, 'no heartbeat');
});

test('mod: a heartbeat the old mod writes after ours is seen at the next config load', async () => {
  let now = 1_000_000;
  const st = mod.resetForTest(() => now);
  const { hooks } = capture();
  const folder = `${OLDP}-local`;
  const f = fake({ env: MOD_ENV, dirs: { '/hm/u/.claude/plugins/data': [{ name: folder, kind: 'dir' }] }, files: { '/proc/4242/stat': statText('111') } });
  await runStart(hooks, f.$);
  assert.equal(st.cfg.disabled, false);
  f.written[`/hm/u/.claude/plugins/data/${folder}/state/mod-pid-4242.json`] = JSON.stringify({ heartbeat: lifecycle.HEARTBEAT_VERSION, plugin: OLDP, pid: '4242', procStart: '111', atMs: 1 });
  now += 10000;
  await runStep(hooks, f.$, sentEvent);
  assert.equal(st.cfg.disabled, true);
  assert.equal(events(st, f).filter((l) => l.action === 'two-savers' && l.via === 'heartbeat').length, 1);
});

test('mod: nothing detected -> unchanged behaviour (not disabled, no event, the same switch decisions as without any settings)', async () => {
  const none = await modRun({});
  const offOld = await modRun({ files: { [SETTINGS_FILE]: JSON.stringify({ enabledPlugins: { [KEY]: false } }), [REGISTRY_FILE]: registryText([KEY]) } });
  for (const r of [none, offOld]) {
    assert.equal(r.st.cfg.disabled, false);
    assert.equal(events(r.st, r.f).filter((l) => l.action === 'two-savers').length, 0);
  }
  assert.deepEqual(offOld.f.sets, none.f.sets);
});

test('mod: every read failing leaves the plugin working', async () => {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: MOD_ENV, files: { [SETTINGS_FILE]: JSON.stringify({ enabledPlugins: { [KEY]: true } }), [REGISTRY_FILE]: registryText([KEY]) } });
  const $ = { ...f.$, settings: { read: async () => { throw new Error('boom'); } }, fs: { ...f.$.fs, read: async (p, o) => { if (/settings\.json$|installed_plugins|\/proc\//.test(p)) throw new Error('EIO'); return f.$.fs.read(p, o); }, list: async (p) => { if (/plugins\/data$/.test(p)) throw new Error('EIO'); return f.$.fs.list(p); } } };
  await runStart(hooks, $);
  assert.equal(st.cfg.disabled, false);
});

// ---------------------------------------------------------------- the doctor

test('doctor: a RED row "two savers" with the fix line when another saver is on; none otherwise', () => {
  const w = world();
  try {
    const data = path.join(w.base, 'data');
    fs.mkdirSync(data, { mode: 0o700 });
    const run = () => doctor.diagnose({ args: Object.assign(doctor.parseArgs(['--data', data, '--engine-version', '2.1.330']), { cwd: w.proj }), env: { HOME: path.join(w.base, 'home'), CLAUDE_CONFIG_DIR: w.cfgDir } });
    const rowOf = (d) => d.rows.filter((r) => r.check === 'two savers');
    assert.equal(rowOf(run()).length, 0, 'nothing on: no row');
    w.settings({ enabledPlugins: { [KEY]: false } });
    assert.equal(rowOf(run()).length, 0, 'off: no row');
    w.settings({ enabledPlugins: { [KEY]: true } });
    w.registry([KEY]);
    const d = run();
    const rows = rowOf(d);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].level, 'fail');
    assert.ok(rows[0].detail.includes(KEY), rows[0].detail);
    assert.match(rows[0].detail, /usage-saver stays off/);
    assert.ok(rows[0].fix.includes(`claude plugin disable ${KEY}`), rows[0].fix);
    assert.match(rows[0].fix, /restart Claude Code/);
    assert.ok(d.rows.some((r) => r.level === 'fail'), 'the doctor is red');
    // not installed: the plugin does not load, no row
    w.registry(['x@y']);
    assert.equal(rowOf(run()).length, 0);
  } finally {
    rm(w.base);
  }
});

test('mod: the project settings scopes are found through the session folder when CLAUDE_PROJECT_DIR is not in the mod environment', async () => {
  const user = { [SETTINGS_FILE]: JSON.stringify({ enabledPlugins: { [KEY]: true } }), [REGISTRY_FILE]: registryText([KEY]) };
  const local = { '/proj/.claude/settings.local.json': JSON.stringify({ enabledPlugins: { [KEY]: false } }) };
  assert.equal((await modRun({ files: { ...user, ...local }, cwd: '/proj' })).st.cfg.disabled, false, 'project false beats user true');
  assert.equal((await modRun({ files: user, cwd: '/proj' })).st.cfg.disabled, true, 'control: no project scope, user true');
});

test('hooks: the project settings are read from CLAUDE_PROJECT_DIR, not from a sub-folder cwd of the hook input', () => {
  const w = hooksWorld();
  try {
    write(path.join(w.proj, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { [KEY]: false } }));
    const sub = path.join(w.proj, 'src', 'deep');
    fs.mkdirSync(sub, { recursive: true });
    const ctx = h.makeContext({ env: { ...w.ctx.io.env, CLAUDE_PROJECT_DIR: w.proj }, cfgDir: w.cfgDir, home: w.base, managedSettings: w.managed });
    assert.match(h.runHook('session-start', { ...startInput(w), cwd: sub }, ctx).hookSpecificOutput.additionalContext, /^Notes from the usage-saver plugin\./, 'project false beats user true: the plugin works');
    assert.equal(readEvents(w.dataDir).filter((e) => e.action === 'two-savers').length, 0);
  } finally {
    rm(w.base);
  }
});

import fs from 'node:fs';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from '../lib/core.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULTS = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'defaults.json'), 'utf8'));

export function tmpDir(prefix = 'ms-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

export function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

export function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

export function readEvents(dataDir) {
  const f = path.join(dataDir, 'events.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

// A large Markdown document with headings, a fenced block holding a fake heading, and filler.
export function bigMarkdown(sections = 12, linesPer = 40) {
  const out = ['# Big reference', '', 'Intro line.', ''];
  for (let s = 1; s <= sections; s++) {
    out.push(`## Section ${s}`);
    for (let i = 0; i < linesPer; i++) out.push(`Line ${i} of section ${s}: ${'lorem ipsum '.repeat(4)}`);
    if (s === 2) out.push('```bash', '# not a heading', '```');
    out.push(`### Detail ${s}.1`, 'detail text', '');
  }
  return out.join('\n') + '\n';
}

export function bigJson() {
  const obj = { $schema: 'x', title: 'Report', properties: {}, items: [] };
  for (let i = 0; i < 80; i++) obj.properties[`field${i}`] = { type: 'string', description: 'd'.repeat(30), enum: ['a', 'b', 'c'] };
  for (let i = 0; i < 50; i++) obj.items.push({ id: i, name: `n${i}` });
  return JSON.stringify(obj, null, 2) + '\n';
}

// A long tool output with one sanitizer line in the middle.
export function bigOutput(lines = 400) {
  const out = [];
  for (let i = 1; i <= lines; i++) {
    if (i === Math.floor(lines / 2)) {
      out.push('==4242==ERROR: AddressSanitizer: heap-buffer-overflow on address 0x602000000011 at pc 0x0000004f2c3a');
      out.push('    #0 0x4f2c3a in parse_header /src/mocked/parse.c:118:9');
      out.push('    #1 0x4f1b20 in handle_conn /src/mocked/net.c:77:5');
    } else out.push(`progress ${i}: ${'.'.repeat(60)}`);
  }
  return out.join('\n') + '\n';
}

export function hookInput(fields) {
  return { session_id: 'sess-1', agent_id: 'agent-1', agent_type: 'hunter-finder', cwd: '/work', ...fields };
}

// The environment for a child process of a test: the parent's, with every path the plugin derives
// from it (home, Claude config folder, plugin data, project) moved under `base`, so a script run by
// a test reads and writes nothing outside the plugin and the temp folder.
export function isolatedEnv(base, extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(USAGE_SAVER_|MYTHOS_SAVER_|CLAUDE_)/.test(k)) delete env[k]; // legacy-0.4.6: the old prefix is stripped too
  return { ...env, HOME: path.join(base, 'home'), USERPROFILE: path.join(base, 'home'), CLAUDE_CONFIG_DIR: path.join(base, 'home', '.claude'), ...extra };
}

// The file a shaping view names (B5 review F5: the events keep only its salted hash): a spill view's "saved in
// <path> (line numbers", a fold view's "saved whole in <path>;".
export function spillFileOf(view) {
  const m = /saved in (\S+) \(line numbers/.exec(view || '') || /saved whole in (\S+?); line numbers/.exec(view || '');
  return m ? m[1] : null;
}

// The data folder's telemetry salt as the hooks created it ('' when none).
export function saltOf(dataDir) {
  try {
    return fs.readFileSync(path.join(dataDir, 'state', 'telemetry-salt'), 'utf8').trim();
  } catch (e) {
    return '';
  }
}

// 0.4.5 FL6 / FS12: wall-clock bounds that hold on a loaded machine. `timeBound(ms)`: the bound a test sets for an
// idle machine, scaled by how much slower a fixed calibration workload (string splits and regex scans, the work the
// bounded code does) runs right now than it does idle; never below 1x, at most MAX_SCALE x. A quadratic run stays far
// above it (the bounded inputs are sized so that one takes minutes); a loaded box (three suites at once, load 12)
// only stretches it.
const CAL_IDLE_MS = 12;
const MAX_SCALE = 20;
function calibrationOnce() {
  const t0 = performance.now();
  let s = 0;
  const text = 'line 0123456789 abcdef ghij\n'.repeat(6000);
  for (let i = 0; i < 6; i++) {
    s += text.split('\n').length;
    s += (text.match(/\d+/g) || []).length;
    s += text.replace(/[aeiou]/g, '').length;
  }
  if (s < 0) throw new Error('unreachable');
  return performance.now() - t0;
}
export function loadScale() {
  calibrationOnce();
  const runs = [calibrationOnce(), calibrationOnce(), calibrationOnce()].sort((a, b) => a - b);
  return Math.min(MAX_SCALE, Math.max(1, runs[1] / CAL_IDLE_MS));
}
export function timeBound(idleMs) {
  return idleMs * loadFactor();
}
// Fix round 2: how loaded the machine is now: the calibration's slowdown (twice it when it shows any: memory-bound
// work slows more than it), or the 1-minute load average per CPU, whichever is larger; at least 1, at most MAX_SCALE.
// (Four suites at once, load 18 on 8 CPUs: the single-threaded calibration still gets a CPU and says ~1x.)
export function loadFactor() {
  const s = loadScale();
  const cpus = Math.max(1, (os.cpus() || []).length);
  const avg = (os.loadavg() || [0])[0] / cpus;
  return Math.min(MAX_SCALE, Math.max(1, s > 1.15 ? 2 * s : 1, avg));
}
// Fix round 2 (FL6 / FS12): `run` must finish within `idleMs` on an idle machine. Over it, the bound is idleMs x at
// least 3 (and the load factor); still over, `run` runs once more and the faster of the two runs must be within it
// (a loaded box stretches one run, a quadratic or exponential one stays far above both). Returns the FIRST run's
// result (the caller's assertions use it). `run` must be safe to repeat.
export function timed(idleMs, label, run) {
  let t0 = performance.now();
  const out = run();
  const ms = performance.now() - t0;
  if (ms < idleMs) return out;
  const bound = idleMs * Math.max(3, loadFactor());
  if (ms < bound) return out;
  t0 = performance.now();
  run();
  const ms2 = performance.now() - t0;
  assert.ok(Math.min(ms, ms2) < bound, `${label}: ${ms.toFixed(0)} ms, again ${ms2.toFixed(0)} ms (idle bound ${idleMs} ms; loaded bound ${bound.toFixed(0)} ms)`);
  return out;
}

// 0.5.0 WP4: the hunter pack is off by default. A test that needs it (the 0.4.6 behaviour) writes HUNTER_ON as its
// config.json (or merges it into its fileText) and takes the knob base values from HUNTER_DEFAULTS, the effective
// defaults of that config (resolveConfig's `defaults`: the pack's own values in place).
export const HUNTER_ON = { version: 2, rules: { packs: { hunter: { enabled: true } } } };
export const HUNTER_DEFAULTS = core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify(HUNTER_ON), env: {} }).defaults;

// A config object (any shape: version 1 spellings too) with the hunter pack switched on, unless it already says
// otherwise. For tests whose intent is the 0.4.6 behaviour with the pack on (their setup, not their assertions).
export function withHunter(config) {
  const c = config ? clone(config) : { version: 2 };
  if (c.rules === undefined || c.rules === null || typeof c.rules !== 'object' || Array.isArray(c.rules)) c.rules = {};
  if (c.rules.packs === undefined || typeof c.rules.packs !== 'object' || Array.isArray(c.rules.packs)) c.rules.packs = {};
  c.rules.packs.hunter = { enabled: true, ...(c.rules.packs.hunter && typeof c.rules.packs.hunter === 'object' ? c.rules.packs.hunter : {}) };
  return c;
}

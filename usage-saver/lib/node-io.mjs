// Node-only helpers for the hook scripts and CLI scripts (never imported by the mod).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from './core.mjs';
import * as lifecycle from './lifecycle.mjs';
import * as policy from './policy.mjs';
import * as rules from './rules.mjs';

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PLATFORM = process.platform === 'win32' ? 'win32' : 'posix';
export const OS_PLATFORM = process.platform;

// The real I/O: every file-system, environment and clock access of the hook handlers goes through
// one object of this shape (`ctx.io`), so a test can swap or break any single operation. The
// helpers below take it as their last argument and default to the real one.
export function nodeIo(env = process.env) {
  return {
    env,
    now: () => Date.now(),
    cwd: () => process.cwd(),
    homedir: () => os.homedir(),
    readStdin: () => readStdin(),
    readText: (file) => fs.readFileSync(file, 'utf8'),
    // `length` bytes from `offset` as text (a bounded peek into a large file: B2 review F9).
    readBytes: (file, offset, length) => {
      const fd = fs.openSync(file, 'r');
      try {
        const n = Math.max(0, Math.min(Number(length) || 0, 4 * 1024 * 1024));
        const buf = Buffer.alloc(n);
        const got = fs.readSync(fd, buf, 0, n, Math.max(0, Number(offset) || 0));
        return buf.subarray(0, got).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    },
    stat: (p) => fs.statSync(p),
    // B7 review F14: the path itself (a symbolic link is not followed).
    lstat: (p) => fs.lstatSync(p),
    readdir: (dir) => fs.readdirSync(dir),
    mkdirp: (dir) => fs.mkdirSync(dir, { recursive: true }),
    writeText: (file, text, flag = 'w') => fs.writeFileSync(file, text, { encoding: 'utf8', flag }),
    appendText: (file, text) => fs.appendFileSync(file, text, 'utf8'),
    rename: (from, to) => fs.renameSync(from, to),
    remove: (p) => fs.rmSync(p, { recursive: true, force: true }),
    setTimes: (p, t) => fs.utimesSync(p, t, t),
    // Whether a process with this pid exists (signal 0 tests, sends nothing; EPERM: it exists, not ours).
    pidAlive: (pid) => {
      try {
        process.kill(Number(pid), 0);
        return true;
      } catch (e) {
        return !!(e && e.code === 'EPERM');
      }
    },
    // A blocking pause (the handlers are synchronous): the heartbeat check polls with it. At most 60 s.
    sleep: (ms) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, Math.min(Number(ms) || 0, 60000)));
    },
    // Random bytes as hex (the telemetry salt, B5 review F8).
    randomHex: (bytes) => crypto.randomBytes(Math.max(1, Math.min(Number(bytes) || 16, 64))).toString('hex'),
    // Where a symbolic link points (B8: /proc/<CLAUDE_PID>/exe names the running Claude Code binary, whose
    // file name is its version; the environment's CLAUDE_CODE_EXECPATH can be an outer Claude Code's).
    readlink: (p) => fs.readlinkSync(p),
  };
}

// B5 review F8: the data folder's telemetry salt (<data>/state/telemetry-salt, 32 hex chars), created once
// (exclusive create, so parallel hooks agree; a lost race reads the winner's). Every path and command hash
// in the hooks' events, the mod's records and the stats joins is salted with it; it is never logged.
// Missing and not creatable (an unwritable folder): a salt for this process only ('' when even that fails).
export function telemetrySalt(dataDir, io = NODE_IO) {
  if (typeof dataDir !== 'string' || dataDir === '') return '';
  const file = path.join(dataDir, 'state', 'telemetry-salt');
  const read = () => {
    const t = readTextOrNull(file, io);
    return typeof t === 'string' && /^[0-9a-f]{32}$/.test(t.trim()) ? t.trim() : null;
  };
  const have = read();
  if (have) return have;
  let fresh = '';
  try {
    fresh = String(io.randomHex(16));
    if (!/^[0-9a-f]{32}$/.test(fresh)) return '';
  } catch (e) {
    return '';
  }
  try {
    io.mkdirp(path.dirname(file));
    io.writeText(file, fresh + '\n', 'wx');
    return fresh;
  } catch (e) {
    return read() || fresh;
  }
}

export const NODE_IO = nodeIo();

// The names of the operations an I/O object carries (the chaos suites break each one in turn).
export const IO_OPERATIONS = Object.freeze(Object.keys(NODE_IO));

// The hook input. Resolves what arrived by `timeoutMs` when stdin never ends (Claude Code closes it).
export function readStdin(timeoutMs = 5000, stream = process.stdin) {
  return new Promise((resolve) => {
    let data = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(data);
    };
    const timer = setTimeout(finish, timeoutMs);
    if (stream.isTTY) return finish();
    stream.setEncoding('utf8');
    stream.on('data', (c) => (data += c));
    stream.on('end', finish);
    stream.on('error', finish);
  });
}

// Data directory: USAGE_SAVER_DATA_DIR (or its 0.4.6 spelling), else CLAUDE_PLUGIN_DATA, else ~/.usage-saver
// (documented fallback). An old plugin's folder is never chosen: this plugin writes nothing into one.
export function resolveDataDir(env = process.env, io = NODE_IO) {
  return core.dataDirFromEnv(env) || path.join(io.homedir(), '.usage-saver');
}

export function configDir(env = process.env, io = NODE_IO) {
  return core.configDirFromEnv(env, PLATFORM) || path.join(io.homedir(), '.claude');
}

export function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

// Parsed JSON of a file, or null when it is missing or not valid JSON.
export function readJsonOrNull(file, io = NODE_IO) {
  const t = readTextOrNull(file, io);
  if (t === null) return null;
  const p = core.parseJsonText(t);
  return p.error ? null : p.value;
}

export function writeJson(file, value, io = NODE_IO) {
  io.mkdirp(path.dirname(file));
  io.writeText(file, JSON.stringify(value));
}

export function readTextOrNull(file, io = NODE_IO) {
  try {
    return io.readText(file);
  } catch (e) {
    return null;
  }
}

// The text of a file that is a regular file of at most `maxBytes`, else null (a folder, a FIFO or a device is never
// opened: it could block; a larger file is never read whole). Looks first with `stat`, then reads; never throws.
export function readTextBounded(file, maxBytes, io = NODE_IO) {
  try {
    const s = io.stat(file);
    if (!s || !s.isFile() || !(s.size <= maxBytes)) return null;
    return io.readText(file);
  } catch (e) {
    return null;
  }
}

// The text of a user config file, or null when there is none. A file that exists but cannot be
// read (EACCES, a folder, I/O error) is a problem, not an absent file: it goes to `problems`.
function readConfigText(file, label, io, problems) {
  try {
    return io.readText(file);
  } catch (e) {
    // ENOTDIR: a part of the path is a file (a data folder that is a file), so the file cannot exist.
    if (!(e && (e.code === 'ENOENT' || e.code === 'ENOTDIR'))) problems.push(`${label}: cannot be read (${(e && typeof e.code === 'string' && e.code) || 'error'}); ignored`); // no path: it holds the home folder
    return null;
  }
}

export function loadConfig({ root = PLUGIN_ROOT, dataDir, env = process.env, io = NODE_IO, otherSaver = null } = {}) {
  const defaultsText = io.readText(path.join(root, 'config', 'defaults.json'));
  const defaults = JSON.parse(defaultsText.replace(/^﻿/, ''));
  const pre = [];
  const fileText = dataDir ? readConfigText(path.join(dataDir, 'config.json'), 'config.json', io, pre) : null;
  let envConfigText = null;
  const rawEc = core.saverEnv(env, 'CONFIG');
  const ec = typeof rawEc === 'string' ? rawEc.trim() : '';
  if (ec !== '') {
    if (ec.startsWith('{')) envConfigText = ec;
    else {
      envConfigText = readTextOrNull(ec, io);
      if (envConfigText === null) pre.push('USAGE_SAVER_CONFIG: the file it names cannot be read; ignored');
    }
  }
  const r = core.resolveConfig({ defaults, fileText, envConfigText, env, otherSaver });
  r.errors.unshift(...pre);
  // Read and parse failures of the user's config: its settings are not in force (session-start
  // logs them as an `error` event).
  r.readErrors = [...pre, ...r.errors.filter((e) => /^(config\.json|USAGE_SAVER_CONFIG): .*; ignored$/.test(e) && !pre.includes(e))];
  // 0.5.0 WP4: r.defaults is resolveConfig's effective base (the hunter pack's own values in place when it is on).
  return r;
}

// 0.5.0 R1.5 (D9): what the decision `core.otherSaverOf` needs to tell whether the old plugin is loaded in this
// session, read from the files Claude Code and the old plugin leave: the settings scopes (managed, the process's
// --settings, project local, project, user), the plugin registry, the --plugin-dir manifests, and the old plugin's
// heartbeat for THIS process (same pid and process start time). Nothing is written. Every read fails open: what
// cannot be read is absent, and the result is always a plain object.
const TWO_SAVERS_READ_MAX = 1024 * 1024;
export function otherSaverInputs({ env = process.env, cwd = '', cfgDir = null, osPlatform = OS_PLATFORM, sessionId = null, managedSettings = null, io = NODE_IO } = {}) {
  const out = { layers: [], installed: null, pluginDirNames: [], heartbeat: false };
  try {
    const e = env && typeof env === 'object' ? env : {};
    const pid = typeof e.CLAUDE_PID === 'string' && /^\d{1,10}$/.test(e.CLAUDE_PID) && PLATFORM !== 'win32' ? e.CLAUDE_PID : null;
    // A bounded peek (readBytes: a settings file or a heartbeat is small), null when it cannot be read.
    const read = (file) => {
      if (typeof file !== 'string' || file === '') return null;
      try {
        return io.readBytes(file, 0, TWO_SAVERS_READ_MAX);
      } catch (err) {
        return null;
      }
    };
    const project = typeof cwd === 'string' && cwd !== '' ? cwd : typeof e.CLAUDE_PROJECT_DIR === 'string' ? e.CLAUDE_PROJECT_DIR : '';
    const cmdline = pid ? read(`/proc/${pid}/cmdline`) : null;
    const layer = (label, text) => {
      const l = core.settingsLayerOf(label, text);
      if (l) out.layers.push(l);
    };
    for (const f of managedSettings ? [managedSettings] : core.managedSettingsPaths(osPlatform)) layer('managed settings', read(f));
    for (const flag of core.flagValues(cmdline, '--settings').slice(-1)) {
      if (flag.trim().startsWith('{')) layer('cli --settings', flag);
      else if (flag.trim() !== '') layer('cli --settings file', read(core.isAbsolutePath(flag) ? flag : path.join(project, flag)));
    }
    if (project) {
      layer('project settings.local.json', read(path.join(project, '.claude', 'settings.local.json')));
      layer('project settings.json', read(path.join(project, '.claude', 'settings.json')));
    }
    if (cfgDir) {
      layer('user settings.json', read(path.join(cfgDir, 'settings.json')));
      out.installed = core.registryKeys(read(path.join(cfgDir, 'plugins', 'installed_plugins.json')));
    }
    for (const dir of core.flagValues(cmdline, '--plugin-dir')) {
      const name = core.manifestNameOf(read(path.join(core.isAbsolutePath(dir) ? dir : path.join(project, dir), '.claude-plugin', 'plugin.json')));
      if (name) out.pluginDirNames.push(name);
    }
    if (pid && cfgDir) {
      const procStart = lifecycle.procStartOf(read(`/proc/${pid}/stat`));
      let names = [];
      try {
        names = io.readdir(path.join(cfgDir, 'plugins', 'data')).filter((n) => typeof n === 'string' && n.startsWith(core.LEGACY_DATA_PREFIX));
      } catch (err) {
        names = [];
      }
      const files = [];
      for (const n of names) {
        files.push(path.join(cfgDir, 'plugins', 'data', n, 'state', `mod-pid-${core.shortId(pid)}.json`));
        if (typeof sessionId === 'string' && sessionId !== '') files.push(path.join(cfgDir, 'plugins', 'data', n, 'state', core.shortId(sessionId), 'mod.json'));
      }
      out.heartbeat = files.some((f) => core.heartbeatIsOtherSaverOfThisProcess(read(f), { pid, procStart }));
    }
  } catch (err) {
    // fail open: what was read so far stands, the rest is absent
  }
  return out;
}

// The policy tables: the shipped files (config/policy.<profile>.json) and the user's overlay
// (<data>/policy.json), each parsed and validated (policy.validatePolicy). A shipped file that cannot
// be read or is rejected leaves its profile on the built-in constants and says so in `errors`; an
// overlay that does not exist is null, one that cannot be read, parsed or validated is ignored with an
// error.
export function loadPolicies({ root = PLUGIN_ROOT, dataDir, io = NODE_IO } = {}) {
  const errors = [];
  const shipped = {};
  for (const [name, file] of Object.entries(policy.POLICY_FILES)) {
    const full = path.join(root, 'config', file);
    const text = readConfigText(full, file, io, errors);
    if (text === null) {
      if (!errors.some((e) => e.startsWith(`${file}:`))) errors.push(`${file}: missing; the ${name} rules are not applied`);
      shipped[name] = null;
      continue;
    }
    const p = core.parseJsonText(text);
    shipped[name] = p.error ? { rules: [], errors: [`${file}: ${p.error}`], rejected: true } : policy.validatePolicy(p.value, name);
    errors.push(...shipped[name].errors);
  }
  let overlay = null;
  const overlayFile = dataDir ? path.join(dataDir, 'policy.json') : null;
  if (overlayFile) {
    const text = readConfigText(overlayFile, 'policy.json', io, errors);
    if (text !== null && text.trim() !== '') {
      const p = core.parseJsonText(text);
      overlay = p.error ? { rules: [], errors: [`policy.json: ${p.error}; ignored`], rejected: true } : policy.validatePolicy(p.value, 'policy.json');
      errors.push(...overlay.errors);
    }
  }
  return { shipped, overlay, overlayFile, errors };
}

// The built-in rule texts (config/rules/*.txt, rules.RULE_FILES): { texts: { name: string | null },
// sha256: { name: hex | null }, errors }. A file that cannot be read is null and named in `errors`.
export function loadRuleTexts({ root = PLUGIN_ROOT, io = NODE_IO } = {}) {
  const texts = {};
  const shas = {};
  const errors = [];
  for (const [name, file] of Object.entries(rules.RULE_FILES)) {
    try {
      texts[name] = io.readText(path.join(root, 'config', 'rules', file));
      shas[name] = sha256(texts[name]);
    } catch (e) {
      texts[name] = null;
      shas[name] = null;
      errors.push(`config/rules/${file}: ${(e && (e.code || e.message)) || e}`);
    }
  }
  return { texts, sha256: shas, errors };
}

const MAX_LOG_BYTES = 20 * 1024 * 1024;

export function appendEvent(dataDir, event, io = NODE_IO) {
  try {
    io.mkdirp(dataDir);
    const file = path.join(dataDir, 'events.jsonl');
    try {
      if (io.stat(file).size > MAX_LOG_BYTES) io.rename(file, path.join(dataDir, `events-${io.now()}.jsonl`));
    } catch (e) {
      // no file yet
    }
    io.appendText(file, JSON.stringify(event) + '\n');
    return true;
  } catch (e) {
    return false;
  }
}

// Creates `<dir>/<name>` exclusively. True when this call created it, false when it existed.
export function markOnce(dir, name, io = NODE_IO) {
  io.mkdirp(dir);
  try {
    io.writeText(path.join(dir, name), new Date(io.now()).toISOString(), 'wx');
    return true;
  } catch (e) {
    if (e && e.code === 'EEXIST') return false;
    throw e;
  }
}

// Writes the whole text and checks the size on disk; throws when the copy is not complete.
export function writeVerified(file, text, io = NODE_IO) {
  io.mkdirp(path.dirname(file));
  io.writeText(file, text, 'wx');
  const want = Buffer.byteLength(text, 'utf8');
  const got = io.stat(file).size;
  if (got !== want) throw new Error(`spill file '${file}' has ${got} bytes, expected ${want}`);
  return file;
}

// Removes direct children of `dir` older than `maxAgeMs` (by mtime). Only used on the plugin's own
// spill/ and state/ folders.
// `keep(name)` spares an entry whatever its age (a live process's heartbeat, B4 review F9).
// `deep` (B5 review F9, telemetry folders): a folder's age is that of its newest file, not the folder's own
// mtime (a part file rewritten in place does not touch its folder: a live session's folder looks old).
export function pruneOld(dir, maxAgeMs, now = Date.now(), io = NODE_IO, keep = null, deep = false) {
  let removed = 0;
  let entries = [];
  try {
    entries = io.readdir(dir);
  } catch (e) {
    return 0;
  }
  for (const name of entries) {
    const p = path.join(dir, name);
    try {
      const st = io.stat(p);
      const mtime = deep && st.isDirectory() ? newestMtime(p, st.mtimeMs, io) : st.mtimeMs;
      if (now - mtime > maxAgeMs && !(keep && keep(name))) {
        io.remove(p);
        removed++;
      }
    } catch (e) {
      // skip
    }
  }
  return removed;
}

// The newest mtime of a folder and its direct children (an unreadable child does not count).
function newestMtime(p, own, io) {
  let newest = own;
  try {
    for (const f of io.readdir(p)) {
      try {
        newest = Math.max(newest, io.stat(path.join(p, f)).mtimeMs);
      } catch (e) {
        // gone meanwhile
      }
    }
  } catch (e) {
    // unreadable: its own mtime
  }
  return newest;
}

// Removes files in `dir` whose names match `re` and whose mtime is older than `maxAgeMs`.
export function pruneFiles(dir, re, maxAgeMs, now = Date.now(), io = NODE_IO) {
  let removed = 0;
  let entries = [];
  try {
    entries = io.readdir(dir);
  } catch (e) {
    return 0;
  }
  for (const name of entries) {
    if (!re.test(name)) continue;
    const p = path.join(dir, name);
    try {
      const st = io.stat(p);
      if (st.isFile() && now - st.mtimeMs > maxAgeMs) {
        io.remove(p);
        removed++;
      }
    } catch (e) {
      // skip
    }
  }
  return removed;
}

// Keeps the folders under `dir` (one per session: <data>/telemetry/<session>/) within `maxBytes` in all:
// the oldest folders (by mtime) go first. Sizes are summed over the files directly inside each folder.
// Returns the number of folders removed.
export function pruneToSize(dir, maxBytes, io = NODE_IO) {
  let entries = [];
  try {
    entries = io.readdir(dir);
  } catch (e) {
    return 0;
  }
  const folders = [];
  let total = 0;
  for (const name of entries) {
    const p = path.join(dir, name);
    try {
      const st = io.stat(p);
      let size = st.isFile() ? st.size : 0;
      let mtimeMs = st.mtimeMs;
      if (st.isDirectory()) {
        for (const f of io.readdir(p)) {
          try {
            const fs2 = io.stat(path.join(p, f));
            size += fs2.size;
            // B5 review F9: a folder is as new as its newest file (oldest-first removal by that).
            mtimeMs = Math.max(mtimeMs, fs2.mtimeMs);
          } catch (e) {
            // gone meanwhile
          }
        }
      }
      folders.push({ p, size, mtimeMs });
      total += size;
    } catch (e) {
      // skip
    }
  }
  folders.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removed = 0;
  for (const f of folders) {
    if (total <= maxBytes) break;
    try {
      io.remove(f.p);
      total -= f.size;
      removed++;
    } catch (e) {
      // skip
    }
  }
  return removed;
}

// Sets a folder's mtime to now (keeps a running session's state out of the 3-day prune).
export function touchDir(dir, nowMs, io = NODE_IO) {
  try {
    io.setTimes(dir, new Date(nowMs));
    return true;
  } catch (e) {
    return false;
  }
}

export function isDirectory(p, io = NODE_IO) {
  try {
    return io.stat(p).isDirectory();
  } catch (e) {
    return false;
  }
}

export function agentDefinitionExists(name, { cfgDir, projectDir } = {}, io = NODE_IO) {
  const file = `${name}.md`;
  const candidates = [];
  if (cfgDir) candidates.push(path.join(cfgDir, 'agents', file));
  if (projectDir) candidates.push(path.join(projectDir, '.claude', 'agents', file));
  return candidates.some((p) => {
    try {
      return io.stat(p).isFile();
    } catch (e) {
      return false;
    }
  });
}

// 0.4.4: the opening of each agent definition whose name passes `accept` (the spawn guard's name pattern),
// from <cfg>/agents and <project>/.claude/agents: [{ name, text }] with the first DEF_PEEK bytes of each file
// (the frontmatter and the body's first lines). Bounded (DEF_FILES_MAX files); an unreadable folder or file is
// skipped. Used only when the opening of a generic-type spawn prompt names no agent.
const DEF_PEEK = 8192;
const DEF_FILES_MAX = 64;
export function agentDefinitionTexts({ cfgDir, projectDir } = {}, accept = () => true, io = NODE_IO) {
  const dirs = [];
  if (cfgDir) dirs.push(path.join(cfgDir, 'agents'));
  if (projectDir) dirs.push(path.join(projectDir, '.claude', 'agents'));
  const out = [];
  const seen = new Set();
  for (const dir of dirs) {
    let entries = [];
    try {
      entries = io.readdir(dir);
    } catch (e) {
      continue;
    }
    for (const f of entries) {
      if (out.length >= DEF_FILES_MAX) return out;
      const m = /^(.+)\.md$/i.exec(String(f));
      if (!m) continue;
      const name = m[1].toLowerCase();
      if (seen.has(name)) continue;
      let ok = false;
      try {
        ok = !!accept(name);
      } catch (e) {
        ok = false;
      }
      if (!ok) continue;
      try {
        const p = path.join(dir, String(f));
        if (!io.stat(p).isFile()) continue;
        out.push({ name, text: io.readBytes(p, 0, DEF_PEEK) });
        seen.add(name);
      } catch (e) {
        // skip
      }
    }
  }
  return out;
}

// 0.5.0 WP4 (D6, R4.5): the evidence that the hunter workflow is installed: the skill (<cfg>/skills/hunter/SKILL.md) and
// agent definitions (<cfg>/agents/hunter-*.md), at user level and, when a project folder is known, under
// <project>/.claude/. Read only; the paths found (at most DEF_FILES_MAX), [] when nothing is there or a read fails.
export function detectHunter({ cfgDir, projectDir } = {}, io = NODE_IO) {
  const roots = [];
  if (cfgDir) roots.push(cfgDir);
  if (projectDir) roots.push(path.join(projectDir, '.claude'));
  const out = [];
  for (const root of roots) {
    const skill = path.join(root, 'skills', 'hunter', 'SKILL.md');
    try {
      if (io.stat(skill).isFile()) out.push(skill);
    } catch (e) {
      // not there
    }
    let entries = [];
    try {
      entries = io.readdir(path.join(root, 'agents'));
    } catch (e) {
      entries = [];
    }
    for (const f of entries.map(String).sort()) {
      if (out.length >= DEF_FILES_MAX) return out;
      if (!/^hunter-.+\.md$/i.test(f)) continue;
      const p = path.join(root, 'agents', f);
      try {
        if (io.stat(p).isFile()) out.push(p);
      } catch (e) {
        // skip
      }
    }
  }
  return out;
}

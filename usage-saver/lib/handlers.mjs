// Hook handlers: one function per hook event. Each takes the parsed hook input and a context and
// returns the hook's JSON output. `runHook` wraps them so that any exception passes the original
// call or result through unchanged ({}), and logs the error.
// Every file-system, environment and clock access goes through `ctx.io` (node-io.mjs `nodeIo()` in
// production), so a test can run a handler on fake or broken I/O; this file imports no `node:fs`.
import path from 'node:path';
import * as core from './core.mjs';
import * as io from './node-io.mjs';
import * as lifecycle from './lifecycle.mjs';
import * as policy from './policy.mjs';
import * as rules from './rules.mjs';
import * as shape from './shape.mjs';
import * as telemetry from './telemetry.mjs';
import * as modelcard from './modelcard.mjs';
import * as compat from './compat.mjs';
import { runSelfTest } from './selftest.mjs';
import * as compact from './compact.mjs';
import * as reattach from './reattach.mjs';

const PASS = {};
// Claude Code keeps about 2 KB of the stdout of an output it saved itself.
const PREVIEW_BUDGET = 1950;
// (The spill thresholds and gains are lib/shape.mjs BASH, B3.)

// The handlers' context. `overrides.io` replaces any of the real I/O operations (the rest stay
// real); `env` and `now` are shorthands for `io.env` and `io.now`.
export function makeContext(overrides = {}) {
  const x = { ...io.nodeIo(), ...(overrides.io || {}) };
  if (overrides.env) x.env = overrides.env;
  if (overrides.now) x.now = overrides.now;
  const env = x.env;
  const platform = overrides.platform || io.PLATFORM;
  return {
    io: x,
    env, // = io.env (kept for callers; handlers read ctx.io.env)
    platform,
    // The OS (for the managed-settings path): win32 / darwin / linux ...
    osPlatform: overrides.osPlatform || io.OS_PLATFORM,
    managedSettings: overrides.managedSettings || null,
    root: overrides.root || io.PLUGIN_ROOT,
    dataDir: overrides.dataDir || io.resolveDataDir(env, x),
    cfgDir: overrides.cfgDir || io.configDir(env, x),
    home: overrides.home || core.homeFromEnv(env, platform) || '',
    // The heartbeat check's polling: up to `polls` more reads, `pollMs` apart (20 s in all).
    modCheck: overrides.modCheck || { polls: 100, pollMs: 200 },
    loaded: null,
  };
}

const now = (ctx) => ctx.io.now();

// Telemetry: the hooks' records follow `telemetry.enabled` and the kill switch, not the profile.
const TELEMETRY_MAX_BYTES = 256 * 1024 * 1024;
function telemetryOn(cfg) {
  return !!(cfg && !cfg.disabled && cfg.telemetry && cfg.telemetry.enabled !== false);
}

// 0.5.0 R1.5 (D9): whether the old plugin is loaded in this session ({ id, via } or null). Read-only and fail open: a read
// that fails means "no other saver". The session id is the hook input's, so the heartbeat of the session is found too.
function otherSaverFor(ctx, input) {
  try {
    const projectDir = typeof ctx.io.env.CLAUDE_PROJECT_DIR === 'string' ? ctx.io.env.CLAUDE_PROJECT_DIR.trim() : '';
    const cwd = projectDir !== '' ? projectDir : input && typeof input.cwd === 'string' ? input.cwd : '';
    const sessionId = input && typeof input.session_id === 'string' ? input.session_id : null;
    const inputs = io.otherSaverInputs({ env: ctx.io.env, cwd, cfgDir: ctx.cfgDir, osPlatform: ctx.osPlatform, sessionId, managedSettings: ctx.managedSettings, io: ctx.io });
    return core.otherSaverOf(inputs);
  } catch (e) {
    return null;
  }
}

// One `guard/two-savers` event per session (the once-marker <data>/state/<session>/two-savers.json). Names and scope only.
function logTwoSavers(ctx, input, other) {
  try {
    const marker = path.join(sessionStateDir(ctx, input || {}), 'two-savers.json');
    try {
      ctx.io.mkdirp(path.dirname(marker));
      ctx.io.writeText(marker, JSON.stringify({ id: other.id, via: other.via, at: now(ctx) }), 'wx');
    } catch (e) {
      if (e && e.code === 'EEXIST') return;
    }
    log(ctx, input || {}, 'guard', 'two-savers', { id: other.id, via: other.via });
  } catch (e) {
    // a log that cannot be written changes nothing
  }
}

function config(ctx, input) {
  if (!ctx.loaded) {
    const otherSaver = otherSaverFor(ctx, input);
    ctx.loaded = io.loadConfig({ root: ctx.root, dataDir: ctx.dataDir, env: ctx.io.env, io: ctx.io, otherSaver });
    if (otherSaver) logTwoSavers(ctx, input, otherSaver);
  }
  return ctx.loaded.config;
}

function log(ctx, input, component, action, fields) {
  io.appendEvent(ctx.dataDir, core.makeEvent(input, component, action, fields), ctx.io);
}

function stateDir(ctx, input) {
  return path.join(ctx.dataDir, 'state', core.shortId(input.session_id), core.shortId(input.agent_id || 'main'));
}

function sessionStateDir(ctx, input) {
  return path.join(ctx.dataDir, 'state', core.shortId(input.session_id));
}

// The agent's own record, written by the mod once Claude Code resolved its model, or null.
function ownRecord(ctx, input) {
  if (!input.agent_id) return null;
  const own = io.readJsonOrNull(core.agentRecordPath(ctx.dataDir, input.session_id, input.agent_id), ctx.io);
  return own && typeof own === 'object' ? own : null;
}

// The fresh (under 120 s), unresolved pre-spawn records for this agent_type: its own key, else the
// base name of a renamed teammate (`scout-2` -> `scout`).
function pendingRecords(ctx, input) {
  for (const key of core.pendingKeys(input.agent_type)) {
    const dir = core.pendingDirPath(ctx.dataDir, input.session_id, key);
    let names = [];
    try {
      names = ctx.io.readdir(dir).filter((n) => n.endsWith('.json'));
    } catch (e) {
      continue;
    }
    const recs = [];
    for (const n of names) {
      const r = io.readJsonOrNull(path.join(dir, n), ctx.io);
      if (!r || typeof r !== 'object' || r.resolved) continue;
      const age = now(ctx) - Date.parse(r.at);
      if (age >= -5000 && age <= core.PENDING_MAX_AGE_MS) recs.push({ ...r, key });
    }
    if (recs.length) return recs;
  }
  return [];
}

// How one record targets (the hunter pack, config rules.packs.hunter): agentRegex on its subagent type
// and name, nameRegex on its name, modelRegex on its model unless that model is an unverified guess.
function recordTarget(rec, cfg) {
  const model = typeof rec.model === 'string' && !core.isUnverifiedModel(rec.modelSource) ? rec.model : null;
  return core.targetMatch({ agentType: [rec.subagentType, rec.name], name: [rec.name], model }, cfg);
}

// Shared targeting for C1-C3. Hooks do not see the model, so beyond agent_type ~ agentRegex they use
// what the mod's agent.spawn recorded: the agent's own record (resolved model), else, at its first
// SubagentStart, the pre-spawn records for its agent_type, which must all agree. With no record
// only agent_type can match. With `withModel` (C1) the records are read for a type match too.
// Returns { by, model, record, modelSource, ambiguous }.
function targetOf(ctx, input, cfg, withModel) {
  const none = { by: null, model: null, record: null, modelSource: null, ambiguous: null };
  // Subagents and teammates only: a main session started with --agent carries agent_type but no agent_id.
  if (!input.agent_id) return none;
  // The hook's agent_type is a teammate's name or a subagent's type: the pack's agentRegex and nameRegex
  // both look at it (its role is not known before the records are read).
  const byHook = core.targetMatch({ agentType: [input.agent_type], name: [input.agent_type] }, cfg);
  if (byHook && !withModel) return { ...none, by: byHook };
  const own = ownRecord(ctx, input);
  if (own) io.touchDir(sessionStateDir(ctx, input), now(ctx), ctx.io);
  if (own) return { ...none, by: byHook || recordTarget(own, cfg), model: own.model || null, record: 'spawn', modelSource: own.modelSource || null };
  const recs = input.agent_id ? pendingRecords(ctx, input) : [];
  if (!recs.length) return byHook ? { ...none, by: byHook } : none;
  const verdicts = recs.map((r) => recordTarget(r, cfg));
  if (!byHook && new Set(verdicts.map((v) => !!v)).size > 1) {
    return { ...none, ambiguous: recs.map((r, i) => ({ subagentType: r.subagentType, name: r.name, model: r.model, modelSource: r.modelSource, targeted: !!verdicts[i] })) };
  }
  const newest = recs.reduce((a, b) => (Date.parse(b.at) > Date.parse(a.at) ? b : a));
  return {
    ...none,
    by: byHook || recordTarget(newest, cfg),
    model: newest.model || null,
    record: recs.length > 1 ? `pending(${recs.length})` : 'pending',
    modelSource: newest.modelSource || null,
  };
}

// ---------------------------------------------------------------- reliability kit (B8, PLAN §9 R4)

// The component a handler serves (its failures count against that component's circuit breaker).
export const HANDLER_COMPONENT = Object.freeze({ 'session-start': 'rules', 'subagent-start': 'rules', 'post-bash': 'spill', 'pre-agent': 'spawn-guard', 'pre-read': 'read-fallback', compact: 'compaction-instructions', 'prompt-submit': 'compaction-instructions' });

function pidOf(ctx) {
  const raw = ctx.io.env.CLAUDE_PID;
  return typeof raw === 'string' && /^\d{1,10}$/.test(raw) ? raw : null;
}

// The running Claude Code version (hook input has none): the binary /proc/<CLAUDE_PID>/exe points to
// (its file name is the version), else what the mod of this process wrote in its heartbeat; null when
// neither tells. Asked once per hook process.
export function engineVersion(ctx) {
  if (ctx.engineVersion !== undefined) return ctx.engineVersion;
  ctx.engineVersion = null;
  const pid = pidOf(ctx);
  let v = null;
  if (pid && ctx.platform !== 'win32') {
    try {
      v = compat.versionFromExe(ctx.io.readlink(`/proc/${pid}/exe`));
    } catch (e) {
      v = null;
    }
  }
  if (!v && pid) {
    const hb = lifecycle.parseHeartbeat(io.readTextOrNull(lifecycle.processHeartbeatPath(ctx.dataDir, pid), ctx.io));
    if (hb && String(hb.pid) === pid && hb.engine && typeof hb.engine.version === 'string') v = hb.engine.version;
  }
  const k = v ? compat.versionKey(v) : 'unknown';
  ctx.engineVersion = k === 'unknown' ? null : k;
  return ctx.engineVersion;
}

function readRecord(ctx, file, id) {
  return compat.parseRecord(io.readTextOrNull(file, ctx.io), id);
}

// The state of one component for this hook call: safe mode, this session's breaker, a trip of this
// version. Two small reads (both usually absent). Never throws: a state that cannot be read is absent.
export function componentStateFor(ctx, input, cfg, id) {
  try {
    const version = engineVersion(ctx);
    const tripped = version ? readRecord(ctx, compat.verdictPath(ctx.dataDir, version, id, 'tripped'), id) : null;
    const breaker = input && input.session_id ? readRecord(ctx, compat.breakerTripPath(ctx.dataDir, input.session_id, id), id) : null;
    return compat.componentState({ id, version, verdicts: tripped ? { tripped } : {}, breaker: { tripped: breaker }, safe: core.safeMode(cfg), trustNew: !!(cfg && cfg.compat && cfg.compat.trustNewVersions === true), nowMs: now(ctx) });
  } catch (e) {
    return compat.componentState({ id, safe: core.safeMode(cfg) });
  }
}

// A component off for this call: logged once per session and component (`<component>/skip-off`).
function componentOff(ctx, input, cfg, id) {
  const s = componentStateFor(ctx, input, cfg, id);
  if (s.on) return null;
  let first = true;
  try {
    first = io.markOnce(sessionStateDir(ctx, input), `off-${id}`, ctx.io);
  } catch (e) {
    first = true;
  }
  if (first) log(ctx, input, id === 'rules' || id === 'spill' ? id : 'guard', 'skip-off', { componentId: id, status: s.status, reason: core.clip(s.reason, 200) });
  return s;
}

// One failure of a component in this session: a file of its own (exclusive create, so parallel hook
// processes never lose a count); the failure that reaches the component's threshold creates the trip
// (exclusive too: exactly one process logs it). `invariant`: off at once.
export function recordFailure(ctx, input, id, code, invariant = false) {
  try {
    if (!compat.COMPONENTS[id] || !input || typeof input.session_id !== 'string' || input.session_id === '') return null;
    const dir = compat.breakerDir(ctx.dataDir, input.session_id, id);
    ctx.io.mkdirp(dir);
    const tag = `${process.pid}${Math.floor(Math.random() * 1e9).toString(36)}`;
    ctx.io.writeText(path.join(dir, compat.errorFileName(now(ctx), tag)), JSON.stringify({ v: compat.COMPAT_SCHEMA, code: compat.codeOf(code), atMs: now(ctx) }), 'wx');
    let count = 1;
    try {
      count = ctx.io.readdir(dir).filter(compat.isErrorFile).length;
    } catch (e) {
      count = 1;
    }
    const b = compat.breakerAfter(id, count - 1, invariant);
    if (!b.trip) return null;
    const trip = compat.makeBreakerTrip({ id, session: input.session_id, nowMs: now(ctx), errors: b.errors, reason: invariant ? `invariant:${compat.codeOf(code)}` : code });
    try {
      ctx.io.writeText(compat.breakerTripPath(ctx.dataDir, input.session_id, id), JSON.stringify(trip), 'wx');
    } catch (e) {
      return null; // another process tripped it first (or the folder is unwritable)
    }
    try {
      io.writeJson(compat.noticePath(ctx.dataDir, now(ctx), id), compat.makeNotice({ id, scope: 'session', version: engineVersion(ctx), session: input.session_id, reason: trip.reason, nowMs: now(ctx) }), ctx.io);
    } catch (e) {
      // the trip stands without its notice
    }
    log(ctx, input, 'breaker', 'tripped', { componentId: id, errors: trip.errors, reason: trip.reason, until: new Date(trip.untilMs).toISOString() });
    return trip;
  } catch (e) {
    return null;
  }
}

// The SessionStart canary (PLAN §9 R4): on a Claude Code version this data folder has not seen, run the
// power-on self-test (golden fixtures through every handler, in-process, on a memory file system) and
// record it; a component whose fixture fails is switched off on that version (the install is broken).
// Class B components start `unverified` there (nothing to write: no verdict = unverified) and verify on
// first use. Returns the event fields, or null (version unknown or already seen).
export function versionCanary(ctx, input) {
  const version = engineVersion(ctx);
  if (!version) return null;
  try {
    ctx.io.mkdirp(compat.compatDir(ctx.dataDir, version));
    ctx.io.writeText(compat.seenPath(ctx.dataDir, version), JSON.stringify({ v: compat.COMPAT_SCHEMA, version, atMs: now(ctx), at: new Date(now(ctx)).toISOString(), session: core.shortId(input.session_id) }), 'wx');
  } catch (e) {
    return null; // seen before, or the folder is unwritable (then the next start tries again)
  }
  const t = runSelfTest({ now: () => now(ctx), root: ctx.root });
  try {
    io.writeJson(compat.selftestPath(ctx.dataDir, version), { v: compat.COMPAT_SCHEMA, version, atMs: now(ctx), ok: t.ok, ms: t.ms, checks: t.checks }, ctx.io);
  } catch (e) {
    // the event below still says it
  }
  for (const id of t.failed) {
    try {
      io.writeJson(compat.verdictPath(ctx.dataDir, version, id, 'tripped'), compat.makeVerdict({ id, version, verdict: 'tripped', nowMs: now(ctx), session: input.session_id, check: 'selftest', reason: (t.checks.find((c) => c.component === id && !c.ok) || {}).code || 'selftest' }), ctx.io);
      io.writeJson(compat.noticePath(ctx.dataDir, now(ctx), id), compat.makeNotice({ id, scope: 'version', version, session: input.session_id, reason: 'selftest', nowMs: now(ctx) }), ctx.io);
    } catch (e) {
      // the event below still says it
    }
  }
  const entry = compat.KNOWN[version];
  const fields = { version, known: !!(entry && entry.components.length), knownGood: entry ? entry.components : [], selftest: { ok: t.ok, ms: t.ms, failed: t.failed } };
  log(ctx, input, 'canary', 'version-change', fields);
  return fields;
}

// The notices waiting for a session start (a trip since the last one), shown as ONE line to the person
// (`systemMessage`: displayed, not sent to the model) and then removed. Returns the line or null.
// B8 review F6: the newest 20 are read for the line and EVERY notice file is removed (older ones would come
// back as stale lines at later starts); the caller skips headless starts (nobody sees the line there).
const MAX_NOTICES = 20;
export function takeNotices(ctx, input) {
  const dir = path.join(ctx.dataDir, 'notices');
  let all = [];
  try {
    all = ctx.io.readdir(dir).filter((n) => /^\d+-[a-z-]+\.json$/.test(n)).sort();
  } catch (e) {
    return null;
  }
  const shown = new Set(all.slice(-MAX_NOTICES));
  const notices = [];
  for (const n of all) {
    if (shown.has(n)) {
      const p = core.parseJsonText(io.readTextOrNull(path.join(dir, n), ctx.io)).value;
      if (p && typeof p === 'object' && p.v === compat.COMPAT_SCHEMA) notices.push(p);
    }
    try {
      ctx.io.remove(path.join(dir, n));
    } catch (e) {
      // shown again next time
    }
  }
  const line = compat.noticeLine(notices);
  if (line) log(ctx, input, 'canary', 'notice', { components: [...new Set(notices.map((x) => x.component))], count: notices.length });
  return line;
}

// Hooks-only mode (PLAN §9 R4): the async mod-check found no heartbeat of this process's mod and left
// state/<session>/hooks-only.json; while it is there and no heartbeat appeared since, the mod's components
// are not running in this session.
const HOOKS_ONLY_FILE = 'hooks-only.json';
export function hooksOnly(ctx, input) {
  if (!input || !input.session_id) return false;
  if (io.readTextOrNull(path.join(sessionStateDir(ctx, input), HOOKS_ONLY_FILE), ctx.io) === null) return false;
  return !modAlive(ctx, input);
}

// ---------------------------------------------------------------- SessionStart

export function onSessionStart(input, ctx) {
  const cfg = config(ctx, input);
  try {
    ctx.io.mkdirp(ctx.dataDir);
  } catch (e) {
    // a data folder that cannot be made: the writes below fail open one by one
  }
  // The mod finds this data folder by matching its own root against these (it has no
  // CLAUDE_PLUGIN_DATA); both spellings are kept in case one of them went through a link.
  const rootFile = path.join(ctx.dataDir, 'plugin-root.json');
  // `session` lets the mod pick this folder when two plugin ids load from the same root.
  const roots = [...new Set([ctx.io.env.CLAUDE_PLUGIN_ROOT, ctx.root].filter((x) => typeof x === 'string' && x !== ''))];
  // B8 (state suite): a plugin-root.json that cannot be written (a directory there, a full disk, a read-only
  // folder) costs only the mod's fallback lookup, never the rules text; logged as an error.
  try {
    ctx.io.writeText(rootFile, JSON.stringify({ root: ctx.root, roots, session: input.session_id || null, updated: now(ctx) }));
  } catch (e) {
    log(ctx, input, 'error', 'plugin-root', { code: compat.errorCode(e) });
  }
  // plugin-root.json above is written even when the plugin is off: it is how the mod finds this data
  // folder when the engine does not name it, and so how the mod sees a config.json that says off or
  // disabled. Pruning is housekeeping of the plugin's own files: skipped while inert.
  const day = 24 * 3600 * 1000;
  const on = core.leversOn(cfg);
  const pruneNow = on ? now(ctx) : 0;
  // 0.4.5 FL1: a retention that is not 1..3650 days (validateConfig resets it; this is the second guard) prunes
  // nothing by age: 0 or below would prune every spill folder, rotated log and telemetry folder.
  const keepMs = core.retentionMs(cfg);
  const prunedSpill = on && keepMs ? io.pruneOld(path.join(ctx.dataDir, 'spill'), keepMs, pruneNow, ctx.io) : 0;
  // A live Claude Code process keeps its heartbeat (state/mod-pid-<pid>.json) however old: a reload in it
  // re-asserts its switches from that file.
  const liveHeartbeat = (name) => {
    const m = /^mod-pid-(\d{1,10})\.json$/.exec(name);
    if (!m) return false;
    try {
      return ctx.io.pidAlive(m[1]) === true;
    } catch (e) {
      return false;
    }
  };
  // The telemetry salt is kept whatever its age: hashes of older sessions stay joinable.
  const keepState = (name) => name === 'telemetry-salt' || liveHeartbeat(name);
  const prunedState = on ? io.pruneOld(path.join(ctx.dataDir, 'state'), 3 * day, now(ctx), ctx.io, keepState) : 0;
  // Rotated hook logs (events-<ts>.jsonl) and mod logs (events-mod-*.jsonl); never the live events.jsonl.
  const prunedLogs = on && keepMs ? io.pruneFiles(ctx.dataDir, /^events-(\d+|mod-.+)\.jsonl$/, keepMs, now(ctx), ctx.io) : 0;
  // Telemetry records are kept while the levers are off too (the untreated baseline), so they are
  // pruned whenever telemetry is on: by age (the spill retention) and to TELEMETRY_MAX_BYTES in all.
  let prunedTelemetry = 0;
  if (telemetryOn(cfg)) {
    const tdir = path.join(ctx.dataDir, 'telemetry');
    // B5 review F9: a session folder is as old as its newest part file (deep).
    prunedTelemetry = (keepMs ? io.pruneOld(tdir, keepMs, now(ctx), ctx.io, null, true) : 0) + io.pruneToSize(tdir, TELEMETRY_MAX_BYTES, ctx.io);
  }
  // B9b: the per-session keep-alive summaries the mod's net guard reads (its window is 30 days).
  const prunedKeepalive = on ? io.pruneOld(path.join(ctx.dataDir, 'keepalive'), 31 * day, pruneNow, ctx.io) : 0;
  log(ctx, input, 'session', 'start', {
    source: input.source || null,
    profile: cfg.profile,
    disabled: cfg.disabled,
    sources: ctx.loaded.sources,
    configErrors: ctx.loaded.errors,
    configNotes: ctx.loaded.notes || [],
    pruned: prunedSpill + prunedState + prunedLogs + prunedTelemetry + prunedKeepalive,
  });
  // A config the hooks cannot read or parse leaves the user's settings out of force: say so as an
  // error once per session (every hook keeps running on what it could read).
  if (ctx.loaded.readErrors && ctx.loaded.readErrors.length) log(ctx, input, 'error', 'config', { message: core.clip(ctx.loaded.readErrors.join('; '), 600) });
  // A profile name the plugin does not know (config.json or USAGE_SAVER_PROFILE) made it inert.
  const profileErrors = (ctx.loaded.errors || []).filter((e) => /^(profile|USAGE_SAVER_PROFILE): /.test(e));
  if (profileErrors.length) log(ctx, input, 'error', 'profile', { message: core.clip(profileErrors.join('; '), 600) });
  // USAGE_SAVER_PROFILE turned the plugin off for this session: say so, since a leftover shell setting
  // makes it inert.
  const rawProfile = core.saverEnv(ctx.io.env, 'PROFILE');
  const envProfile = typeof rawProfile === 'string' ? rawProfile.trim() : '';
  if (envProfile !== '' && cfg.profile === 'off' && ctx.loaded.explicit && ctx.loaded.explicit.profile === 'USAGE_SAVER_PROFILE') {
    // 0.4.6 fix 3 (CB N1): the value is named only when it is a profile word this plugin knows.
    const shown = core.knownEnvWord(envProfile) ? envProfile.toLowerCase() : '<set>';
    log(ctx, input, 'session', 'inert-by-env', { value: shown, reason: `USAGE_SAVER_PROFILE=${shown} in the environment: the plugin is inert for this session` });
  }
  // C1 for the main session (start, resume, /clear, and again after a compaction), or, when an agent's
  // own compaction runs the SessionStart hooks with its agent_id, for that agent.
  // B8: the version canary first (a self-test failure switches its component off before it acts).
  if (!cfg.disabled && !input.agent_id) {
    try {
      versionCanary(ctx, input);
    } catch (e) {
      // the canary never stops a session start
    }
  }
  let out = sendRules(input, ctx, cfg, 'SessionStart');
  // 0.4.0 item 6: after a NATIVE compaction the keep-file and the user's constraint sentences ride with the rules
  // re-send (or alone when the rules are not re-sent). Never after a stub answer (nothing was summarised).
  if (!cfg.disabled && input.source === 'compact') {
    let block = null;
    try {
      block = reattachFor(input, ctx, cfg);
    } catch (e) {
      block = null;
      log(ctx, input, 'error', 'reattach', { message: core.clip(core.scrubPaths(String(e && e.message ? e.message : e)), 300) });
    }
    if (block) {
      const prev = out && out.hookSpecificOutput && typeof out.hookSpecificOutput.additionalContext === 'string' ? out.hookSpecificOutput.additionalContext : null;
      out = { ...(out && typeof out === 'object' ? out : {}), ...output('SessionStart', prev ? `${prev}\n\n${block}` : block) };
    }
  }
  // B5 review F8: the telemetry salt exists before the mod's session.start and any tool call (one creator,
  // no race between a hook and the mod); unless the plugin is disabled.
  if (!cfg.disabled) saltOf(ctx);
  // B8 (R4 "Notice"): a component switched off since the last session start: one line to the person.
  // B8 review F6: never at a headless start (`claude -p`, the SDKs): nobody sees the line there, so the
  // notices wait for the next interactive start.
  if (!cfg.disabled && !input.agent_id && input.source !== 'compact' && mainKindOf(ctx.io.env) !== 'main-headless') {
    let line = null;
    try {
      line = takeNotices(ctx, input);
    } catch (e) {
      line = null;
    }
    if (line) return { ...(out && out.hookSpecificOutput ? out : {}), systemMessage: line };
  }
  return out;
}

// ---------------------------------------------------------------- mod heartbeat check (K11, PLAN M0.2)

// An async SessionStart hook: is the mod of this Claude Code process alive? The mod's session.start runs
// only after every synchronous SessionStart hook has returned (probe), so only a
// hook that runs in the background can see this session's heartbeat. A mod that breaks an authoring rule
// does not load and says nothing (R2-14); then only the command hooks run, and this says so once.
// Looks for <data>/state/<session>/mod.json and <data>/state/mod-pid-<CLAUDE_PID>.json, written by the mod
// of this same process (same CLAUDE_PID; at `startup` also newer than this hook), every `pollMs` until
// found or `polls` reads have failed. Output is always {}.
export function onModCheck(input, ctx) {
  const cfg = config(ctx, input);
  if (!core.leversOn(cfg)) return PASS;
  const started = now(ctx);
  const rawPid = ctx.io.env.CLAUDE_PID;
  const pid = typeof rawPid === 'string' && /^\d{1,10}$/.test(rawPid) ? rawPid : null;
  const source = typeof input.source === 'string' ? input.source : null;
  const files = [lifecycle.heartbeatPath(ctx.dataDir, input.session_id)];
  if (pid) files.push(lifecycle.processHeartbeatPath(ctx.dataDir, pid));
  // This process's start time where /proc tells it: with the pid it names one process.
  const procStart = pid ? lifecycle.procStartOf(io.readTextOrNull(`/proc/${pid}/stat`, ctx.io)) : null;
  const polls = Math.max(0, Math.min(Number(ctx.modCheck.polls) || 0, 600));
  for (let i = 0; i <= polls; i++) {
    for (const f of files) {
      const hb = lifecycle.parseHeartbeat(io.readTextOrNull(f, ctx.io));
      if (!lifecycle.heartbeatAlive(hb, { pid, procStart, sessionId: input.session_id, source, sinceMs: started })) continue;
      // B8: a hooks-only mark left by an earlier check of this session goes (the mod is alive now).
      try {
        if (input.session_id) ctx.io.remove(path.join(sessionStateDir(ctx, input), HOOKS_ONLY_FILE));
      } catch (e) {
        // a stale mark is overruled by the heartbeat anyway
      }
      log(ctx, input, 'lifecycle', 'mod-alive', {
        source,
        polls: i,
        file: typeof f === 'string' ? core.baseName(f) : null,
        pidMatched: !!pid,
        procStartMatched: procStart !== null && hb.procStart !== null && hb.procStart !== undefined ? String(hb.procStart) === procStart : null,
        pluginVersion: hb.pluginVersion || null,
        engine: hb.engine || null,
        outcome: hb.outcome || null,
        skipReason: hb.skipReason || null,
        reload: !!hb.reload,
        switches: lifecycle.switchesInForce(hb.switches),
      });
      return PASS;
    }
    if (i < polls) ctx.io.sleep(ctx.modCheck.pollMs);
  }
  log(ctx, input, 'lifecycle', 'mod-missing', {
    source,
    polls,
    pid,
    reason: 'no heartbeat from the mod of this process: it did not load (an authoring rule broken, refused by policy or --safe-mode) or could not write; only the command hooks run',
    // B8 (hooks-only mode, PLAN §9 R4): what stays and what is off for this session.
    // B8 review F7: the spawn guard (class B) is off in safe mode, like the Read refusal fallback.
    hooksOnly: { running: ['rules', 'spill', ...(core.safeMode(cfg) ? [] : ['spawn-guard']), ...(cfg.shape.read.refusalFallback === true && !core.safeMode(cfg) ? ['read-fallback'] : [])], off: compat.COMPONENT_IDS.filter((id) => compat.COMPONENTS[id].needsMod) },
  });
  // B8: later hooks of this session know it without polling (rules text: no outline line for agents).
  try {
    if (input.session_id) io.writeJson(path.join(sessionStateDir(ctx, input), HOOKS_ONLY_FILE), { v: 1, atMs: now(ctx), pid, source }, ctx.io);
  } catch (e) {
    // the agents' texts then keep the outline line (harmless: a Read returns the content)
  }
  return PASS;
}

// ---------------------------------------------------------------- C1 rules: SubagentStart and SessionStart

// Every agent and the main session gets one byte-stable block of working notes, chosen by the policy
// cell it is in (kind × price class × effort × profile; PLAN §4, §5, K7): the level text (`lite`, `full`,
// `strong`, config/rules/*.txt) or, where the hunter pack applies, the exact v0.2.1 block; plus the
// long-agent lines its cell carries. Channels: `SubagentStart` for subagents and teammates (once per agent,
// again after its compaction, and a resumed subagent gets the long-agent lines its first text lacked);
// `SessionStart` for the main session (start, and again after a compaction: source `compact`), and for an
// agent whose own compaction runs the SessionStart hooks with its agent_id.

const ONCE_FILE = 'inject-once.json';
const COMPACT_FILE = 'compacted.json';
const str = (v) => (typeof v === 'string' && v !== '' ? v : null);
const effortLevel = (v) => (typeof v === 'string' && policy.EFFORTS.includes(v) ? v : null);

const teamsOfEnv = (env) => core.teamsOn(env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS);

// The main session's kind from the entry point Claude Code names in the environment of its hooks:
// `sdk-cli` (`claude -p`), `sdk-ts`, `sdk-py` run headless; `cli` and the IDE extension are interactive.
// Anything else is unknown (rules for one main kind do not match it).
export function mainKindOf(env) {
  const e = env && typeof env.CLAUDE_CODE_ENTRYPOINT === 'string' ? env.CLAUDE_CODE_ENTRYPOINT.trim() : '';
  if (/^sdk-(cli|ts|py)$/.test(e)) return 'main-headless';
  if (e === 'cli' || e === 'claude-vscode') return 'main-interactive';
  return null;
}

// An agent's policy kind from one record: a teammate; a subagent that already started once in this
// session (a repeat SubagentStart of a non-teammate is a resume); else what the mod recorded at the spawn.
function recordKind(rec, repeat) {
  if (rec.isTeammate === true) return 'teammate';
  if (repeat) return 'subagent-resumed';
  if (policy.KINDS.includes(rec.kind) && rec.kind !== 'main-interactive' && rec.kind !== 'main-headless') return rec.kind;
  if (rec.resume === true) return 'subagent-resumed';
  if (rec.background === true) return 'subagent-background';
  return 'subagent-oneshot';
}

// The cell facts one record gives. A model the mod only guessed without reading a definition is not
// used (the price class is then unknown: the conservative branch). The hook's agent_type is a teammate's
// name and a subagent's type.
function recordFacts(rec, input, repeat) {
  const teammate = rec.isTeammate === true;
  return {
    model: typeof rec.model === 'string' && !core.isUnverifiedModel(rec.modelSource) ? rec.model : null,
    kind: recordKind(rec, repeat),
    effort: effortLevel(rec.effort),
    agentType: teammate ? str(rec.subagentType) : str(input.agent_type) || str(rec.subagentType),
    name: teammate ? str(input.agent_type) || str(rec.name) : str(rec.name),
    hunterText: typeof rec.hunter === 'boolean' ? rec.hunter : null,
  };
}

// What the hooks know about an agent: the mod's own record for it (written once the spawn resolved),
// else the fresh pre-spawn records for its agent_type, else the hook's agent_type alone. Facts the
// pre-spawn records disagree on are unknown. Records that disagree on whether a pack targets the agent
// make it ambiguous: nothing is sent (0.2.1; a teammate's next wake has its own record by then).
// A kind no record tells (no record: hooks only, or a spawn the mod did not see) is taken as a one-shot
// subagent, the agent kind that carries the fewest lines; the hunter pack still reaches it by its type,
// as in 0.2.1. `kindAssumed` says so (a kind switched off in the config then holds it back).
// Returns { facts, record, modelSource, effortSource, ambiguous, kindAssumed }.
function agentFacts(ctx, input, cfg, repeat) {
  const teams = teamsOfEnv(ctx.io.env);
  const hookEffort = effortLevel(input.effort && input.effort.level);
  const own = ownRecord(ctx, input);
  const recs = own ? [own] : pendingRecords(ctx, input);
  if (!recs.length) return { facts: { typeOrName: str(input.agent_type), kind: 'subagent-oneshot', effort: hookEffort, teams }, record: null, modelSource: null, effortSource: hookEffort ? 'hook-input' : null, ambiguous: null, kindAssumed: true };
  const each = recs.map((r) => recordFacts(r, input, repeat));
  const verdicts = each.map((f) => policy.makeCell({ ...f, teams }, cfg).packs.join(','));
  if (new Set(verdicts).size > 1) {
    return { ambiguous: recs.map((r, i) => ({ subagentType: r.subagentType, name: r.name, model: r.model, modelSource: r.modelSource, targeted: verdicts[i] !== '', packs: verdicts[i] ? verdicts[i].split(',') : [] })) };
  }
  const agreed = (k) => (each.every((f) => f[k] === each[0][k]) ? each[0][k] : null);
  const facts = { model: agreed('model'), kind: agreed('kind') || 'subagent-oneshot', effort: agreed('effort') || hookEffort, agentType: agreed('agentType'), name: agreed('name'), hunterText: agreed('hunterText'), teams };
  const newest = recs.reduce((a, b) => (Date.parse(b.at) > Date.parse(a.at) ? b : a));
  return {
    facts,
    record: own ? 'spawn' : recs.length > 1 ? `pending(${recs.length})` : 'pending',
    modelSource: (facts.model && newest.modelSource) || null,
    effortSource: agreed('effort') ? 'parent-at-spawn' : hookEffort ? 'hook-input' : null,
    ambiguous: null,
    kindAssumed: !agreed('kind'),
  };
}

// The command line of this Claude Code process (Linux: /proc/<CLAUDE_PID>/cmdline), read only, or null.
// Elsewhere (macOS, Windows: no /proc) the flags cannot be read and the settings and ANTHROPIC_MODEL are
// the only sources; an unknown model or effort takes the conservative branch.
function processArgv(ctx) {
  const env = ctx.io.env;
  const pid = typeof env.CLAUDE_PID === 'string' && /^\d{1,10}$/.test(env.CLAUDE_PID) ? env.CLAUDE_PID : null;
  if (!pid || ctx.platform === 'win32') return null;
  try {
    return ctx.io.readText(`/proc/${pid}/cmdline`).split('\0');
  } catch (e) {
    return null;
  }
}

function flagOf(argv, name) {
  if (!argv) return null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name && i + 1 < argv.length) return argv[i + 1];
    if (argv[i].startsWith(name + '=')) return argv[i].slice(name.length + 1);
  }
  return null;
}

// Claude Code's managed settings file for this platform (the binary names managed-settings.json under
// /etc/claude-code, and C:/Program Files/ClaudeCode on Windows; macOS: /Library/Application Support/ClaudeCode).
function managedSettingsFile(platform) {
  if (platform === 'win32') return 'C:/Program Files/ClaudeCode/managed-settings.json';
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  return '/etc/claude-code/managed-settings.json';
}

// The settings objects that can name the main session's model or effort, highest precedence first:
// managed, the process's --settings (inline JSON or a file path, B2 review F12), project
// .claude/settings.local.json, project .claude/settings.json, the user's settings.json. Read only.
function settingsSources(ctx, input, argv) {
  const out = [];
  const parse = (label, text) => {
    const p = core.parseJsonText(text);
    if (p.value && typeof p.value === 'object' && !Array.isArray(p.value)) out.push([label, p.value]);
  };
  parse('managed settings', io.readTextOrNull(ctx.managedSettings || managedSettingsFile(ctx.platform === 'win32' ? 'win32' : ctx.osPlatform), ctx.io));
  const flag = flagOf(argv, '--settings');
  if (flag && flag.trim().startsWith('{')) parse('cli --settings', flag);
  else if (flag && flag.trim() !== '') {
    const base = str(input.cwd) || str(ctx.io.env.CLAUDE_PROJECT_DIR) || '';
    parse('cli --settings file', io.readTextOrNull(core.isAbsolutePath(flag) ? flag : path.join(base, flag), ctx.io));
  }
  const project = str(input.cwd) || str(ctx.io.env.CLAUDE_PROJECT_DIR);
  if (project) {
    parse('project settings.local.json', io.readTextOrNull(path.join(project, '.claude', 'settings.local.json'), ctx.io));
    parse('project settings.json', io.readTextOrNull(path.join(project, '.claude', 'settings.json'), ctx.io));
  }
  if (ctx.cfgDir) parse('user settings.json', io.readTextOrNull(path.join(ctx.cfgDir, 'settings.json'), ctx.io));
  return out;
}

// The model of the main loop as Claude Code chose it, read only: SessionStart carries it on a resume and
// after a compaction, but not at startup or /clear (2.1.330, smoke B2 (a)). Then, in Claude Code's own
// order: the process's `--model` (Linux: /proc/<CLAUDE_PID>/cmdline), ANTHROPIC_MODEL, then the `model`
// of the settings sources (managed, --settings inline or file, project local, project, user). An alias word
// (`opus`, `sonnet`, `haiku`, `fable`, `best`, `default`, `opusplan`, with or without `[1m]`) is the newest model of
// its family on the first-party route, or the model the user's ANTHROPIC_DEFAULT_<FAMILY>_MODEL names (policy
// `aliasModel`, WP5 D1: this process's environment, never a value logged); off that route (a provider switch, a
// custom base URL) the word is left as it is: a model the table does not know, which keeps the unknown model's class.
// Returns { model, source, oneM }: `oneM` is the `[1m]` suffix of the user's choice (it stays on a plain id too).
export function mainModelOf(ctx, input, models = null) {
  const found = mainModelRaw(ctx, input);
  const oneM = typeof found.model === 'string' && policy.modelRef(found.model, null).oneM;
  const resolved = found.model && models ? policy.aliasModel(found.model, models, ctx.io.env) : null;
  return resolved ? { model: resolved, source: `${found.source} (alias ${found.model})`, oneM } : { ...found, oneM };
}

function mainModelRaw(ctx, input) {
  if (str(input.model)) return { model: input.model, source: 'hook-input' };
  const env = ctx.io.env;
  const argv = processArgv(ctx);
  const cli = str(flagOf(argv, '--model'));
  if (cli) return { model: cli, source: 'cli --model' };
  if (str(env.ANTHROPIC_MODEL)) return { model: env.ANTHROPIC_MODEL, source: 'ANTHROPIC_MODEL' };
  for (const [label, s] of settingsSources(ctx, input, argv)) if (str(s.model)) return { model: s.model, source: label };
  return { model: null, source: null };
}

// The main loop's effort, READ ONLY, the way the model is read: the hook input
// when it names one; the process's `--effort` (/proc cmdline); then, unless CLAUDE_CODE_EFFORT_LEVEL is in
// the environment (it may be inherited from an outer Claude Code: then unknown), the `effortLevel` of the
// settings sources (a `modelSettings.<model>.effortLevel` for this model first, then the plain key).
// Unknown is the conservative branch (not xhigh/max: STRONG's strong level does not reach the session).
// Nothing here writes: it reads files and the environment only (hard-rule static test).
export function mainEffortOf(ctx, input, model) {
  const fromInput = effortLevel(input.effort && input.effort.level);
  if (fromInput) return { effort: fromInput, source: 'hook-input' };
  const argv = processArgv(ctx);
  const cli = effortLevel(flagOf(argv, '--effort'));
  if (cli) return { effort: cli, source: 'cli --effort' };
  const envSet = ctx.io.env.CLAUDE_CODE_EFFORT_LEVEL;
  if (typeof envSet === 'string' && envSet.trim() !== '') return { effort: null, source: 'unknown: CLAUDE_CODE_EFFORT_LEVEL in the environment' };
  const id = policy.normalizeModelId(model);
  for (const [label, s] of settingsSources(ctx, input, argv)) {
    const ms = s.modelSettings && typeof s.modelSettings === 'object' ? s.modelSettings : null;
    const perModel = ms && id ? Object.entries(ms).find(([k, v]) => policy.normalizeModelId(k) === id && v && typeof v === 'object') : null;
    const v = effortLevel(perModel ? perModel[1].effortLevel : undefined) || effortLevel(s.effortLevel);
    if (v) return { effort: v, source: `${label} effortLevel` };
  }
  return { effort: null, source: null };
}

// The main session's facts: its model (mainModelOf), the entry point, the effort (mainEffortOf), the
// --agent type. CLAUDE_EFFORT is not read: SessionStart is a session-lifecycle hook, so the engine does not
// set it there and the variable holds whatever the process inherited (smoke B2 (d): `xhigh` from an outer
// Claude Code in a Haiku session at `medium`).
function mainFacts(ctx, input, cfg) {
  const m = mainModelOf(ctx, input, cfg && cfg.models);
  const ef = mainEffortOf(ctx, input, m.model);
  return {
    facts: { model: m.model, oneM: m.oneM, kind: mainKindOf(ctx.io.env), kindGroup: 'main', effort: ef.effort, agentType: str(input.agent_type), teams: teamsOfEnv(ctx.io.env) },
    record: null,
    modelSource: m.source,
    effortSource: ef.source,
    ambiguous: null,
  };
}

function rulePieces(ctx) {
  if (!ctx.rulePieces) {
    const loaded = io.loadRuleTexts({ root: ctx.root, io: ctx.io });
    const parsed = rules.parsePieces(loaded.texts);
    ctx.rulePieces = { pieces: parsed.pieces, sha256: loaded.sha256, errors: [...loaded.errors, ...parsed.errors.filter((e) => !/: missing$/.test(e))] };
  }
  return ctx.rulePieces;
}

function policies(ctx) {
  if (!ctx.policies) ctx.policies = io.loadPolicies({ root: ctx.root, dataDir: ctx.dataDir, io: ctx.io });
  return ctx.policies;
}

// The config the cell's model is read through (WP5 section 2.5): `models` and the price table overlaid by the model's
// learned card (one small sync read of <data>/models/<hash>.json, memoised per key in the context) and marked with the
// user's own entries. Fails open: a missing, unreadable, corrupt or foreign card file, or any throw, leaves `cfg` as it is.
// A disabled plugin reads nothing. Nothing of the file goes into an error or an event (I7).
function cardConfig(ctx, cfg, model) {
  try {
    if (!cfg || cfg.disabled) return cfg;
    const key = modelcard.cardKey(model);
    if (!ctx.cardMemo) ctx.cardMemo = new Map();
    const memo = ctx.cardMemo;
    if (key && !memo.has(key)) memo.set(key, modelcard.readCard(ctx.dataDir, key, (f) => io.readTextBounded(f, 4 * modelcard.MAX_CARD_BYTES, ctx.io)));
    const card = key ? memo.get(key) : null;
    return modelcard.withCards(cfg, (ctx.loaded && ctx.loaded.explicit) || {}, card ? [card] : [], { now: now(ctx), ccVersion: null });
  } catch (e) {
    return cfg;
  }
}

// The cell and its policy resolution.
function resolveFor(ctx, cfg, facts, kindAssumed) {
  const cell = policy.makeCell(facts, cardConfig(ctx, cfg, facts && facts.model));
  const pol = policies(ctx);
  const res = policy.resolveCell({ cell, cfg, defaults: ctx.loaded.defaults, explicit: ctx.loaded.explicit || {}, shipped: pol.shipped, overlay: pol.overlay });
  // An agent whose kind no record tells is held back when the user switched an agent kind off.
  if (res.active && kindAssumed && cfg.kinds && (cfg.kinds.subagent === false || cfg.kinds.teammate === false)) {
    res.active = false;
    res.inactiveReason = 'agent kind unknown (no agent record) and kinds.subagent or kinds.teammate is off';
  }
  return { cell, res };
}

// The built-in text for a resolved cell: { text, source, level, pack, lines, pinned }. Throws when a text
// file the cell needs cannot be read (the caller then sends nothing and logs it).
// `fixed`: the knobs a once marker recorded (a re-send after a compaction keeps the level the loop started
// with, B2 review F4); else the cell's. The outline line goes out exactly where Read shaping acts and the
// saved-output line where Bash shaping acts (outlineActsFor, spillActsFor; B2 review F1, B3).
function builtinText(ctx, input, cfg, res, fixed) {
  const knobs = fixed || rules.rulesKnobs(res.knobs);
  const packText = knobs.pack === 'hunter-v2' ? core.buildRuleBlock(cfg) : null;
  const rp = rulePieces(ctx);
  const shaping = { bash: spillActsFor(ctx, input, cfg), read: outlineActsFor(ctx, input, cfg, res) };
  const c = rules.composeRules({ knobs, pieces: rp.pieces, shaping, packText });
  const used = c.pack !== 'none' ? [] : c.level === 'lite' ? ['lite', ...(c.lines.savedOutput ? ['savedOutput'] : [])] : ['full', 'savedOutput', 'outline'];
  if (c.pack !== 'none' && (c.lines.strong.length || c.lines.longAgent.length || c.lines.roles.length)) used.push('addOnHeader');
  if (c.lines.strong.includes('tools') || c.lines.strong.includes('scope')) used.push('strong');
  if (c.lines.strong.includes('tools-middle')) used.push('toolsMiddle');
  if (c.lines.code) used.push('codeMin');
  if (c.lines.longAgent.length) used.push('longAgent');
  if (c.lines.roles.length) used.push('roles');
  const pinned = used.every((n) => rp.sha256[n] === rules.PINNED_SHA256[n]);
  const source = c.pack === 'hunter-v2' ? 'builtin-v2' : `builtin-${c.level}`;
  return { text: c.text, source, file: null, level: c.level, pack: c.pack, lines: c.lines, pinned };
}

// The text to send: rules.textFile (read on every call), else rules.text, else the built-in text of the
// cell. A textFile that cannot be used falls back to the built-in text and logs an error.
function ruleText(ctx, input, cfg, res, fixed) {
  const i = cfg.rules;
  const custom = (text, source, file) => ({ text, source, file, level: null, pack: null, lines: null, pinned: null });
  if (typeof i.textFile === 'string' && i.textFile !== '') {
    try {
      if (!core.isAbsolutePath(i.textFile)) throw new Error('not an absolute path');
      const text = ctx.io.readText(i.textFile);
      if (text.trim() === '') throw new Error('the file is empty');
      return custom(text, 'textFile', i.textFile);
    } catch (e) {
      const b = builtinText(ctx, input, cfg, res, fixed);
      log(ctx, input, 'error', 'inject-text-file', { file: core.baseName(i.textFile), message: core.clip(core.scrubPaths(String(e && e.message ? e.message : e)), 300), fallback: b.source });
      return b;
    }
  }
  if (typeof i.text === 'string' && i.text.trim() !== '') return custom(i.text, 'text', null);
  return builtinText(ctx, input, cfg, res, fixed);
}

// One telemetry event per text sent (never the text): what went out, where, and for which cell.
function logInjected(ctx, input, t, x) {
  log(ctx, input, 'rules', 'injected', injectedFields(t, x));
}

// The fields of one `rules/injected` event (never the text). Pre-release M1: the mod writes the same fields for
// a resumed subagent's add-on once the engine accepted it (lib/handlers.mjs repeatStart hands them over).
function injectedFields(t, x) {
  return {
    channel: x.channel,
    part: x.part,
    source: t.source,
    file: typeof t.file === 'string' ? core.baseName(t.file) : t.file,
    level: t.level,
    pack: t.pack,
    textSha256: io.sha256(t.text),
    chars: t.text.length,
    tokensEst: rules.tokenEstimate(t.text),
    pinned: t.pinned,
    lines: t.lines,
    cell: policy.cellTag(x.cell),
    model: x.cell.model,
    modelSource: x.who.modelSource || null,
    effortSource: x.who.effortSource || null,
    record: x.who.record,
    kindAssumed: x.who.kindAssumed || undefined,
    packs: x.cell.packs,
    // How a pack reached the agent (0.2.1 field): its type, its name or its model.
    by: x.cell.packs.length ? core.targetMatch({ agentType: x.cell.names, name: x.cell.namesOnly, model: x.cell.model }, x.cfg) : null,
    sources: rules.rulesSources(x.res.knobs),
    reinject: x.reinject,
    keptFromStart: x.keptFromStart,
    oncePerAgent: x.oncePerAgent,
    onceSaved: x.onceSaved,
    // Claude Code moves additionalContext over 10,000 characters to a file with a 2,000-character preview.
    overLimit: t.text.length > rules.CONTEXT_LIMIT_CHARS || undefined,
  };
}

function writeOnce(ctx, dir, value) {
  // A marker that cannot be written must not cost the text: Claude Code still drops a repeat while the
  // first copy is in the agent's context.
  try {
    io.writeJson(path.join(dir, ONCE_FILE), value, ctx.io);
    return true;
  } catch (e) {
    return false;
  }
}

function output(channel, text) {
  return { hookSpecificOutput: { hookEventName: channel, additionalContext: text } };
}

// Why no rules may go out at all, or null: the user's config or a policy layer could not be read
// or validated, so what the user asked for is not known (it may switch the plugin off, exclude an
// agent or set another level). As for the session switches, nothing is sent then.
function rulesBlocked(ctx) {
  const readErrors = (ctx.loaded && ctx.loaded.readErrors) || [];
  if (readErrors.length) return { reason: 'your config could not be read or parsed', problems: readErrors };
  const pol = policies(ctx);
  if (pol.errors.length) return { reason: 'a policy layer could not be read or has errors', problems: pol.errors };
  return null;
}

// Sends the rules for one loop. `channel`: 'SubagentStart' or 'SessionStart'. The main session is the
// loop without an agent_id.
function sendRules(input, ctx, cfg, channel) {
  if (!core.leversOn(cfg) || !cfg.rules.enabled) return PASS;
  const blocked = rulesBlocked(ctx);
  if (blocked) {
    log(ctx, input, 'error', 'rules-blocked', { channel, reason: blocked.reason, problems: blocked.problems.slice(0, 5).map((p) => core.clip(p, 200)) });
    return PASS;
  }
  // B8: off by this session's breaker or a trip of this Claude Code version.
  if (componentOff(ctx, input, cfg, 'rules')) return PASS;
  const isAgent = !!input.agent_id;
  const dir = stateDir(ctx, input);
  const compactStart = channel === 'SessionStart' && input.source === 'compact';
  const once = cfg.rules.oncePerAgent ? io.readJsonOrNull(path.join(dir, ONCE_FILE), ctx.io) : null;
  let reinject = compactStart ? 'after-compaction' : null;
  let repeat = false;
  if (compactStart) {
    const kept = rulesKeptByStub(ctx, input, dir);
    if (kept) {
      log(ctx, input, 'rules', 'skip-after-stub', { channel, generation: Number.isInteger(kept.generation) ? kept.generation : null });
      return PASS;
    }
  }
  if (once && !compactStart) {
    const compacted = io.readJsonOrNull(path.join(dir, COMPACT_FILE), ctx.io);
    if (compacted && Number(compacted.at) > Number(once.at)) reinject = 'after-compaction';
    else repeat = true;
  }
  // B2 review F9: a forked session, or a resume whose state folder was pruned, has no marker but its
  // transcript may already hold the text (copied from the parent, or sent at the start): skip the re-send
  // when a usage-saver SessionStart text is in the transcript (bounded read: head and tail).
  if (!once && !isAgent && channel === 'SessionStart' && (input.source === 'fork' || input.source === 'resume')) {
    const seen = transcriptHasRules(ctx, input.transcript_path) || (input.source === 'fork' ? parentTranscriptHasRules(ctx, input) : false);
    if (seen) {
      if (cfg.rules.oncePerAgent) writeOnce(ctx, dir, { at: now(ctx), channel, source: 'transcript', seenInTranscript: true });
      log(ctx, input, 'rules', 'skip-in-transcript', { channel, source: input.source });
      return PASS;
    }
  }
  // A repeat SubagentStart of a subagent (not a teammate) is a resume.
  const who = isAgent ? agentFacts(ctx, input, cfg, channel === 'SubagentStart' && !!once) : mainFacts(ctx, input, cfg);
  // Every start, wake and compaction marks the session's state as live (the session-start prune drops
  // state folders untouched for 3 days).
  io.touchDir(sessionStateDir(ctx, input), now(ctx), ctx.io);
  if (who.ambiguous) {
    log(ctx, input, 'rules', 'ambiguous-pending', { channel, records: who.ambiguous });
    return PASS;
  }
  const { cell, res } = resolveFor(ctx, cfg, who.facts, !!who.kindAssumed);
  if (!res.active) {
    if (!repeat) log(ctx, input, 'rules', 'skip', { channel, reason: res.inactiveReason, cell: policy.cellTag(cell) });
    return PASS;
  }
  if (repeat) return repeatStart(input, ctx, cfg, { channel, dir, once, who, cell, res });
  // B2 review F4: a re-send after a compaction keeps the knobs the loop started with (its once marker), so
  // one session never switches level (e.g. a model the compaction's input names differently).
  const fixed = compactStart && once && String(once.source || '').startsWith('builtin') && (once.level || once.pack)
    ? { level: once.level || undefined, strongLines: (once.lines && once.lines.strong) || [], longAgentLines: (once.lines && once.lines.longAgent) || [], pack: once.pack || 'none', roleLines: (once.lines && once.lines.roles) || [], code: (once.lines && once.lines.code) || 'off', keepScope: !!(once.lines && Array.isArray(once.lines.strong) && once.lines.strong.includes('scope')) }
    : null;
  let t;
  try {
    t = ruleText(ctx, input, cfg, res, fixed);
  } catch (e) {
    log(ctx, input, 'error', 'rules-text', { channel, message: core.clip(core.scrubPaths(String(e && e.message ? e.message : e)), 300), problems: rulePieces(ctx).errors.slice(0, 5) });
    return PASS;
  }
  // A text file that is missing or malformed is an install problem even when this cell did not need it.
  if (ctx.rulePieces && ctx.rulePieces.errors.length) log(ctx, input, 'error', 'rules-text', { channel, message: 'rule text files missing or malformed', problems: ctx.rulePieces.errors.slice(0, 5), sent: t.source });
  const textSha256 = io.sha256(t.text);
  const onceSaved = cfg.rules.oncePerAgent
    ? writeOnce(ctx, dir, { at: now(ctx), channel, textSha256, chars: t.text.length, source: t.source, level: t.level, pack: t.pack, lines: t.lines, cell: policy.cellTag(cell) })
    : null;
  logInjected(ctx, input, t, { cfg, channel, part: 'text', cell, res, who, reinject, onceSaved, oncePerAgent: cfg.rules.oncePerAgent, keptFromStart: fixed ? true : undefined });
  return output(channel, t.text);
}

// A fork's own transcript is written only after its SessionStart hooks ran (live, 2.1.330: the hook found no
// file; the copy of the parent's rows appeared later), so a fork also looks at its parent's transcript: the
// session `--resume <id>` names on this process's command line (Linux /proc), in the same project folder.
// Read only; null when the parent cannot be named (--continue, an in-session fork, no /proc).
function parentTranscriptHasRules(ctx, input) {
  if (typeof input.transcript_path !== 'string' || input.transcript_path === '') return null;
  const argv = processArgv(ctx);
  const id = flagOf(argv, '--resume') || flagOf(argv, '-r');
  if (!id || !/^[A-Za-z0-9-]{8,80}$/.test(id)) return null;
  return transcriptHasRules(ctx, path.join(path.dirname(input.transcript_path), `${id}.jsonl`));
}

// Whether a transcript already holds a usage-saver SessionStart text (a hook_additional_context attachment
// of SessionStart whose content carries the header every built-in text and the pack share) after its last
// compaction. B7 review F15: read from the end backwards in chunks, at most TRANSCRIPT_SCAN bytes, up to the
// last `compact_boundary` row: the text found before reaching it (later in the file) = seen; the boundary
// reached first, or the bound, or the file's start without the text = not seen (the text is re-sent). True,
// false, or null when it cannot be read.
const TRANSCRIPT_SCAN = 8 * 1024 * 1024;
const TRANSCRIPT_CHUNK = 1024 * 1024;
function transcriptHasRules(ctx, file) {
  if (typeof file !== 'string' || file === '') return null;
  let size;
  try {
    size = ctx.io.stat(file).size;
  } catch (e) {
    return null;
  }
  let end = size;
  let carry = '';
  let read = 0;
  try {
    while (end > 0 && read < TRANSCRIPT_SCAN) {
      const start = Math.max(0, end - TRANSCRIPT_CHUNK);
      const chunk = String(ctx.io.readBytes(file, start, end - start)) + carry;
      read += end - start;
      end = start;
      const lines = chunk.split('\n');
      // The first piece may be the tail of a line that started in the chunk before: kept for the next read.
      carry = start > 0 ? lines.shift() : '';
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (line.includes('compact_boundary')) {
          const row = core.parseJsonText(line).value;
          if (row && row.type === 'system' && row.subtype === 'compact_boundary') return false;
        }
        if (!line.includes('hook_additional_context') || !core.hasRulesMark(line)) continue;
        const row = core.parseJsonText(line).value;
        const a = row && row.type === 'attachment' && row.attachment && typeof row.attachment === 'object' ? row.attachment : null;
        if (a && a.type === 'hook_additional_context' && a.hookEvent === 'SessionStart' && core.hasRulesMark(JSON.stringify(a.content || ''))) return true;
      }
    }
  } catch (e) {
    return null;
  }
  return false;
}

// A start of a loop that already has its text: a teammate wake or a repeat SessionStart (resume) sends
// nothing; a resumed subagent gets, once, the long-agent lines its cell now has that its first text did not
// carry (its level, strong lines and pack stay as decided at its start, PLAN M0.4).
// Pre-release M1: NOT as this hook's additionalContext. Claude Code drops a repeat SubagentStart context while the
// agent's first copy is in its resumed messages (2.1.328 code; 2.1.331 live: recorded as `hook_success`, no
// `hook_additional_context`, the model never saw it). The add-on goes to the mod instead (ADDON_PENDING_FILE in
// the agent's state folder: the text and the fields of its `rules/injected` event); the mod appends it to the
// agent's own conversation at its `turn.start` ($.session.append with the agentId, the channel of the G3 note) and
// writes `rules/injected part add-on` and the once marker's `addOn` only when the engine accepted the row. This
// hook logs `rules/add-on-pending`, which counts as nothing sent. Hooks-only mode (no mod): nothing is delivered
// and nothing is counted.
export const ADDON_PENDING_FILE = 'addon-pending.json';
function repeatStart(input, ctx, cfg, x) {
  const skip = () => {
    log(ctx, input, 'rules', 'skip-repeat', { channel: x.channel, firstAt: x.once.at || null, textSha256: x.once.textSha256 || null, chars: x.once.chars ?? null, source: x.once.source || null, level: x.once.level || null });
    return PASS;
  };
  if (x.channel !== 'SubagentStart' || x.cell.kind !== 'subagent-resumed' || !String(x.once.source || '').startsWith('builtin')) return skip();
  const sent = [...((x.once.lines && x.once.lines.longAgent) || []), ...((x.once.addOn && x.once.addOn.lines) || [])];
  let add;
  try {
    add = rules.composeAddOn({ pieces: rulePieces(ctx).pieces, longAgentLines: rules.rulesKnobs(x.res.knobs).longAgentLines, sentLongAgent: sent });
  } catch (e) {
    log(ctx, input, 'error', 'rules-text', { channel: x.channel, message: core.clip(core.scrubPaths(String(e && e.message ? e.message : e)), 300) });
    return PASS;
  }
  if (!add) return skip();
  const sha = io.sha256(add.text);
  const rp = rulePieces(ctx);
  const t = { text: add.text, source: 'builtin-add-on', file: null, level: x.once.level || null, pack: x.once.pack || null, lines: { savedOutput: false, outline: false, strong: [], longAgent: add.lines }, pinned: rp.sha256.longAgent === rules.PINNED_SHA256.longAgent && rp.sha256.addOnHeader === rules.PINNED_SHA256.addOnHeader };
  const fields = injectedFields(t, { cfg, channel: x.channel, part: 'add-on', cell: x.cell, res: x.res, who: x.who, reinject: 'resumed', onceSaved: null, oncePerAgent: cfg.rules.oncePerAgent });
  let pendingSaved = false;
  try {
    io.writeJson(path.join(x.dir, ADDON_PENDING_FILE), { v: 1, at: now(ctx), agentId: input.agent_id, text: add.text, textSha256: sha, chars: add.text.length, lines: add.lines, event: fields }, ctx.io);
    pendingSaved = true;
  } catch (e) {
    pendingSaved = false;
  }
  log(ctx, input, 'rules', 'add-on-pending', { channel: x.channel, part: 'add-on', textSha256: sha, chars: add.text.length, tokensEst: rules.tokenEstimate(add.text), lines: add.lines, cell: policy.cellTag(x.cell), pendingSaved, deliver: 'mod session.append at the agent turn.start' });
  return PASS;
}

export function onSubagentStart(input, ctx) {
  const cfg = config(ctx, input);
  if (!core.leversOn(cfg) || !cfg.rules.enabled || !input.agent_id) return PASS;
  // Pre-release round: the plugin's own keep-alive fork gets no rules text (the mod drops any hook context of it:
  // its parent's conversation, rules included, is already in its prompt), so none is composed or counted as sent.
  if (kaForkStart(ctx, input, 'agent')) {
    log(ctx, input, 'rules', 'skip-ka-fork', { channel: 'SubagentStart' });
    return PASS;
  }
  return sendRules(input, ctx, cfg, 'SubagentStart');
}

// Whether a start or stop is one of this plugin's keep-alive forks: its id is in the mod's ids file
// (lifecycle.KA_FORKS_FILE), or the mod's fork window of that kind is open (written before the fork starts:
// the fork's id is not known yet) and the agent is a fork (type `fork`, or none).
function kaForkStart(ctx, input, kind) {
  if (!ctx.dataDir || typeof input.session_id !== 'string' || typeof input.agent_id !== 'string' || input.agent_id === '') return false;
  const own = io.readJsonOrNull(path.join(sessionStateDir(ctx, input), lifecycle.KA_FORKS_FILE), ctx.io);
  if (!own || typeof own !== 'object') return false;
  if (Array.isArray(own.ids) && own.ids.includes(input.agent_id)) return true;
  const w = own.window;
  const type = typeof input.agent_type === 'string' ? input.agent_type.trim() : '';
  const t = now(ctx);
  return !!(w && typeof w === 'object' && w.kind === kind && (type === 'fork' || type === '') && Number(w.from) <= t && t <= Number(w.until));
}

// ---------------------------------------------------------------- PreCompact

// PreCompact (fires only for a native compaction: when the mod answers with stubs, core never runs it).
// (1) B5: one telemetry record per compaction. (2) B7 (PLAN K2, synergy G4): the summarizer's instructions:
// the generic seven-part handoff text (config/compact/instructions.txt) and, when the project has one, its
// keep-file `<cwd>/.usage-saver/compact-keep.md` after it; Claude Code appends this hook's stdout to the
// summary instructions (hook.mjs prints `compactInstructions` as plain text, nothing else). Acts when the
// plugin is on, the cell's `compaction.instructions` is on, config and policy read clean and the
// component is not off (safe mode: class B, breaker, version trip). (3) A note for C1's re-send after a
// native compaction: `native-compact.json` per loop (the main session too), `compacted.json` for an agent.
export function onCompact(input, ctx) {
  if (input.hook_event_name !== 'PreCompact') return PASS;
  const cfg = config(ctx, input);
  if (telemetryOn(cfg)) log(ctx, input, 'telemetry', 'compact', { trigger: typeof input.trigger === 'string' ? core.clip(input.trigger, 20) : null });
  // The note is for C1's re-send after a compaction, which acts only while the levers are on.
  if (!core.leversOn(cfg)) return PASS;
  const mark = { at: now(ctx), event: input.hook_event_name, trigger: typeof input.trigger === 'string' ? core.clip(input.trigger, 20) : null };
  io.writeJson(path.join(stateDir(ctx, input), NATIVE_COMPACT_FILE), mark, ctx.io);
  if (input.agent_id) {
    io.writeJson(path.join(stateDir(ctx, input), COMPACT_FILE), mark, ctx.io);
    log(ctx, input, 'rules', 'compaction-seen', { event: input.hook_event_name, trigger: input.trigger || null, textSha256: null, chars: null, source: null });
  }
  return compactionInstructions(input, ctx, cfg);
}

const NATIVE_COMPACT_FILE = 'native-compact.json';
export const STUB_COMPACT_FILE = 'stub-compact.json';

function compactionInstructions(input, ctx, cfg) {
  const sc = shapeCell(ctx, input, cfg);
  if (sc.blocked) {
    log(ctx, input, 'error', 'compaction-blocked', { reason: sc.blocked.reason, problems: sc.blocked.problems.slice(0, 5).map((p) => core.clip(p, 200)) });
    return PASS;
  }
  if (sc.inactive) return PASS;
  const knob = sc.res.knobs['compaction.instructions'];
  if (!knob || knob.value !== true) return PASS;
  if (componentOff(ctx, input, cfg, 'compaction-instructions')) return PASS;
  let raw = null;
  try {
    raw = ctx.io.readText(path.join(ctx.root, 'config', 'compact', compact.INSTRUCTIONS_FILE));
  } catch (e) {
    raw = null;
  }
  const g = compact.parseInstructions(raw);
  if (!g.text) {
    log(ctx, input, 'error', 'compaction-text', { problem: g.problem });
    recordFailure(ctx, input, 'compaction-instructions', 'text', true);
    return PASS;
  }
  const keep = readKeepFile(ctx, input);
  const text = compact.composeInstructions(g.text, keep.text);
  if (!text) {
    log(ctx, input, 'error', 'compaction-text', { problem: 'over the hook output limit' });
    return PASS;
  }
  log(ctx, input, 'compaction', 'instructions', {
    trigger: typeof input.trigger === 'string' ? core.clip(input.trigger, 20) : null,
    chars: text.length,
    tokensEst: Math.ceil(text.length / compact.CHARS_PER_TOKEN),
    textSha256: io.sha256(g.text),
    pinned: io.sha256(raw) === compact.INSTRUCTIONS_SHA256,
    keepFile: keep.found ? { chars: keep.chars, sha256: keep.text ? io.sha256(keep.text) : null, cut: keep.cut, used: !!keep.text, problem: keep.problem, ...(keep.legacy ? { legacy: true } : {}) } : null,
    customInstructions: typeof input.custom_instructions === 'string' && input.custom_instructions !== '',
    cell: policy.cellTag(sc.cell),
    rule: knob.source || null,
  });
  return { compactInstructions: text };
}

// The project keep-file under the hook's working directory: a regular file of at most 64 KB, read as
// text (lib/compact.mjs keepText). Absent → { found: false }.
// B7 review F14: the file itself, never a symbolic link (lstat), and never a file a git repository at the
// working directory tracks (a cloned repository would put its own "keep list" into every summary);
// a repository whose index cannot be read counts as tracking it.
const GIT_INDEX_MAX = 32 * 1024 * 1024;
// B9 review F14: the repository is the first one found walking up from the working directory (a session started
// in a sub-folder of a clone), and the name looked for is the keep-file's path relative to its root.
function keepFileTracked(ctx, cwd, keepRel = compact.KEEP_FILE) {
  let root = cwd;
  let git = null;
  let gst = null;
  for (let i = 0; i < 64; i++) {
    const cand = path.join(root, '.git');
    try {
      gst = ctx.io.lstat(cand);
      git = cand;
      break;
    } catch (e) {
      if (e && e.code && e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return true;
    }
    const up = path.dirname(root);
    if (up === root) return false;
    root = up;
  }
  if (!git) return false;
  const rel = path.relative(root, cwd).split(path.sep).filter(Boolean).join('/');
  const name = rel ? `${rel}/${keepRel}` : keepRel;
  let index = null;
  if (gst && typeof gst.isDirectory === 'function' && gst.isDirectory()) index = path.join(git, 'index');
  else if (gst && typeof gst.isFile === 'function' && gst.isFile()) {
    const m = /^gitdir:\s*(.+)\s*$/m.exec(String(ctx.io.readText(git)));
    if (!m) return true;
    index = path.join(path.isAbsolute(m[1].trim()) ? m[1].trim() : path.join(root, m[1].trim()), 'index');
  } else return true;
  let size = 0;
  try {
    size = ctx.io.stat(index).size;
  } catch (e) {
    return e && e.code === 'ENOENT' ? false : true;
  }
  if (size > GIT_INDEX_MAX) return true;
  const needle = `${name}\u0000`;
  const head = ctx.io.readBytes(index, 0, 12);
  // Index version 4 compresses paths (the name is not stored whole): cannot tell.
  if (head.charCodeAt(7) === 4) return true;
  const CHUNK = 4 * 1024 * 1024;
  for (let off = 0; off < size; off += CHUNK - needle.length) {
    if (ctx.io.readBytes(index, off, CHUNK).includes(needle)) return true;
  }
  return false;
}

function readKeepFile(ctx, input) {
  const cwd = typeof input.cwd === 'string' && path.isAbsolute(input.cwd) ? input.cwd : null;
  if (!cwd) return { found: false, text: null };
  // 0.5.0 R1.2: `.usage-saver/compact-keep.md` first, else the old plugin name's keep-file (0.4.6). Every check below
  // (folder link, file type, git tracking, size) is of the file actually read; the result names it.
  let rel = null;
  let file = null;
  let st = null;
  for (const cand of compact.KEEP_FILES) {
    try {
      st = ctx.io.lstat(path.join(cwd, cand));
      rel = cand;
      file = path.join(cwd, cand);
      break;
    } catch (e) {
      st = null;
    }
  }
  if (!file) return { found: false, text: null };
  const named = { file: rel, legacy: rel !== compact.KEEP_FILE };
  // B9 review F14: the keep-file's folder itself must not be a symbolic link either (it would lead elsewhere).
  try {
    const dst = ctx.io.lstat(path.dirname(file));
    if (dst && typeof dst.isSymbolicLink === 'function' && dst.isSymbolicLink()) return { found: true, ...named, text: null, chars: 0, cut: false, problem: 'its folder is a symbolic link' };
  } catch (e) {
    // The file was there a moment ago, so its folder is: a missing folder entry (a memory file system) is no link.
    if (!(e && e.code === 'ENOENT')) return { found: true, ...named, text: null, chars: 0, cut: false, problem: 'its folder cannot be checked' };
  }
  if (st && typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) return { found: true, ...named, text: null, chars: 0, cut: false, problem: 'a symbolic link' };
  if (!st || typeof st.isFile !== 'function' || !st.isFile()) return { found: true, ...named, text: null, chars: 0, cut: false, problem: 'not a file' };
  let tracked = true;
  try {
    tracked = keepFileTracked(ctx, cwd, rel);
  } catch (e) {
    tracked = true;
  }
  if (tracked) return { found: true, ...named, text: null, chars: st.size || 0, cut: false, problem: 'tracked by the git repository here (or its index unreadable)' };
  if (st.size > compact.KEEP_READ_MAX_BYTES) return { found: true, ...named, text: null, chars: st.size, cut: false, problem: 'over 64 KB' };
  let raw = null;
  try {
    raw = ctx.io.readText(file);
  } catch (e) {
    return { found: true, ...named, text: null, chars: 0, cut: false, problem: (e && e.code) || 'unreadable' };
  }
  return { found: true, ...named, ...compact.keepText(raw, rel) };
}

// B7 (B2 left): after a STUB compaction the engine still runs SessionStart(compact) (measured, 2.1.331), and
// it re-writes the kept history after the boundary WITH the attachments of the kept messages: the start's
// rules text is still in context, so a re-send would be a second copy. Checked, not assumed: the mod's
// stub record (newer than the loop's last native compaction, at most 10 minutes old) plus either the
// mod's own finding (a kept message holds the plugin's mark) or, for the main session, the transcript:
// the rules text after its last compact_boundary row (the same bounded peek as a resume).
function rulesKeptByStub(ctx, input, dir) {
  const rec = io.readJsonOrNull(path.join(dir, STUB_COMPACT_FILE), ctx.io);
  if (!rec || rec.v !== 1 || !Number.isFinite(Number(rec.at))) return null;
  if (rec.rulesKept !== true && (input.agent_id || !transcriptHasRules(ctx, input.transcript_path))) return null;
  const native = io.readJsonOrNull(path.join(dir, NATIVE_COMPACT_FILE), ctx.io);
  if (native && Number(native.at) >= Number(rec.at)) return null;
  const age = now(ctx) - Number(rec.at);
  if (!(age >= -60000 && age <= 600000)) return null;
  return rec;
}

// ---------------------------------------------------------------- re-attach after a native compaction (0.4.0 item 6)

// The user's constraint sentences of this session (main loop only): <data>/state/<session>/constraints.json.
export const CONSTRAINTS_FILE = 'constraints.json';
const STUB_RECENT_MS = 600000;

// Whether re-attach acts for this loop: the plugin on, config and policy clean, the cell active with
// `compaction.reattach` true, and the `compaction-instructions` component on (re-attach rides it: class B, off in
// safe mode, by a breaker trip or a version trip). Returns { cell, rule } or null.
function reattachCell(ctx, input, cfg) {
  if (!core.leversOn(cfg)) return null;
  const sc = shapeCell(ctx, input, cfg);
  if (sc.blocked) {
    // What the user asked for is not known (config or a policy layer unreadable): nothing acts; said once per session.
    logShapeBlocked(ctx, input, sc.blocked, 'reattach');
    return null;
  }
  if (sc.inactive) return null;
  const knob = sc.res.knobs['compaction.reattach'];
  if (!knob || knob.value !== true) return null;
  if (componentOff(ctx, input, cfg, 'compaction-instructions')) return null;
  return { cell: sc.cell, rule: knob.source || null };
}

function readRegistry(ctx, file) {
  return reattach.normalizeRegistry(io.readJsonOrNull(file, ctx.io));
}

// The compaction this SessionStart(compact) follows was the mod's stub answer: a stub record of this loop newer than
// its last native compaction note (PreCompact writes one; a stub answer runs no PreCompact) and at most 10 minutes old.
function stubJustAnswered(ctx, dir) {
  const rec = io.readJsonOrNull(path.join(dir, STUB_COMPACT_FILE), ctx.io);
  if (!rec || rec.v !== 1 || !Number.isFinite(Number(rec.at))) return false;
  const native = io.readJsonOrNull(path.join(dir, NATIVE_COMPACT_FILE), ctx.io);
  if (native && Number(native.at) >= Number(rec.at)) return false;
  const age = now(ctx) - Number(rec.at);
  return age >= -60000 && age <= STUB_RECENT_MS;
}

// UserPromptSubmit (main loop): the prompt's negative / constraint sentences join the session's registry (at most 20
// items and 900 chars; review R-F3 / O-F5: past that the oldest go). Output is always {}; the event carries counts
// only, never the text.
export function onPromptSubmit(input, ctx) {
  if (input.hook_event_name !== undefined && input.hook_event_name !== 'UserPromptSubmit') return PASS;
  if (input.agent_id || typeof input.prompt !== 'string' || input.prompt === '') return PASS;
  // Only the person's own prompts (`user`, `sdk`, or no source on older versions): never a machine-injected turn
  // (peer or teammate messages, task notifications, loop or schedule wake-ups, poll events).
  if (input.source !== undefined && input.source !== 'user' && input.source !== 'sdk') return PASS;
  const cfg = config(ctx, input);
  if (!core.leversOn(cfg)) return PASS;
  // The cheap test first: a prompt with no constraint sentence costs no policy work.
  const found = reattach.constraintSentences(input.prompt);
  if (!found.length) return PASS;
  const rc = reattachCell(ctx, input, cfg);
  if (!rc) return PASS;
  const file = path.join(sessionStateDir(ctx, input), CONSTRAINTS_FILE);
  const old = readRegistry(ctx, file);
  const merged = reattach.mergeRegistry(old, found);
  const added = merged.filter((x) => !old.includes(x)).length;
  const dropped = old.filter((x) => !merged.includes(x)).length;
  const changed = merged.length !== old.length || merged.some((x, i) => x !== old[i]);
  let saved = null;
  if (changed) {
    try {
      io.writeJson(file, { v: 1, items: merged }, ctx.io);
      saved = true;
    } catch (e) {
      saved = false;
      log(ctx, input, 'error', 'constraints-not-saved', { code: core.clip(String((e && e.code) || 'error'), 40) });
    }
  }
  log(ctx, input, 'compaction', 'constraints-noted', { found: found.length, added, dropped, total: saved === false ? old.length : merged.length, chars: reattach.registryChars(saved === false ? old : merged), saved, rule: rc.rule });
  return PASS;
}

// SessionStart(compact): the block to re-attach for this loop, or null. The keep-file under the same rules as the
// PreCompact text (readKeepFile: a regular file, no symbolic link, not tracked by git, at most 64 KB, 1,500 chars used);
// the registry for the main loop only (UserPromptSubmit is the main loop's).
function reattachFor(input, ctx, cfg) {
  const rc = reattachCell(ctx, input, cfg);
  if (!rc) return null;
  if (stubJustAnswered(ctx, stateDir(ctx, input))) {
    log(ctx, input, 'compaction', 'reattach-skip', { reason: 'stub-answer' });
    return null;
  }
  const keep = readKeepFile(ctx, input);
  const constraints = input.agent_id ? [] : readRegistry(ctx, path.join(sessionStateDir(ctx, input), CONSTRAINTS_FILE));
  const text = reattach.reattachText({ keepText: keep.text, constraints, keepFile: keep.file });
  if (!text) return null;
  log(ctx, input, 'compaction', 'reattached', {
    chars: text.length,
    keepChars: typeof keep.text === 'string' ? keep.text.length : 0,
    keepProblem: keep.problem || null,
    constraints: constraints.length,
    sha256: io.sha256(text),
    agent: !!input.agent_id,
    cell: policy.cellTag(rc.cell),
    rule: rc.rule,
  });
  return text;
}

// ---------------------------------------------------------------- SubagentStop

// A SubagentStop with an empty agent_type is a hidden fork of the engine's own (prompt suggestion, away
// recap: PLAN K4): one `telemetry/hidden-fork` record each, so stats can count them per main turn
// (PLAN §6.5). An async hook: it holds nothing. Every other stop passes silently.
// B9b review F9: the plugin's own keep-alive forks are not the engine's: the mod lists their ids in the session's
// state folder (lifecycle.KA_FORKS_FILE) and a stop of one of them is not counted, whatever type it carries.
export function onSubagentStop(input, ctx) {
  if (input.hook_event_name !== 'SubagentStop') return PASS;
  const type = typeof input.agent_type === 'string' ? input.agent_type.trim() : '';
  if (type !== '') return PASS;
  if (!telemetryOn(config(ctx, input))) return PASS;
  // Pre-release round: nor the main loop's keep-alive ping (`$.model.fork` raises a SubagentStop with no type; the
  // mod opens its 'model' window before it), nor an agent fork stopping inside its window.
  if (kaForkStart(ctx, input, 'model') || kaForkStart(ctx, input, 'agent')) return PASS;
  log(ctx, input, 'telemetry', 'hidden-fork', {});
  return PASS;
}

// ---------------------------------------------------------------- B3 shaping: the predicates and the cell

// Whether Read shaping acts for this loop: the levers and Read shaping are on, for every agent kind and
// the main session (the mod's `tool.call` answers a whole-file Read of a large document with its head and
// an outline of the whole file in one round trip). ONE predicate for the rules text (the outline line) and
// the hooks-only fallback below, so the line goes out where the component acts.
// B3 review F9: the line is sent only where it holds: levers on, Read shaping on, an include list that names
// documents, and (when the caller has the loop's cell) the cell active.
export function outlineActsFor(ctx, input, cfg, res) {
  if (res && res.active === false) return false;
  const inc = cfg && cfg.shape && cfg.shape.read ? cfg.shape.read.include : null;
  if (!(core.leversOn(cfg) && !!cfg.shape.read.enabled && Array.isArray(inc) && inc.length > 0)) return false;
  // B8: Read shaping is the mod's. An agent of a session the heartbeat check found hooks-only gets no outline
  // line (unless the hooks-only refusal is on, outside safe mode), nor does any loop while `read` is tripped
  // on this version or off by this session's breaker.
  if (ctx && input && input.agent_id && hooksOnly(ctx, input) && !(cfg.shape.read.refusalFallback === true && !core.safeMode(cfg))) return false;
  if (ctx && input && !componentStateFor(ctx, input, cfg, 'read').on) return false;
  return true;
}

// Whether Bash shaping acts for this loop (B3: every kind): the levers and Bash shaping are on. The G1
// saved-output line of the rules text follows it.
export function spillActsFor(ctx, input, cfg) {
  if (!(core.leversOn(cfg) && !!cfg.shape.bash.enabled)) return false;
  // B8: not while `spill` is off by this session's breaker or a trip of this version.
  if (ctx && input && !componentStateFor(ctx, input, cfg, 'spill').on) return false;
  return true;
}

const SHAPE_KNOBS = ['shape.bash.minChars', 'shape.bash.tight', 'shape.noise', 'shape.bash.markers', 'shape.read.minChars', 'shape.read.code'];
const knobValue = (res, p) => (res.knobs[p] ? res.knobs[p].value : undefined);
function shapeSources(res) {
  const out = {};
  for (const p of SHAPE_KNOBS) if (res.knobs[p] && res.knobs[p].source !== 'default') out[p] = res.knobs[p].source;
  return out;
}

// The policy cell of the loop a tool call belongs to (its agent record, else the hook's agent_type; the main
// session's model and kind), for the shaping knobs: { cell, res }, { inactive } (excluded, kind off), or
// { blocked } (the user's config or a policy layer could not be read or validated: what the user
// asked for is not known, so nothing is shaped, as for the rules and the switches).
// 0.4.1 item 5: `withCtx` (the Bash result path) gives an agent's cell its last known context, from the mod's ledger
// mirror (state/<session>/ledger.json: the prompt size of the agent's latest request). Unknown (no mod, no record,
// unreadable): no context fact, so no `ctx` rule matches (STANDARD's tight spill below 100k then does not apply).
function shapeCell(ctx, input, cfg, { withCtx = false } = {}) {
  const blocked = rulesBlocked(ctx);
  if (blocked) return { blocked };
  let who = input.agent_id ? agentFacts(ctx, input, cfg, false) : mainFacts(ctx, input, cfg);
  // Records that disagree on a pack say nothing the shaping knobs need: the agent as a one-shot of its type.
  if (who.ambiguous) who = { facts: { typeOrName: str(input.agent_type), kind: 'subagent-oneshot', teams: teamsOfEnv(ctx.io.env) }, kindAssumed: true };
  if (withCtx && input.agent_id) {
    const tokens = agentContextOf(ctx, input);
    if (tokens !== null) who = { ...who, facts: { ...who.facts, ctxTokens: tokens } };
  }
  const { cell, res } = resolveFor(ctx, cfg, who.facts, !!who.kindAssumed);
  if (!res.active) return { inactive: res.inactiveReason, cell };
  return { cell, res };
}

// 0.4.1 item 5: an agent's last known context in tokens from the ledger mirror the mod writes, or null.
export const LEDGER_FILE = 'ledger.json';
export function agentContextOf(ctx, input) {
  try {
    if (!ctx.dataDir || !input || typeof input.session_id !== 'string' || typeof input.agent_id !== 'string' || input.agent_id === '') return null;
    const v = io.readJsonOrNull(path.join(ctx.dataDir, 'state', core.shortId(input.session_id), LEDGER_FILE), ctx.io);
    if (!v || typeof v !== 'object' || !Array.isArray(v.agents) || (typeof v.session === 'string' && v.session !== input.session_id)) return null;
    const rec = v.agents.find((a) => a && typeof a === 'object' && a.id === input.agent_id);
    if (!rec) return null;
    const n = (x) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? Math.round(x) : 0);
    const tokens = n(rec.ctx) || n(rec.listTokens);
    return tokens > 0 ? tokens : null;
  } catch (e) {
    return null;
  }
}

// Shaping off for a session because the user's settings could not be read: said once per session.
function logShapeBlocked(ctx, input, blocked, channel) {
  let first = true;
  try {
    first = io.markOnce(sessionStateDir(ctx, input), 'shape-blocked', ctx.io);
  } catch (e) {
    first = true;
  }
  if (first) log(ctx, input, 'error', 'shape-blocked', { channel, reason: blocked.reason, problems: blocked.problems.slice(0, 5).map((p) => core.clip(p, 200)) });
}

// Whether the mod of this Claude Code process is alive (its heartbeat, B4): then the mod answers Reads.
function modAlive(ctx, input) {
  const raw = ctx.io.env.CLAUDE_PID;
  const pid = typeof raw === 'string' && /^\d{1,10}$/.test(raw) ? raw : null;
  const procStart = pid && ctx.platform !== 'win32' ? lifecycle.procStartOf(io.readTextOrNull(`/proc/${pid}/stat`, ctx.io)) : null;
  const files = [];
  if (pid) files.push(lifecycle.processHeartbeatPath(ctx.dataDir, pid));
  if (input.session_id) files.push(lifecycle.heartbeatPath(ctx.dataDir, input.session_id));
  for (const f of files) {
    const hb = lifecycle.parseHeartbeat(io.readTextOrNull(f, ctx.io));
    if (lifecycle.heartbeatAlive(hb, { pid, procStart, sessionId: input.session_id || null })) return true;
  }
  return false;
}

// ---------------------------------------------------------------- C2 PreToolUse Read (hooks-only fallback)

// Read shaping is the mod's (`tool.call`: head + outline in one round trip, PLAN K6). This command hook is
// the hooks-only fallback: v0.2.1's refusal with the outline, OFF by default (`shape.read.refusalFallback`;
// it lost money a third of the time, F-rt1-4), and even when switched on it stands down while the mod of
// this process is alive, so a Read is never shaped twice. Documents only (Markdown, JSON), never code.
export function onPreRead(input, ctx) {
  if (input.tool_name !== 'Read') return PASS;
  const cfg = config(ctx, input);
  const ti = input.tool_input;
  if (!core.isWholeFileRead(ti) || ti.allow_large === true) return PASS;
  if (!outlineActsFor(ctx, input, cfg)) return PASS;
  if (cfg.shape.read.refusalFallback !== true) return PASS;
  // B8: class B: off in safe mode, by this session's breaker or a trip of this version.
  if (core.safeMode(cfg) || componentOff(ctx, input, cfg, 'read-fallback')) return PASS;
  const file = ti.file_path;
  if (shape.readKind(file, false) === null) return PASS;
  const workspace = input.cwd || ctx.io.env.CLAUDE_PROJECT_DIR || '';
  const matched = core.matchesAnyGlob(file, cfg.shape.read.include, { home: ctx.home, configDir: ctx.cfgDir, workspace }, ctx.platform);
  if (!matched) return PASS;
  if (core.isExcludedPath(file, cfg.shape.neverTrim.dirs, ctx.platform)) return PASS;
  if (modAlive(ctx, input)) return PASS;
  const sc = shapeCell(ctx, input, cfg);
  if (sc.blocked) {
    logShapeBlocked(ctx, input, sc.blocked, 'PreToolUse');
    return PASS;
  }
  if (sc.inactive) return PASS;
  const rcfg = { ...cfg.shape.read, minChars: knobValue(sc.res, 'shape.read.minChars') };
  let st;
  try {
    st = ctx.io.stat(file);
  } catch (e) {
    return PASS;
  }
  if (!st.isFile() || st.size === 0 || st.size > cfg.shape.read.maxFileBytes) return PASS;
  const text = ctx.io.readText(file);
  if (!core.isLargeText(text, rcfg)) return PASS;
  const outline = core.buildOutline(file, text, rcfg);
  if (!outline) {
    log(ctx, input, 'outline', 'skip-no-structure', { pathHash: fileHash(ctx, file), chars: text.length, via: 'hook' });
    return PASS;
  }
  const key = 'outline-' + core.hashKey(core.normPath(file, ctx.platform));
  if (!io.markOnce(stateDir(ctx, input), key, ctx.io)) {
    log(ctx, input, 'outline', 'pass-repeat', { pathHash: fileHash(ctx, file), chars: text.length, via: 'hook' });
    return PASS;
  }
  log(ctx, input, 'outline', 'outline', {
    pathHash: fileHash(ctx, file),
    via: 'hook',
    kind: outline.kind,
    lines: outline.lines,
    chars: outline.chars,
    outlineChars: outline.message.length,
    savedChars: Math.max(0, outline.chars - outline.message.length),
    entries: outline.entries,
    pattern: matched,
    cell: policy.cellTag(sc.cell),
  });
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: outline.message,
    },
  };
}

// ---------------------------------------------------------------- C5 PreToolUse Agent

export function onPreAgent(input, ctx) {
  const cfg = config(ctx, input);
  if (!core.leversOn(cfg) || !cfg.spawnGuard.enabled) return PASS;
  // 0.5.0 WP4: no name pattern, no match: the guard is off unless the hunter pack or the user sets one (no definition is read).
  if (typeof cfg.spawnGuard.agentNameRegex !== 'string' || cfg.spawnGuard.agentNameRegex === '') return PASS;
  if (!cfg.spawnGuard.tools.includes(input.tool_name)) return PASS;
  // B8: class B: off in safe mode, by this session's breaker or a trip of this version.
  if (componentOff(ctx, input, cfg, 'spawn-guard')) return PASS;
  const projectDir = input.cwd || ctx.io.env.CLAUDE_PROJECT_DIR || '';
  const where = { cfgDir: ctx.cfgDir, projectDir };
  const d = core.spawnGuardDecision(
    input.tool_input,
    cfg.spawnGuard,
    (name) => io.agentDefinitionExists(name, where, ctx.io),
    // 0.4.4: read only when the prompt's opening names no agent (a pasted definition opening).
    () => io.agentDefinitionTexts(where, (name) => policy.regexTest(cfg.spawnGuard.agentNameRegex, name, { full: true }), ctx.io),
  );
  if (!d.deny) {
    if (d.reason === 'definition-missing') log(ctx, input, 'guard', 'skip-definition-missing', { target: d.agent });
    return PASS;
  }
  const ti = input.tool_input || {};
  const key = 'guard-' + core.hashKey(`${ti.subagent_type || ''}\n${ti.prompt || ''}`);
  if (!io.markOnce(stateDir(ctx, input), key, ctx.io)) {
    log(ctx, input, 'guard', 'pass-repeat', { target: d.agent, subagentType: ti.subagent_type || null });
    return PASS;
  }
  log(ctx, input, 'guard', 'deny', { target: d.agent, subagentType: ti.subagent_type || null });
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: d.message } };
}

// ---------------------------------------------------------------- C3 PostToolUse Bash (B3: every kind)

// What the events keep of a command (B5: never its text, which may hold a secret): its class and a hash
// salted with the data folder's telemetry salt.
function commandFacts(ctx, command) {
  return { commandClass: telemetry.bashClass(command), commandHash: command ? telemetry.commandHash(command, saltOf(ctx)) : null };
}

// The data folder's telemetry salt (created once, never logged: node-io telemetrySalt), cached per call.
function saltOf(ctx) {
  if (ctx.salt === undefined) {
    try {
      ctx.salt = io.telemetrySalt(ctx.dataDir, ctx.io);
    } catch (e) {
      ctx.salt = '';
    }
  }
  return ctx.salt;
}

// What a shaping event keeps of a path: its salted hash, never the path (stats joins it
// with the read-backs in the records, hashed the same way).
const fileHash = (ctx, file) => telemetry.pathHash(file, saltOf(ctx));

function dataSpillDir(input, ctx) {
  return { dir: path.join(ctx.dataDir, 'spill', core.shortId(input.session_id)), where: 'data' };
}

// Where a spill file may go, best first: the configured folder (absolute); the agent scratch folder the
// command names (`--work <dir>`, `agents/<id>/scratch`; a relative path is relative to a leading `cd <dir>
// &&`, else the session cwd); the session scratchpad Claude Code names in the hook input (`scratchpad_dir`:
// the agent reads it with no permission prompt; only when it exists, it is never created here); the
// plugin's data folder. The first that takes the whole file wins.
function spillTargets(input, cfg, ctx) {
  const s = cfg.shape.bash;
  const out = [];
  if (s.dir && core.isAbsolutePath(s.dir)) out.push({ dir: s.dir, where: 'config' });
  if (s.useScratch) {
    const command = input.tool_input && input.tool_input.command;
    const found = core.detectScratchDir(command);
    if (found) {
      const cwd = input.cwd || ctx.io.cwd();
      const cd = core.leadingCdDir(command);
      const base = cd ? core.resolveCommandDir(cd, { base: cwd, home: ctx.home, platform: ctx.platform }) : cwd;
      const abs = base ? core.resolveCommandDir(found, { base, home: ctx.home, platform: ctx.platform }) : null;
      if (abs && io.isDirectory(abs, ctx.io)) out.push({ dir: path.join(abs, 'usage-saver-spill'), where: 'scratch' });
    }
  }
  const pad = str(input.scratchpad_dir);
  if (s.useSessionScratchpad !== false && pad && core.isAbsolutePath(pad) && io.isDirectory(pad, ctx.io)) out.push({ dir: path.join(pad, 'usage-saver-spill'), where: 'scratchpad' });
  // B3 review F11: Claude Code's own saved-output folder of the session (<transcript folder>/<session>/
  // tool-results/), where it keeps the long results it saves itself: the agent reads it as it reads those.
  const tp = str(input.transcript_path);
  const sid = str(input.session_id);
  if (tp && sid && core.isAbsolutePath(tp) && /^[A-Za-z0-9_-]{1,80}$/.test(sid) && io.isDirectory(path.dirname(tp), ctx.io)) out.push({ dir: path.join(path.dirname(tp), sid, 'tool-results'), where: 'tool-results' });
  out.push(dataSpillDir(input, ctx));
  return out;
}

// The marker prefixes of the cell (G5, knob shape.bash.markers, validated by the policy engine) as a matcher
// (B3 review F6: literal prefixes, never a RegExp of the user's).
function markerRegexOf(prefixes) {
  return core.prefixMatcher(prefixes);
}

// Output Claude Code already saved to its own file (over ~30k chars) reaches the model as a 2 KB
// preview of the head. This replaces the preview with the evidence lines, a short head and the tail
// of that saved file, which stays the lossless copy.
function enrichPersisted(input, ctx, cfg, resp, markerRe) {
  const p = cfg.shape.bash.persisted;
  const file = resp.persistedOutputPath;
  if (!p.enabled || typeof file !== 'string' || file === '') {
    log(ctx, input, 'spill', 'skip-already-persisted', { reason: p.enabled ? 'no-path' : 'disabled' });
    return PASS;
  }
  let st;
  try {
    st = ctx.io.stat(file);
  } catch (e) {
    log(ctx, input, 'spill', 'skip-already-persisted', { reason: 'unreadable', pathHash: fileHash(ctx, file) });
    return PASS;
  }
  if (!st.isFile() || st.size > p.maxFileBytes) {
    log(ctx, input, 'spill', 'skip-already-persisted', { reason: 'size', pathHash: fileHash(ctx, file), bytes: st.size });
    return PASS;
  }
  const text = ctx.io.readText(file);
  const scfg = { ...cfg.shape.bash, markerRe, headLines: 0, tailLines: p.tailLines, maxEvidenceLines: p.maxEvidenceLines, maxEvidenceChars: p.maxEvidenceChars, maxMarkerLines: p.maxMarkerLines, maxMarkerChars: p.maxMarkerChars, maxLineChars: p.maxLineChars };
  // B8 review F9: a very large saved output is split and scanned for evidence once (one whole-text scan),
  // not once per summary, so the hook stays under 2 s.
  const big = text.length > shape.BASH.bigChars;
  const lines = big ? core.splitLines(text) : undefined;
  const opts = { evidenceFirst: true, compact: true, lines, candidates: big ? core.evidenceCandidates(text, lines, markerRe) || undefined : undefined };
  // Measure evidence + tail first; with no evidence, or too few lines to cut, Claude Code's own
  // head preview stays (it shows the start of the output, often where the result is printed).
  const first = core.buildSpillSummary(text, file, scfg, opts);
  if (first.evidence.items.length === 0 || first.lines <= p.headLines + p.tailLines) {
    log(ctx, input, 'spill', 'skip-already-persisted', { reason: 'no-evidence', pathHash: fileHash(ctx, file), lines: first.lines });
    return PASS;
  }
  // Then fill what is left of the ~2 KB preview with head lines.
  const s = core.buildSpillSummary(text, file, { ...scfg, headLines: 40 }, { ...opts, headBudget: Math.max(0, PREVIEW_BUDGET - first.summary.length) });
  const command = input.tool_input && typeof input.tool_input.command === 'string' ? input.tool_input.command : '';
  log(ctx, input, 'spill', 'enrich-persisted', {
    pathHash: fileHash(ctx, file),
    chars: text.length,
    lines: s.lines,
    summaryChars: s.summary.length,
    previewChars: typeof resp.stdout === 'string' ? resp.stdout.length : 0,
    evidenceLines: s.evidence.items.length,
    evidenceKinds: s.evidence.kinds,
    ...commandFacts(ctx, command),
  });
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { ...resp, stdout: s.summary } } };
}

// B3 (PLAN K6, A6 row B3): every agent kind and the main session, by the policy cell of the loop that ran
// the command: `shape.bash.minChars` (8k STANDARD), `shape.bash.tight` (4k, STRONG agents), `shape.noise`
// (fold ANSI codes, carriage-return frames, repeated and progress lines), `shape.bash.markers` (G5).
// Never: a source view (core.isSourceViewCommand: viewers and searches of source, git diff/show/blame, ...),
// an interrupted command, an image, a background task. Failed commands never reach PostToolUse. The whole
// output is written (and its size checked) before the shorter view is returned; any failure passes the
// output unchanged.
export function onPostBash(input, ctx) {
  const cfg = config(ctx, input);
  // (The component's own state is checked below, after the cheap exits, with its skip logged once.)
  if (!(core.leversOn(cfg) && !!cfg.shape.bash.enabled)) return PASS;
  if (!cfg.shape.bash.tools.includes(input.tool_name)) return PASS;
  const resp = input.tool_response;
  if (!resp || typeof resp !== 'object' || typeof resp.stdout !== 'string' || resp.isImage || resp.backgroundTaskId) return PASS;
  const size = resp.stdout.length + (typeof resp.stderr === 'string' ? resp.stderr.length : 0);
  const persisted = !!(resp.persistedOutputPath || resp.stdoutHoldsOutputEnd);
  if (!persisted && size <= shape.BASH.floor) return PASS;
  const command = input.tool_input && typeof input.tool_input.command === 'string' ? input.tool_input.command : '';
  // An interrupted command's output is what the agent acts on next: never trimmed.
  if (resp.interrupted === true) {
    log(ctx, input, 'spill', 'skip-interrupted', { chars: size, ...commandFacts(ctx, command) });
    return PASS;
  }
  // B8: off by this session's breaker or a trip of this Claude Code version.
  if (componentOff(ctx, input, cfg, 'spill')) return PASS;
  const sc = shapeCell(ctx, input, cfg, { withCtx: true });
  if (sc.blocked) {
    logShapeBlocked(ctx, input, sc.blocked, 'PostToolUse');
    return PASS;
  }
  if (sc.inactive) return PASS;
  const res = sc.res;
  const tight = knobValue(res, 'shape.bash.tight') === true;
  const minChars = knobValue(res, 'shape.bash.minChars');
  const threshold = shape.bashThreshold(minChars, tight);
  const markerRe = markerRegexOf(knobValue(res, 'shape.bash.markers'));
  // Output that views or searches source (or shows code changes) is never trimmed (`shape.neverTrim.sourceViews`,
  // default true; pre-release M3: false spills a source view like any large output, losslessly, but a command
  // naming a path under `shape.neverTrim.dirs` is still never trimmed).
  // 0.4.5 FL3: with source views kept, a command that names a neverTrim folder as a path without viewing it (tree src,
  // ls -laR src, find src -type f, make -C src, wc -l src/*) is never trimmed either (README "never under ..."); a
  // mount spec such as audit-sandbox's `--ro src:/src` is not such a path (its run's output still spills).
  const keepSource = cfg.shape.neverTrim.sourceViews !== false;
  const dirs = cfg.shape.neverTrim.dirs;
  if (keepSource ? core.isSourceViewCommand(command, dirs, ctx.platform) || core.namesNeverTrimPath(command, dirs, ctx.platform) : core.namesNeverTrimDir(command, dirs, ctx.platform)) {
    if (persisted || size > threshold) log(ctx, input, 'spill', 'skip-source-view', { chars: size, ...commandFacts(ctx, command) });
    return PASS;
  }
  if (persisted) return enrichPersisted(input, ctx, cfg, resp, markerRe);
  const b = cfg.shape.bash;
  const text = core.combineOutput(resp.stdout, resp.stderr);
  // B8 review F9: a very large output is spilled without noise folding (the hook stays under 2 s).
  const big = text.length > shape.BASH.bigChars;
  const opts = {
    minChars,
    tight,
    noise: knobValue(res, 'shape.noise') === true && !big,
    markerRe,
    headLines: b.headLines,
    tailLines: b.tailLines,
    maxLineChars: b.maxLineChars,
    maxEvidenceLines: b.maxEvidenceLines,
    maxEvidenceChars: b.maxEvidenceChars,
    maxMarkerLines: b.maxMarkerLines,
    maxMarkerChars: b.maxMarkerChars,
    stderrLine: shape.stderrStartLine(resp.stdout, resp.stderr),
  };
  const name = core.spillFileName(now(ctx), input.tool_use_id);
  const targets = spillTargets(input, cfg, ctx);
  let s = shape.shapeBash(text, { ...opts, path: path.join(targets[0].dir, name) });
  if (!s.action) {
    if (size > threshold) log(ctx, input, 'spill', 'skip-no-gain', { chars: text.length, lines: s.lines, threshold, reason: s.reason });
    return PASS;
  }
  // The whole output first, in the first folder that takes it with its full size; none: the output passes.
  let written = null;
  let lastError = null;
  for (const t of targets) {
    const file = path.join(t.dir, name);
    try {
      io.writeVerified(file, text, ctx.io);
      written = { ...t, file };
      break;
    } catch (e) {
      lastError = e;
    }
  }
  if (!written) throw lastError || new Error('no spill folder could be written');
  if (written.file !== path.join(targets[0].dir, name)) s = shape.shapeBash(text, { ...opts, path: written.file });
  if (!s.action) return PASS;
  log(ctx, input, 'spill', s.action, {
    pathHash: fileHash(ctx, written.file),
    where: written.where,
    chars: text.length,
    lines: s.lines,
    summaryChars: s.view.length,
    savedChars: text.length - s.view.length,
    threshold,
    tight,
    folded: s.folded && shape.foldChanged(s.folded) ? s.folded : null,
    big: big || undefined,
    evidenceLines: s.evidence ? s.evidence.shown : null,
    evidenceKinds: s.evidence ? s.evidence.kinds : null,
    markerLines: s.evidence ? { shown: s.evidence.markers.shown, considered: s.evidence.markers.considered } : null,
    stderrChars: typeof resp.stderr === 'string' ? resp.stderr.length : 0,
    cell: policy.cellTag(sc.cell),
    sources: shapeSources(res),
    ...commandFacts(ctx, command),
  });
  return {
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      updatedToolOutput: { ...resp, stdout: s.view, stderr: '' },
    },
  };
}

// ---------------------------------------------------------------- dispatch

export const HANDLERS = {
  'session-start': onSessionStart,
  'mod-check': onModCheck,
  'subagent-start': onSubagentStart,
  'subagent-stop': onSubagentStop,
  compact: onCompact,
  'pre-read': onPreRead,
  'pre-agent': onPreAgent,
  'post-bash': onPostBash,
  'prompt-submit': onPromptSubmit,
};

// Runs one handler and never throws: any error returns {} (the original call or result passes
// through unchanged) and is logged as an `error` event.
export function runHook(name, input, ctx) {
  try {
    const fn = HANDLERS[name];
    if (!fn) return PASS;
    if (!input || typeof input !== 'object') return PASS;
    const out = fn(input, ctx);
    return out && typeof out === 'object' ? out : PASS;
  } catch (e) {
    try {
      io.appendEvent(ctx.dataDir, core.makeEvent(input, 'error', name, { message: core.clip(e && typeof e === 'object' && typeof e.message === 'string' ? `${typeof e.name === 'string' && e.name ? e.name : 'Error'}: ${core.scrubPaths(e.message)}` : core.scrubPaths(String(e)), 600) }), ctx.io);
    } catch (e2) {
      // logging failed too; still pass through
    }
    // B8: the failure counts against the handler's component (its circuit breaker).
    if (HANDLER_COMPONENT[name] && input && typeof input === 'object') recordFailure(ctx, input, HANDLER_COMPONENT[name], compat.errorCode(e));
    return PASS;
  }
}

// B8 review F12: each command hook call's duration in the event log, for the doctor's p50/p90
// per hook: one short line (`hook/duration`: the hook's name, ms, the session), nothing of the input. Only
// where the handler read the config and telemetry is on (as the hooks' other records); never throws.
export function noteDuration(ctx, name, input, ms) {
  try {
    if (!ctx || !ctx.loaded || !telemetryOn(ctx.loaded.config) || !HANDLERS[name] || !Number.isFinite(ms)) return false;
    const session = input && typeof input === 'object' && typeof input.session_id === 'string' ? core.clip(input.session_id, 80) : null;
    return io.appendEvent(ctx.dataDir, { ts: new Date(now(ctx)).toISOString(), session, component: 'hook', action: 'duration', hook: name, ms: Math.max(0, Math.round(ms)) }, ctx.io);
  } catch (e) {
    return false;
  }
}

// The command-hook entry: the hook input from stdin (through ctx.io), then runHook. Never throws:
// a context or stdin that fails passes the call through ({}). `overrides.startMs`: when the call started on
// `performance.now()`'s clock (scripts/hook.mjs passes 0: the process start, Node's own start-up included).
export async function main(name, overrides) {
  const t0 = overrides && Number.isFinite(overrides.startMs) ? overrides.startMs : performance.now();
  let ctx;
  let raw;
  try {
    ctx = makeContext(overrides);
    raw = await ctx.io.readStdin();
  } catch (e) {
    return PASS;
  }
  const parsed = core.parseJsonText(raw);
  const out = runHook(name, parsed.value, ctx);
  noteDuration(ctx, name, parsed.value, performance.now() - t0);
  return out;
}

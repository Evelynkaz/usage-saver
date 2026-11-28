#!/usr/bin/env node
// /usage-saver:profile — show the effective config and policy, switch the profile, set one key,
// explain one cell, print the whole table, add or remove a per-cell override (PLAN A4, T5).
// No model call; writes only <data>/config.json and <data>/policy.json.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import * as io from '../lib/node-io.mjs';
import * as lifecycle from '../lib/lifecycle.mjs';
import * as compat from '../lib/compat.mjs';
import * as compact from '../lib/compact.mjs';
import * as rulesLib from '../lib/rules.mjs';
import * as modelcard from '../lib/modelcard.mjs';
import * as telemetry from '../lib/telemetry.mjs';
import * as hints from '../lib/hints.mjs';

// The config with the data folder's learned model cards laid over its `models` table (WP5 section 2.5), so a cell built
// from a model id reads its learned class and says where it came from. One read of the card files per call; fail open:
// no folder, no card, a corrupt file or any throw leaves the config as it is. Never prints anything of a file (I7).
export function cardConfig(cfg, explicit, dataDir, cards = null) {
  try {
    return modelcard.withCards(cfg, explicit || {}, cards || cardsOfDir(dataDir), { now: Date.now(), ccVersion: null });
  } catch (e) {
    return cfg;
  }
}

// The step guard as the mod decides it at session start (the same pure function, hooks/mod.mjs `stepGuardOf`), for the views that
// say what a session's window will be. `choice` is the window choice of the cell, `knobs` the cell's resolved knobs (their sources
// decide whether the guard may act), `eff` the effective config (the learned or seed price step), `facts` the model's card facts
// (the window Claude Code reported in an earlier session, the compaction offset). Returns { choice, state, step }; state is
// 'off' (knob off, or the model has no step), 'teams' (agent teams on: the window is shared with teammates), 'same' (the guard
// leaves the value as it is: the user's own window, a lower value, nobody asks), 'unknown' (the guard would act but the model's
// window is not known yet: the mod decides at session start from the window Claude Code reports) or 'guarded' (`choice` is the
// guarded one). Never throws.
export function guardedChoice({ eff, model, knobs, choice, teams, facts }) {
  const keep = (state, step = null) => ({ choice, state, step });
  try {
    const on = !!knobs && !!knobs['window.stepGuard'] && knobs['window.stepGuard'].value === 'on';
    const step = typeof model === 'string' ? hints.stepOf(eff, model) : null;
    if (!on || !step) return keep('off', step);
    if (teams === true) return keep('teams', step);
    const observed = facts && Number.isFinite(facts.window) && facts.window > 0 ? facts.window : null;
    const probe = lifecycle.stepGuardWindow({
      choice,
      on: true,
      lo: step.lo,
      observed: observed === null ? 1000000 : observed,
      offset: facts && Number.isFinite(facts.offset) ? facts.offset : null,
      windowSource: knobs['window.tokens'] ? knobs['window.tokens'].source : undefined,
      guardSource: knobs['window.stepGuard'].source,
    });
    if (!probe.guarded) return keep('same', step);
    return observed === null ? keep('unknown', step) : { choice: probe, state: 'guarded', step };
  } catch (e) {
    return keep('off');
  }
}

// The valid card files of a data folder (`[]` for none, a corrupt, oversized or unreadable file, or no folder).
export function cardsOfDir(dataDir) {
  try {
    const listDir = (d) => {
      try {
        return fs.readdirSync(d);
      } catch (e) {
        return null;
      }
    };
    return modelcard.scriptCards(dataDir, { readText: (f) => io.readTextBounded(f, 4 * modelcard.MAX_CARD_BYTES), listDir });
  } catch (e) {
    return [];
  }
}

// Shell-safe band ids; the older <50k, >700k, <=10, >300 stay accepted.
const CTX_BAND_IDS = policy.CTX_BANDS.map((b) => b.id).join(' ');
const REQ_BAND_IDS = policy.REQ_BANDS.map((b) => b.id).join(' ');

export const USAGE = `usage: node profile.mjs [--data <dir>] [--plugin-data <dir>] [--args-stdin] <action>
  --args-stdin                  read the action and its arguments from stdin (the mod serves the slash
                                command this way: no shell ever sees them); split on whitespace,
                                "double" or 'single' quotes group words
  show                          (default) profile, components, where each value came from,
                                and the session switches in force in this Claude Code process
  off | standard | strong       set the profile. off: no lever acts and no token-affecting action (no
                                rules text, shaping, switch or tool diet); local telemetry stays on as the
                                untreated baseline (records in the data folder only, zero model tokens).
                                Switches already set in a running process stay until it exits
  safe                          the safe profile: STANDARD's class A components only (rules text,
                                Bash spill and noise folding, Read shaping, the background
                                switches, telemetry; no compaction window), every class B one off (tool diet, skill-listing
                                trim, spawn guard, the Read refusal fallback,
                                compaction answers, advice, keep-alive, the TTL switch); also
                                USAGE_SAVER_SAFE=1 for one session over standard or strong
  enable | disable              the whole plugin on / off. disable: fully inert, telemetry included (no
                                lever, no telemetry record); switches already set stay until restart
  set <key> <value>             one config key (a knob or any other key), validated first
  unset <key>                   remove one key from config.json (back to the profile / default)
  pack [hunter on|off]          the optional packs (the only one shipped: hunter, off by default): without
                                arguments, whether it is on, where that comes from and any hunter skill or
                                agents found (--json for the installer); \`pack hunter on|off\` writes
                                rules.packs.hunter.enabled (true / false, an explicit false stays an opt-out)
  cell [--model M] [--family F] [--kind K] [--effort E] [--ctx 300k] [--requests N]
       [--agent-type T] [--name N] [--teams] [--hunter true|false]
                                every knob of one cell: value, the rule that set it, scope, step
       --ctx: tokens (300k, 1.2m) or a band ${CTX_BAND_IDS}
       --requests: a count or a band ${REQ_BAND_IDS}
  table                         the whole table: one line per cell that differs from the base
  set-cell <conditions> knob=value [knob=value ...] [--id ID]
       conditions: --class --family --model --kind --effort --ctx --requests (comma lists;
                   bands as above) --agent-type <regex> --name <regex> --teams true|false
                   --pack hunter --hunter true|false (hunter evidence beyond the name)
                                append one rule to <data>/policy.json (validated first)
  reset [<rule-id>] [--all]     remove one per-cell rule, or all of them (policy.json kept as
                                policy.json.bak); --all also removes every knob key from config.json`;

// Splits one argument line the way a shell would split plain words: on whitespace, with "double"
// (backslash escapes \" and \\) and 'single' quotes grouping. Nothing is expanded. Throws on an open quote.
export function splitArgs(line) {
  const out = [];
  let cur = null;
  let q = null;
  const s = String(line);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q === "'") {
      if (ch === "'") q = null;
      else cur += ch;
    } else if (q === '"') {
      if (ch === '"') q = null;
      else if (ch === '\\' && (s[i + 1] === '"' || s[i + 1] === '\\')) cur += s[++i];
      else cur += ch;
    } else if (/\s/.test(ch)) {
      if (cur !== null) out.push(cur);
      cur = null;
    } else if (ch === '"' || ch === "'") {
      q = ch;
      if (cur === null) cur = '';
    } else cur = (cur === null ? '' : cur) + ch;
  }
  if (q) throw new Error(`an open ${q} quote in the arguments`);
  if (cur !== null) out.push(cur);
  return out;
}

// One list with the mod (lib/core.mjs; 0.4.6 fix 1: a write action cut by an interrupt is never run again).
const WRITES = new Set(core.PROFILE_WRITE_ACTIONS);
const ACTIONS = new Set(['show', 'cell', 'table', ...WRITES]);
const FLAG_KEYS = { '--model': 'model', '--family': 'family', '--class': 'class', '--kind': 'kind', '--effort': 'effort', '--ctx': 'ctx', '--requests': 'requests', '--agent-type': 'agentType', '--name': 'name', '--pack': 'pack', '--id': 'id' };

export function parseArgs(argv) {
  const a = { data: null, pluginData: null, action: 'show', args: [], flags: {}, all: false, errors: [], argsStdin: false };
  let actionSet = false;
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--data' || k === '--plugin-data') {
      const v = argv[i + 1];
      if (v === undefined) a.errors.push(`${k} needs a value`);
      else a[k === '--data' ? 'data' : 'pluginData'] = v;
      i++;
    } else if (k === '--all') a.all = true;
    else if (k === '--args-stdin') a.argsStdin = true;
    else if (k === '--fallback') a.fallback = true;
    else if (k === '--json') a.json = true;
    else if (k === '--teams' || k === '--hunter') {
      const f = k === '--teams' ? 'teams' : 'hunter';
      const v = argv[i + 1];
      if (v === 'true' || v === 'false') {
        a.flags[f] = v === 'true';
        i++;
      } else a.flags[f] = true;
    } else if (FLAG_KEYS[k]) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) a.errors.push(`${k} needs a value`);
      else a.flags[FLAG_KEYS[k]] = v;
      i++;
    } else if (k.startsWith('--')) a.errors.push(`unknown option: ${k}`);
    else if (!actionSet) {
      const w = k.trim().toLowerCase();
      if (w === '') continue;
      actionSet = true;
      if (w === 'lean' || w === 'effort') a.errors.push(core.RETIRED_EFFORT_ACTION);
      else if (ACTIONS.has(w)) a.action = w;
      else if (core.removedProfileMessage(w)) a.errors.push(core.removedProfileMessage(w));
      else a.errors.push(`unknown action: ${k}`);
    } else a.args.push(k);
  }
  for (const k of ['data', 'pluginData']) if (typeof a[k] === 'string' && /\$\{[^}]*\}/.test(a[k])) a[k] = null;
  if (a.action === 'pack' && a.args.length !== 0) {
    if (a.args.length !== 2) a.errors.push('pack needs <name> on|off, or nothing to list the packs');
    else if (a.args[0] !== 'hunter') a.errors.push(`pack ${a.args[0]}: the only shipped pack is hunter`);
    else if (a.args[1] !== 'on' && a.args[1] !== 'off') a.errors.push('pack hunter needs on or off');
  }
  if (a.action === 'set' && a.args.length !== 2) a.errors.push('set needs <key> <value>');
  if (a.action === 'unset' && a.args.length !== 1) a.errors.push('unset needs <key>');
  if (a.action === 'set-cell' && a.args.length === 0) a.errors.push('set-cell needs at least one knob=value');
  return a;
}

// The data dir to read and write: --data, USAGE_SAVER_DATA_DIR, --plugin-data, CLAUDE_PLUGIN_DATA,
// else the single <config>/plugins/data/usage-saver* folder.
export function pickDataDir(argData, env, pluginData) {
  const chosen = core.preferredDataDir({ arg: argData, pluginData, env });
  if (chosen) return { dir: chosen };
  const base = path.join(io.configDir(env), 'plugins', 'data');
  let found = [];
  try {
    // 0.5.0 R1.2: this plugin's folders first; 0.4.6's only when there is no new one (then with a note).
    // Only directories count (a stray file named like a data folder is not one).
    const dirs = fs.readdirSync(base).filter((n) => io.isDirectory(path.join(base, n)));
    found = core.ourDataFolders(dirs).map((n) => path.join(base, n));
  } catch (e) {
    found = [];
  }
  // 0.5.0: several new-prefix folders: the installed plugin's own (usage-saver-usage-saver) is the main one.
  if (found.length > 1) {
    const main = found.find((f) => path.basename(f) === `${core.DATA_PREFIX}-${core.DATA_PREFIX}`);
    if (main) found = [main];
  }
  // 0.4.6's folders only (no new one): the local marketplace's folder when several, else "several".
  const oldOnly = found.length > 0 && found.every((f) => path.basename(f).startsWith(core.LEGACY_DATA_PREFIX));
  if (oldOnly && found.length > 1) {
    const local = found.find((f) => path.basename(f) === `${core.LEGACY_DATA_PREFIX}-${core.LEGACY_DATA_PREFIX}-local`); // legacy-0.4.6: the old local-marketplace data folder
    if (local) found = [local];
  }
  if (found.length === 1 && oldOnly) return { dir: found[0], legacy: true, note: `using the data folder of 0.4.6 (the old plugin name): ${found[0]}; it is read until a ${core.DATA_PREFIX} folder exists` };
  if (found.length === 1) return { dir: found[0] };
  if (found.length > 1) return { error: `several data folders: ${found.join(', ')}; pass --data <dir>` };
  return { error: `no data folder under ${base}; run one Claude Code session with the plugin enabled first, or pass --data <dir>` };
}

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const DEFAULTS_FILE = path.join(io.PLUGIN_ROOT, 'config', 'defaults.json');
const readDefaults = () => JSON.parse(fs.readFileSync(DEFAULTS_FILE, 'utf8').replace(/^﻿/, ''));

// A command-line value: JSON when it parses (300000, true, null, ["a","b"], {"k":1}), else the text.
export function parseValue(raw) {
  const p = core.parseJsonText(String(raw));
  return p.error ? String(raw) : p.value;
}

// Parses config.json text into a version 2 object (a version 1 file is migrated, losslessly).
function fileObject(text) {
  if (typeof text !== 'string' || text.trim() === '') return { obj: { version: 2 }, migrated: false };
  const p = core.parseJsonText(text);
  if (p.error || !isObj(p.value)) throw new Error(`config.json is not a JSON object (${p.error || 'wrong type'}); fix or delete it first`);
  const m = core.migrateConfig(p.value, 'config.json');
  if (m.errors.length) throw new Error(`config.json (version 1) has keys that cannot be moved: ${m.errors.join('; ')}; fix them first`);
  const obj = m.value;
  if (!('version' in obj)) obj.version = 2;
  return { obj, migrated: m.migrated };
}

const FREE_MAP_PATHS = ['stats.pricesPerMTok', 'rules.byModel', 'models'];
const KEYED_MAP_PATHS = ['stats.pricesPerMTok', 'models'];

// The smallest config `off` / `disable` write over a config.json they cannot change (release fixes F7): the
// switch itself.
export function fallbackConfig(change) {
  return change === 'off' ? { version: 2, profile: 'off' } : { version: 2, disabled: true };
}

// Applies one change to the JSON text of config.json and returns the new text (always version 2).
//   off | standard | strong   profile (off: the plugin inert, by leversOn)
//   enable | disable
//   set     opts { key, value, defaults }: one key, validated against the defaults and the knob list
//   unset   opts { key }
//   reset-knobs   removes every knob key and rules.byModel
// Throws (and nothing is written) on a broken file or a value the config would refuse.
export function applyChange(text, action, opts = {}) {
  const { obj } = fileObject(text);
  if (policy.PROFILES.includes(action)) {
    // `off` makes the plugin inert through leversOn.
    obj.profile = action;
  } else if (action === 'enable') obj.disabled = false;
  else if (action === 'disable') obj.disabled = true;
  else if (action === 'set') setKey(obj, opts.key, opts.value, opts.defaults || readDefaults());
  else if (action === 'unset') {
    if (!policy.deletePath(obj, opts.key)) throw new Error(`${opts.key} is not set in config.json`);
  } else if (action === 'reset-knobs') {
    for (const p of [...policy.KNOB_PATHS, 'rules.byModel']) policy.deletePath(obj, p);
  } else throw new Error(`unknown change: ${action}`);
  obj.version = 2;
  return JSON.stringify(obj, null, 2) + '\n';
}

function setKey(obj, key, value, defaults) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(key)) throw new Error(`not a config key: ${key}`);
  if (key === 'rules.packs.hunter.defaults' || key.startsWith('rules.packs.hunter.defaults.')) throw new Error(`${key}: the pack's own values; set the key itself (for example shape.neverTrim.dirs)`);
  const free = FREE_MAP_PATHS.find((p) => key.startsWith(p + '.'));
  if (!free && !policy.KNOBS[key] && policy.getPath(defaults, key) === undefined) throw new Error(`${key} is not a config key (see config/defaults.json)`);
  if (!free && isObj(policy.getPath(defaults, key)) && !FREE_MAP_PATHS.includes(key)) throw new Error(`${key} is a section; set one of its keys`);
  // One entry of a map that config.json replaces as a whole (rules.byModel): start from the effective map, so the
  // other entries stay. 0.4.5 FL2: models and stats.pricesPerMTok merge entry by entry: only the entry is written.
  if (free && !KEYED_MAP_PATHS.includes(free) && policy.getPath(obj, free) === undefined) policy.setPath(obj, free, JSON.parse(JSON.stringify(policy.getPath(defaults, free) || {})));
  policy.setPath(obj, key, value);
  // Validate exactly as the hooks will read it: any error about this key refuses the change.
  const r = core.resolveConfig({ defaults, fileText: JSON.stringify(obj), env: {} });
  const mine = r.errors.filter((e) => e.startsWith(`${key}:`) || e.startsWith(`${key}.`) || (free && e.startsWith(`${free}.`)));
  if (mine.length) throw new Error(mine.join('; '));
  if (!free && JSON.stringify(policy.getPath(r.config, key)) !== JSON.stringify(value)) throw new Error(`${key}: the value ${JSON.stringify(value)} is not taken (${r.errors.join('; ') || 'default kept'})`);
}

// ---------------------------------------------------------------- views

function loadAll(dataDir, env) {
  const r = io.loadConfig({ dataDir, env });
  const pol = io.loadPolicies({ dataDir });
  return { r, pol };
}

// Build steps whose mechanism consumes its knobs: B2 (rules texts, main session and agents) and B4 (the
// session switches). B2 review F11.
const STEP_DONE = { B2: true, B3: true, B4: true, B6: true, B7: true, B9: true, B9b: true, B9c: true };

// 0.4.5 FS7: `knobs` = the base cell's resolved knobs (the profile's policy table applied): the thresholds said here
// are the ones that cell uses (STANDARD spills from 8000 chars, not the 12000 of defaults.json).
export function componentLines(c, knobs = null) {
  const L = [];
  const knob = (p, fallback) => (knobs && knobs[p] && knobs[p].value !== undefined && knobs[p].value !== null ? knobs[p].value : fallback);
  const levers = core.leversOn(c);
  const off = c.disabled ? 'off (plugin disabled)' : 'off (profile off)';
  const pack = c.rules.packs.hunter;
  const routes = [pack.agentRegex && `type or name ~ /${pack.agentRegex}/`, pack.nameRegex && `name ~ /${pack.nameRegex}/`, pack.modelRegex && `model ~ /${pack.modelRegex}/`].filter(Boolean).join(' or ');
  // 0.5.0 WP4: the hunter pack is off by default; `pack hunter on` turns it on.
  if (pack.enabled === false) L.push('hunter pack off: /usage-saver:profile pack hunter on   (no agent is targeted by the hunter rules text)');
  else L.push(`targets of the hunter pack: ${routes || 'none'}`);
  // B2: the level text of each cell (lite, full, strong); the hunter pack's v0.2.1 block where it applies.
  const packText = `v2, ${core.buildRuleBlock(c).length} chars`;
  const text = c.rules.textFile ? `textFile ${c.rules.textFile}` : c.rules.text ? `inline text, ${c.rules.text.length} chars` : `built-in by cell: level lite / full / strong (config/rules/)${pack.enabled === false ? "" : `, the hunter pack ${packText}`}`;
  // 0.5.0 WP7 W4: the three code lines (rules.code) of the base cell; a text of the user's own replaces the block.
  const codeValue = knob('rules.code', c.rules.code);
  const codeFacts = rulesLib.CODE_FACTS[codeValue];
  const codeWord = c.rules.textFile || c.rules.text ? 'no effect (your own text replaces the block)' : codeFacts ? `${codeValue} (${codeFacts.lines} lines, ${codeFacts.chars} chars) in the base cell` : 'off';
  L.push(`  rules:   ${levers ? (c.rules.enabled ? 'on' : 'off') : off} (${text}; main session at SessionStart, agents at SubagentStart; ${c.rules.oncePerAgent ? 'once per agent, again after its compaction' : 'at every start'}; code lines: ${codeWord})`);
  L.push(`  outline: ${levers ? (c.shape.read.enabled ? 'on' : 'off') : off} (> ${c.shape.read.minLines} lines or > ${knob('shape.read.minChars', c.shape.read.minChars)} chars; ${c.shape.read.include.length} globs; never under ${c.shape.neverTrim.dirs.join('/, ')}/)`);
  L.push(`  spill:   ${levers ? (c.shape.bash.enabled ? 'on' : 'off') : off} (> ${knob('shape.bash.minChars', c.shape.bash.minChars)} chars in the base cell; head ${c.shape.bash.headLines}, tail ${c.shape.bash.tailLines}, up to ${c.shape.bash.maxEvidenceLines} evidence lines; source views ${c.shape.neverTrim.sourceViews === false ? 'spill like any output (shape.neverTrim.sourceViews false)' : 'never trimmed'}; never under ${c.shape.neverTrim.dirs.join('/, ')}/)`);
  const noPattern = typeof c.spawnGuard.agentNameRegex !== 'string' || c.spawnGuard.agentNameRegex === '';
  L.push(`  guard:   ${levers ? (core.safeMode(c) ? 'off (safe mode)' : !c.spawnGuard.enabled ? 'off' : noPattern ? 'off (no name pattern; the hunter pack sets one)' : 'on') : off}`);
  return L;
}

// B8 (PLAN A4 "each component (on / safe / tripped, why)"): each component's state in the Claude Code
// process this runs in (version from /proc/<CLAUDE_PID>/exe), from the compat table, the verdicts of that
// version and this session's breakers. /usage-saver:doctor has the full table and the fixes.
export function componentStates(c, dataDir, env) {
  const pid = typeof env.CLAUDE_PID === 'string' && /^\d{1,10}$/.test(env.CLAUDE_PID) ? env.CLAUDE_PID : null;
  let version = null;
  try {
    version = pid ? compat.versionFromExe(fs.readlinkSync(`/proc/${pid}/exe`)) : null;
  } catch (e) {
    version = null;
  }
  const session = typeof env.CLAUDE_CODE_SESSION_ID === 'string' ? env.CLAUDE_CODE_SESSION_ID : null;
  const rec = (f, id) => compat.parseRecord(io.readTextOrNull(f), id);
  const L = [`components on Claude Code ${version || '(version unknown here)'} (/usage-saver:doctor explains and fixes):`];
  const parts = [];
  for (const id of compat.COMPONENT_IDS) {
    const verdicts = {};
    if (version && dataDir) for (const v of compat.VERDICTS) {
      const x = rec(compat.verdictPath(dataDir, version, id, v), id);
      if (x) verdicts[v] = x;
    }
    const tripped = session && dataDir ? rec(compat.breakerTripPath(dataDir, session, id), id) : null;
    const s = compat.componentState({ id, version, verdicts, breaker: { tripped }, safe: core.safeMode(c), trustNew: !!(c.compat && c.compat.trustNewVersions === true), nowMs: Date.now() });
    parts.push(`${id} ${core.leversOn(c) ? s.status : 'off'}`);
  }
  L.push(`  ${parts.join(', ')}`);
  return L;
}

export const SWITCHES_STAY_NOTE = 'note: session switches already set (compaction window, countdown, suggestions, away recap, subagent TTL, progress summaries, mid-conversation system rows) stay in force in running Claude Code sessions until that process exits; restart it to drop them';

// The session switches of the Claude Code process this command runs in: the value each
// variable has in this process's environment (the command inherits it), who set it (this plugin's
// heartbeat state/mod-pid-<CLAUDE_PID>.json), and what the config now asks for in that session's cell.
export function switchesView(r, pol, dataDir, env) {
  const L = ['session switches:'];
  const pid = typeof env.CLAUDE_PID === 'string' && /^\d{1,10}$/.test(env.CLAUDE_PID) ? env.CLAUDE_PID : null;
  const hb = pid && dataDir ? lifecycle.parseHeartbeat(io.readTextOrNull(lifecycle.processHeartbeatPath(dataDir, pid))) : null;
  if (!pid) L.push('  this Claude Code process: unknown (no CLAUDE_PID; run it as /usage-saver:profile show inside a session)');
  else if (!hb || String(hb.pid) !== pid) L.push(`  this Claude Code process (pid ${pid}): no heartbeat of the mod (not loaded, or it decided nothing)`);
  const rec = hb && hb.switches && typeof hb.switches === 'object' ? hb.switches : {};
  const inForce = hb ? lifecycle.switchesInForce(rec) : {};
  if (pid) {
    L.push(`  in force in this process${hb ? ` (decided at its start${hb.reload ? ', re-asserted by a reload' : ''}; model ${hb.model || 'unknown'}, ${hb.isInteractive ? 'interactive' : 'headless'})` : ''}:`);
    for (const sw of lifecycle.SWITCHES) {
      const v = env[sw.name];
      const d = rec[sw.name];
      let who = 'not set';
      if (inForce[sw.name] !== undefined && v === inForce[sw.name]) who = `set by this plugin${d && d.rule ? ` (${d.rule})` : ''}`;
      else if (d && d.action === 'respect') who = `yours (${d.source || 'env'}): left alone`;
      else if (d && d.action === 'inherited') who = `inherited from ${d.source || 'another process'}: left alone`;
      else if (v !== undefined) who = 'set outside this plugin';
      L.push(`    ${sw.name} = ${v === undefined ? '(unset)' : lifecycle.safeValue(v)}  ${who}`);
      if (d && d.action === 'set' && d.result === 'set' && typeof d.note === 'string' && d.note) L.push(`      note: ${d.note}`);
    }
  }
  const c = r.config;
  let wants = {};
  let wantsNote;
  let guardState = 'off';
  const WINDOW_NAME = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
  if (!core.leversOn(c)) wantsNote = `nothing (${c.disabled ? 'plugin disabled' : 'profile off'})`;
  else {
    const teams = core.teamsOn(env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS);
    const kind = hb ? (hb.isInteractive ? 'main-interactive' : 'main-headless') : 'main-interactive';
    const cards = cardsOfDir(dataDir);
    const eff = cardConfig(c, r.explicit, dataDir, cards);
    const cell = policy.makeCell({ model: hb ? hb.model : null, kind, teams }, eff);
    const res = policy.resolveCell({ cell, cfg: c, defaults: r.defaults, explicit: r.explicit, shipped: pol.shipped, overlay: pol.overlay });
    const tcell = lifecycle.teammateWindowCell(c);
    let teammateKnobs = null;
    if (teams === true && tcell) {
      const tr = policy.resolveCell({ cell: tcell, cfg: c, defaults: r.defaults, explicit: r.explicit, shipped: pol.shipped, overlay: pol.overlay });
      if (tr.active) teammateKnobs = tr.knobs;
    }
    const w0 = lifecycle.windowChoice({ mainCell: cell, mainKnobs: res.knobs, teams, teammateKnobs });
    // the step guard, decided the way the mod decides it at session start (the same pure function)
    const key = modelcard.cardKey(cell.model);
    const card = key ? cards.find((x) => x.key === key) || null : null;
    const g = guardedChoice({ eff, model: cell.model, knobs: res.knobs, choice: w0, teams, facts: modelcard.cardFacts(card) });
    guardState = g.state;
    const w = g.choice;
    const knobs = { ...res.knobs, 'window.tokens': { value: w.value, source: w.rule || 'none' } };
    if (!res.active) wantsNote = `nothing (${res.inactiveReason})`;
    else for (const d of lifecycle.desiredSwitches(knobs)) wants[d.name] = d.value;
    if (!wantsNote) wantsNote = Object.keys(wants).length ? Object.entries(wants).map(([n, v]) => `${n}=${v}`).join(', ') : 'nothing';
    const guardNote = g.state === 'teams' ? '; the step guard is not applied with agent teams on: the window is shared with teammates' : g.state === 'unknown' ? '; the step guard decides at session start from the window Claude Code reports' : '';
    wantsNote += ` (cell: ${cell.model || 'model unknown'}, ${kind}${teams ? ', agent teams' : ''}; window: ${w.reason}${guardNote})`;
  }
  L.push(`  the config now asks for: ${wantsNote}`);
  if (pid && hb) {
    // (a window the step guard will still decide is not compared: the mod's value is not known here)
    const differ = lifecycle.SWITCH_NAMES.filter((n) => (inForce[n] !== undefined ? inForce[n] : undefined) !== (wants[n] !== undefined ? wants[n] : undefined) && !(rec[n] && ['respect', 'inherited'].includes(rec[n].action)) && !(n === WINDOW_NAME && guardState === 'unknown'));
    if (differ.length) L.push(`  differs: ${differ.join(', ')}. A running process keeps what its start decided; the next Claude Code process applies the config. ${SWITCHES_STAY_NOTE.replace(/^note: /, '')}`);
    else L.push('  no difference');
  }
  return L;
}

export function describe(r, pol, dataDir, env) {
  const c = r.config;
  const L = [];
  const src = (p) => (r.explicit[p] ? r.explicit[p] : 'defaults');
  L.push(`usage-saver ${c.disabled ? 'disabled' : 'enabled'}; profile: ${c.profile} (from ${src('profile')})`);
  // B5 review F15: what off and disable mean, said the same way everywhere.
  if (c.disabled) L.push('disabled: fully inert, telemetry included (no lever, no telemetry record)');
  else if (c.profile === 'off') L.push('profile off: no lever acts and no token-affecting action; local telemetry stays on as the untreated baseline (records in the data folder only, zero model tokens)');
  else if (c.profile === 'safe') L.push(`safe mode${r.explicit.profile === 'USAGE_SAVER_SAFE' ? ' (USAGE_SAVER_SAFE=1 for this session)' : ''}: STANDARD's class A components only (inert on failure); class B off: tool diet, skill-listing trim, spawn guard, Read refusal fallback, compaction answers, advice, keep-alive, TTL switch`);
  else L.push(`telemetry: ${c.telemetry && c.telemetry.enabled !== false ? 'on (records in the data folder only, zero model tokens)' : 'off (telemetry.enabled false)'}`);
  L.push(`data folder: ${dataDir || '(none found: shipped defaults only)'}`);
  L.push(`config sources (later wins): ${r.sources.join(' <- ')}`);
  for (const n of r.notes) L.push(`note: ${n}`);
  const envProfile = core.saverEnv(env, 'PROFILE');
  const envDisable = core.saverEnv(env, 'DISABLE');
  if (envProfile && c.profile === 'off' && r.explicit.profile === 'USAGE_SAVER_PROFILE') L.push(`inert: USAGE_SAVER_PROFILE=${envProfile} in the environment (the plugin does nothing in sessions started with it; unset it to use config.json)`);
  // A real profile word always overrides config.json, even when USAGE_SAVER_SAFE then makes the profile safe.
  else if (typeof envProfile === 'string' && policy.PROFILES.includes(envProfile.trim().toLowerCase())) L.push(`note: USAGE_SAVER_PROFILE=${envProfile} overrides config.json for this session`);
  if (envDisable) L.push(`note: USAGE_SAVER_DISABLE=${envDisable}`);
  const explicit = Object.entries(r.explicit).filter(([p]) => !['version', 'profile', 'disabled'].includes(p));
  L.push(`explicit keys (win over the profile in every cell): ${explicit.length ? explicit.map(([p, s]) => `${p}=${policy.formatValue(policy.getPath(c, p))} (${s})`).join(', ') : 'none'}`);
  const layers = policy.PROFILE_LAYERS[c.profile].map((n) => `${policy.POLICY_FILES[n]} (${pol.shipped[n] ? pol.shipped[n].rules.length : 0} rules)`);
  L.push(`policy: ${c.profile === 'off' ? 'profile off: no rules, nothing acts' : layers.join(' + ')}; per-cell overrides: ${pol.overlay ? `${pol.overlayFile} (${pol.overlay.rules.length} rules${pol.overlay.rejected ? ', REJECTED' : ''})` : 'none'}`);
  const res = policy.resolveCell({ cell: policy.makeCell({}, c), cfg: c, defaults: r.defaults, explicit: r.explicit, shipped: pol.shipped, overlay: pol.overlay });
  L.push(...componentLines(c, res.knobs));
  L.push(...componentStates(c, dataDir, env));
  L.push(`levers of the policy table for the base cell (nothing known about the agent; an unknown model has class ${policy.SAFEST_CLASS} until its prices are learned: class rules wait); 'cell' explains one cell, 'table' all of them:`);
  for (const line of policy.formatCell(res, { steps: STEP_DONE }).split('\n').slice(2)) L.push(line);
  for (const e of [...r.errors, ...pol.errors]) L.push(`config problem: ${e}`);
  return L.join('\n');
}

// The note that says what an alias in `--model` became (0.5.0 WP5 D1). It names the environment variable that
// decided, never its value (I7).
function aliasNote(flag, cfg, env) {
  const word = policy.aliasWordOf(flag);
  const id = policy.aliasModel(flag, cfg.models, env);
  if (!id) {
    const via = policy.aliasRouteVar(env);
    return `--model ${flag}: not resolved (${via ? `${via} is set` : `no ${policy.ALIAS_AS[word] || word} model in the models table`}): unknown`;
  }
  const family = policy.ALIAS_AS[word] || word;
  const mapVar = policy.ALIAS_ENV[family];
  if (env && typeof env[mapVar] === 'string' && policy.normalizeModelId(env[mapVar]) === id) return `--model ${flag}: resolved to ${id} (${mapVar} maps it)`;
  if (word === 'opusplan') {
    const plan = policy.aliasModel('opus', cfg.models, env);
    return `--model ${flag}: resolved to ${id} (plan mode runs on ${plan || 'opus'})`;
  }
  return `--model ${flag}: resolved to ${id} (first-party alias)`;
}

// The cell named by the command-line flags; --family alone takes the newest model of that family. `env` is the
// process environment the aliases are resolved with (null: none set).
export function cellFromFlags(flags, cfg, env = null) {
  const facts = {};
  const notes = [];
  if (flags.model) {
    const ref = policy.modelRef(flags.model, cfg.models, env);
    facts.model = ref.id || flags.model;
    facts.oneM = ref.oneM;
    if (policy.aliasWordOf(flags.model)) notes.push(aliasNote(flags.model, cfg, env));
  } else if (flags.family) {
    const first = Object.entries(cfg.models).find(([, v]) => v.family === flags.family);
    if (first) {
      facts.model = first[0];
      notes.push(`--family ${flags.family}: shown for ${first[0]} (the first ${flags.family} model of the models table)`);
    } else notes.push(`--family ${flags.family}: no such model in the table`);
  }
  if (flags.kind) {
    if (policy.KINDS.includes(flags.kind)) facts.kind = flags.kind;
    else if (policy.KIND_GROUPS.includes(flags.kind)) facts.kindGroup = flags.kind;
    else notes.push(`--kind ${flags.kind}: not one of ${policy.KINDS.join(', ')}; unknown`);
  }
  if (flags.effort) facts.effort = flags.effort;
  if (flags.ctx) {
    const t = policy.parseTokens(flags.ctx);
    if (t !== null) facts.ctxTokens = t;
    else facts.ctx = flags.ctx;
  }
  if (flags.requests) {
    const n = Number(flags.requests);
    if (Number.isFinite(n) && String(flags.requests).trim() !== '') facts.requests = n;
    else facts.reqBand = flags.requests;
  }
  if (flags.agentType) facts.agentType = flags.agentType;
  if (flags.name) facts.name = flags.name;
  if (typeof flags.teams === 'boolean') facts.teams = flags.teams;
  if (typeof flags.hunter === 'boolean') {
    facts.hunterText = flags.hunter;
    if (!policy.packsEnabledOf(cfg).includes('hunter')) notes.push('--hunter: the hunter pack is off, so no hunter evidence is gathered and this changes nothing; /usage-saver:profile pack hunter on turns it on');
  }
  return { cell: policy.makeCell(facts, cfg), notes };
}

// WP5 round 6b (plan section 11): the four lines `profile cell` prints after the cell, what is known about the model:
//   model:  its key, where the key came from, family, class and where the class came from, window and where it came from
//   card:   the learned card of the data folder (or none), what Claude Code was seen to know, the compaction point
//   price:  the effective price per MTok and its source, or why there is none
//   gates:  the stub answer, the keep-alive guard, the session window the policy asks for
// `cell` is the cell of the flags, `eff` the effective config (`withCards`: user > learned > seed), `shipped` the shipped
// `models` table, `cards` the data folder's cards. Words, numbers and the user's own `--model` flag only (I7): an ARN
// is named "an ARN", a card contributes its key, numbers, enum words and version.
export function modelLines({ flags, cell, eff, cards, r, pol, env }) {
  const L = [];
  const key = cell.model || null;
  const raw = typeof flags.model === 'string' ? flags.model.trim() : null;
  const shipped = r.defaults && r.defaults.models ? r.defaults.models : {};
  const card = key ? cards.find((c) => c.key === key) || null : null;
  const facts = modelcard.cardFacts(card);
  const lc = card && card.card && typeof card.card === 'object' ? card.card : null;
  const now = { now: Date.now(), ccVersion: null };
  const cardState = card ? modelcard.effective(card, now) : 'none';
  // where the key came from
  let from;
  if (!key) from = 'no --model given';
  else if (raw && policy.aliasModel(raw, eff.models, env)) from = `alias ${raw.toLowerCase()}`;
  else if (raw && raw.toLowerCase() !== key) from = /^arn:/i.test(raw) ? 'spelling of an ARN' : /^projects\//i.test(raw) ? 'spelling of a resource path' : `spelling of ${core.clip(raw, 80)}`;
  else {
    const seed = policy.resolveModelId(key, shipped);
    from = !seed || !Object.prototype.hasOwnProperty.call(shipped, seed) ? 'not in the models table' : seed === key ? 'seed' : `contains ${seed} (seed lookup only)`;
  }
  const clsSource = { table: 'table', learned: `learned${cell.classStale ? ', stale' : ''}`, user: 'user', hint: 'hint' }[cell.classSource] || 'not learned yet';
  // the window: observed by Claude Code (the card), else the shipped table's (seed)
  let window = facts.window;
  let windowFrom = 'observed';
  if (window === null && key) {
    window = policy.seedWindow({ id: key, oneM: cell.oneM === true }, eff.models, env, shipped);
    windowFrom = 'seed';
  }
  L.push(`model: ${key || 'unknown'} (${from}) · family ${cell.family || 'unknown'} · class ${cell.class} (${clsSource}) · window ${window === null ? 'unknown' : `${window} (${windowFrom})`}`);
  // the card
  let cardText = 'none in this data folder';
  if (card) cardText = lc ? `${lc.status} ${lc.source} card from ${lc.n} intervals on Claude Code ${lc.ccVersion || 'an unknown version'}, read share ${Number((lc.cr / lc.in).toPrecision(4))}` : 'no price learned yet (start observation only)';
  const k = facts.ccKnows;
  const knows = k.price === false ? "priced at another model's rates" : k.window === false || k.label === false ? 'unknown model' : lc && lc.source === 'cc-default' ? "priced at another model's rates" : k.window === true || k.price === true || k.label === true ? 'knows it' : 'not observed';
  L.push(`card: ${cardText} · Claude Code: ${knows} · compaction at ${facts.threshold === null ? 'unknown' : facts.threshold}`);
  // the price
  const p = key ? telemetry.priceFor(key, eff.stats && eff.stats.pricesPerMTok) : null;
  const psrc = p ? modelcard.priceSourceOf(eff, r.explicit, key) : 'none';
  const num = (x) => String(Number(Number(x).toPrecision(6)));
  const cardOf = (c) => `input ${num(c.input)}, 5m write ${num(c.cacheWrite5m)}, 1h write ${num(c.cacheWrite1h)}, cache read ${num(c.cacheRead)}, output ${num(c.output)}`;
  if (p) {
    const lp = p.longPrompt && Number.isFinite(p.longPrompt.abovePromptTokens) ? p.longPrompt : null;
    L.push(`price per MTok: ${cardOf(p)}${lp ? `; above ${lp.abovePromptTokens} prompt tokens: ${cardOf(lp)}` : ''} (${psrc === 'none' ? 'seed' : psrc})`);
  } else L.push(cardState === 'cc-default' ? "price: Claude Code prices it at another model's rates (not used)" : 'price: not learned yet');
  // the gates
  const failed = card && card.stub && typeof card.stub === 'object' ? Object.entries(card.stub).filter(([, e]) => e && e.verdict === 'failed').map(([v]) => v) : [];
  const gate = key ? modelcard.stubGate(key, eff, card, null) : { ok: false };
  const stub = failed.length ? `failed on ${failed.join(', ')}` : gate.ok ? (gate.reason === 'extra' ? 'your stubModelsExtra' : 'probed') : 'not probed: native summary only';
  const keep = p ? `priced (${psrc === 'none' ? 'seed' : psrc})` : cardState === 'cc-default' || k.price === false || k.window === false || k.label === false ? 'no price: no ping' : modelcard.boundAllowed(facts) ? 'price-page bound (Claude Code prices it)' : 'price-page bound once Claude Code prices it';
  L.push(`gates: stub answer ${stub}; keep-alive ${keep}; session window ${sessionWindowText({ flags, eff, r, pol, env, facts })}`);
  const sg = stepGuardLine({ flags, eff, r, pol, env, facts });
  if (sg) L.push(sg);
  return L;
}

// The session window the policy asks for this model as a main session (kind from `--kind` when it is a main kind, else
// main-interactive; agent teams from `--teams`): "<N> (<rule>)" or "none: <why>".
function sessionWindowText({ flags, eff, r, pol, env, facts }) {
  try {
    const x = sessionWindowOf({ flags, eff, r, pol, env, facts });
    if (x.inactive) return `none: ${x.inactive}`;
    const w = x.g.choice;
    return typeof w.value === 'number' ? `${w.value} (${w.rule || 'the policy'})` : `none: ${w.reason}`;
  } catch (e) {
    return 'none: not resolved';
  }
}

// The window choice of the cell the flags describe, with the step guard decided as the mod decides it: { inactive } (the
// reason the cell is inactive), or { w0 (the policy's choice), g (guardedChoice) }.
function sessionWindowOf({ flags, eff, r, pol, env, facts }) {
  const kind = typeof flags.kind === 'string' && policy.KINDS.includes(flags.kind) && flags.kind.startsWith('main') ? flags.kind : 'main-interactive';
  const teams = flags.teams === true;
  const { cell } = cellFromFlags({ ...flags, kind, teams: teams || undefined }, eff, env);
  const res = policy.resolveCell({ cell, cfg: r.config, defaults: r.defaults, explicit: r.explicit, shipped: pol.shipped, overlay: pol.overlay });
  if (!res.active) return { inactive: res.inactiveReason };
  let teammateKnobs = null;
  const tcell = teams ? lifecycle.teammateWindowCell(r.config) : null;
  if (tcell) {
    const tr = policy.resolveCell({ cell: tcell, cfg: r.config, defaults: r.defaults, explicit: r.explicit, shipped: pol.shipped, overlay: pol.overlay });
    if (tr.active) teammateKnobs = tr.knobs;
  }
  const w0 = lifecycle.windowChoice({ mainCell: cell, mainKnobs: res.knobs, teams, teammateKnobs });
  return { w0, g: guardedChoice({ eff, model: cell.model, knobs: res.knobs, choice: w0, teams, facts }) };
}

// The one line of `profile cell` about the step guard, for a model whose price step is known (else null): the guarded window,
// or why the guard leaves the window alone, or that the mod decides it at session start.
function stepGuardLine({ flags, eff, r, pol, env, facts }) {
  try {
    const x = sessionWindowOf({ flags, eff, r, pol, env, facts });
    if (x.inactive) return null;
    const { g, w0 } = x;
    if (!g.step) return null;
    const at = `price step ${Math.round(g.step.lo / 1000)}k prompt tokens`;
    if (g.state === 'guarded') return `step guard: window ${g.choice.value} (${at}: compaction fires 8000 tokens below it; the policy alone would give ${typeof w0.value === 'number' ? w0.value : 'none'})`;
    if (g.state === 'unknown') return `step guard: on (${at}); the window of this model is not learned yet: it decides at session start from the window Claude Code reports`;
    if (g.state === 'teams') return `step guard: not applied with agent teams on: the window is shared with teammates (${at})`;
    if (g.state === 'same') return `step guard: on (${at}), and it leaves the window as it is: ${typeof w0.value === 'number' ? w0.value : 'none'} (yours, or lower than the guard's, or nobody asks for one)`;
    return `step guard: off for this cell (${at}; knob window.stepGuard)`;
  } catch (e) {
    return null;
  }
}

// The rule `set-cell` appends, from the flags and the knob=value words.
export function ruleFromArgs(flags, words, existingIds) {
  const when = {};
  // An empty item (`--kind teammate,` or a band a shell ate) is an error, never dropped quietly.
  const list = (v, k) => {
    const items = String(v).split(',').map((x) => x.trim());
    if (items.some((x) => x === '')) throw new Error(`--${k === 'agentType' ? 'agent-type' : k} ${JSON.stringify(String(v))}: an empty item in the list`);
    return items;
  };
  for (const k of ['class', 'family', 'kind', 'effort', 'ctx', 'requests', 'pack']) if (flags[k] !== undefined) when[k] = list(flags[k], k);
  if (flags.model !== undefined) when.model = list(flags.model, 'model');
  if (flags.agentType) when.agentType = flags.agentType;
  if (flags.name) when.name = flags.name;
  if (typeof flags.teams === 'boolean') when.teams = flags.teams;
  if (typeof flags.hunter === 'boolean') when.hunterEvidence = flags.hunter;
  const set = {};
  for (const w of words) {
    const i = w.indexOf('=');
    if (i <= 0) throw new Error(`not knob=value: ${w}`);
    set[w.slice(0, i)] = parseValue(w.slice(i + 1));
  }
  let id = flags.id;
  if (!id) {
    let n = 1;
    while (existingIds.has(`cell-${n}`)) n++;
    id = `cell-${n}`;
  }
  return { id, when, set };
}

function readOverlay(file) {
  let text = null;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`cannot read ${file}: ${e.code || e.message}`);
  }
  if (text === null || text.trim() === '') return { version: 1, description: 'Your per-cell overrides (usage-saver policy overlay); rules apply after the profile, later wins.', rules: [] };
  const p = core.parseJsonText(text);
  if (p.error || !isObj(p.value) || !Array.isArray(p.value.rules)) throw new Error(`${file} is not a policy file (${p.error || 'no rules list'}); fix or remove it first`);
  return p.value;
}

// Writes by one rename. 0.4.5 FS6: a symlinked config.json / policy.json keeps its link: the new text goes next to
// the file the link points to and is renamed onto it (as tools/overlay-models.mjs does); a rename onto the link
// itself would turn it into a plain file.
export function writeFileSafe(file, text) {
  let target = file;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) target = fs.realpathSync(file);
  } catch (e) {
    target = file;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, target);
}

// 0.4.5 FS1: per-cell rules of policy.json rank above config.json, so a `set` of a key one of them sets too leaves those
// cells as they were (the max-measured overlay's stub-auto keeps compaction.onAuto stub). Fix round 2 (ND3): only the
// rules that set a DIFFERENT value are named (cold-cut-not-resumed already sets compaction.onCold off). `value`: the
// value just written (undefined: name every rule that sets the key).
export function overlayShadowLines(dataDir, key, value) {
  let pol;
  try {
    pol = dataDir ? io.loadPolicies({ dataDir }) : null;
  } catch (e) {
    pol = null;
  }
  const ov = pol && pol.overlay && !pol.overlay.rejected && Array.isArray(pol.overlay.rules) ? pol.overlay : null;
  if (!ov) return [];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const ids = ov.rules.filter((r) => r && isObj(r.set) && Object.prototype.hasOwnProperty.call(r.set, key) && (value === undefined || !same(r.set[key], value))).map((r) => r.id);
  if (!ids.length) return [];
  return [`warning: per-cell rule${ids.length === 1 ? '' : 's'} ${ids.join(', ')} in ${pol.overlayFile} set${ids.length === 1 ? 's' : ''} ${key} to another value and rank${ids.length === 1 ? 's' : ''} above config.json: the cells ${ids.length === 1 ? 'it matches keep its' : 'they match keep their'} value. To change those cells: ${ids.map((id) => `/usage-saver:profile reset ${id}`).join(' and ')} (or set-cell a later rule)`];
}

// 0.4.6 item 3 (report only): the window a `set` of a note or advice threshold is judged against: the window switch in force in
// this process (the served command inherits it), else the window the config asks the next session for.
export function thresholdWindow(r, pol, env) {
  const raw = env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  if (typeof raw === 'string' && /^\d{4,7}$/.test(raw.trim())) return { window: Number(raw.trim()), source: 'in force in this process' };
  const c = r && r.config;
  if (!c || !core.leversOn(c)) return null;
  try {
    const teams = core.teamsOn(env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS);
    const cell = policy.makeCell({ model: null, kind: 'main-interactive', teams }, c);
    const res = policy.resolveCell({ cell, cfg: c, defaults: r.defaults, explicit: r.explicit, shipped: pol.shipped, overlay: pol.overlay });
    const tcell = lifecycle.teammateWindowCell(c);
    let teammateKnobs = null;
    if (teams === true && tcell) {
      const tr = policy.resolveCell({ cell: tcell, cfg: c, defaults: r.defaults, explicit: r.explicit, shipped: pol.shipped, overlay: pol.overlay });
      if (tr.active) teammateKnobs = tr.knobs;
    }
    const w = lifecycle.windowChoice({ mainCell: cell, mainKnobs: res.knobs, teams, teammateKnobs });
    return typeof w.value === 'number' && Number.isFinite(w.value) ? { window: w.value, source: 'the config asks the next session for' } : null;
  } catch (e) {
    return null;
  }
}

// The warning of a `set` whose value is at or above the compaction point: it never fires (effectively off), and is
// written as asked.
export function thresholdLines(r, pol, env, key, value) {
  if (!compact.THRESHOLD_KNOBS.includes(key)) return [];
  const w = thresholdWindow(r, pol, env);
  const point = w ? compact.compactionPoint(w.window) : null;
  if (!compact.aboveFiringPoint(value, point).length) return [];
  return [`warning: ${compact.aboveFiringPointLine(key, value, point)} (window ${w.window}, ${w.source})`];
}

// ---------------------------------------------------------------- packs (0.5.0 WP4, R4.1, D7)

export const PACK_DOES = 'what the hunter pack does while on: the hunter rules text (hunter-v2) goes to hunter-finder agents and to every Mythos agent, the team-seat and hunter-* rules apply, the Bash marker lines are POC: and CONTROL:, src-latest is never trimmed, and the spawn guard checks hunter-* names';
export const PACK_TIMING = 'rules text of running agents stays as sent; new agents and new results get the change within 30 s; session switches are not affected';

// The state of the one shipped pack: { name, on, source, explicitOff, detected } (the shape of `pack --json`).
export function packState(r, env) {
  const on = policy.packsEnabledOf(r.config).includes('hunter');
  const src = r.explicit['rules.packs.hunter.enabled'] || null;
  const projectDir = typeof env.CLAUDE_PROJECT_DIR === 'string' && env.CLAUDE_PROJECT_DIR.trim() !== '' ? env.CLAUDE_PROJECT_DIR.trim() : null;
  let detected = [];
  try {
    detected = io.detectHunter({ cfgDir: io.configDir(env), projectDir });
  } catch (e) {
    detected = [];
  }
  return { name: 'hunter', on, source: src || 'default', explicitOff: !!src && !on, detected };
}

export function packLines(st) {
  const L = ['packs (optional; the only one shipped is hunter, off unless you turn it on):', `  hunter: ${st.on ? 'on' : 'off'} (${st.source})`];
  L.push(`    ${PACK_DOES}`);
  if (!st.on && st.detected.length) L.push(`    found a hunter skill or agent definitions: ${st.detected.join(', ')}`);
  if (!st.on) L.push(`    turn it on: /usage-saver:profile pack hunter on${st.explicitOff ? '   (config sets it false: your choice, kept until you change it)' : ''}`);
  else L.push('    turn it off: /usage-saver:profile pack hunter off');
  return L;
}

// ---------------------------------------------------------------- main

export function main(argv = process.argv.slice(2), env = process.env, readStdinText = () => fs.readFileSync(0, 'utf8')) {
  let args = parseArgs(argv);
  if (args.argsStdin && !args.errors.length) {
    // The mod serves the slash command and hands its arguments over on stdin, verbatim, through no shell
    // (B4 review F2; the quoted heredoc of B1 review F1 was not safe: a line of the arguments equal to its
    // delimiter ended it). Split here; no line of it is ever run.
    let words;
    try {
      words = splitArgs(readStdinText().replace(/\r?\n$/, ''));
    } catch (e) {
      console.error(`usage-saver: ${e.message}\n${USAGE}`);
      return 1;
    }
    args = parseArgs([...argv.filter((x) => x !== '--args-stdin'), ...words]);
  }
  if (args.errors.length) {
    console.error(args.errors.join('\n') + '\n' + USAGE);
    return 1;
  }
  const picked = pickDataDir(args.data, env, args.pluginData);
  const readOnly = args.action === 'pack' ? args.args.length === 0 : !WRITES.has(args.action);
  if (picked.error && !readOnly) {
    console.error(`usage-saver: ${picked.error}`);
    return 1;
  }
  // 0.5.0 (review F5): this plugin never writes into a 0.4.6 folder (the hooks read the new one: the setting would be lost).
  if (picked.legacy && !readOnly) {
    console.error(`usage-saver: the only data folder found belongs to 0.4.6 (${path.basename(picked.dir)}); pass --data <dir>, or start one session with usage-saver first`);
    return 1;
  }
  const dataDir = picked.error ? null : picked.dir;
  const out = [];
  if (picked.note) out.push(`note: ${picked.note}`);
  try {
    if (args.action === 'set-cell' || args.action === 'reset') {
      const file = path.join(dataDir, 'policy.json');
      // `reset` and `reset --all` must work on a policy.json that cannot be read: only `reset <id>`
      // and `set-cell` parse it.
      const overlay = args.action === 'set-cell' || args.args[0] ? readOverlay(file) : null;
      if (args.action === 'set-cell') {
        const ids = new Set(overlay.rules.map((r) => r && r.id));
        if (args.flags.id && ids.has(args.flags.id)) throw new Error(`a rule with id ${args.flags.id} exists; reset ${args.flags.id} first or pick another --id`);
        const rule = ruleFromArgs(args.flags, args.args, ids);
        const v = policy.validatePolicy({ version: 1, rules: [rule] }, 'policy.json');
        if (v.rejected || v.errors.length || v.rules.length !== 1) throw new Error(`rule refused, nothing written:\n  ${[...v.errors].join('\n  ')}`);
        const before = loadAll(dataDir, env);
        // The preview cell takes the first item of each list; a name or type condition is a regex, not a
        // name, so it is left out of the preview.
        const { agentType: _t, name: _n, ...plain } = args.flags;
        const { cell, notes: cellNotes } = cellFromFlags({ ...plain, kind: args.flags.kind && args.flags.kind.split(',')[0], effort: args.flags.effort && args.flags.effort.split(',')[0], model: args.flags.model && args.flags.model.split(',')[0] }, cardConfig(before.r.config, before.r.explicit, dataDir), env);
        overlay.rules.push(rule);
        writeFileSafe(file, JSON.stringify(overlay, null, 2) + '\n');
        const after = loadAll(dataDir, env);
        out.push(`wrote ${file}`);
        for (const n of cellNotes) out.push(`note: ${n}`);
        out.push(...JSON.stringify(rule, null, 2).split('\n').map((l) => `+ ${l}`));
        const ra = policy.resolveCell({ cell, cfg: before.r.config, defaults: before.r.defaults, explicit: before.r.explicit, shipped: before.pol.shipped, overlay: before.pol.overlay });
        const rb = policy.resolveCell({ cell, cfg: after.r.config, defaults: after.r.defaults, explicit: after.r.explicit, shipped: after.pol.shipped, overlay: after.pol.overlay });
        out.push(`effect on a cell these conditions name (${cell.model || 'model unknown'}, ${cell.kind || 'kind unknown'}, effort ${cell.effort || 'unknown'}):`);
        if (rule.when.name !== undefined || rule.when.agentType !== undefined) out.push('  (name/type regex condition: preview not shown; use `cell --name <real name>`)');
        for (const k of Object.keys(rule.set)) out.push(`  ${k}: ${policy.formatValue(ra.knobs[k].value)} (${ra.knobs[k].source}) -> ${policy.formatValue(rb.knobs[k].value)} (${rb.knobs[k].source})`);
        for (const e of after.pol.errors) out.push(`config problem: ${e}`);
      } else {
        const id = args.args[0];
        if (id) {
          const keep = overlay.rules.filter((r) => !(r && r.id === id));
          if (keep.length === overlay.rules.length) throw new Error(`no per-cell rule with id ${id} in ${file}`);
          writeFileSafe(file, JSON.stringify({ ...overlay, rules: keep }, null, 2) + '\n');
          out.push(`removed rule ${id} from ${file}`);
        } else if (fs.existsSync(file)) {
          let count = 'unreadable';
          try {
            const p = core.parseJsonText(fs.readFileSync(file, 'utf8'));
            if (!p.error && isObj(p.value) && Array.isArray(p.value.rules)) count = String(p.value.rules.length);
          } catch (e) {
            count = 'unreadable';
          }
          fs.renameSync(file, `${file}.bak`);
          out.push(count === 'unreadable' ? `removed ${file} (it could not be read as a policy file); the old file is ${file}.bak` : `removed every per-cell rule (${count}); the old file is ${file}.bak`);
        } else out.push('no per-cell rules to remove');
        if (args.all) {
          const cfgFile = path.join(dataDir, 'config.json');
          const text = io.readTextOrNull(cfgFile);
          if (text !== null) {
            const next = applyChange(text, 'reset-knobs');
            writeFileSafe(cfgFile, next);
            out.push(`removed every knob key from ${cfgFile} (other keys kept)`);
          }
        }
      }
    } else if (WRITES.has(args.action) && !(args.action === 'pack' && args.args.length === 0)) {
      const file = path.join(dataDir, 'config.json');
      const text = io.readTextOrNull(file);
      let change = args.action;
      const opts = {};
      // `pack hunter on|off` is a `set` of the one switch (validated, other keys kept, a v1 file rewritten as v2).
      if (args.action === 'pack') {
        change = 'set';
        Object.assign(opts, { key: 'rules.packs.hunter.enabled', value: args.args[1] === 'on' });
      }
      if (args.action === 'set') Object.assign(opts, { key: args.args[0], value: parseValue(args.args[1]) });
      if (args.action === 'unset') opts.key = args.args[0];
      let next;
      try {
        next = applyChange(text, change, opts);
      } catch (err) {
        // `off` and `disable` must work whatever config.json holds: keep the broken file, write the
        // smallest config that switches the plugin off (B1 review F4; release fixes F7).
        if (change !== 'off' && change !== 'disable') throw err;
        fs.writeFileSync(`${file}.broken.bak`, text, 'utf8');
        writeFileSafe(file, JSON.stringify(fallbackConfig(change), null, 2) + '\n');
        out.push(`config.json could not be changed (${err.message}); it is kept as ${file}.broken.bak`);
        out.push(`wrote ${file} with only ${change === 'off' ? '"profile": "off"' : '"disabled": true'}: the plugin is ${change === 'off' ? 'inert' : 'disabled'}; your other settings are in the .broken.bak file`);
        next = null;
      }
      const wasV1 = next !== null && typeof text === 'string' && text.trim() !== '' && core.isV1Config(core.parseJsonText(text).value);
      if (wasV1 && !fs.existsSync(`${file}.v1.bak`)) {
        fs.writeFileSync(`${file}.v1.bak`, text, 'utf8');
        out.push(`config.json was version 1: rewritten as version 2 (same values); the original is ${file}.v1.bak`);
      }
      if (next !== null) {
        writeFileSafe(file, next);
        out.push(`wrote ${file}`);
      }
      if (change === 'set' && next !== null) {
        let written;
        try {
          written = policy.getPath(JSON.parse(next), opts.key);
        } catch (e) {
          written = undefined;
        }
        out.push(...overlayShadowLines(dataDir, opts.key, written));
        try {
          const all = loadAll(dataDir, env);
          out.push(...thresholdLines(all.r, all.pol, env, opts.key, written));
        } catch (e) {
          // the warning only
        }
      }
      // A running process keeps the environment the mod set at its start.
      if (change === 'off' || change === 'disable') out.push(SWITCHES_STAY_NOTE);
      else if (change === 'standard' || change === 'strong' || change === 'enable') out.push('note: the session switches of a running Claude Code process were decided at its start; the new profile decides them in the next process');
    }
    const { r, pol } = loadAll(dataDir, env);
    if (args.action === 'cell') {
      const cards = cardsOfDir(dataDir);
      const eff = cardConfig(r.config, r.explicit, dataDir, cards);
      const { cell, notes } = cellFromFlags(args.flags, eff, env);
      const res = policy.resolveCell({ cell, cfg: r.config, defaults: r.defaults, explicit: r.explicit, shipped: pol.shipped, overlay: pol.overlay });
      out.push(...notes.map((n) => `note: ${n}`));
      out.push(policy.formatCell(res, { steps: STEP_DONE }));
      out.push(...modelLines({ flags: args.flags, cell, eff, cards, r, pol, env }));
      for (const e of [...r.errors, ...pol.errors]) out.push(`config problem: ${e}`);
    } else if (args.action === 'table') {
      out.push(policy.formatGrid({ cfg: r.config, defaults: r.defaults, explicit: r.explicit, shipped: pol.shipped, overlay: pol.overlay }));
      for (const e of [...r.errors, ...pol.errors]) out.push(`config problem: ${e}`);
    } else if (args.action === 'pack') {
      const st = packState(r, env);
      if (args.json) {
        console.log(JSON.stringify({ packs: [st] }));
        return 0;
      }
      if (args.args.length) {
        out.push(`hunter pack ${st.on ? 'on' : 'off'}: rules.packs.hunter.enabled is ${st.on} in ${path.join(dataDir, 'config.json')}`);
        out.push(PACK_DOES);
        out.push(`note: ${PACK_TIMING}`);
      } else out.push(...packLines(st));
      for (const e of [...r.errors, ...pol.errors]) out.push(`config problem: ${e}`);
    } else if (args.action !== 'set-cell') {
      out.push(describe(r, pol, dataDir, env));
      if (args.action === 'show') {
        // 0.5.0 WP7 W5: one line on the hints (the status-line notices), in plain words.
        out.push(core.leversOn(r.config) ? hints.hintsLine(r.config, { safe: core.safeMode(r.config) }) : 'hints: off (the plugin is off)');
        out.push(...switchesView(r, pol, dataDir, env));
      }
    }
    if (args.fallback) out.push(`note: this is the fallback of /usage-saver:profile for a session where the plugin's mod is not loaded: it only shows (arguments are never handed to a shell). To change a setting, run in a terminal: node ${path.join(io.PLUGIN_ROOT, 'scripts', 'profile.mjs')} <arguments>`);
  } catch (e) {
    console.error(`usage-saver: ${e.message}`);
    return 1;
  }
  console.log(out.join('\n'));
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}

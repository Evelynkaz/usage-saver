// usage-saver mod (hooks module).
// - `session.start`: the session switches. The policy for the session cell (main session's model,
//   interactive or headless, agent teams) decides the compaction window, the token countdown, the
//   prompt-suggestion and away-recap forks and the subagent cache TTL; the mod sets each one the policy
//   asks for with `$.env.set` (one literal line per variable, lib/lifecycle.mjs SWITCHES), never a name
//   the user already set, never a settings file; then it writes the heartbeat the SessionStart hook
//   checks (<data>/state/<session>/mod.json). A reload re-asserts the session's decisions.
// - a `turn.step` hook that watches each request (the model and effort it carries, an agent's request count)
//   for the records below and passes it on as the very object the engine sent: the plugin never changes effort,
// - an `agent.spawn` observer that records each agent's names and resolved model for the hooks
//   (model targeting of named teammates), and, after each agent's first request, one `policy/cell` event:
//   the agent's cell and the policy values for it (telemetry only).
// - telemetry v2: one `req` record per model request (usage, model, effort as sent, cell, cache miss,
//   the tool calls as classes and path hashes), one `spawn` record per spawn (prompt size and the chars it
//   shares with earlier spawn prompts of the session), `limits` at `session.measure`, `end` at
//   `session.end`; written to <data>/telemetry/<session>/<load>-<n>.jsonl by a bounded writer that never
//   holds a request (lib/telemetry.mjs). Never text, arguments, paths or environment values.
// - Read shaping (B3, PLAN K6): a `tool.call` hook answers a whole-file Read of a large document (Markdown,
//   JSON; never source) with its first lines and an outline of the whole file in ONE round trip: the call
//   goes on with a line limit and the outline rides along as context. A ranged Read, `allow_large`, and the
//   same whole-file Read again (once per agent and file) run exactly as asked. Every other tool call passes
//   by identity.
// - Tool-pool diet (B6, PLAN K5): `tool.describe` moves a few large engine tools behind ToolSearch for the
//   whole session when the main session's cell says `defer` (a main in STANDARD and STRONG, interactive or
//   headless (0.5.0 WP7 A3); `safe` keeps its tools); they stay reachable. `tool.offer` removes optional engine tools
//   from an agent only where STRONG's `keep-list` applies (agents with the full default pool; never what the
//   spawn text mentions or the session already used; never the main session). `prompt.attachment` gives an
//   agent the skill listing by names only (STANDARD, agent kinds). Each decision is made once per agent
//   before its first request, kept in memory and in state/<session>/<agent>/diet.json, and one
//   `prefix/diet` event per loop reports sizes before and after.
// Everything here fails open: on any error the session start, request, spawn or tool call goes through unchanged.
import {
  resolveConfig,
  leversOn,
  safeMode,
  targetMatch,
  agentRecord,
  agentRecordPath,
  hookAgentKey,
  pendingRecordPath,
  guessSpawnModel,
  frontmatterModel,
  frontmatterWindow,
  frontmatterHasWindowKey,
  frontmatterCacheTtl,
  normPath,
  joinPath,
  isAbsolutePath,
  isWindowsPath,
  dataDirFromEnv,
  saverEnv,
  RULES_MARKS,
  legacyEnvUse,
  configDirFromEnv,
  parseJsonText,
  clip,
  shortId,
  hashKey,
  matchesAnyGlob,
  isExcludedPath,
  stubModelsExtra,
  commandWrites,
  otherSaverOf,
  settingsLayerOf,
  registryKeys,
  flagValues,
  manifestNameOf,
  heartbeatIsOtherSaverOfThisProcess,
  managedSettingsPaths,
  LEGACY_DATA_PREFIX,
  DATA_PREFIX,
  teamsOn,
  reduceModelId,
  scrubPaths,
  baseName,
} from '../lib/core.mjs';
import { READ as READ_SHAPE, readPlan, readKind, headCall, wholeFileRead } from '../lib/shape.mjs';
import { deferable, removable, placementFor, mentionedTools, frontmatterListsTools, frontmatterBackground, decideAgent, offerRemoves, frontRemovable, keepByConfig, parseDecision, decisionRecord, skillNamesOnly, listingKeepsNames, dietFields, FULL_POOL_TYPES, SHARED_PREFIX_TOKENS, connectorOf, connectorNorm, connectorKeeps, connectorMentions, decideConnectors, connectorDrops, serverDropped, stripConnectorSections, sectionsIntact, listedDropped, frontmatterToolNames, MCP_INSTRUCTIONS_HEAD, MAX_CONNECTOR_SERVERS, MENTION_SCAN_CHARS } from '../lib/diet.mjs';
import { POLICY_FILES, validatePolicy, makeCell, modelInfo, resolveCell, cellTag, knobSources, normalizeModelId, aliasWordOf, hasOneM, ctxBand, reqBand, hunterTextEvidence, packsEnabledOf } from '../lib/policy.mjs';
import * as compact from '../lib/compact.mjs';
import * as ledger from '../lib/ledger.mjs';
import * as ka from '../lib/keepalive.mjs';
import * as cold from '../lib/coldcut.mjs';
import * as fg from '../lib/foreground.mjs';
import {
  UNKNOWN,
  allowedSwitchValue,
  desiredSwitches,
  decideSwitches,
  ttlPair,
  withTtlPair,
  configProblem,
  policyProblems,
  heartbeatPath,
  processHeartbeatPath,
  makeHeartbeat,
  parseHeartbeat,
  switchesInForce,
  safeValue,
  envValue,
  otherProcessValues,
  SET_ORDER,
  tagInherited,
  procStartOf,
  windowChoice,
  stepGuardWindow,
  teammateWindowCell,
  teammate5mAlarm,
  relatedIsChoice,
  KA_FORKS_FILE,
  coldMarkerPath,
  parseColdMarker,
  SLASH_WINDOW_SOURCE,
} from '../lib/lifecycle.mjs';
import {
  LIMITS as TEL,
  reqRecord,
  spawnRecord,
  limitsRecord,
  compactRecord,
  sharedPromptChars,
  boundLine,
  createSink,
  sinkPush,
  sinkPending,
  sinkWritten,
  sinkFailed,
  partFile,
  failureCode,
  SCHEMA_VERSION,
  SALT_RE,
  SALT_FILE,
  pathHash,
  usageOf,
  ctxOf,
  costAt,
} from '../lib/telemetry.mjs';
import * as compat from '../lib/compat.mjs';
import * as mc from '../lib/modelcard.mjs';
import * as hints from '../lib/hints.mjs';
import * as batch from '../lib/batch.mjs';

// 0.4.1 item 7: the version this mod was built as (equal to .claude-plugin/plugin.json: a test checks it). The heartbeat
// carries it, so the doctor can tell a session that still runs an older mod after an install.
export const MOD_VERSION = '0.5.0';
const CONFIG_TTL_MS = 5000;
const DATA_DIR_RETRY_MS = 30000;
const TYPE_RETRY_MS = 10000;
const MAX_LOG_LINES = 2000;
// Deadlines on the mod's own `$` work around a request or a spawn: a `$` call that never settles
// does not count against the engine's hook budget, so without these a hung read could hold a model
// request. Past a deadline the request or spawn goes on unchanged and an error is logged.
const PLAN_MS = 2000;
const AFTER_MS = 2000;
const LOG_MS = 1000;
// The first session.start is awaited before the first prompt: the switches get at most this long.
const SESSION_MS = 3000;
// The heartbeat scan after the session-start sets (it only labels a log line): its own bound, inside SESSION_MS.
const HEARTBEATS_MS = 1000;
const WINDOW_SWITCH = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
const MAIN_TTL_SWITCH = 'CLAUDE_CODE_PROMPT_CACHE_TTL';
const HELPER_TTL_SWITCH = 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL';
const TIMED_OUT = Symbol('timed-out');
let lastSessionId = null;

// Waits for `work` (a promise) at most `ms` on the engine's clock and resolves its value, or
// TIMED_OUT. A rejection of the work rejects. With no usable clock it waits for the work alone.
async function bounded($, work, ms) {
  let fire = null;
  const late = new Promise((resolve) => (fire = resolve));
  let timer = null;
  try {
    timer = $.clock.after(ms, () => fire(TIMED_OUT));
  } catch (err) {
    timer = null;
  }
  try {
    return await (timer ? Promise.race([work, late]) : work);
  } finally {
    try {
      if (timer && typeof timer.cancel === 'function') timer.cancel();
    } catch (err) {
      // a timer that cannot be cancelled fires into a settled race
    }
  }
}

export function createState() {
  return {
    agents: new Map(),
    agentMissAt: new Map(),
    otherSaver: null, // 0.5.0 R1.5: { id, via } of the other saver found (data only, never `$`)
    ic: null, // 0.5.0 WP7 W2: { known, minTokens } of Claude Code's idle compaction (data only, never `$`; see readIdleCompaction)
    otherSaverChecks: 0,
    seen: new Map(),
    cfg: null,
    // 0.5.0 WP5 (round 4a): the parsed config as resolved (never changed), and the learned model cards (plain data,
    // by key) that `st.cfg = withCards(st.cfgBase, ...)` overlays on it; `cardAcc` is the price learner's accumulator
    // (round 4b fills it); `cardMeta` what the card store keeps (keys tried, keys to write, the write throttle).
    cfgBase: null,
    cards: new Map(),
    cardAcc: { lastUsd: null, lastUnknown: false, rows: [], unclean: null, inFlight: 0, carryUnclean: false, deferred: 0, kept: {}, stepOff: false },
    cardMeta: createCardMeta(),
    cfgAt: -Infinity,
    defaults: null,
    explicit: {},
    env: {},
    policies: null,
    policiesAt: -Infinity,
    cellsNoted: new Set(),
    // The effort and model of each loop's latest request ('main' or an agent id): a spawn's record takes
    // its parent's effort (PLAN K7), read by the rules text at the agent's SubagentStart.
    lastStep: new Map(),
    // session.start: the variables the engine gives this plugin's command hooks (CLAUDE_PLUGIN_DATA,
    // CLAUDE_PID), asked once per load; the config texts as read (to tell a broken config from none);
    // the main session's kind; the plan of the last session.start.
    hookEnv: undefined,
    cfgText: null,
    envCfgRaw: null,
    envCfgText: null,
    mainKind: null,
    // 0.5.0 `ttl.main`: this headless session's record for the file of runs (plain data; null: none kept)
    hl: null,
    sessionPlan: null,
    dataDir: undefined,
    dataDirAt: -Infinity,
    platform: null,
    lines: [],
    logFile: null,
    part: 0,
    writing: false,
    dirty: false,
    loadId: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    // Telemetry v2: the writer's sink, each loop's state after its last request (for gaps, misses,
    // TTL), the spawn-prompt window hashes per session (in memory only, never written).
    tel: null,
    // Read shaping: per loop ('<session>|<agent or main>'), the files whose head + outline it got (the
    // same whole-file Read again then runs whole); whether a blocked policy was logged in this load.
    readsOutlined: new Map(),
    readBlockedLogged: false,
    // B3 review F10 / F16 (per loop key): files written or edited; files whose last Read was limited (lines);
    // Writes refused once.
    writtenByLoop: new Map(),
    limitedLast: new Map(),
    writeDenied: new Map(),
    // B3 review F15: whether any rule or the config turns code outlines on (checked per config/policy load).
    codeAnywhere: null,
    // B5 review F8: the telemetry salt of the data folder (never logged).
    salt: null,
    saltTried: false,
    // B8 reliability kit: the engine version (asked once per load), the compat verdicts of that version and
    // this session's breakers as read from the data folder (refreshed like the config), this load's own
    // failure counts and trips per (session, component), the verify-on-first-use checks done in this load.
    engineVersion: undefined,
    compat: { at: -Infinity, sid: null, verdicts: {}, breakers: {} },
    failures: new Map(),
    trips: new Map(),
    canaryDone: new Set(),
    errSeq: 0,
    // B6 tool-pool diet: what tool.describe showed per tool; the session placement (decided once per load);
    // per loop ('main' or an agent id): the decision (settled once), the tools offered and removed, the
    // skill listing sizes; the spawn facts of each agent this load saw; the tools any loop has called.
    diet: createDietState(),
    // B7 compaction: each loop's last request size, the stub checks pending, the re-stub of a resume.
    compact: createCompactState(),
    // B9: the agent ledger, the lines waiting for the lead, the refusals' follow-ups and once-markers.
    life: createLifeState(),
    // B9b keep-alive: idle periods per loop, their timers, the main turn, the person, rate figures, totals,
    // this plugin's own forks. B9c: the cold cut armed now (one at a time) and a restore that failed.
    ka: createKaState(),
    cold: createColdState(),
    // 0.5.0 WP7 W5: the hints (status line only; plain data, never `$`; see the hint section below).
    hints: createHintState(),
    // 0.5.0 WP7 W7: the `cold-return` line's own timer (beside the keep-alive timers, never one of them): plain data, never `$`.
    coldLine: { timer: null, key: null, compacting: 0, compactedKey: null, gen: 0 },
    // 0.5.0 WP7 W6: the session whose start prefix listing was read (once per session id; plain data).
    listing: { sid: null },
    // Pre-release M1: a resumed subagent's add-on lines handed over by its SubagentStart hook (per agent id), and
    // the turn.start of each agent run seen before its SubagentStart (either order: whichever comes second appends).
    addOn: { pending: new Map(), turns: new Map() },
    // 0.4.0 items 3 / 4: the responses streaming now and recently (per tool_use_id: its response's Agent count and
    // whether it is whole), and the calls this load rewrote to the foreground (for the spawn check).
    fg: createFgState(),
    // 0.4.6 item 1: the loop outside any turn that runs a command again when the turn's signal killed it.
    outside: createOutsideState(),
  };
}

export function createCardMeta() {
  return { tried: new Set(), dirty: new Set(), notStored: new Set(), agentWindow: new Map(), events: new Set(), suppressed: new Map(), mirror: { writing: false, dirty: false, forced: false, at: -Infinity } };
}

export function createOutsideState() {
  return { armed: false, jobs: [], wake: null, runs: 0 };
}

export function createFgState() {
  return { byId: new Map(), steps: [], rewritten: new Map(), bgTypes: new Map() };
}

export function createDietState() {
  // 0.4.1 item 1: `connectors` the claude.ai servers seen in any loop's offers or describes (normalised names);
  // `defs` agent definitions read for the connector decision (per type, this load).
  return { tools: new Map(), placement: null, placementPromise: null, decided: new Map(), pending: new Map(), loops: new Map(), spawnFacts: new Map(), used: new Set(), noted: new Set(), lastListingChars: 0, connectors: new Set(), mcpServers: new Set(), defs: new Map() };
}

function telState(st) {
  if (!st.tel) st.tel = { sink: createSink(st.loadId), agents: new Map(), seen: new Map(), off: false, errorLogged: false };
  return st.tel;
}

async function readEnv($, abort = false) {
  const get = async (p) => {
    try {
      return await p;
    } catch (e) {
      if (abort && isBareAbort(e)) throw e;
      return undefined;
    }
  };
  return {
    USAGE_SAVER_DISABLE: await get($.env.get('USAGE_SAVER_DISABLE')),
    MYTHOS_SAVER_DISABLE: await get($.env.get('MYTHOS_SAVER_DISABLE')), // legacy-0.4.6: R1.2, read when USAGE_SAVER_DISABLE is unset
    USAGE_SAVER_PROFILE: await get($.env.get('USAGE_SAVER_PROFILE')),
    MYTHOS_SAVER_PROFILE: await get($.env.get('MYTHOS_SAVER_PROFILE')), // legacy-0.4.6: R1.2, read when USAGE_SAVER_PROFILE is unset
    USAGE_SAVER_SAFE: await get($.env.get('USAGE_SAVER_SAFE')),
    MYTHOS_SAVER_SAFE: await get($.env.get('MYTHOS_SAVER_SAFE')), // legacy-0.4.6: R1.2, read when USAGE_SAVER_SAFE is unset
    ENABLE_TOOL_SEARCH: await get($.env.get('ENABLE_TOOL_SEARCH')),
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: await get($.env.get('CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS')),
    USAGE_SAVER_CONFIG: await get($.env.get('USAGE_SAVER_CONFIG')),
    MYTHOS_SAVER_CONFIG: await get($.env.get('MYTHOS_SAVER_CONFIG')), // legacy-0.4.6: R1.2, read when USAGE_SAVER_CONFIG is unset
    USAGE_SAVER_DATA_DIR: await get($.env.get('USAGE_SAVER_DATA_DIR')),
    MYTHOS_SAVER_DATA_DIR: await get($.env.get('MYTHOS_SAVER_DATA_DIR')), // legacy-0.4.6: R1.2, read when USAGE_SAVER_DATA_DIR is unset
    CLAUDE_PLUGIN_DATA: await get($.env.get('CLAUDE_PLUGIN_DATA')),
    CLAUDE_CONFIG_DIR: await get($.env.get('CLAUDE_CONFIG_DIR')),
    CLAUDE_PROJECT_DIR: await get($.env.get('CLAUDE_PROJECT_DIR')),
    CLAUDE_CODE_SUBAGENT_MODEL: await get($.env.get('CLAUDE_CODE_SUBAGENT_MODEL')),
    CLAUDE_CODE_SUBAGENT_MODEL_FORCE: await get($.env.get('CLAUDE_CODE_SUBAGENT_MODEL_FORCE')),
    CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: await get($.env.get('CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS')),
    USERPROFILE: await get($.env.get('USERPROFILE')),
    HOME: await get($.env.get('HOME')),
  };
}

async function readOrNull($, file, abort = false) {
  try {
    return await $.fs.read(file);
  } catch (e) {
    // (0.4.6 fix 3, CB N3: a read view's read cut by the turn's interrupt rejects)
    if (abort && isBareAbort(e)) throw e;
    return null;
  }
}

function platformOf($, st) {
  if (!st.platform) st.platform = isWindowsPath($.plugin.root) ? 'win32' : 'posix';
  return st.platform;
}

// The variables this plugin's command hooks get (`$.process.hookEnv()`: CLAUDE_PLUGIN_DATA, CLAUDE_PID,
// ...), asked once per load of the mod; null when the engine does not answer.
async function hookEnvOf($, st) {
  if (st.hookEnv !== undefined) return st.hookEnv;
  st.hookEnv = null;
  try {
    const he = await $.process.hookEnv();
    st.hookEnv = he && typeof he === 'object' && !Array.isArray(he) ? he : null;
  } catch (e) {
    st.hookEnv = null;
  }
  return st.hookEnv;
}

// The plugin data dir: env first (USAGE_SAVER_DATA_DIR, CLAUDE_PLUGIN_DATA), then the folder the engine
// names for this plugin's command hooks (`$.process.hookEnv()`: it is the hooks' own CLAUDE_PLUGIN_DATA,
// so it exists before the SessionStart hook ran), else the folder under <configDir>/plugins/data/ whose
// plugin-root.json (written by the SessionStart hook) names this plugin's root.
export async function findDataDir($, st, env, now) {
  if (st.dataDir) return st.dataDir;
  if (now - st.dataDirAt < DATA_DIR_RETRY_MS) return null;
  st.dataDirAt = now;
  const fromEnv = dataDirFromEnv(env);
  if (fromEnv) {
    st.dataDir = fromEnv;
    return fromEnv;
  }
  const he = await hookEnvOf($, st);
  const pd = he && typeof he.CLAUDE_PLUGIN_DATA === 'string' ? he.CLAUDE_PLUGIN_DATA.trim() : '';
  if (pd !== '') {
    st.dataDir = pd;
    return pd;
  }
  const platform = platformOf($, st);
  const cfgDir = configDirFromEnv(env, platform);
  if (!cfgDir) return null;
  const base = joinPath(cfgDir, 'plugins', 'data');
  let entries = [];
  try {
    entries = await $.fs.list(base);
  } catch (e) {
    return null;
  }
  const myRoot = normPath($.plugin.root, platform);
  const mySession = await sessionId($);
  const dirNames = entries.filter((ent) => ent && ent.kind === 'dir' && typeof ent.name === 'string').map((ent) => ent.name);
  const scan = async (names) => {
    const found = [];
    for (const name of names) {
      const dir = joinPath(base, name);
      const parsed = parseJsonText(await readOrNull($, joinPath(dir, 'plugin-root.json')));
      const v = parsed.value;
      const roots = v && typeof v === 'object' ? [v.root, ...(Array.isArray(v.roots) ? v.roots : [])].filter((x) => typeof x === 'string') : [];
      if (roots.some((r) => normPath(r, platform) === myRoot)) found.push({ dir, session: v.session || null, updated: Number(v.updated) || 0 });
    }
    return found;
  };
  // 0.5.0 R1.2 (confirm round R3): only this plugin's folders. A folder of 0.4.6 is never chosen: nothing is written into one.
  const matches = await scan(dirNames.filter((n) => n.startsWith(DATA_PREFIX)));
  if (matches.length === 0) return null;
  // Two plugin ids can load from one root (a local marketplace and --plugin-dir): prefer the folder
  // the SessionStart hook of this very session wrote, then the newest.
  matches.sort((a, b) => (b.session === mySession) - (a.session === mySession) || b.updated - a.updated);
  st.dataDir = matches[0].dir;
  return st.dataDir;
}

// 0.5.0 R1.5 (D9): whether the old plugin is loaded in this session: { id, via } or null. Read only; every read that
// fails is "no other saver" (never an error). The settings scopes as files (managed, the process's --settings from
// /proc, project, user), the plugin registry, the --plugin-dir manifests and the old plugin's heartbeat for THIS process (same pid and start time).
async function detectOtherSaver($, st, env) {
  try {
    const platform = platformOf($, st);
    const he = await hookEnvOf($, st);
    const pid = he && typeof he.CLAUDE_PID === 'string' && /^\d{1,10}$/.test(he.CLAUDE_PID) && platform !== 'win32' ? he.CLAUDE_PID : null;
    const cfgDir = configDirFromEnv(env, platform);
    const cwd = (await projectDir($, env)) || (he && typeof he.CLAUDE_PROJECT_DIR === 'string' ? he.CLAUDE_PROJECT_DIR.trim() : '');
    const read = (file) => readOrNull($, file);
    const cmdline = pid ? await read(`/proc/${pid}/cmdline`) : null;
    const layers = [];
    const add = (label, text) => {
      const l = settingsLayerOf(label, text);
      if (l) layers.push(l);
    };
    for (const f of managedSettingsPaths(platform === 'win32' ? 'win32' : null)) add('managed settings', await read(f));
    for (const flag of flagValues(cmdline, '--settings').slice(-1)) {
      if (flag.trim().startsWith('{')) add('cli --settings', flag);
      else if (flag.trim() !== '') add('cli --settings file', await read(isAbsolutePath(flag) ? flag : joinPath(cwd, flag)));
    }
    if (cwd) {
      add('project settings.local.json', await read(joinPath(cwd, '.claude', 'settings.local.json')));
      add('project settings.json', await read(joinPath(cwd, '.claude', 'settings.json')));
    }
    let installed = null;
    if (cfgDir) {
      add('user settings.json', await read(joinPath(cfgDir, 'settings.json')));
      installed = registryKeys(await read(joinPath(cfgDir, 'plugins', 'installed_plugins.json')));
    }
    const pluginDirNames = [];
    for (const dir of flagValues(cmdline, '--plugin-dir')) {
      const name = manifestNameOf(await read(joinPath(isAbsolutePath(dir) ? dir : joinPath(cwd, dir), '.claude-plugin', 'plugin.json')));
      if (name) pluginDirNames.push(name);
    }
    let heartbeat = false;
    if (pid && cfgDir) {
      const procStart = await procStartFor($, pid);
      const base = joinPath(cfgDir, 'plugins', 'data');
      const names = ((await listNames($, base)) || []).filter((n) => n.startsWith(LEGACY_DATA_PREFIX));
      const sid = await sessionId($);
      for (const n of names) {
        const files = [joinPath(base, n, 'state', `mod-pid-${shortId(pid)}.json`)];
        if (typeof sid === 'string' && sid !== '') files.push(joinPath(base, n, 'state', shortId(sid), 'mod.json'));
        for (const f of files) if (!heartbeat && heartbeatIsOtherSaverOfThisProcess(await read(f), { pid, procStart })) heartbeat = true;
      }
    }
    return otherSaverOf({ layers, installed, pluginDirNames, heartbeat });
  } catch (e) {
    return null;
  }
}

// 0.4.6 fix 3 (CB N3): `abort` (the read views, lifeRefresh): a read of the environment, defaults.json, config.json or
// the USAGE_SAVER_CONFIG file cut by the turn's interrupt rejects (the outside loop serves the view again) instead of
// answering "disabled"; every other caller gets the fail-open answer as before.
export async function getConfig($, st, now, { abort = false } = {}) {
  if (st.cfg && now - st.cfgAt < CONFIG_TTL_MS) return st.cfg;
  const env = await readEnv($, abort);
  const defaultsText = await readOrNull($, joinPath($.plugin.root, 'config', 'defaults.json'), abort);
  const d = parseJsonText(defaultsText);
  if (!d.value) return null;
  const dataDir = await findDataDir($, st, env, now);
  const fileText = dataDir ? await readOrNull($, joinPath(dataDir, 'config.json'), abort) : null;
  let envConfigText = null;
  const rawEc = saverEnv(env, 'CONFIG');
  const ec = typeof rawEc === 'string' ? rawEc.trim() : '';
  if (ec !== '') envConfigText = ec.startsWith('{') ? ec : await readOrNull($, ec, abort);
  // 0.5.0 R1.5: asked at the first two loads of the config (the old mod may write its heartbeat after ours), then kept.
  if (!st.otherSaver && st.otherSaverChecks < 2) {
    st.otherSaverChecks++;
    const found = await detectOtherSaver($, st, env);
    if (found) {
      st.otherSaver = found;
      const sid = await sessionId($);
      await writeLog($, st, event(sid, null, null, 'lifecycle', 'two-savers', { id: found.id, via: found.via }));
    }
  }
  const r = resolveConfig({ defaults: d.value, fileText, envConfigText, env, otherSaver: st.otherSaver });
  st.cfgText = fileText;
  st.envCfgRaw = ec;
  st.envCfgText = envConfigText;
  st.cfgBase = r.config;
  st.defaults = r.defaults;
  st.explicit = r.explicit;
  st.cfg = overlayCards(st, r.config, now);
  st.env = env;
  st.cfgAt = now;
  if (dataDir && !st.salt && !r.config.disabled) await loadSalt($, st);
  return st.cfg;
}

// ---------------------------------------------------------------- learned model cards (0.5.0 WP5, round 4a)
//
// What the mod keeps of each model it sees: the window, the compaction point, whether Claude Code has a name for it,
// the TTL split of its requests (WP5-PLAN sections 2.2-2.5). One small JSON per model in <data>/models/, written only
// by the mod (read-merge-write, debounced like the ledger mirror). Nothing here learns a price yet (round 4b); a card
// that arrives from disk decides through `withCards`. Everything fails open: a card that is missing, unreadable, huge,
// hostile or half written changes nothing, throws nothing and holds nothing beyond the bounds below. `$` is a
// parameter of each function and is never stored; the state holds plain data only.
const CARD_MS = 500;
// The session-start budget left after the card read, for the switches (they come first).
const CARD_ROOM_MS = 2000;
const cardWrites = new WeakMap();

const cardOn = (st) => !!(st && st.cardMeta && st.dataDir && st.cfg && !st.cfg.disabled);
const cardCtx = (st, now) => ({ now: typeof now === 'number' ? now : clock(), ccVersion: st.engineVersion || null });

// The card facts of a model (plain data; every field null for a model with no card), for the decisions that read an
// observation (the keep-alive's bound and ceiling). Class and price decisions read `st.cfg`, never this.
function factsFor(st, model) {
  try {
    const key = mc.cardKey(model);
    return mc.cardFacts(key ? st.cards.get(key) || null : null, cardCtx(st));
  } catch (err) {
    return mc.cardFacts(null);
  }
}

// The configuration the decisions read: the parsed one with the cards laid over its model and price tables.
function overlayCards(st, base, now) {
  try {
    return mc.withCards(base, st.explicit, st.cards, cardCtx(st, now));
  } catch (err) {
    return base;
  }
}

// The class each stored card's key has in the effective tables now (words only).
function classesOf(st) {
  const out = new Map();
  try {
    const models = st.cfg && st.cfg.models;
    for (const k of st.cards.keys()) out.set(k, modelInfo(k, models).class);
  } catch (err) {
    // no comparison then
  }
  return out;
}

// Called where an effective class or price moved (a card loaded, a fit changed): the knobs read the new tables. A key
// whose effective class changed with it (a validation, a card from the disk, an engine version) is one `class` event.
function refreshCfg(st) {
  try {
    if (st.cfgBase && st.cfg) {
      const before = classesOf(st);
      st.cfg = overlayCards(st, st.cfgBase, clock());
      const moved = [];
      for (const [key, to] of classesOf(st)) {
        const from = before.get(key);
        if (typeof from === 'string' && from !== to) moved.push({ kind: 'class', key, from, to, source: modelInfo(key, st.cfg.models).classSource });
      }
      if (moved.length) cardEmit(null, st, moved, true);
    }
  } catch (err) {
    // the decisions keep the tables they had
  }
}

// What a decision can read of a card: its standing, its fitted prices, its step. Two equal signatures need no refresh.
function cardSig(st, key) {
  const c = st.cards.get(key);
  if (!c) return '';
  const lc = c.card;
  return `${mc.effective(c, cardCtx(st))}|${lc ? [lc.in, lc.w5, lc.w1, lc.cr, lc.out, lc.status, lc.source].join() : ''}|${c.step ? c.step.factor : ''}`;
}

// One observation of the card of `key` (the library function `run` does it on `st.cards`): marks the card to be
// written and refreshes the configuration when what a decision reads changed. A new key beyond MAX_CARDS stays unseen.
function cardApply(st, key, run) {
  try {
    if (!cardOn(st) || !key) return null;
    if (!st.cards.has(key) && st.cards.size >= mc.MAX_CARDS) return null;
    const before = cardSig(st, key);
    const res = run();
    if (res && res.dirty) st.cardMeta.dirty.add(key);
    if (cardSig(st, key) !== before) refreshCfg(st);
    return res;
  } catch (err) {
    return null;
  }
}

// The card file of `key` read into memory (once per key per load), bounded by the caller. A card the disk holds is
// merged with what this load observed meanwhile. A file that is missing, unreadable, oversized, not a card or another
// model's changes nothing.
async function cardLoad($, st, key) {
  try {
    if (!cardOn(st) || !key || st.cardMeta.tried.has(key)) return false;
    st.cardMeta.tried.add(key);
    let text = null;
    try {
      text = await $.fs.read(joinPath(st.dataDir, mc.CARDS_DIR, mc.cardFileName(key)), { offset: 0, length: mc.MAX_CARD_BYTES * 4 + 1 });
    } catch (err) {
      text = null;
    }
    const disk = typeof text === 'string' ? mc.parseCard(text) : null;
    if (!disk || disk.key !== key) return false;
    if (!st.cards.has(key) && st.cards.size >= mc.MAX_CARDS) return false;
    const mem = st.cards.get(key) || null;
    const before = cardSig(st, key);
    const card = mem ? mc.mergeCards(disk, mem) : disk;
    if (!card) return false;
    st.cards.set(key, card);
    if (mem) st.cardMeta.dirty.add(key);
    if (cardSig(st, key) !== before) refreshCfg(st);
    return true;
  } catch (err) {
    return false;
  }
}

// A model's card on first sight in a request: read in the background (the request never waits for it).
function cardEnsure($, st, raw) {
  try {
    const key = mc.cardKey(raw);
    if (!key || !cardOn(st) || st.cardMeta.tried.has(key)) return;
    void (async () => {
      try {
        await bounded($, cardLoad($, st, key), LOG_MS);
      } catch (err) {
        // the card stays unloaded
      }
    })();
  } catch (err) {
    // the model is seed / unknown until a card lands
  }
}

// The Claude Code version of this process as a card knows versions: a version key, or null.
const cardVersion = (v) => {
  const k = typeof v === 'string' ? compat.versionKey(v) : 'unknown';
  return k === 'unknown' ? null : k;
};

// 0.5.0 the step guard: does it ask for the model's window this session? The knob is on, agent teams are not on (the process window
// is shared with teammates whose models may have no step), the model has a step (the learned card's, else the seed table's:
// lib/hints.mjs stepOf). Never throws.
function stepGuardAsked(cfg, model, knobs, teams) {
  try {
    const on = !!knobs && !!knobs['window.stepGuard'] && knobs['window.stepGuard'].value === 'on';
    return on && teams !== true && typeof model === 'string' && !!hints.stepOf(cfg, model);
  } catch (err) {
    return false;
  }
}

// 0.5.0 the step guard's window: `choice` (windowChoice) moved to where the compaction fires 8000 tokens below the model's price
// step when `stepGuardAsked`; the model's window is the one Claude Code reported in THIS session (`sessionWindow`, the one read
// at the start), else the card's from an earlier session; no window known at all: `choice` unchanged. Which window may change
// (never the user's) is decided in lib/lifecycle.mjs stepGuardWindow. Never throws.
function stepGuardOf(st, cfg, model, knobs, choice, teams, sessionWindow) {
  try {
    if (!stepGuardAsked(cfg, model, knobs, teams)) return { ...choice, guarded: false };
    const step = hints.stepOf(cfg, model);
    const key = mc.cardKey(model);
    const card = key && st.cards ? st.cards.get(key) : null;
    const cardWindow = card && card.window && Number.isFinite(card.window.tokens) ? card.window.tokens : null;
    const observed = Number.isFinite(sessionWindow) && sessionWindow > 0 ? sessionWindow : cardWindow;
    const offset = factsFor(st, model).offset;
    return stepGuardWindow({ choice, on: true, lo: step ? step.lo : null, observed, offset, windowSource: knobs['window.tokens'] ? knobs['window.tokens'].source : undefined, guardSource: knobs['window.stepGuard'].source });
  } catch (err) {
    return { ...choice, guarded: false };
  }
}

// The start observation (plan.observed) into the card of the session's model.
// `model` is the session model (under `profile off` the plan has none: the caller reads it).
function cardObserveStart($, st, plan, observed, engine, model = plan.model) {
  try {
    const key = mc.cardKey(model);
    if (!key || !observed) return;
    const v = engine && typeof engine === 'object' ? cardVersion(engine.version) : null;
    // a version known only now (the read at the session's start did not give it): the decisions read it from this moment
    if (v && !st.engineVersion) {
      st.engineVersion = v;
      refreshCfg(st);
    }
    // the reading is older than anything a request or a measure has set since: it is the baseline only while none is
    const acc = st.cardAcc;
    if (typeof observed.usd === 'number' && acc.lastUsd === null && acc.rows.length === 0) {
      acc.lastUsd = observed.usd;
      acc.lastUnknown = observed.unknown === true;
    }
    cardApply(st, key, () => mc.observeStart(st.cards, { model, window: observed.window, raw: observed.raw, threshold: observed.threshold, source: observed.source, autoOn: observed.autoOn, label: observed.label ? 'present' : null }, cardCtx(st)));
    cardMirror($, st, false);
  } catch (err) {
    // the card only
  }
}

// turn.step after the result (sync): the request's side facts into the card of the model it asked for.
function cardStep($, st, e, result) {
  try {
    if (!cardOn(st) || !e) return;
    try {
      cardRow(st, e, result);
    } catch (err) {
      cardUnclean(st, 'failed');
    }
    const key = mc.cardKey(e.model);
    if (!key) return;
    const raw = result && result.usage && typeof result.usage === 'object' ? result.usage : null;
    const u = raw ? usageOf(raw) : null;
    const effort = typeof e.effort === 'string' || typeof e.effort === 'number' ? String(e.effort) : undefined;
    cardApply(st, key, () => mc.observeRow(st.cards, { model: e.model, answered: raw ? raw.model : undefined, cw5: u ? u.cw5 : 0, cw1: u ? u.cw1 : 0, cw: u ? u.cw : 0, effort, stopReason: result && typeof result.stopReason === 'string' ? result.stopReason : null, prompt: u ? ctxOf(u) : null }, cardCtx(st)));
    cardMirror($, st, false);
  } catch (err) {
    // the card only
  }
}

// ---------------------------------------------------------------- the price learner (0.5.0 WP5, round 4b)
//
// Claude Code's own cost figure over the requests the mod itself saw (WP5-PLAN section 3.1). The mod keeps an
// accumulator (`st.cardAcc`): the figure at the last close, the rows observed since, and what makes the interval
// unclean (a request that failed or came without usage, a server-side tool, a keep-alive fork or fire, a compaction,
// a request in flight): such an interval holds cost the rows do not explain and is dropped, never used. A clean one
// goes to the library (`markPriced`, `addInterval`); an effective class or price that moved refreshes the decisions'
// configuration, so the next request's cell carries it. Everything here fails open and costs the request nothing.
let perStep = mc.PER_STEP_COST;
// Test seam: false forces the per-measure close (the per-request close is the default).
export function cardPerStepForTest(on) {
  perStep = on !== false;
}

// One unclean cause per interval (the first one stays).
function cardUnclean(st, why) {
  try {
    if (st && st.cardAcc && !st.cardAcc.unclean) st.cardAcc.unclean = why;
  } catch (err) {
    // the interval is then judged by the figure alone
  }
}

// Does Claude Code positively know the model of this card (the one thing a fitted price is trusted for)? A window or a
// label it gave in a main session's start observation, and no price, window or label it was seen to lack. A window an
// AGENT reported is no sign (Claude Code reports a window for any id). A key with a price in the SHIPPED table that Claude
// Code was seen to price (`ccKnows.price === true`) counts too: a known model used only by agents.
function ccPositive(st, card) {
  try {
    const k = card && card.ccKnows;
    if (!k || typeof k !== 'object') return false;
    if (k.price === false || k.window === false || k.label === false) return false;
    if (k.window === true || k.label === true) return true;
    // An exact own key of the SHIPPED defaults table (st.defaults is the parsed config/defaults.json, no user value in it): a
    // containment match (`corp-claude-sonnet-5-5`) or a price the user added does not make a model known.
    const t = st.defaults && st.defaults.stats ? st.defaults.stats.pricesPerMTok : null;
    return k.price === true && typeof card.key === 'string' && !!t && Object.prototype.hasOwnProperty.call(t, card.key);
  } catch (err) {
    return false;
  }
}

// A request is in flight from its start until its result or its error; one count per request, ended once.
function cardStepStart(st) {
  try {
    st.cardAcc.inFlight++;
    return true;
  } catch (err) {
    return false;
  }
}
function cardStepEnd(st, counted, whole) {
  try {
    if (counted) st.cardAcc.inFlight = Math.max(0, st.cardAcc.inFlight - 1);
    if (!whole) cardUnclean(st, 'failed');
  } catch (err) {
    // the accumulator only
  }
}

// turn.step after the result (sync): the request's row for the interval, or the cause that makes it unclean.
function cardRow(st, e, result) {
  const acc = st.cardAcc;
  const key = mc.cardKey(e && e.model);
  const raw = result && result.usage && typeof result.usage === 'object' ? result.usage : null;
  const u = raw ? usageOf(raw) : null;
  if (!key || !u) return cardUnclean(st, 'failed');
  const s = result.serverToolUses;
  if (Array.isArray(s) ? s.length > 0 : s && typeof s === 'object' ? Object.values(s).some((v) => v) : !!s) return cardUnclean(st, 'server-tools');
  if (acc.rows.length >= mc.MAX_ROWS) return cardUnclean(st, 'too-many');
  // a response cut short (a stop reason without whole usage) counts an ESTIMATED output: its cost is in no row
  if (!USAGE_STOPS.has(result.stopReason)) return cardUnclean(st, 'failed');
  // a write the response does not split between the TTLs is priced at the lifetime of the session, as Claude Code
  // prices it: the one this loop last showed; none shown yet, and the interval is not used
  let cw5 = u.cw5;
  let cw1 = u.cw1;
  const unsplit = Math.max(0, u.cw - u.cw5 - u.cw1);
  if (unsplit > 0) {
    const rec = st.life.ledger.agents.get(loopId(e));
    const ttl = rec && typeof rec === 'object' ? rec.ttl : null;
    if (ttl === '1h') cw1 += unsplit;
    else if (ttl === '5m') cw5 += unsplit;
    else return cardUnclean(st, 'unsplit');
  }
  acc.rows.push({ key, in: u.in, cw5, cw1, cr: u.cr, out: u.out, prompt: ctxOf(u) });
}

// The library's events of the model-card category, numbers and words only, at most one of each kind per key per load.
// `queued`: no `$` is at hand (the configuration refresh): the events are queued with the lifecycle ones instead.
function cardEmit($, st, events, queued = false) {
  try {
    if (!Array.isArray(events)) return;
    for (const ev of events.slice(0, 16)) {
      if (!ev || typeof ev.kind !== 'string' || typeof ev.key !== 'string') continue;
      const tag = `${ev.kind}|${ev.key}`;
      const sup = st.cardMeta.suppressed;
      if (st.cardMeta.events.has(tag) || st.cardMeta.events.size >= 1024) {
        // the repeat is not logged; the next event of its kind says how many were left out
        if (sup.size < 64 || sup.has(ev.kind)) sup.set(ev.kind, Math.min((sup.get(ev.kind) || 0) + 1, 999999));
        continue;
      }
      st.cardMeta.events.add(tag);
      const fields = {};
      for (const [k, v] of Object.entries(ev)) {
        if (k === 'kind') continue;
        if (typeof v === 'number' && Number.isFinite(v)) fields[k] = v;
        else if (typeof v === 'string') fields[k] = clip(v, 64);
        else if (v === null && k === 'class') fields[k] = null;
      }
      if (sup.get(ev.kind) > 0) {
        fields.count = sup.get(ev.kind);
        sup.delete(ev.kind);
      }
      // no `$` (a configuration refreshed where none is at hand): queued with the other events, written at the next flush
      if (queued) {
        if (st.life.events.length < 256) st.life.events.push(event(null, null, null, 'model-card', ev.kind, fields));
        continue;
      }
      void (async () => {
        try {
          await bounded($, writeLog($, st, event(lastSessionId, null, null, 'model-card', ev.kind, fields)), LOG_MS);
        } catch (err) {
          // the events are a report only
        }
      })();
    }
  } catch (err) {
    // the events are a report only
  }
}

// The configuration side of a library call over several keys: the cards to write, the decisions refreshed.
function cardRun(st, keys, run) {
  try {
    if (!cardOn(st)) return null;
    // the cards that may exist: the ones there, and new ones while there is room for them (never beyond MAX_CARDS)
    let room = mc.MAX_CARDS - st.cards.size;
    const ks = [...new Set(keys)].filter((k) => st.cards.has(k) || room-- > 0);
    if (!ks.length) return null;
    const before = ks.map((k) => cardSig(st, k)).join('~');
    const res = run(ks);
    if (res && res.dirty) for (const k of ks) st.cardMeta.dirty.add(k);
    if (ks.map((k) => cardSig(st, k)).join('~') !== before) refreshCfg(st);
    return res;
  } catch (err) {
    return null;
  }
}

// An interval closes: Claude Code's figure now (`usd`, null when it gave none) against the figure at the last close,
// the rows since. Sync; the cards are written by the mirror, the events in the background.
function cardClose($, st, usd, unknown) {
  try {
    const acc = st.cardAcc;
    const rows = acc.rows;
    const base = acc.lastUsd;
    const wasUnknown = acc.lastUnknown;
    const busy = acc.inFlight > 0;
    // a measure that arrives while a request is in flight and holds no row yet moves nothing and marks nothing: the
    // interval closes at the next figure with all its rows (rows that exist with a request in flight keep the old rule)
    if (busy && !rows.length && typeof usd === 'number' && Number.isFinite(usd) && usd >= 0) {
      acc.deferred = (acc.deferred || 0) + 1;
      return;
    }
    const why = acc.unclean || (acc.carryUnclean ? 'carry' : null) || (busy ? 'in-flight' : null);
    acc.rows = [];
    acc.unclean = null;
    acc.carryUnclean = busy; // Claude Code counts a request's input when its response begins: the next interval holds the rest
    acc.lastUnknown = !!unknown;
    if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) {
      acc.lastUsd = null;
      return;
    }
    acc.lastUsd = usd;
    if (!rows.length || !cardOn(st)) return;
    const ctx = { ...cardCtx(st), table: st.cfgBase && st.cfgBase.stats ? st.cfgBase.stats.pricesPerMTok : undefined, explicit: st.explicit };
    const keys = rows.map((r) => r.key);
    // did Claude Code have a price for each model of the rows (T14: the flag is session-wide and sticky)?
    const priced = cardRun(st, keys, (ks) => mc.markPriced(st.cards, ks, !!unknown, !!wasUnknown, ctx));
    if (priced) cardEmit($, st, priced.events);
    // a model Claude Code does not know, or priced at another model's rates (section 3.5): never learned from
    const dflt = [];
    for (const k of new Set(keys)) {
      const kn = st.cards.get(k) && st.cards.get(k).ccKnows;
      if (kn && (kn.price === false || kn.window === false || kn.label === false)) dflt.push({ kind: 'cc-default', key: k, why: kn.price === false ? 'hasUnknownPrice' : 'unknown-model' });
    }
    if (dflt.length) {
      cardEmit($, st, dflt);
      return;
    }
    if (why || typeof base !== 'number' || !(usd - base > mc.TOL_ABS)) return;
    // a key is fitted only when Claude Code positively knows the model (a window or a label, none of price, window,
    // label known to be missing): else its intervals are kept out, and nothing is learned from a default rate
    if (!keys.every((k) => ccPositive(st, st.cards.get(k)))) {
      acc.kept['cc-unknown'] = Math.min((acc.kept['cc-unknown'] || 0) + 1, 999999);
      return;
    }
    // the interval in which the flag first appears holds the cost of the request Claude Code could not price
    if (unknown && !wasUnknown) return;
    // with the flag raised, only a model Claude Code was seen to price is learned from
    if (unknown && !keys.every((k) => st.cards.get(k) && st.cards.get(k).ccKnows && st.cards.get(k).ccKnows.price === true)) return;
    // a key the store cannot hold (the card cap) leaves its cost unexplained: the interval is not used
    if (!keys.every((k) => st.cards.has(k))) return;
    const res = cardRun(st, keys, () => mc.addInterval(st.cards, { usd: usd - base, rows, at: ctx.now }, ctx));
    if (res) cardEmit($, st, res.events);
    cardMirror($, st, false);
  } catch (err) {
    // nothing is learned from this interval
  }
}

// session.measure: the figure of the turn. The per-measure close, and the baseline where the per-request close did
// the work (rows empty: whatever the figure rose by is not explained by a row, so it is no interval).
function cardMeasure($, st, e) {
  try {
    if (!cardOn(st) || !e || typeof e !== 'object' || !Array.isArray(e.changed) || !e.changed.includes('cost')) return;
    const c = e.cost && typeof e.cost === 'object' ? e.cost : null;
    cardClose($, st, c && typeof c.usd === 'number' ? c.usd : null, !!(c && c.hasUnknownPrice));
  } catch (err) {
    // the learner only
  }
}

// turn.step, after the result: this request's own interval when no other request is in flight (the figure already
// holds the request when the step's result is back, probe P3); else its row waits for the next close. One bounded read
// of the plain figure; a read that fails or times out leaves the row for the measure close.
async function cardStepClose($, st) {
  try {
    const acc = st.cardAcc;
    if (!perStep || acc.stepOff || !cardOn(st) || acc.inFlight > 0 || !acc.rows.length || typeof acc.lastUsd !== 'number') return;
    const n = acc.rows.length;
    const r = await bounded($, Promise.resolve().then(() => $.session.usage()), LOG_MS);
    if (r === TIMED_OUT) {
      // the read hangs: no further per-request closes for this load (the measure close takes the rows)
      acc.stepOff = true;
      return;
    }
    if (!r || typeof r !== 'object') return;
    const c = r.cost && typeof r.cost === 'object' ? r.cost : null;
    if (c && !(typeof c.usd === 'number' && Number.isFinite(c.usd) && c.usd >= 0)) return;
    // another request began or ended during the read, or a measure took the rows: the figure is not this one's
    if (acc.inFlight > 0 || acc.rows.length !== n) return;
    cardClose($, st, c ? c.usd : null, !!(c && c.hasUnknownPrice));
  } catch (err) {
    // the measure close takes the rows
  }
}

// An agent's window (agent.list `contextWindowSize`, already on its ledger record) into its model's card.
function cardAgentWindow($, st, rec) {
  try {
    if (!cardOn(st) || !rec || rec.id === 'main' || typeof rec.contextWindow !== 'number') return;
    const key = mc.cardKey(rec.model);
    if (!key || st.cardMeta.agentWindow.get(key) === rec.contextWindow) return;
    if (st.cardMeta.agentWindow.size > 200) st.cardMeta.agentWindow.clear();
    st.cardMeta.agentWindow.set(key, rec.contextWindow);
    cardEnsure($, st, rec.model);
    cardApply(st, key, () => mc.observeAgentWindow(st.cards, rec.model, rec.contextWindow, cardCtx(st)));
    cardMirror($, st, false);
  } catch (err) {
    // the card only
  }
}

// The cards to write, each read-merge-written (another process may have learned meanwhile): a card file that cannot be
// read is left alone; at most MAX_CARDS files exist (a key beyond them stays in memory, one event).
async function cardWriteAll($, st) {
  const meta = st.cardMeta;
  const keys = [...meta.dirty];
  meta.dirty.clear();
  if (!keys.length) return;
  const dir = joinPath(st.dataDir, mc.CARDS_DIR);
  const names = await bounded($, listNames($, dir), LOG_MS);
  let files = Array.isArray(names) ? names.filter((n) => /^[0-9a-f]{16}\.json$/.test(n)).length : 0;
  for (const key of keys) {
    try {
      const mem = st.cards.get(key);
      if (!mem) continue;
      const file = joinPath(dir, mc.cardFileName(key));
      let text = null;
      try {
        const t = await bounded($, $.fs.read(file, { offset: 0, length: mc.MAX_CARD_BYTES * 4 + 1 }), LOG_MS);
        if (t === TIMED_OUT) {
          meta.dirty.add(key);
          continue;
        }
        text = typeof t === 'string' ? t : null;
      } catch (err) {
        // missing, or unreadable: a file the listing shows and that cannot be read is left alone (no folder, no file);
        // with no listing only a read that says the file is not there (ENOENT) means a new card
        const missing = /ENOENT|ENOTDIR/.test(String((err && (err.code || err.message)) || ''));
        if (Array.isArray(names) ? names.includes(mc.cardFileName(key)) : !missing) {
          meta.dirty.add(key);
          continue;
        }
      }
      const exists = text !== null;
      if (!exists && files >= mc.MAX_CARDS) {
        if (!meta.notStored.has(key) && meta.notStored.size < 256) {
          meta.notStored.add(key);
          st.life.events.push(event(null, null, null, 'model-card', 'not-stored', { key, files }));
        }
        continue;
      }
      const disk = text !== null ? mc.parseCard(text) : null;
      const merged = disk && disk.key === key ? mc.mergeCards(disk, mem) : mem;
      const out = merged ? mc.serializeCard(merged) : null;
      if (!out) continue;
      await writeBounded($, file, out);
      if (!exists) files += 1;
      if (merged !== mem && st.cards.get(key) === mem) {
        const before = cardSig(st, key);
        st.cards.set(key, merged);
        if (cardSig(st, key) !== before) refreshCfg(st);
      }
    } catch (err) {
      // the card only: the next observation writes it again
    }
  }
}

// Writes the cards in the background: at most every MIRROR_EVERY_MS unless forced; one write in flight. Returns the
// promise of the write in flight (session end waits for it, bounded), or null.
function cardMirror($, st, force = false) {
  try {
    const meta = st.cardMeta;
    const m = meta.mirror;
    if (!cardOn(st)) return null;
    if (m.writing) {
      m.dirty = true;
      if (force) m.forced = true;
      return cardWrites.get(st) || null;
    }
    if (meta.dirty.size === 0) return null;
    if (!force && clock() - m.at < MIRROR_EVERY_MS) {
      m.dirty = true;
      return null;
    }
    m.writing = true;
    const p = (async () => {
      try {
        let again = force;
        let rounds = 0;
        do {
          m.dirty = false;
          m.forced = false;
          m.at = clock();
          await cardWriteAll($, st);
          again = force || m.forced;
        } while (m.dirty && again && meta.dirty.size > 0 && ++rounds < 3);
      } catch (err) {
        // the cards are a convenience: the next observation writes them again
      } finally {
        m.writing = false;
      }
    })();
    cardWrites.set(st, p);
    return p;
  } catch (err) {
    return null;
  }
}

// What the heartbeat says of the session model's card: the key, the class its cell has and where that came from, and
// where its price comes from. Words only. Null when the session has no model the plugin could key.
function cardInfoOf(st, cfg, cell, model) {
  try {
    const key = mc.cardKey(model);
    if (!key || !cell) return null;
    return { key, class: cell.class, classSource: cell.classSource, priceSource: mc.priceSourceOf(cfg, st.explicit, key) };
  } catch (err) {
    return null;
  }
}

// B5 review F8: the data folder's telemetry salt (<data>/state/telemetry-salt; the SessionStart hook creates
// it first). Missing: made here (one per load at most). Never logged; salts every path hash of the records.
function randomSalt() {
  try {
    const b = new Uint8Array(16);
    globalThis.crypto.getRandomValues(b);
    return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  } catch (err) {
    let out = '';
    while (out.length < 32) out += Math.floor(Math.random() * 16).toString(16);
    return out;
  }
}

async function loadSalt($, st) {
  if (st.salt || st.saltTried) return st.salt || '';
  st.saltTried = true;
  const file = joinPath(st.dataDir, 'state', SALT_FILE);
  const text = await readOrNull($, file);
  const have = typeof text === 'string' ? text.trim() : '';
  if (SALT_RE.test(have)) {
    st.salt = have;
    return st.salt;
  }
  const fresh = randomSalt();
  st.salt = fresh;
  try {
    await $.fs.write(file, fresh + '\n');
    // B3 review F14: another process may have written its salt at the same moment: the file's content wins.
    const back = await readOrNull($, file);
    const got = typeof back === 'string' ? back.trim() : '';
    if (SALT_RE.test(got)) st.salt = got;
  } catch (err) {
    // this load keeps it in memory: its hashes join among themselves
  }
  return st.salt;
}

// The shipped policy files and the user's overlay (<data>/policy.json), validated; refreshed like
// the config. A file that cannot be read counts as absent (its rules are not applied); a file that is
// there but is not JSON is rejected with an error, so `policy/cell` and session.start report it (B1
// review F5).
export async function getPolicies($, st, now) {
  if (st.policies && now - st.policiesAt < CONFIG_TTL_MS) return st.policies;
  const parse = async (file, name) => {
    const text = await readOrNull($, file);
    if (typeof text !== 'string' || text.trim() === '') return null;
    const parsed = parseJsonText(text);
    if (parsed.error) return { rules: [], errors: [`${String(file).split(/[\\/]/).pop()}: ${parsed.error}; ignored`], rejected: true };
    return validatePolicy(parsed.value, name);
  };
  const shipped = {};
  for (const [name, file] of Object.entries(POLICY_FILES)) shipped[name] = await parse(joinPath($.plugin.root, 'config', file), name);
  const overlay = st.dataDir ? await parse(joinPath(st.dataDir, 'policy.json'), 'policy.json') : null;
  st.policies = { shipped, overlay };
  st.policiesAt = now;
  return st.policies;
}

// Notes the effort and model a loop's request carries (read only; never changes the request).
export function noteStep(st, e, now) {
  if (!e || typeof e !== 'object') return;
  st.lastStep.set(typeof e.agentId === 'string' && e.agentId !== '' ? e.agentId : 'main', { effort: typeof e.effort === 'string' ? e.effort : null, model: typeof e.model === 'string' ? e.model : null, at: now });
}

// The effort of the latest request of the loop a spawn happens in (`parentAgentId`, absent from main), or null.
export function parentEffort(st, e) {
  const key = e && typeof e.parentAgentId === 'string' && e.parentAgentId !== '' ? e.parentAgentId : 'main';
  const last = st.lastStep.get(key);
  return last && typeof last.effort === 'string' ? last.effort : null;
}

// What an agent.spawn event says about the agent's kind (policy cell dimension).
export function spawnKind(e) {
  if (!e) return null;
  if (e.isTeammate === true) return 'teammate';
  if (e.resume) return 'subagent-resumed';
  if (e.background === true) return 'subagent-background';
  return 'subagent-oneshot';
}

// An agent's names (spawn subagentType and name) and model: from the spawns this mod saw, else
// from $.agent.list() (a spawn before a reload, an agent started with no agent.spawn event).
export async function resolveAgent($, st, agentId, now) {
  if (st.agents.has(agentId)) return st.agents.get(agentId);
  const missAt = st.agentMissAt.get(agentId);
  if (missAt !== undefined && now - missAt < TYPE_RETRY_MS) return null;
  try {
    const list = await $.agent.list();
    for (const a of list) {
      if (!a || !a.id || st.agents.has(a.id)) continue;
      const names = [a.type, a.name].filter((x) => typeof x === 'string' && x !== '');
      const teammate = a.kind === 'in_process_teammate' || typeof a.teammateId === 'string';
      const str = (v) => (typeof v === 'string' && v !== '' ? v : null);
      if (names.length) st.agents.set(a.id, { names, type: str(a.type), name: str(a.name), kind: teammate ? 'teammate' : null, group: teammate ? 'teammate' : 'subagent', model: typeof a.model === 'string' ? a.model : null });
    }
  } catch (e) {
    // fall through
  }
  if (st.agents.has(agentId)) return st.agents.get(agentId);
  st.agentMissAt.set(agentId, now);
  return null;
}

export async function writeLog($, st, record) {
  const dir = st.dataDir;
  st.lines.push(JSON.stringify(record));
  if (!dir) {
    if (st.lines.length > MAX_LOG_LINES) st.lines.splice(0, st.lines.length - MAX_LOG_LINES);
    return;
  }
  if (st.lines.length > MAX_LOG_LINES) {
    st.part++;
    st.lines = st.lines.slice(-1);
  }
  st.logFile = joinPath(dir, `events-mod-${st.loadId}-${st.part}.jsonl`);
  if (st.writing) {
    st.dirty = true;
    return;
  }
  st.writing = true;
  try {
    do {
      st.dirty = false;
      await $.fs.write(st.logFile, st.lines.join('\n') + '\n');
    } while (st.dirty);
  } catch (e) {
    // logging must never break a request
  } finally {
    st.writing = false;
  }
}

function event(sessionId, agentId, agentType, component, action, fields) {
  return { ts: new Date().toISOString(), session: sessionId || null, agent: agentId || null, agentType: agentType || null, component, action, ...fields };
}

async function sessionId($) {
  try {
    const id = await $.session.id();
    if (typeof id === 'string' && id !== '') lastSessionId = id;
    return id;
  } catch (e) {
    return null;
  }
}

// Once per agent (per load of the mod), after its first request seen here: the agent's policy cell and
// the value the policy gives each knob for it, with the rule that set it (PLAN T6). Telemetry only:
// nothing acts on these values until the step that owns each lever. Returns the resolution, or null.
export async function noteCell($, st, e, result, now) {
  if (!e) return null;
  const key = e.agentId || 'main';
  if (st.cellsNoted.has(key)) return null;
  // The main loop's requests skip the agent request's config read in onStep; this read is cached for 5 s.
  const cfg = await getConfig($, st, now);
  if (!leversOn(cfg) || !st.dataDir || !st.defaults) return null;
  st.cellsNoted.add(key);
  const pol = await getPolicies($, st, now);
  const agent = e.agentId ? st.agents.get(e.agentId) || null : null;
  const u = result && result.usage && typeof result.usage === 'object' ? result.usage : null;
  const tokens = u ? (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0) : undefined;
  const teams = teamsOn(st.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS);
  const cell = makeCell(
    {
      model: e.model,
      effort: e.effort,
      kind: agent ? agent.kind : e.agentId ? null : st.mainKind,
      kindGroup: e.agentId ? (agent ? agent.group : null) : 'main',
      ctxTokens: tokens,
      requests: e.agentId ? st.seen.get(e.agentId) : undefined,
      agentType: agent ? agent.type : null,
      name: agent ? agent.name : null,
      hunterText: agent && typeof agent.hunter === 'boolean' ? agent.hunter : null,
      teams,
    },
    cfg,
  );
  const res = resolveCell({ cell, cfg, defaults: st.defaults, explicit: st.explicit, shipped: pol.shipped, overlay: pol.overlay });
  const values = {};
  for (const [p, k] of Object.entries(res.knobs)) if (k.source !== 'default') values[p] = k.value;
  const problems = [...res.errors, ...(pol.overlay && pol.overlay.errors ? pol.overlay.errors : [])];
  await writeLog($, st, event(await sessionId($), e.agentId, agent ? agent.names[0] || null : null, 'policy', 'cell', {
    profile: res.profile,
    active: res.active,
    inactiveReason: res.inactiveReason,
    cell: cellTag(cell),
    model: reduceModelId(cell.model),
    names: cell.names,
    packs: cell.packs,
    sources: knobSources(res),
    values,
    problems: problems.length ? problems.slice(0, 10) : undefined,
  }));
  return res;
}

// The `model:` of the spawned type's definition file, user level then project level; null for
// built-in, inline (--agents) and plugin agents, whose definitions are not files the mod can read.
async function definitionModel($, st, type, env) {
  if (typeof type !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(type)) return { read: false, model: null };
  const cfgDir = configDirFromEnv(env, platformOf($, st));
  const project = await projectDir($, env);
  for (const file of [project ? joinPath(project, '.claude', 'agents', `${type}.md`) : null, cfgDir ? joinPath(cfgDir, 'agents', `${type}.md`) : null]) {
    if (!file) continue;
    const text = await readOrNull($, file);
    if (text !== null) return { read: true, model: frontmatterModel(text), window: frontmatterWindow(text), windowKey: frontmatterHasWindowKey(text), cacheTtl: frontmatterCacheTtl(text) };
  }
  return { read: false, model: null, window: null, windowKey: false, cacheTtl: null };
}

// 0.5.0 (your values win): the own window of the agent definition the loop was spawned from; read once per agent
// (bounded; a read that fails or hangs says "none": fail open). Returns { window, state }:
//   own         the definition has an autoCompactWindow the plugin reads as a window (`window`)
//   ignored     the definition has the key, but with a value Claude Code ignores (a suffix form, below 100000, not a
//               number): the agent has no own window, the cell's hold-back stands
//   plugin      the agent comes from a plugin (its type holds a colon): its definition is not a file the mod can read,
//               so its own window cannot be seen; the cell's hold-back stands as before
//   none        no definition read, or none with the key
// (Agents from inline `--agents` JSON or managed settings are not seen either: for those the state is `none`.)
async function agentOwnWindow($, st, agent) {
  if (!agent) return { window: null, state: 'none' };
  if (agent.defWindow !== undefined) return agent.defWindow;
  agent.defWindow = { window: null, state: 'none' };
  if (typeof agent.type !== 'string' || agent.type === '') return agent.defWindow;
  if (agent.type.includes(':')) {
    agent.defWindow = { window: null, state: 'plugin' };
    return agent.defWindow;
  }
  try {
    const d = await bounded($, definitionModel($, st, agent.type, await readEnv($)), LOG_MS);
    if (d && d !== TIMED_OUT) {
      if (Number.isInteger(d.window)) agent.defWindow = { window: d.window, state: 'own' };
      else if (d.windowKey === true) agent.defWindow = { window: null, state: 'ignored' };
    }
  } catch (err) {
    agent.defWindow = { window: null, state: 'none' };
  }
  return agent.defWindow;
}

// The project folder whose .claude/agents/ holds project agents: CLAUDE_PROJECT_DIR, else the
// session's project root, else its working directory.
async function projectDir($, env) {
  if (typeof env.CLAUDE_PROJECT_DIR === 'string' && env.CLAUDE_PROJECT_DIR.trim() !== '') return env.CLAUDE_PROJECT_DIR.trim();
  const ok = (v) => typeof v === 'string' && v !== '';
  try {
    const root = await $.session.root();
    if (ok(root)) return root;
  } catch (err) {
    // try the working directory
  }
  try {
    const cwd = await $.session.cwd();
    if (ok(cwd)) return cwd;
  } catch (err) {
    // none
  }
  return null;
}

// Before the spawn: what the hooks need at the agent's first SubagentStart, which Claude Code runs
// before agent.spawn's next() resolves. Keyed by the agent_type the hooks will see (a teammate's
// name, else the subagent type); the model is a guess in Claude Code's own order.
// Returns the pending file written, or null. `guard.expired` is set when the caller stopped waiting:
// a late call then writes no pending file (nothing would ever mark it resolved).
export async function recordPending($, st, e, now, spawnId, guard) {
  if (!e || e.resume || e.fork) return null;
  const key = hookAgentKey(e);
  if (!key) return null;
  const names = [e.subagentType, e.name].filter((x) => typeof x === 'string' && x !== '');
  const cfg = await getConfig($, st, now);
  if (!cfg || cfg.disabled || !st.dataDir) return null;
  const env = await readEnv($);
  const def = await definitionModel($, st, e.subagentType, env);
  await noteDefinitionTtl($, st, e.subagentType, def);
  const guess = guessSpawnModel({
    envModel: env.CLAUDE_CODE_SUBAGENT_MODEL,
    envForce: env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE,
    callModel: e.model,
    definitionModel: def.model,
    definitionRead: def.read,
    subagentType: e.subagentType,
    provider: e.provider,
    parentModel: e.parentModel,
  });
  const session = await sessionId($);
  const rec = agentRecord({ sessionId: session, agentId: null, subagentType: e.subagentType, name: e.name, model: guess.model, modelSource: guess.source, isTeammate: e.isTeammate === true, background: e.background === true, kind: spawnKind(e), effort: parentEffort(st, e), hunter: hunterSpawn(e, cfg || st.cfg) });
  const file = pendingRecordPath(st.dataDir, session, key, spawnId);
  if (guard && guard.expired) return null;
  await $.fs.write(file, JSON.stringify(rec));
  await writeLog($, st, event(session, null, key, 'agent', 'pre-spawn', { key, spawnId, subagentType: rec.subagentType, name: rec.name, model: reduceModelId(rec.model), modelSource: rec.modelSource, isTeammate: rec.isTeammate }));
  return file;
}

// 0.5.0 X2 F7: the plugin's subagent cache-lifetime variable is in force (set or kept by the plugin, still in the
// environment as it set it) and the agent's definition has its own `experimental.cacheTtl`: the variable wins, one
// process variable for all agents. One `not-applied` line per agent type; names the switch and the knob, never a value.
async function noteDefinitionTtl($, st, type, def) {
  try {
    if (!def || typeof def.cacheTtl !== 'string' || typeof type !== 'string') return;
    const own = st.sessionPlan ? switchesInForce(st.sessionPlan.decisions)[HELPER_TTL_SWITCH] : undefined;
    if (own === undefined || !st.compact) return;
    const key = `ttl-def:${type}`;
    if (st.compact.defNoted.has(key)) return;
    const env = await readSwitchEnv($);
    if (typeof env[HELPER_TTL_SWITCH] !== 'string' || env[HELPER_TTL_SWITCH] !== String(own)) return;
    st.compact.defNoted.add(key);
    await writeLog($, st, event(await sessionId($), null, type, 'lifecycle', 'not-applied', { name: HELPER_TTL_SWITCH, knob: 'ttl.session', reason: "this plugin's subagent cache lifetime is in force for every agent and beats this agent definition's own experimental cacheTtl; to keep the definition's, turn the cache-lifetime setting off" }));
  } catch (err) {
    // a note only
  }
}

// 0.4.1 review F5: an agent spawned with an isolation (a worktree, remote) runs in another folder: a relative path it
// declares is not resolved from this session's folder.
function spawnIsolated(e) {
  return !!(e && typeof e.isolation === 'string' && e.isolation !== '' && e.isolation !== 'none');
}

// 0.4.1 review (Opus F7): hunter evidence beyond a seat name: a hunter-* type or a spawn text that names the hunter
// workflow (policy.hunterTextEvidence). True or false; a fork or workflow agent without text: false.
// 0.5.0 WP4: the hunter pack's evidence; null (none gathered) unless the pack is on in `cfg`. An agent spawned before
// the pack was turned on carries no evidence.
function hunterSpawn(e, cfg) {
  if (!cfg || !packsEnabledOf(cfg).includes('hunter')) return null;
  if (!e) return false;
  if (typeof e.subagentType === 'string' && /^hunter-/.test(e.subagentType)) return true;
  return hunterTextEvidence([e.prompt, e.description].filter((x) => typeof x === 'string').join('\n'));
}

// After the spawn: what agent.spawn tells about the started agent (its resolved model above all)
// where the hooks find it, <data>/state/<session>/agents/<agent>.json, for the rest of its life.
// Hooks see no model, so this is how C1-C3 reach a named teammate on a Mythos model.
export async function recordSpawn($, st, e, r, now) {
  if (!r || typeof r.agentId !== 'string' || r.agentId === '') return;
  const names = [e && e.subagentType, e && e.name].filter((x) => typeof x === 'string' && x !== '');
  const str = (v) => (typeof v === 'string' && v !== '' ? v : null);
  const kind = spawnKind(e);
  st.agents.set(r.agentId, { names, type: str(e && e.subagentType), name: str(e && e.name), kind, group: kind === 'teammate' ? 'teammate' : 'subagent', model: typeof r.model === 'string' ? r.model : null, fork: !!(e && (e.fork === true || e.subagentType === 'fork')), isolated: spawnIsolated(e), hunter: hunterSpawn(e, st.cfg) });
  const cfg = await getConfig($, st, now);
  // A config not loaded yet in this process when the spawn arrived: the in-memory agent takes its hunter evidence now.
  if (cfg && st.agents.get(r.agentId) && st.agents.get(r.agentId).hunter === null) st.agents.get(r.agentId).hunter = hunterSpawn(e, cfg);
  if (!cfg || cfg.disabled || !st.dataDir) return;
  const session = await sessionId($);
  const rec = agentRecord({
    sessionId: session,
    agentId: r.agentId,
    subagentType: e.subagentType,
    name: e.name,
    model: r.model,
    isTeammate: e.isTeammate === true,
    teammateId: r.teammateId,
    resume: !!e.resume,
    background: e.background === true,
    kind,
    effort: parentEffort(st, e),
    hunter: hunterSpawn(e, cfg),
  });
  await $.fs.write(agentRecordPath(st.dataDir, session, r.agentId), JSON.stringify(rec));
  await writeLog($, st, event(session, r.agentId, names[0] || null, 'agent', 'spawn', {
    subagentType: rec.subagentType,
    name: rec.name,
    model: reduceModelId(rec.model),
    isTeammate: rec.isTeammate,
    teammateId: rec.teammateId,
    resume: rec.resume,
    kind: rec.kind,
    parentEffort: rec.effort,
    targetedBy: targetMatch({ agentType: names, name: [e.name], model: rec.model }, cfg),
  }));
}

// ---------------------------------------------------------------- session switches

// The main conversation's cache lifetime variable: the one literal read of it (a switch of `ttl.main` and a related name
// of the helper switch, so both reads come here).
async function readMainTtl($) {
  try {
    const v = await $.env.get('CLAUDE_CODE_PROMPT_CACHE_TTL');
    return v === undefined || typeof v === 'string' ? v : UNKNOWN;
  } catch (e) {
    return UNKNOWN;
  }
}

// The switch variables as the environment holds them now: a string, undefined (unset), or UNKNOWN when the
// read failed or answered something that is not a string. One literal `$.env.get` per variable.
async function readSwitchEnv($) {
  const get = async (read) => {
    try {
      const v = await read();
      return v === undefined || typeof v === 'string' ? v : UNKNOWN;
    } catch (e) {
      return UNKNOWN;
    }
  };
  return {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: await get(() => $.env.get('CLAUDE_CODE_AUTO_COMPACT_WINDOW')),
    CLAUDE_CODE_TOTAL_TOKENS_REMINDER: await get(() => $.env.get('CLAUDE_CODE_TOTAL_TOKENS_REMINDER')),
    CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: await get(() => $.env.get('CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION')),
    CLAUDE_CODE_ENABLE_AWAY_SUMMARY: await get(() => $.env.get('CLAUDE_CODE_ENABLE_AWAY_SUMMARY')),
    CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: await get(() => $.env.get('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL')),
    CLAUDE_CODE_PROMPT_CACHE_TTL: await readMainTtl($),
    CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES: await get(() => $.env.get('CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES')),
    CLAUDE_CODE_MODEL_CAPABILITIES: await get(() => $.env.get('CLAUDE_CODE_MODEL_CAPABILITIES')),
    SLASH_COMMAND_TOOL_CHAR_BUDGET: await get(() => $.env.get('SLASH_COMMAND_TOOL_CHAR_BUDGET')),
  };
}

// Sets one switch. The only `$.env.set` calls of the plugin: one literal name per line, each on the
// allowlist (lib/lifecycle.mjs SWITCHES), each value checked against the switch's closed set first.
// The one exception: the compaction window may be given `undefined` (unset), when the person types `/autocompact <value>`
// and the plugin steps back (onCommand).
// Resolves `{}` (set), `{ deny }` (the engine held it) or `{ refused }` (never sent).
export async function setSwitch($, name, value) {
  if (value === undefined ? name !== 'CLAUDE_CODE_AUTO_COMPACT_WINDOW' : !allowedSwitchValue(name, value)) return { refused: 'not an allowed value for this variable' };
  switch (name) {
    case 'CLAUDE_CODE_AUTO_COMPACT_WINDOW':
      return $.env.set('CLAUDE_CODE_AUTO_COMPACT_WINDOW', value);
    case 'CLAUDE_CODE_TOTAL_TOKENS_REMINDER':
      return $.env.set('CLAUDE_CODE_TOTAL_TOKENS_REMINDER', value);
    case 'CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION':
      return $.env.set('CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION', value);
    case 'CLAUDE_CODE_ENABLE_AWAY_SUMMARY':
      return $.env.set('CLAUDE_CODE_ENABLE_AWAY_SUMMARY', value);
    case 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL':
      return $.env.set('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', value);
    case 'CLAUDE_CODE_PROMPT_CACHE_TTL':
      return $.env.set('CLAUDE_CODE_PROMPT_CACHE_TTL', value);
    case 'CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES':
      return $.env.set('CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES', value);
    // The hard rule's first named exception (lib/lifecycle.mjs HARD_RULE_EXCEPTIONS): only the exact value, checked again here
    // beside allowedSwitchValue, and only when the variable is unset (decideSwitches respects any value already there).
    case 'CLAUDE_CODE_MODEL_CAPABILITIES':
      if (value !== '-mid_conv_system') return { refused: 'not the one value the hard rule allows' };
      return $.env.set('CLAUDE_CODE_MODEL_CAPABILITIES', '-mid_conv_system');
    // The second named exception (lib/lifecycle.mjs HARD_RULE_EXCEPTIONS): the skill listing's character budget, an integer
    // 8000..200000 only (checked again here), and only when neither the variable nor `skillListingBudgetFraction` is the user's.
    case 'SLASH_COMMAND_TOOL_CHAR_BUDGET':
      if (!/^[1-9]\d{3,5}$/.test(value) || Number(value) < 8000 || Number(value) > 200000) return { refused: 'not an integer from 8000 to 200000' };
      return $.env.set('SLASH_COMMAND_TOOL_CHAR_BUDGET', value);
    default:
      return { refused: 'not on the allowlist' };
  }
}

// The merged settings (every source, --settings and managed policy included), or null when they cannot
// be read: then no switch is set (the user's choice cannot be told).
// The variables that decide a switch another way (lifecycle RELATED), one literal read per name.
async function readRelatedEnv($) {
  const get = async (read) => {
    try {
      const v = await read();
      return v === undefined || typeof v === 'string' ? v : UNKNOWN;
    } catch (e) {
      return UNKNOWN;
    }
  };
  return {
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: await get(() => $.env.get('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE')),
    DISABLE_AUTO_COMPACT: await get(() => $.env.get('DISABLE_AUTO_COMPACT')),
    ENABLE_PROMPT_CACHING_1H: await get(() => $.env.get('ENABLE_PROMPT_CACHING_1H')),
    ENABLE_PROMPT_CACHING_1H_BEDROCK: await get(() => $.env.get('ENABLE_PROMPT_CACHING_1H_BEDROCK')),
    FORCE_PROMPT_CACHING_5M: await get(() => $.env.get('FORCE_PROMPT_CACHING_5M')),
    // 0.5.0 (your values win): the user fixing the compaction or the cache lifetime another way (lifecycle RELATED)
    DISABLE_COMPACT: await get(() => $.env.get('DISABLE_COMPACT')),
    CLAUDE_CODE_DISABLE_1M_CONTEXT: await get(() => $.env.get('CLAUDE_CODE_DISABLE_1M_CONTEXT')),
    CLAUDE_CODE_PROMPT_CACHE_TTL: await readMainTtl($),
    DISABLE_PROMPT_CACHING: await get(() => $.env.get('DISABLE_PROMPT_CACHING')),
  };
}

// 0.5.0 (your values win): whether `--autocompact` is on the command line of this Claude Code process
// (/proc/<pid>/cmdline, NUL-separated): true, false, or UNKNOWN where it cannot be read (no process id, no /proc, a
// failed or empty read, a Windows host): the window is then left alone, as for every user value that cannot be read.
// The text is only searched; neither it nor a flag's value is kept or logged.
async function cliWindowFlag($, st, pid) {
  if (!pid || !/^\d{1,10}$/.test(pid) || platformOf($, st) === 'win32') return UNKNOWN;
  const got = await bounded($, readOrNull($, `/proc/${pid}/cmdline`), LOG_MS);
  if (typeof got !== 'string' || got === '') return UNKNOWN;
  return got.split('\0').some((a) => a === '--autocompact' || a.startsWith('--autocompact='));
}

// This process's start time (/proc/<pid>/stat field 22), or null where /proc cannot be read.
async function procStartFor($, pid) {
  if (!pid || !/^\d{1,10}$/.test(String(pid))) return null;
  return procStartOf(await readOrNull($, `/proc/${pid}/stat`));
}

// The heartbeats of the OTHER Claude Code processes this data folder knows (state/mod-pid-<pid>.json): the
// newest first (by mtime; at most 500 looked at), each with whether its process is alive, read from /proc
// when it works here (`procWorks`), else unknown (null, counted as live). A process /proc shows gone, or
// with another start time, is dropped BEFORE the cap of 50, so old dead files cannot crowd out live ones
//. For the `inherited` tag.
async function otherHeartbeats($, st, ownPid, procWorks) {
  const dir = joinPath(st.dataDir, 'state');
  let entries = [];
  try {
    const l = await $.fs.list(dir);
    entries = Array.isArray(l) ? l : [];
  } catch (e) {
    entries = [];
  }
  const cand = entries
    .filter((x) => x && typeof x.name === 'string' && /^mod-pid-\d{1,10}\.json$/.test(x.name))
    .sort((a, b) => (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0))
    .slice(0, 500);
  const out = [];
  for (const ent of cand) {
    if (out.length >= 50) break;
    const pid = ent.name.slice('mod-pid-'.length, -'.json'.length);
    if (ownPid && pid === String(ownPid)) continue;
    let now = null;
    if (procWorks) {
      now = await procStartFor($, pid);
      if (now === null) continue;
    }
    const hb = parseHeartbeat(await readOrNull($, joinPath(dir, ent.name)));
    if (!hb) continue;
    let alive = null;
    if (procWorks) {
      alive = hb.procStart === null || hb.procStart === undefined || String(hb.procStart) === now;
      if (!alive) continue;
    }
    out.push({ pid, hb, alive });
  }
  return out;
}

async function readSettings($) {
  try {
    const s = await $.settings.read();
    return s && typeof s === 'object' && !Array.isArray(s) ? s : null;
  } catch (e) {
    return null;
  }
}

// The compaction window in force and who set it, as /context reads it: { tokens, source }, or null.
async function windowInForce($) {
  try {
    const u = await $.session.usage({ breakdown: 'summary' });
    const b = u && u.context && u.context.breakdown;
    if (!b || typeof b.autocompactSource !== 'string') return null;
    // `modelWindow`: the context window of the model as this reply gives it (the step guard's upper bound); null where absent
    return { tokens: typeof b.rawMaxTokens === 'number' ? b.rawMaxTokens : null, source: b.autocompactSource, modelWindow: typeof u.context.window === 'number' && Number.isFinite(u.context.window) ? u.context.window : null };
  } catch (e) {
    return null;
  }
}

// The window in force as the heartbeat and the events carry it: { tokens, source } (not the model's window), or null.
async function windowSeenOf($) {
  const w = await windowInForce($);
  return w ? { tokens: w.tokens, source: w.source } : null;
}

// 0.5.0 (WP3 D7, shared with WP5): what Claude Code says about its own context at the start, after the switches are
// set, in one bounded `$.session.usage({ breakdown: 'summary' })`: the model's window, the window in force (raw) and
// its source, the compaction point it computed, whether auto compaction is on, whether it has a name for the model,
// and its own session cost. Numbers, booleans and short words only (never `$`, never text); null when the read
// failed or timed out (every use falls back to the formula it had before). Kept on `plan.observed`.
// Returns { observed } or { failed } where failed is one word: 'timeout', 'error' or 'shape'.
async function startObservation($) {
  try {
    const u = await bounded($, $.session.usage({ breakdown: 'summary' }), LOG_MS);
    if (u === TIMED_OUT) return { failed: 'timeout' };
    if (!u || typeof u !== 'object') return { failed: 'shape' };
    const c = u.context && typeof u.context === 'object' ? u.context : null;
    const b = c && c.breakdown && typeof c.breakdown === 'object' ? c.breakdown : null;
    if (!b) return { failed: 'shape' };
    const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
    return { observed: {
      window: num(c.window),
      raw: num(b.rawMaxTokens),
      threshold: num(b.autoCompactThreshold),
      source: typeof b.autocompactSource === 'string' ? b.autocompactSource.slice(0, 20) : null,
      autoOn: typeof b.isAutoCompactEnabled === 'boolean' ? b.isAutoCompactEnabled : null,
      label: typeof b.modelLabel === 'string' && b.modelLabel !== '',
      usd: num(u.cost && u.cost.usd),
      unknown: !!(u.cost && u.cost.hasUnknownPrice),
    } };
  } catch (e) {
    return { failed: 'error' };
  }
}

// Why a skipped start is not observed: the plugin is off or its config cannot be trusted (nothing to learn for).
function observeBlocked(plan) {
  const r = plan.skipReason;
  return typeof r === 'string' && (r === 'disabled' || r === 'profile off' || r === 'config error' || /^no data folder/.test(r) || /^the shipped defaults/.test(r));
}

async function listNames($, dir) {
  try {
    const entries = await $.fs.list(dir);
    if (!Array.isArray(entries)) return null;
    return entries.map((x) => (x && typeof x.name === 'string' ? x.name : null)).filter(Boolean);
  } catch (e) {
    return null;
  }
}

// This process's heartbeat from an earlier load of the mod (same CLAUDE_PID), or null.
// A heartbeat of another process start (the same pid, reused) is not this process's: none. Where the start cannot be known on
// either side, the person's `/autocompact` decision is carried only when this module instance saw the command itself
// (`slashHere`); else it is dropped from the prior and the window is decided fresh.
async function readPrior($, st, plan, slashHere) {
  if (!plan.pid || !st.dataDir) return null;
  const hb = parseHeartbeat(await readOrNull($, processHeartbeatPath(st.dataDir, plan.pid)));
  if (!hb || String(hb.pid) !== String(plan.pid)) return null;
  const known = plan.procStart !== null && plan.procStart !== undefined && hb.procStart !== null && hb.procStart !== undefined;
  if (known) return String(hb.procStart) === String(plan.procStart) ? hb : null;
  const sw = hb.switches && typeof hb.switches === 'object' && !Array.isArray(hb.switches) ? hb.switches : null;
  const w = sw ? sw[WINDOW_SWITCH] : null;
  if (!slashHere && w && typeof w === 'object' && w.source === SLASH_WINDOW_SOURCE) {
    return { ...hb, switches: Object.fromEntries(Object.entries(sw).filter(([n]) => n !== WINDOW_SWITCH)) };
  }
  return hb;
}

// A skipped load keeps the decisions this process made earlier, so a later reload still knows its own values.
function carryPrior(plan) {
  const sw = plan.prior && plan.prior.switches && typeof plan.prior.switches === 'object' ? plan.prior.switches : {};
  plan.decisions = Object.entries(sw).map(([name, d]) => ({ name, ...d, carried: true }));
}

// The session's model as `$.session.model()` answers it (0.5.0 WP5 D1): live Claude Code 2.1.332 answers resolved
// ids, but a bare alias word (`opus`, `sonnet[1m]`, `best`...) is not resolved here: the mod reads none of the
// environment an alias depends on, so the model is not yet known (`model` null, the word in `alias`). Anything else
// is the model as it is; `oneM` is the `[1m]` suffix the choice carried. Never throws.
function sessionModelOf(m) {
  if (typeof m !== 'string' || m === '') return { model: null, alias: null, oneM: false };
  const alias = aliasWordOf(m);
  return { model: alias ? null : m, alias, oneM: hasOneM(m) };
}

// 0.5.0 `ttl.main`: the file of earlier headless runs of this data folder.
const runsFile = (st) => joinPath(st.dataDir, ...batch.RUNS_FILE.split('/'));
// The record's id of this session: a salted hash of the session id (the salt of the project hash), never a piece of the
// id itself; null without a salt or an id. Stats hashes a session's id the same way to join a record to a session.
const runSid = (st, plan) => (typeof plan.sessionId === 'string' && plan.sessionId !== '' && st.salt ? pathHash(shortId(plan.sessionId), st.salt) : null);
async function readRuns($, st, ms) {
  // [] where there is no file yet; null where the read failed or ran out of time (nothing is known then)
  // (one deadline for the read and for the existence check after a failed read)
  const deadline = clock() + ms;
  try {
    const got = await bounded($, Promise.resolve().then(() => $.fs.read(runsFile(st), { offset: 0, length: batch.MAX_BYTES + 1 })), ms);
    return got === TIMED_OUT || typeof got !== 'string' ? null : batch.parseRuns(got);
  } catch (err) {
    try {
      const left = deadline - clock();
      if (left <= 0) return null;
      return (await bounded($, Promise.resolve().then(() => $.fs.exists(runsFile(st))), left)) === false ? [] : null;
    } catch (e2) {
      return null;
    }
  }
}

// At session start. Keeps this session's record for the file of runs (a headless main session, whatever the knob says),
// and answers what `ttl.main` is for this session: `auto` becomes `5m` or `keep` from the file of earlier runs (one bounded
// read; skipped when little of the session-start budget is left; an interactive session is never switched by `auto`).
// Returns { value, auto: { pick, why, chain } | null }. Never throws.
async function ttlMainStart($, st, plan, value, t0) {
  const asked = value === 'auto';
  const out = { value, auto: null };
  try {
    if (st.mainKind !== 'main-headless') {
      if (asked && !plan.reload) out.auto = { pick: 'keep', why: 'interactive', chain: 0 };
    } else {
      const project = await projectDir($, st.env || {});
      const p = project && st.salt ? pathHash(project, st.salt) : null;
      const m = typeof plan.model === 'string' && /^[A-Za-z0-9._:\[\]-]{1,60}$/.test(plan.model) ? plan.model : null;
      const sid = runSid(st, plan);
      const recordable = !!(p && m && sid && st.dataDir);
      if (recordable && (!st.hl || st.hl.sid !== sid)) st.hl = { ...batch.newRun({ start: clock(), p, m, auto: asked }), sid };
      if (asked && !plan.reload) {
        if (!recordable || SESSION_MS - (clock() - t0) < 2000) out.auto = { pick: 'keep', why: recordable ? 'budget' : 'read-failed', chain: 0 };
        else {
          const runs = await readRuns($, st, LOG_MS);
          out.auto = runs === null ? { pick: 'keep', why: 'read-failed', chain: 0 } : batch.autoPick({ runs, p, m, now: clock() });
        }
      }
    }
  } catch (err) {
    if (asked) out.auto = { pick: 'keep', why: 'read-failed', chain: 0 };
  }
  if (asked) {
    out.value = out.auto && out.auto.pick === '5m' ? '5m' : 'keep';
    // what the session actually decided is what the record keeps
    if (st.hl && st.hl.sid === runSid(st, plan)) st.hl.auto = out.value === '5m';
  }
  return out;
}

// A request of this headless session, after its response: the record's counts and gaps (plain numbers; never throws).
function ttlMainNote(e, result, startMs) {
  const hl = st.hl;
  if (!hl || !result || typeof result !== 'object' || typeof startMs !== 'number') return;
  const u = result.usage && typeof result.usage === 'object' ? usageOf(result.usage) : null;
  const ttl = u && u.cw5 + u.cw1 > 0 ? (u.cw1 >= u.cw5 ? '1h' : '5m') : null;
  batch.noteRequest(hl, { loop: e && e.agentId ? e.agentId : 'main', at: startMs, main: !(e && e.agentId), ttl });
}

// At session end: this session's entry into the file of runs by read, merge and write (another writer's entries stay).
// Bounded; a failure changes nothing else.
async function ttlMainEnd($) {
  const hl = st.hl;
  st.hl = null;
  if (!hl || !st.dataDir || hl.reqs < 1) return;
  const now = clock();
  const entry = batch.entryOf(hl, { sid: hl.sid, endAt: now });
  if (!entry) return;
  const prev = await readRuns($, st, 250);
  if (prev === null) return; // what the file holds is not known: it is not overwritten
  await bounded($, Promise.resolve().then(() => $.fs.write(runsFile(st), batch.serializeRuns(batch.mergeRuns(prev, [entry]), now))), 250);
}

// Decides and sets the session switches. Returns the plan (also kept in st.sessionPlan, so a caller that
// stopped waiting still sees what was done). `guard.expired` stops every set not yet sent.
export async function applySession($, st, e, now, guard) {
  const plan = {
    sessionId: null,
    pid: null,
    loadId: st.loadId,
    reload: false,
    isInteractive: !!(e && e.isInteractive === true),
    profile: null,
    outcome: 'skipped',
    skipReason: null,
    problems: [],
    decisions: [],
    cell: null,
    model: null,
    prior: null,
    procStart: null,
    windowReason: null,
    firstSetMs: null,
  };
  const t0 = clock();
  // this module instance's own earlier plan: did it see the person's `/autocompact` (the one thing a heartbeat cannot prove)?
  const slashHere = !!(st.sessionPlan && Array.isArray(st.sessionPlan.decisions) && st.sessionPlan.decisions.some((d) => d && d.name === WINDOW_SWITCH && d.source === SLASH_WINDOW_SOURCE && (d.action === 'respect' || d.action === 'carried')));
  st.sessionPlan = plan;
  st.mainKind = plan.isInteractive ? 'main-interactive' : 'main-headless';
  const skip = (reason, problems) => {
    plan.skipReason = reason;
    if (problems) plan.problems.push(...problems);
    if (plan.prior) carryPrior(plan);
    return plan;
  };
  plan.sessionId = await sessionId($);
  const he = await hookEnvOf($, st);
  plan.pid = he && typeof he.CLAUDE_PID === 'string' && he.CLAUDE_PID !== '' ? he.CLAUDE_PID : null;
  plan.procStart = await procStartFor($, plan.pid);
  let cfg = await getConfig($, st, now);
  if (!cfg) return skip('the shipped defaults could not be read', ['config/defaults.json could not be read']);
  // The engine names the data folder (`$.process.hookEnv()`), so none at all is a failure, logged.
  if (!st.dataDir) return skip('no data folder: config.json cannot be seen', ['no data folder found (environment, $.process.hookEnv(), plugin-root.json): no switch set']);
  plan.profile = cfg.profile;
  plan.prior = await readPrior($, st, plan, slashHere);
  plan.reload = !!plan.prior && plan.prior.session === plan.sessionId;
  const listed = await listNames($, st.dataDir);
  const cp = configProblem({ listed, fileText: st.cfgText, envRaw: st.envCfgRaw, envText: st.envCfgText });
  if (cp) return skip('config error', [cp]);
  if (!leversOn(cfg)) return skip(cfg.disabled ? 'disabled' : 'profile off');
  const pol = await getPolicies($, st, now);
  let sm = sessionModelOf(null);
  try {
    sm = sessionModelOf(await $.session.model());
  } catch (err) {
    sm = sessionModelOf(null);
  }
  plan.model = sm.model;
  plan.modelAlias = sm.alias;
  plan.modelOneM = sm.oneM;
  // 0.5.0 WP5: the session model's stored card (one bounded read) before the main cell is built; the switches come
  // first, so it is skipped when the session-start budget has less than CARD_ROOM_MS left. A card that is not read
  // in time lands later and decides from the next request on.
  try {
    const key = mc.cardKey(plan.model);
    const room = SESSION_MS - (clock() - t0) - CARD_ROOM_MS;
    if (key && room > 0) {
      // one deadline for both reads (the engine version, then the card): together never more than the card budget
      let over = false;
      const both = (async () => {
        await engineVer($, st);
        if (!over) refreshCfg(st);
        await cardLoad($, st, key);
      })();
      const got = await bounded($, both, Math.min(CARD_MS, room));
      over = got === TIMED_OUT;
      cfg = st.cfg || cfg;
    }
  } catch (err) {
    // the cell is built from the seed or unknown
  }
  const teams = teamsOn(st.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS);
  const cell = makeCell({ model: plan.model, oneM: plan.modelOneM, kind: st.mainKind, teams }, cfg);
  plan.cell = cellTag(cell);
  plan.card = cardInfoOf(st, cfg, cell, plan.model);
  const res = resolveCell({ cell, cfg, defaults: st.defaults, explicit: st.explicit, shipped: pol.shipped, overlay: pol.overlay });
  const problems = policyProblems({ resErrors: res.errors, overlayListed: listed.includes('policy.json'), overlay: pol.overlay });
  if (problems.length) return skip('policy error', problems);
  if (!res.active) return skip(res.inactiveReason || 'the session cell is inactive');
  // The window: with agent teams on, the teammate value of the long-agent
  // classes; otherwise the main cell's, and none when the main model is not known.
  const teammateCell = teams === true ? teammateWindowCell(cfg) : null;
  let teammateKnobs = null;
  if (teammateCell) {
    const tr = resolveCell({ cell: teammateCell, cfg, defaults: st.defaults, explicit: st.explicit, shipped: pol.shipped, overlay: pol.overlay });
    if (tr.active) teammateKnobs = tr.knobs;
  }
  const w0 = windowChoice({ mainCell: cell, mainKnobs: res.knobs, teams, teammateKnobs });
  // 0.5.0 the STRONG step guard: only the VALUE asked for changes (the user's own window still wins in decideSwitches below). It
  // needs the model's window as Claude Code reports it in THIS session: the one read made here is reused for the window source below.
  let wifRead = false;
  let wif = null;
  if (stepGuardAsked(cfg, plan.model, res.knobs, teams)) {
    const got = await bounded($, windowInForce($), LOG_MS);
    wif = got === TIMED_OUT ? null : got;
    wifRead = true;
  }
  const w = stepGuardOf(st, cfg, plan.model, res.knobs, w0, teams, wif ? wif.modelWindow : null);
  plan.stepGuard = w.guarded === true;
  // (0.5.0: a policy that asks for no window says nothing about it: the window is Claude Code's own)
  // (an alias word the mod did not resolve stays in the log, as in 0.4.6: the window is the cell's, the reason says what the model was)
  plan.windowReason = w.quiet ? null : plan.modelAlias ? `${w.reason} (the model is the alias word ${plan.modelAlias}, which the mod does not resolve)` : w.reason;
  const knobs = { ...res.knobs, 'window.tokens': { value: w.value, source: w.rule || 'none' } };
  // 0.5.0 `ttl.main`: `auto` decided once, here, from the file of earlier headless runs (a reload decides nothing new)
  let mainWasAuto = false;
  if (knobs['ttl.main']) {
    mainWasAuto = knobs['ttl.main'].value === 'auto';
    const tm = await ttlMainStart($, st, plan, knobs['ttl.main'].value, t0);
    plan.ttlAuto = tm.auto;
    if (tm.value !== knobs['ttl.main'].value) knobs['ttl.main'] = { ...knobs['ttl.main'], value: tm.value };
  }
  // B8: a switch whose component is off (a trip of this Claude Code version, this session's breaker) is not
  // asked for; what an earlier load of this process set is carried as before.
  await loadCompat($, st, now);
  plan.offComponents = [];
  let desired = desiredSwitches(knobs).filter((d) => {
    const id = d.name === WINDOW_SWITCH ? 'window' : 'switches';
    const s = compState(st, id, cfg);
    if (!s.on && !plan.offComponents.includes(id)) plan.offComponents.push(id);
    return s.on;
  });
  if (!desired.length && !plan.prior) return skip('the policy sets no switch for this session');
  const env = await readSwitchEnv($);
  const related = await readRelatedEnv($);
  const settings = await readSettings($);
  // 0.5.0 `ttl.main`: the two lifetimes move together or not at all (lib/lifecycle.mjs ttlPair); read before any set
  const mainAsked = desired.find((d) => d.name === MAIN_TTL_SWITCH);
  const pair = mainAsked ? ttlPair({ mainValue: mainAsked.value, sessionKnob: knobs['ttl.session'] ? knobs['ttl.session'].value : 'keep', env, related, settings, prior: plan.prior, auto: mainWasAuto && !plan.reload }) : null;
  if (pair) desired = withTtlPair(desired, pair);
  // `auto` never overrides a cache variable of the user (ENABLE_PROMPT_CACHING_1H included): the pick becomes `keep`, and
  // the run's record says it did not run at 5m
  if (pair && pair.skip === 'user-1h') {
    plan.ttlAuto = { pick: 'keep', why: 'user-1h', chain: plan.ttlAuto ? plan.ttlAuto.chain : 0 };
    if (st.hl && st.hl.sid === runSid(st, plan)) st.hl.auto = false;
  }
  let windowSource = null;
  let cliWindow = false;
  if (!plan.reload && desired.some((d) => d.name === WINDOW_SWITCH)) {
    const w = wifRead ? wif : await windowInForce($);
    windowSource = w ? w.source : UNKNOWN;
    // 0.5.0 (your values win): a `--autocompact` flag is the user's window; the command line is read only for this
    cliWindow = await cliWindowFlag($, st, plan.pid);
  }
  // B9b review F7: a reload while a cold cut of this process had the window lowered: that value is the plugin's own
  // (its marker says so; a marker that exists but cannot be read counts as lowered), and its session value goes back.
  const lowered = {};
  let coldMarker = null;
  if (plan.prior && plan.pid && env[WINDOW_SWITCH] === String(cold.COLD_WINDOW)) {
    const mfile = coldMarkerPath(st.dataDir, plan.pid);
    const mt = await readOrNull($, mfile);
    coldMarker = parseColdMarker(mt);
    let unreadable = false;
    if (!coldMarker) {
      try {
        unreadable = (await $.fs.exists(mfile)) === true;
      } catch (err) {
        unreadable = true;
      }
    }
    if ((coldMarker && coldMarker.armed && (coldMarker.pid === null || coldMarker.pid === plan.pid)) || unreadable) lowered[WINDOW_SWITCH] = String(cold.COLD_WINDOW);
  }
  plan.decisions = decideSwitches({ desired, env, settings, windowSource, prior: plan.prior, sessionId: plan.sessionId, related, inherited: {}, lowered, cliWindow, model: plan.model });
  // (0.5.0 WP6: `inherited` is decided after the sets, below: the heartbeat scan only labels a log line)
  plan.userWindow = [];
  plan.settingsRead = settings !== null;
  plan.windowInherited = null;
  const winAsked = desired.some((d) => d.name === WINDOW_SWITCH);
  plan.windowAsked = winAsked;
  const envWindowSet = typeof env[WINDOW_SWITCH] === 'string' && env[WINDOW_SWITCH].trim() !== '';
  if (pair && pair.skip === 'user-1h') {
    const d = plan.decisions.find((x) => x.name === MAIN_TTL_SWITCH);
    if (d && pair.unreadable) Object.assign(d, { knob: 'ttl.main', action: UNKNOWN, note: `the environment could not be read (${pair.source})` });
    else if (d) Object.assign(d, { knob: 'ttl.main', action: 'respect', source: `env (related): ${pair.source}` });
  }
  // 0.5.0 (WP3, review F6; invariant I5): a policy that asks for no window decides nothing about a window the user set,
  // but the user's value is still logged as respected, once per process. A log line only; no decision changes.
  // (WP6: written before the sets with no other process known; an inherited window empties it after the scan.)
  if (!plan.reload && !winAsked) {
    if (envWindowSet) plan.userWindow.push({ source: 'env', value: envValue(WINDOW_SWITCH, env[WINDOW_SWITCH]) });
    // (the names of lifecycle RELATED for the window; the three of 0.5.0 are logged by name, never by value)
    for (const n of ['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT', 'CLAUDE_CODE_DISABLE_1M_CONTEXT']) if (related[n] !== UNKNOWN && relatedIsChoice(n, related[n])) plan.userWindow.push({ source: `env (related): ${n}`, ...(n === 'DISABLE_COMPACT' || n === 'CLAUDE_CODE_DISABLE_1M_CONTEXT' ? {} : { value: envValue(n, related[n]) }) });
    // a settings key (the same helper the desired path uses, asked about the settings alone); the environment value
    // wins and is the one logged, so a user with both gets one event
    const probe = envWindowSet ? null : decideSwitches({ desired: [{ name: WINDOW_SWITCH, value: 433000, rule: 'probe' }], env: {}, settings, windowSource: null, prior: null, sessionId: plan.sessionId, related: {}, inherited: {}, lowered: {}, model: plan.model }).find((d) => d.name === WINDOW_SWITCH);
    if (probe && probe.action === 'respect') plan.userWindow.push({ source: probe.source || null, value: probe.value === undefined ? null : probe.value });
  }
  // The window left unset because the main model is not known: a decision `none` with its reason. Not when the
  // policy asked for none (quiet, 0.5.0): then there is nothing to report.
  for (const d of plan.decisions) if (d.name === WINDOW_SWITCH && d.action === 'none' && w.value === null && !w.quiet && !plan.reload) d.note = w.reason;
  // A switch the user may have set but the read failed is left alone, and the failure is an error.
  for (const d of plan.decisions) if (d.action === UNKNOWN) plan.problems.push(`${d.name}: not set, ${d.note}`);
  // `ttl.main` and the helper's value differ: neither is set, and the log says why (a decision `none` with its reason)
  if (pair && pair.skip === 'helpers-differ' && !plan.reload) for (const d of plan.decisions) if (d.name === MAIN_TTL_SWITCH && d.action === 'none') d.note = 'helpers-differ';
  // 0.5.0 WP6: the sets in SET_ORDER (the window, the TTL switch, the rest); plan.decisions keeps SWITCHES order.
  for (const d of SET_ORDER.map((n) => plan.decisions.find((x) => x.name === n)).filter(Boolean)) {
    if (d.action !== 'set' && d.action !== 're-set') continue;
    if (guard && guard.expired) {
      d.result = 'not-set';
      d.note = 'the session-start deadline passed first';
      continue;
    }
    // the helper that rides with the main lifetime is never set alone
    if (d.viaMain && !plan.decisions.some((x) => x.name === MAIN_TTL_SWITCH && (x.action === 'set' || x.action === 're-set') && x.result === 'set')) {
      d.result = 'not-set';
      d.note = 'the main cache lifetime was not set: the helpers stay as they are';
      continue;
    }
    d.result = 'pending';
    try {
      const r = await setSwitch($, d.name, d.value);
      if (plan.firstSetMs === null) plan.firstSetMs = Math.max(0, clock() - t0);
      if (r && typeof r === 'object' && typeof r.deny === 'string') {
        d.result = 'denied';
        d.note = clip(r.deny, 200);
      } else if (r && typeof r === 'object' && typeof r.refused === 'string') {
        d.result = 'not-set';
        d.note = r.refused;
      } else if (r && typeof r === 'object') d.result = 'set';
      else {
        d.result = 'unconfirmed';
        plan.problems.push(`${d.name}: $.env.set answered ${clip(JSON.stringify(r) || String(r), 60)}; whether it was set is unknown`);
      }
    } catch (err) {
      d.result = 'failed';
      d.note = clip(scrubPaths(String(err && err.message ? err.message : err)), 200);
      plan.problems.push(`${d.name}: $.env.set failed: ${d.note}`);
    }
  }
  // `ttl.main`: the main lifetime was set and the helpers' was not (the helper's set failed): the two differ in this session
  // (the environment cannot be unset): a problem, a `not-applied` line, and the doctor says so
  if (pair && pair.main && pair.helper) {
    const md = plan.decisions.find((x) => x.name === MAIN_TTL_SWITCH);
    const hd = plan.decisions.find((x) => x.name === HELPER_TTL_SWITCH);
    if (md && md.result === 'set' && !(hd && (hd.result === 'set' || hd.action === 'kept' || hd.carried))) {
      plan.pairBroken = true;
      plan.problems.push(`${HELPER_TTL_SWITCH}: not set while ${MAIN_TTL_SWITCH} was: the two cache lifetimes differ in this session`);
    }
  }
  // 0.5.0 WP6: the heartbeat scan, after the sets (it only labels a log line: the switches it could tell from the
  // user's are already set or left alone), within its own bound. Only where a label depends on it: a switch variable
  // that was already set, or (no window asked for) a window variable that was already set. A scan that fails or
  // runs out of time leaves the labels as the user's.
  // Bound by the time left of the session-start budget (a late end of the sets leaves none: the labels stay as they are).
  let inherited = {};
  const left = SESSION_MS - (clock() - t0) - 250;
  if (left > 0 && (plan.decisions.some((d) => d.action === 'respect' && d.source === 'env') || (!plan.reload && !winAsked && envWindowSet))) {
    try {
      const hbs = await bounded($, otherHeartbeats($, st, plan.pid, plan.procStart !== null), Math.min(HEARTBEATS_MS, left));
      if (hbs !== TIMED_OUT) inherited = otherProcessValues({ heartbeats: hbs, ownPid: plan.pid, env });
    } catch (err) {
      inherited = {};
    }
    plan.decisions = tagInherited(plan.decisions, inherited, env);
  }
  // The window another live process set with this plugin, inherited here: logged as such, never as the user's.
  if (!plan.reload && !winAsked && inherited[WINDOW_SWITCH]) {
    plan.windowInherited = { source: `process ${inherited[WINDOW_SWITCH]}`, value: envValue(WINDOW_SWITCH, env[WINDOW_SWITCH]) };
    plan.userWindow = [];
  }
  // B9b review F7: the plugin's window is back: the cold marker says so (a later reload finds nothing lowered).
  if (lowered[WINDOW_SWITCH] && plan.decisions.some((d) => d.name === WINDOW_SWITCH && d.action === 're-set' && d.result === 'set')) {
    try {
      await writeBounded($, coldMarkerPath(st.dataDir, plan.pid), JSON.stringify({ v: 1, pid: plan.pid, armed: false, window: String(cold.COLD_WINDOW), prev: null, at: now, why: plan.reload ? 'reload' : 'new session' }));
    } catch (err) {
      // the next reload re-sets the window again (it is the plugin's own value either way)
    }
  }
  return plan;
}

async function pluginVersionOf($) {
  const p = parseJsonText(await readOrNull($, joinPath($.plugin.root, '.claude-plugin', 'plugin.json'))).value;
  return p && typeof p.version === 'string' ? p.version : null;
}

async function engineVersionOf($) {
  try {
    const v = await $.session.version();
    return v && typeof v === 'object' && typeof v.version === 'string' ? { version: v.version, base: typeof v.base === 'string' ? v.base : null } : null;
  } catch (e) {
    return null;
  }
}

// After the session started: read the window back, write the heartbeat (session file and process file),
// log what was done. `failed` is the error that stopped applySession, if any.
// 0.5.0 WP7 W2: what the keep-alive needs to know of Claude Code's idle compaction (plain data, no `$`): `known` 'off' (not an
// interactive session, the setting `idleCompaction` false, auto-compaction off), 'unknown' (the setting could not be read),
// else 'on' ("not switched off": its rollout flag cannot be read); `minTokens` the context it acts from (the variable
// CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS, 200k when unset or unreadable, never below 100k). Every read bounded; fails to 'unknown'.
async function readIdleCompaction($, plan) {
  // Both reads in ONE bounded call (W2 fix round F6); each settles on plain data, so a failed one is only itself unknown.
  const setting = plan.isInteractive ? Promise.resolve().then(() => $.settings.read({ key: 'idleCompaction' })).then((v) => (v === false ? 'off' : 'on'), () => 'unknown') : Promise.resolve('off');
  const threshold = Promise.resolve().then(() => $.env.get('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS')).then((v) => (typeof v === 'string' ? v.trim() : undefined), () => undefined);
  const got = await bounded($, Promise.all([setting, threshold]), LOG_MS);
  let known = got === TIMED_OUT ? (plan.isInteractive ? 'unknown' : 'off') : got[0];
  if (plan.isInteractive && plan.observed && plan.observed.autoOn === false) known = 'off';
  const raw = got === TIMED_OUT ? undefined : got[1];
  const n = raw !== undefined && /^\d{1,12}$/.test(raw) ? Number(raw) : null;
  return { known, minTokens: Math.max(ka.IC_MIN_TOKENS_FLOOR, n !== null ? n : ka.IC_MIN_TOKENS_DEFAULT) };
}

export async function afterSession($, st, plan, failed) {
  if (!plan) return null;
  const inForce = switchesInForce(plan.decisions);
  if (failed && !plan.skipReason && !Object.keys(inForce).length) plan.skipReason = 'error';
  // A skipped load decided nothing; what an earlier load of this process set stays in force (carried).
  plan.outcome = plan.skipReason ? 'skipped' : Object.keys(inForce).length ? 'applied' : 'nothing-applied';
  // 0.5.0 (WP3 D7): the one observation, on every non-disabled start that is not a reload; a reload keeps the
  // heartbeat's earlier windowSeen and reads the window back only where the plugin's own switch is in force.
  // 0.5.0 WP5 (fix round 6, F1): under `profile off` the reading is still made, for the session model's card only (what
  // Claude Code knows of the model decides whether a price may be learned for it); the window package sees none.
  const blocked = observeBlocked(plan);
  const cardOnly = !plan.reload && plan.skipReason === 'profile off';
  const obs = !plan.reload && (!blocked || cardOnly) ? await startObservation($) : null;
  const seen = obs && obs.observed ? obs.observed : null;
  const observed = blocked ? null : seen;
  plan.observed = observed;
  plan.observeFailed = !blocked && obs && obs.failed ? obs.failed : null;
  const window = WINDOW_SWITCH in inForce ? (observed ? (observed.source !== null ? { tokens: observed.raw, source: observed.source } : null) : plan.reload ? await windowSeenOf($) : null) : null;
  // The window Claude Code uses when the plugin set none (the user's, a settings key, the model's own): R3.3.
  const windowSeen = WINDOW_SWITCH in inForce ? null : observed && observed.raw !== null && observed.source !== null ? { tokens: observed.raw, source: observed.source } : plan.reload && plan.prior && plan.prior.windowSeen && typeof plan.prior.windowSeen.tokens === 'number' && typeof plan.prior.windowSeen.source === 'string' ? { tokens: plan.prior.windowSeen.tokens, source: plan.prior.windowSeen.source.slice(0, 20) } : null;
  // B8 verify-on-first-use (class A, report only): each value this load set reads back; the window the
  // context breakdown reports is the one set, from the environment.
  // B8 review F5: the read-back sees the mod's own write, not the engine acting on it: a value that does not
  // read back fails (it did not land); one that does cannot tell (no pass). The window check observes the
  // engine (its breakdown names the window in force and its source).
  const setNow = plan.decisions.filter((d) => (d.action === 'set' || d.action === 're-set') && inForce[d.name] !== undefined);
  const others = setNow.filter((d) => d.name !== WINDOW_SWITCH);
  if (others.length) {
    const back = await readSwitchEnv($);
    const bad = others.filter((d) => back[d.name] !== UNKNOWN && back[d.name] !== d.value);
    if (bad.length) await canary($, st, 'switches', 'fail', 'env-read-back', st.cfg);
  }
  if (setNow.some((d) => d.name === WINDOW_SWITCH)) {
    const want = Number(inForce[WINDOW_SWITCH]);
    const res = !window || window.tokens === null ? null : window.tokens === want && window.source === 'env' ? 'pass' : 'fail';
    await canary($, st, 'window', res, 'breakdown-read-back', st.cfg);
  }
  const engine = await engineVersionOf($);
  // 0.5.0 WP5: what the start observation says of the session model goes into its card (and the file, in the background).
  if (observed) cardObserveStart($, st, plan, observed, engine);
  else if (cardOnly && seen) {
    // `profile off` skipped the load before the model was read
    let m = null;
    try {
      const got = await bounded($, $.session.model(), LOG_MS);
      if (got === TIMED_OUT) await logError($, st, 'session.start.model', timedOut(LOG_MS, 'the session model is not read: its card is not observed'));
      else m = sessionModelOf(got).model;
    } catch (err) {
      m = null; // no model: the same as the standard start, which then takes the safest class
    }
    if (m) cardObserveStart($, st, plan, seen, engine, m);
  }
  const hb =makeHeartbeat({ plan, pluginVersion: await pluginVersionOf($), modVersion: MOD_VERSION, engine, nowMs: clock(), window, windowSeen, card: plan.card || null });
  const sid = plan.sessionId || (await sessionId($));
  const files = [];
  if (st.dataDir) {
    if (sid) files.push(heartbeatPath(st.dataDir, sid));
    if (plan.pid) files.push(processHeartbeatPath(st.dataDir, plan.pid));
  }
  for (const f of files) {
    try {
      await $.fs.write(f, JSON.stringify(hb));
    } catch (err) {
      await logError($, st, 'session.start.heartbeat', err);
    }
  }
  const log = (action, fields) => writeLog($, st, event(sid, null, null, 'lifecycle', action, fields));
  // 0.5.0 R1.2: the 0.4.6 variable names in use. Names only, never a value; once per load, not on a reload.
  if (!plan.reload && st.env) {
    const used = legacyEnvUse(st.env);
    if (used.read.length || used.both.length) await log('legacy-env', { names: used.read, bothSet: used.both });
  }
  // 0.5.0 (WP3, review F6): the user's window, where the profile desires none (collected in applySession); a window
  // the engine reports as set by a session override (/autocompact) with no variable or settings key counts too.
  if (Array.isArray(plan.userWindow) && !plan.skipReason) {
    const found = plan.userWindow.slice();
    // 0.5.0 (your values win): a `--autocompact` flag under a policy that asks for no window (read after the sets: the
    // switches come first; a command line that cannot be read says nothing here)
    // (only when nothing else was found: one event per switch)
    if (plan.windowAsked === false && !plan.reload && found.length === 0 && (await cliWindowFlag($, st, plan.pid)) === true) found.push({ source: 'cli --autocompact' });
    // (only when the settings object was really read: an unread file may hold the key, then it is not an override; and
    // not when the window decision above already stands for the user's value, or the start logs it twice)
    const windowDecided = plan.decisions.some((d) => d.name === WINDOW_SWITCH && (d.action === 'respect' || d.action === UNKNOWN || d.action === 'inherited'));
    if (!windowDecided && plan.settingsRead && observed && observed.source === 'settings' && !found.some((x) => !String(x.source).startsWith('env'))) found.push({ source: 'session override (/autocompact or --autocompact)', value: observed.raw });
    for (const x of found) await log('respected-user-value', { name: WINDOW_SWITCH, knob: 'window.tokens', source: x.source, value: x.value === undefined ? null : safeValue(x.value) });
  }
  // 0.5.0 `ttl.main: auto`: what it picked and why, once per session (never on a reload)
  if (plan.ttlAuto && !plan.skipReason && !plan.reload) await writeLog($, st, event(sid, null, null, 'ttl', 'auto', { pick: plan.ttlAuto.pick, why: plan.ttlAuto.why, chain: plan.ttlAuto.chain }));
  if (plan.windowInherited && !plan.skipReason) await log('inherited', { name: WINDOW_SWITCH, knob: 'window.tokens', source: plan.windowInherited.source, value: plan.windowInherited.value === undefined ? null : safeValue(plan.windowInherited.value), reason: 'the value another live Claude Code process set with this plugin, inherited by this one; left alone' });
  for (const d of plan.decisions) {
    if (d.carried) continue;
    if (d.action === 'respect') await log('respected-user-value', { name: d.name, knob: d.knob, source: d.source || null, value: d.value === undefined ? null : safeValue(d.value), ...(d.deprecated ? { deprecated: true } : {}) });
    else if (d.action === 'inherited') await log('inherited', { name: d.name, knob: d.knob, source: d.source || null, value: d.value === undefined ? null : safeValue(d.value), reason: 'the value another live Claude Code process set with this plugin, inherited by this one; left alone' });
    else if (d.action === 'none' && d.note) await log('not-applied', { name: d.name, knob: d.knob, reason: d.note });
    else if (d.action === UNKNOWN) await log('not-applied', { name: d.name, knob: d.knob, reason: d.note || 'the user value could not be read' });
    else if (d.result === 'denied') await log('denied', { name: d.name, value: d.value, reason: d.note || null });
    else if (d.result === 'not-set') await log('not-applied', { name: d.name, knob: d.knob, reason: d.note || null });
  }
  if (plan.pairBroken && !plan.skipReason) await log('not-applied', { name: HELPER_TTL_SWITCH, knob: 'ttl.main', reason: 'helper not set' });
  if (plan.problems.length) await logError($, st, 'lifecycle', new Error(plan.problems.slice(0, 10).join('; ')));
  const common = { profile: plan.profile, reload: plan.reload, interactive: plan.isInteractive, model: reduceModelId(plan.model), modelAlias: plan.modelAlias || undefined, modelOneM: plan.modelOneM || undefined, cell: plan.cell, pid: plan.pid, heartbeat: files[0] ? baseName(files[0]) : null, windowReason: plan.windowReason || undefined, windowSeen: !plan.reload && windowSeen ? windowSeen : undefined, observeFailed: plan.observeFailed || undefined };
  if (plan.outcome === 'applied') {
    const pick = (a) => plan.decisions.filter((d) => d.action === a && !d.carried && inForce[d.name] !== undefined).map((d) => d.name);
    await log('applied', {
      ...common,
      switches: inForce,
      set: pick('set'),
      reSet: pick('re-set'),
      kept: pick('kept'),
      rules: Object.fromEntries(plan.decisions.filter((d) => d.rule && inForce[d.name] !== undefined).map((d) => [d.name, d.rule])),
      // a plain note on a window set while the command line could not be read (absent for everyone else)
      ...(plan.decisions.some((d) => d.name === WINDOW_SWITCH && d.action === 'set' && d.result === 'set' && typeof d.note === 'string') ? { notes: Object.fromEntries(plan.decisions.filter((d) => d.name === WINDOW_SWITCH && d.action === 'set' && d.result === 'set' && typeof d.note === 'string').map((d) => [d.name, d.note])) } : {}),
      // 0.5.0 the step guard chose the value of a window this load set, or this process still has (a session continued after /clear
      // keeps the window: its decision is `kept` and says the guard chose it); absent otherwise
      ...(plan.decisions.some((d) => d.name === WINDOW_SWITCH && !d.carried && ((plan.stepGuard === true && (d.action === 'set' || d.action === 're-set') && d.result === 'set') || (d.action === 'kept' && d.rule === 'window.stepGuard'))) ? { stepGuard: true } : {}),
      window,
      firstSetMs: plan.firstSetMs === null || plan.firstSetMs === undefined ? undefined : plan.firstSetMs,
    });
  } else {
    await log('skip', {
      ...common,
      reason: plan.skipReason || 'nothing to apply',
      problems: plan.problems.length ? plan.problems.slice(0, 10) : undefined,
      // Set by an earlier load of this process; a session keeps its start decisions (PLAN A4).
      stillInForce: Object.keys(inForce).length ? inForce : undefined,
    });
  }
  // The idle-compaction facts for the keep-alive (W2 fix round F6): after the heartbeat and the start log, so a hung read cannot
  // cost them; a reload keeps what the start read. A start skipped because the plugin is off (disabled, profile
  // off: `blocked`) or a headless one skipped for any reason keeps no keep-alive, so nothing is read for it; a start skipped for
  // a policy reason still reads it where the session is interactive and the plugin is on: keep-alive and the cold-return line run
  // for it, and the first ping must wait for Claude Code's idle compaction.
  if ((!plan.skipReason || (plan.isInteractive && !blocked)) && !(plan.reload && st.ic)) st.ic = await readIdleCompaction($, plan);
  return hb;
}

// An error as the log carries it: its class and message (`Error: text`), never its stack (the stack names files).
function errorText(err) {
  try {
    return err && typeof err === 'object' && typeof err.message === 'string' ? `${typeof err.name === 'string' && err.name ? err.name : 'Error'}: ${scrubPaths(err.message)}` : scrubPaths(String(err));
  } catch (e) {
    return 'error';
  }
}

// Logs an `error` event: the line enters the log buffer at once (writeLog pushes before it writes);
// the session lookup and the write are bounded, so logging never holds a request.
async function logError($, st, where, err) {
  // B8: the failure counts against its component's circuit breaker (recorded in the background).
  if (WHERE_COMPONENT[where]) noteFailure($, st, WHERE_COMPONENT[where], err);
  try {
    let sid = await bounded($, sessionId($), LOG_MS);
    if (sid === TIMED_OUT || typeof sid !== 'string') sid = lastSessionId;
    await bounded($, writeLog($, st, event(sid, null, null, 'error', where, { message: clip(errorText(err), 600) })), LOG_MS);
  } catch (e) {
    // ignore
  }
}

// ---------------------------------------------------------------- reliability kit (B8, PLAN §9 R4)
//
// Every component of the mod asks `compOn` before it acts on something NEW (a new agent, a new result, a new
// session); a decision already given to a running loop is never taken back (safe mode never changes a
// running agent's prefix). Off: the safe profile (class B), this session's circuit breaker, a trip of this
// Claude Code version. Each failure the mod logs counts against its component (`noteFailure`); a check on a
// version the compat table does not list records its verdict (`canary`). All of it fails open: a write that
// fails costs only the record, and nothing here waits on the request path.

// Which component a failure logged at `where` counts against.
const WHERE_COMPONENT = {
  'session.start': 'switches',
  'session.start.after': 'switches',
  'session.start.heartbeat': 'switches',
  'tool.call': 'read',
  'tool.call.after': 'read',
  'tool.describe': 'tool-defer',
  'tool.offer': 'tool-remove',
  'prompt.attachment': 'skill-listing',
  // 0.4.1 item 1.
  'tool.offer.connectors': 'connector-drop',
  'prompt.attachment.connectors': 'connector-drop',
  'session.compact': 'compaction-stub',
  // B9: a failure of the advice plan, its lines or its log.
  'tool.call.advice': 'advice',
  // B9b / B9c.
  keepalive: 'keepalive',
  'cold-cut': 'cold-cut',
  // 0.4.0 items 3, 4.
  'tool.call.foreground': 'foreground',
  'tool.call.foreground-bash': 'foreground-bash',
};
const failKey = (sid, id) => `${sid || 'none'}|${id}`;

// The engine version of this process, asked once per load (a promise, so parallel askers share it); null
// when the engine does not say.
function engineVer($, st) {
  if (!st.engineVersionP) {
    st.engineVersionP = engineVersionOf($).then(
      (v) => {
        const k = v && v.version ? compat.versionKey(v.version) : 'unknown';
        st.engineVersion = k === 'unknown' ? null : k;
        return st.engineVersion;
      },
      () => (st.engineVersion = null),
    );
  }
  return st.engineVersionP;
}

async function listOrNull($, dir) {
  try {
    const l = await $.fs.list(dir);
    return Array.isArray(l) ? l : null;
  } catch (e) {
    return null;
  }
}

// The verdicts of this version and this session's breakers, read from the data folder (cached like the
// config). A record that is missing, broken or of another schema is absent.
export async function loadCompat($, st, now) {
  if (now - st.compat.at < CONFIG_TTL_MS && st.compat.sid === lastSessionId) return st.compat;
  const c = { at: now, sid: lastSessionId, verdicts: {}, breakers: {} };
  if (!st.dataDir) {
    st.compat = c;
    return c;
  }
  const version = await engineVer($, st);
  if (version) {
    const dir = compat.compatDir(st.dataDir, version);
    for (const [id, kinds] of Object.entries(compat.verdictNames(await listOrNull($, dir)))) {
      for (const [kind, name] of Object.entries(kinds)) {
        const r = compat.parseRecord(await readOrNull($, joinPath(dir, name)), id);
        if (r && r.verdict === kind) (c.verdicts[id] = c.verdicts[id] || {})[kind] = r;
      }
    }
  }
  const sid = lastSessionId || (await sessionId($));
  c.sid = typeof sid === 'string' ? sid : null;
  if (c.sid) {
    const base = joinPath(st.dataDir, 'state', shortId(c.sid), 'breaker');
    for (const ent of (await listOrNull($, base)) || []) {
      const id = ent && typeof ent.name === 'string' ? ent.name : null;
      if (!id || !compat.COMPONENTS[id]) continue;
      const files = (await listOrNull($, joinPath(base, id))) || [];
      const errors = files.filter((f) => f && compat.isErrorFile(f.name)).length;
      const tripped = files.some((f) => f && f.name === 'tripped.json') ? compat.parseRecord(await readOrNull($, joinPath(base, id, 'tripped.json')), id) : null;
      c.breakers[id] = { errors, tripped };
    }
  }
  st.compat = c;
  return c;
}

// The state of one component now (sync, from what loadCompat read and this load's own trips).
export function compState(st, id, cfg) {
  const sid = st.compat.sid || lastSessionId;
  const own = st.trips.get(failKey(sid, id)) || null;
  const filed = st.compat.breakers[id] || null;
  return compat.componentState({
    id,
    version: st.engineVersion || null,
    verdicts: st.compat.verdicts[id] || {},
    breaker: { tripped: own || (filed && filed.tripped) || null },
    safe: !!cfg && safeMode(cfg),
    trustNew: !!(cfg && cfg.compat && cfg.compat.trustNewVersions === true),
    nowMs: clock(),
  });
}
export const compOn = (st, id, cfg) => compState(st, id, cfg).on;

// One failure of a component in this session: counted at once (the breaker acts in this load without
// waiting for the disk), recorded as a file of its own in the background. `invariant`: a local check
// before answering failed: off at once.
export function noteFailure($, st, id, err, invariant = false) {
  try {
    if (!compat.COMPONENTS[id]) return null;
    const sid = lastSessionId || st.compat.sid || null;
    const key = failKey(sid, id);
    const filed = st.compat.sid === sid && st.compat.breakers[id] ? st.compat.breakers[id].errors : 0;
    const own = st.failures.get(key) || 0;
    st.failures.set(key, own + 1);
    const code = compat.errorCode(err);
    const b = compat.breakerAfter(id, own + filed, invariant);
    let trip = null;
    if (b.trip && !st.trips.has(key)) {
      trip = compat.makeBreakerTrip({ id, session: sid || 'none', nowMs: clock(), errors: b.errors, reason: invariant ? `invariant:${code}` : code });
      st.trips.set(key, trip);
    }
    if (st.dataDir) void persistFailure($, st, sid, id, code, trip);
    return trip;
  } catch (e) {
    return null;
  }
}

async function writeBounded($, file, text) {
  return bounded($, Promise.resolve().then(() => $.fs.write(file, text)), LOG_MS);
}

async function persistFailure($, st, sid, id, code, trip) {
  try {
    const at = clock();
    await writeBounded($, joinPath(compat.breakerDir(st.dataDir, sid || 'none', id), compat.errorFileName(at, `${st.loadId}${++st.errSeq}`)), JSON.stringify({ v: compat.COMPAT_SCHEMA, code, atMs: at }));
    if (!trip) return;
    await writeBounded($, compat.breakerTripPath(st.dataDir, sid || 'none', id), JSON.stringify(trip));
    await writeBounded($, compat.noticePath(st.dataDir, at, id), JSON.stringify(compat.makeNotice({ id, scope: 'session', version: st.engineVersion || null, session: sid, reason: trip.reason, nowMs: at })));
    await bounded($, writeLog($, st, event(sid, null, null, 'breaker', 'tripped', { componentId: id, errors: trip.errors, reason: trip.reason, until: new Date(trip.untilMs).toISOString() })), LOG_MS);
  } catch (e) {
    // the breaker still holds in this load
  }
}

// A verify-on-first-use result for a component (PLAN §9 R4): `result` 'pass', 'fail' or null (cannot tell:
// nothing recorded, never counted as passed). A pass is recorded only where nothing settled the component
// (not in the table, no earlier verdict); a failure always: class B (`onFail: trip`) is off for this
// session at once and on this version until the trip expires or the doctor resets it; class A is marked
// not-effective (inert on failure: stats and the doctor say so). Once per component per load.
// B8 review F1: on a version the compat table lists the component as known good on, a failed check tells
// about this session (its settings, its endpoint), not the version: a tripping component is off for THIS
// SESSION only (the session breaker), a reporting one is reported for this session only; no version
// verdict is ever written there. Every component (B7's included) goes through here.
export async function canary($, st, id, result, check, cfg) {
  try {
    if (result !== 'pass' && result !== 'fail') return null;
    const c = compat.COMPONENTS[id];
    if (!c || !st.dataDir || st.canaryDone.has(id)) return null;
    st.canaryDone.add(id);
    const version = await bounded($, engineVer($, st), LOG_MS);
    if (version === TIMED_OUT) return null;
    await bounded($, loadCompat($, st, clock()), PLAN_MS);
    const state = compState(st, id, cfg || st.cfg);
    const sid = lastSessionId || st.compat.sid || null;
    const now = clock();
    const log = (action, fields) => bounded($, writeLog($, st, event(sid, null, null, 'canary', action, { componentId: id, version: version || null, check: compat.codeOf(check), ...fields })), LOG_MS);
    if (result === 'pass') {
      if (!compat.needsVerdict(state) || !version) return null;
      const rec = compat.makeVerdict({ id, version, verdict: 'verified', nowMs: now, session: sid, check });
      await writeBounded($, compat.verdictPath(st.dataDir, version, id, 'verified'), JSON.stringify(rec));
      (st.compat.verdicts[id] = st.compat.verdicts[id] || {}).verified = rec;
      await log('verified', { was: state.status });
      return rec;
    }
    if (version && compat.knownGood(version, id)) {
      if (c.onFail === 'trip') {
        noteFailure($, st, id, { code: compat.codeOf(check) }, true);
        await log('tripped', { scope: 'session', until: null });
        return 'tripped';
      }
      await log('not-effective', { scope: 'session' });
      return 'not-effective';
    }
    if (c.onFail === 'trip') {
      noteFailure($, st, id, { code: compat.codeOf(check) }, true);
      if (version) {
        const rec = compat.makeVerdict({ id, version, verdict: 'tripped', nowMs: now, session: sid, check, reason: 'check-failed' });
        await writeBounded($, compat.verdictPath(st.dataDir, version, id, 'tripped'), JSON.stringify(rec));
        await writeBounded($, compat.noticePath(st.dataDir, now + 1, id), JSON.stringify(compat.makeNotice({ id, scope: 'version', version, session: sid, reason: compat.codeOf(check), nowMs: now })));
        (st.compat.verdicts[id] = st.compat.verdicts[id] || {}).tripped = rec;
      }
      await log('tripped', { until: version ? new Date(now + compat.VERSION_TRIP_MS).toISOString() : null });
      return 'tripped';
    }
    if (version) {
      const rec = compat.makeVerdict({ id, version, verdict: 'not-effective', nowMs: now, session: sid, check, reason: 'check-failed' });
      await writeBounded($, compat.verdictPath(st.dataDir, version, id, 'not-effective'), JSON.stringify(rec));
      (st.compat.verdicts[id] = st.compat.verdicts[id] || {})['not-effective'] = rec;
    }
    await log('not-effective', {});
    return 'not-effective';
  } catch (e) {
    return null;
  }
}

// Test seam: the reliability state of this load.
export function reliabilityStateForTest() {
  return { compat: st.compat, failures: st.failures, trips: st.trips, canaryDone: st.canaryDone, engineVersion: st.engineVersion };
}

// ---------------------------------------------------------------- telemetry v2

// Whether records are kept: the plugin is not disabled (the kill switch) and `telemetry.enabled` and
// `telemetry.perRequest` are on. Profile `off` keeps them (levers off, telemetry on: the untreated
// baseline the stats compare against; every record names its profile).
export function telemetryWanted(cfg) {
  return !!(cfg && !cfg.disabled && cfg.telemetry && cfg.telemetry.enabled !== false && cfg.telemetry.perRequest !== false);
}

// Telemetry is off by a config read within its cache time (B5 review F13: a stale "off" lets the record
// through to telEmit, which reads the config again and drops it if still off).
function telemetryOffNow(st) {
  return !!(st.cfg && !telemetryWanted(st.cfg) && clock() - st.cfgAt < CONFIG_TTL_MS);
}

// The kind of the loop a request belongs to, as this load knows it.
function loopInfo(st, e) {
  if (!e || typeof e.agentId !== 'string' || e.agentId === '') return { kind: st.mainKind || 'main', type: null, name: null };
  // B9b: this plugin's own keep-alive fork.
  if (st.ka && st.ka.forks.has(e.agentId)) return { kind: 'keepalive-fork', type: 'fork', name: null };
  const a = st.agents.get(e.agentId);
  return a ? { kind: a.kind || a.group || null, type: a.type || null, name: a.name || null } : { kind: null, type: null, name: null };
}

// After a model request: its `req` record, built here (synchronous, from the step's input and result),
// pushed and written in the background. Never awaited by the request path.
export function telemetryStep($, st, e, result, startMs, endMs, effortAsked) {
  if (telemetryOffNow(st)) return null;
  const tel = telState(st);
  const key = e && typeof e.agentId === 'string' && e.agentId !== '' ? e.agentId : 'main';
  const spillDirs = st.dataDir ? [joinPath(st.dataDir, 'spill')] : [];
  const { rec, next } = reqRecord({
    e,
    result,
    startMs,
    endMs,
    session: lastSessionId,
    load: st.loadId,
    agent: loopInfo(st, e),
    prev: tel.agents.get(key) || null,
    models: st.cfg ? st.cfg.models : null,
    profile: st.cfg ? st.cfg.profile : null,
    spillDirs,
    effortAsked,
    salt: st.salt || '',
  });
  tel.agents.set(key, next);
  return telEmit($, st, rec);
}

// After a spawn: its `spawn` record. The prompt is looked at only here, for the chars it shares with the
// spawn prompts this session sent before (hashes of fixed windows, kept in memory); it is never kept.
export function telemetrySpawn($, st, e, r, now) {
  if (telemetryOffNow(st)) return null;
  if (!r || typeof r.agentId !== 'string') return null;
  const tel = telState(st);
  const sid = lastSessionId || 'none';
  if (!tel.seen.has(sid)) tel.seen.set(sid, new Set());
  const shared = e && typeof e.prompt === 'string' && !e.resume ? sharedPromptChars(e.prompt, tel.seen.get(sid)) : null;
  return telEmit($, st, spawnRecord({ e, result: r, ts: now, session: lastSessionId, load: st.loadId, kind: spawnKind(e), shared }));
}

// session.measure: the rate-limit percentages and the session cost (PLAN §8 G5).
export function telemetryLimits($, st, e, now) {
  if (telemetryOffNow(st)) return null;
  return telEmit($, st, limitsRecord({ e, ts: now, session: lastSessionId, load: st.loadId }));
}

// Pushes one record and writes in the background. Resolves when this record's write attempt is over
// (tests await it; the hooks never do). Never rejects.
async function telEmit($, st, rec) {
  const tel0 = telState(st);
  // (0.4.0: counted while in flight, so the test flush can wait for a record still deciding whether telemetry is on.)
  tel0.inflight = (tel0.inflight || 0) + 1;
  try {
    const tel = telState(st);
    // B5 review F13: switched back on, the writer takes records again. The config is re-read here when its
    // cache is stale (this runs in the background: no request waits for it).
    if (tel.off) {
      const cfg = st.cfg && clock() - st.cfgAt < CONFIG_TTL_MS ? st.cfg : await bounded($, getConfig($, st, clock()), PLAN_MS);
      if (cfg && cfg !== TIMED_OUT && telemetryWanted(cfg)) tel.off = false;
    }
    if (tel.off) return;
    // B8: this session's breaker (or a trip of this version) stops the records (counted as dropped).
    if (st.cfg && !compOn(st, 'telemetry', st.cfg)) {
      tel.sink.dropped++;
      return;
    }
    if (!rec.session) {
      const sid = await bounded($, sessionId($), LOG_MS);
      if (typeof sid === 'string' && sid !== '') rec.session = sid;
    }
    sinkPush(tel.sink, rec.session, boundLine(rec));
    await telFlush($, st);
  } catch (err) {
    // telemetry never fails anything
  } finally {
    tel0.inflight--;
  }
}

const WRITE_OK = Symbol('written');

// Writes what the sink holds: one write in flight at a time (later records coalesce into the next pass),
// each write bounded (LIMITS.writeMs), the config read (cached) decides whether anything is kept. A write
// that fails or hangs is a failure; the first one of a load is logged, and after LIMITS.writeFailuresTrip in
// a row the writer trips for the load (`telemetry/tripped`, an error event), dropping what it held.
async function telFlush($, st) {
  const tel = telState(st);
  const sink = tel.sink;
  if (sink.writing) {
    sink.dirty = true;
    return;
  }
  sink.writing = true;
  try {
    do {
      sink.dirty = false;
      const cfg = st.cfg && clock() - st.cfgAt < CONFIG_TTL_MS ? st.cfg : await bounded($, getConfig($, st, clock()), PLAN_MS);
      if (!cfg || cfg === TIMED_OUT) return;
      if (!telemetryWanted(cfg)) {
        tel.off = true;
        sink.dropped += sink.unwritten;
        sink.unwritten = 0;
        sink.parts = [];
        return;
      }
      if (!st.dataDir) return;
      for (const { part, text } of sinkPending(sink)) {
        const count = part.lines.length;
        const file = partFile(st.dataDir, part, st.loadId, joinPath, shortId);
        let outcome;
        try {
          outcome = await bounded($, Promise.resolve().then(() => $.fs.write(file, text)).then(() => WRITE_OK), TEL.writeMs);
        } catch (err) {
          outcome = err;
        }
        if (outcome === WRITE_OK) {
          sinkWritten(sink, part, count);
          continue;
        }
        // B5 review F6: only a code is kept (EACCES, ENOSPC, timeout, write-failed): an error's message or
        // stack can name a path; neither reaches the log.
        const code = failureCode(outcome === TIMED_OUT ? 'timeout' : outcome);
        const tripped = sinkFailed(sink, code);
        if (!tel.errorLogged) {
          tel.errorLogged = true;
          await bounded($, writeLog($, st, event(lastSessionId, null, null, 'error', 'telemetry.write', { code })), LOG_MS);
        }
        if (tripped) {
          noteFailure($, st, 'telemetry', { code }, true);
          await bounded($, writeLog($, st, event(lastSessionId, null, null, 'telemetry', 'tripped', { reason: sink.tripReason, failedWrites: sink.failedWrites, dropped: sink.dropped, records: sink.records })), LOG_MS);
          await bounded($, writeLog($, st, event(lastSessionId, null, null, 'error', 'telemetry', { code: sink.tripReason, failedWrites: sink.failedWrites })), LOG_MS);
        }
        break;
      }
    } while (sink.dirty && !sink.tripped);
  } finally {
    sink.writing = false;
  }
}

// Test seam: waits until the background writes are done (bounded).
export async function flushTelemetryForTest($) {
  for (let i = 0; i < 50; i++) {
    const tel = telState(st);
    if (!tel.sink.writing && !(tel.inflight > 0)) {
      await telFlush($, st);
      if (!tel.sink.writing) return tel.sink;
    }
    await new Promise((r) => setTimeout(r, 2));
  }
  return telState(st).sink;
}

export function telemetryStateForTest() {
  return telState(st);
}

const timedOut = (ms, what) => new Error(`timed out after ${ms} ms; ${what}`);

let st = createState();
let clock = () => Date.now();

// Test seam: fresh state and an injectable clock.
export function resetForTest(nowFn) {
  st = createState();
  clock = nowFn || (() => Date.now());
  return st;
}

let spawnSeq = 0;

// Failures before `next` are only noted there and logged after it returns, so a hung `$` holds a
// request or a spawn for at most the deadline (PLAN_MS), never the deadline plus the logging.
async function onSpawn($, e, next) {
  // B9b: this plugin's own keep-alive fork passes by identity and is no agent of the ledger (it takes no turn of
  // its own; its requests are the ping's cost, its report is consumed).
  if (isKaForkSpawn(e)) {
    const r0 = await next(e);
    try {
      if (r0 && typeof r0.agentId === 'string' && r0.agentId !== '') kaForkEntry(r0.agentId, typeof e.parentAgentId === 'string' ? e.parentAgentId : null, $);
    } catch (err) {
      // the ping then reports no usage
    }
    return r0;
  }
  const spawnId = (e && typeof e.tool_use_id === 'string' && e.tool_use_id) || `spawn${Date.now().toString(36)}${++spawnSeq}`;
  let pendingFile = null;
  let failed = null;
  const guard = { expired: false };
  try {
    const p = await bounded($, recordPending($, st, e, clock(), spawnId, guard), PLAN_MS);
    if (p === TIMED_OUT) {
      guard.expired = true;
      failed = timedOut(PLAN_MS, 'spawn sent unchanged');
    } else pendingFile = p;
  } catch (err) {
    failed = err;
  }
  // B9c (opt-in): a subagent resumed after its cache lapsed gets the cold cut before its first request.
  let coldD = null;
  try {
    const target = e && e.resume && typeof e.resume.agentId === 'string' && e.resume.agentId !== '' ? e.resume.agentId : null;
    if (target && st.cold && !st.cold.pending) {
      const cg = { expired: false };
      // 0.4.0 item 5 (verify P14 s1): a subagent the plugin stubbed gets its originals back at a resume by
      // SendMessage: its recorded results are stubbed again before its first request.
      const rs = await bounded($, restubArmAgent($, target, cg), COLD_ARM_MS);
      if (rs === TIMED_OUT) cg.expired = true;
      if (rs && rs !== TIMED_OUT && rs.arm) {
        coldD = { quiet: true };
        st.life.events.push(coldLog(target, 'restub-armed', { via: 'agent.spawn', ids: rs.ids, window: cold.COLD_WINDOW }));
      } else if (rs && rs !== TIMED_OUT && rs.firstCheck) {
        // (the re-stub waits for the agent's next automatic check, the window lowered for it after a response: no
        // cold cut on top of it)
        coldD = { quiet: true };
        st.life.events.push(coldLog(target, 'restub-first-check', { reason: rs.reason, ids: rs.ids }));
      } else if (rs && rs !== TIMED_OUT && rs.reason) st.life.events.push(coldLog(target, 'restub-not-armed', { reason: rs.reason }));
    }
    if (target && st.cold && !st.cold.pending && !(coldD && coldD.quiet)) {
      const cg = { expired: false };
      coldD = await bounded($, coldArm($, target, { via: 'agent.spawn', midTurn: false, command: false }, cg), COLD_ARM_MS);
      if (coldD === TIMED_OUT) {
        cg.expired = true;
        coldD = null;
      }
      if (coldD && coldD.arm) st.life.events.push(coldLog(target, 'cold-armed', { via: 'agent.spawn', ctx: coldD.facts.ctx, idleMs: coldD.facts.idleMs, ttl: coldD.facts.ttl, window: cold.COLD_WINDOW, rule: coldD.rule || null }));
      else if (coldD && !coldD.quiet) st.life.events.push(coldLog(target, 'cold-not-armed', { reason: coldD.reason, rule: coldD.rule || null }));
    }
  } catch (err) {
    coldD = null;
  }
  const r = await next(e);
  try {
    // 0.4.0 item 3 verify-on-first-use: a spawn whose Agent call this load rewrote starts in the foreground (pass).
    // One that still starts in the background cannot tell (its definition may force the background).
    const rw = e && typeof e.tool_use_id === 'string' ? st.fg.rewritten.get(e.tool_use_id) : null;
    if (rw) {
      st.fg.rewritten.delete(e.tool_use_id);
      if (e.background === false && r && typeof r === 'object' && !r.deny) void canary($, st, 'foreground', 'pass', 'spawn-foreground', st.cfg);
    }
  } catch (err) {
    // the check only
  }
  try {
    // B6: the agent's facts are known before its first tool.offer (synchronously, no `$` call).
    noteSpawned(st, e, r);
  } catch (err) {
    // the diet then treats the agent as unknown (no removal)
  }
  try {
    // B9: the agent's ledger record and the handoff its prompt declares (sync).
    lifeSpawn(st, e, r);
  } catch (err) {
    // the ledger misses this spawn; $.agent.list() fills it later
  }
  try {
    telemetrySpawn($, st, e, r, clock());
  } catch (err) {
    // telemetry never fails a spawn
  }
  try {
    if (failed) await logError($, st, 'agent.spawn.pending', failed);
    const after = async () => {
      if (st.dataDir && st.life.restored !== lastSessionId) await lifeRestore($, st);
      await lifeFlushEvents($, st);
      lifeMirror($, st, true);
      await recordSpawn($, st, e, r, clock());
      // The agent's own record now answers for it; its pending record no longer counts.
      if (pendingFile) await $.fs.write(pendingFile, JSON.stringify({ resolved: r && r.agentId ? r.agentId : 'none', at: new Date(clock()).toISOString() }));
    };
    if ((await bounded($, after(), AFTER_MS)) === TIMED_OUT) await logError($, st, 'agent.spawn', timedOut(AFTER_MS, 'spawn result returned unchanged'));
  } catch (err) {
    await logError($, st, 'agent.spawn', err);
  }
  return r;
}

// session.start: the switches are decided and set before `next` (the first session.start is awaited
// before the first prompt, so they are in force for the first request), within SESSION_MS; the
// heartbeat and the log follow after `next`. Nothing here changes the event or the result.
async function onSessionStart($, e, next) {
  let plan = null;
  let failed = null;
  const guard = { expired: false };
  try {
    plan = await bounded($, applySession($, st, e, clock(), guard), SESSION_MS);
    if (plan === TIMED_OUT) {
      guard.expired = true;
      plan = st.sessionPlan;
      failed = timedOut(SESSION_MS, 'session started; switches not yet set were left out');
      // The sets not reached are not sent (guard), so not in force; the one in flight stays `pending`.
      for (const d of plan ? plan.decisions : []) {
        if ((d.action === 'set' || d.action === 're-set') && d.result === undefined) {
          d.result = 'not-set';
          d.note = 'the session-start deadline passed first';
        }
      }
    }
  } catch (err) {
    plan = st.sessionPlan;
    failed = err;
  }
  const r = await next(e);
  try {
    // 0.4.6 item 1: the way out for a command its turn's interrupt killed (one loop per load).
    outsideArm($);
  } catch (err) {
    // the commands then answer an interrupt with the terminal line
  }
  try {
    // B7: an interactive resume of a session whose main loop was stubbed gets the stubs back (R2-10).
    const rs = await bounded($, restubAtResume($, e), RESTUB_MS + AFTER_MS);
    if (rs === TIMED_OUT) await logError($, st, 'session.compact', timedOut(RESTUB_MS + AFTER_MS, 'not re-stubbed'));
    else if (rs) await bounded($, writeLog($, st, event(lastSessionId, null, null, 'compaction', 'restub-at-resume', rs)), LOG_MS);
  } catch (err) {
    await logError($, st, 'session.compact', err);
  }
  try {
    if (failed) await logError($, st, 'session.start', failed);
    if ((await bounded($, afterSession($, st, plan, failed), AFTER_MS)) === TIMED_OUT) await logError($, st, 'session.start.after', timedOut(AFTER_MS, 'heartbeat or log not written'));
  } catch (err) {
    await logError($, st, 'session.start.after', err);
  }
  try {
    // B9b: a reload of the mod in the same interactive process: the main loop's open idle period is armed again
    // (its pings so far are in the session's keep-alive state file: the budget holds across the reload).
    if (st.sessionPlan && st.sessionPlan.reload && st.mainKind === 'main-interactive') {
      void bounded($, kaAfterReload($), KA_ARM_MS).then(
        () => bounded($, lifeFlushEvents($, st), AFTER_MS),
        (err) => logError($, st, 'keepalive', err),
      );
    }
  } catch (err) {
    // keep-alive only
  }
  return r;
}

async function kaAfterReload($) {
  if (st.dataDir && st.life.restored !== lastSessionId) await lifeRestore($, st);
  await kaRestore($);
  const rec = st.life.ledger.agents.get('main');
  if (!rec || rec.inFlight || rec.status === 'running' || typeof rec.lastAt !== 'number') return null;
  const idle = st.ka.idles.get('main');
  if (idle && idle.key === rec.lastAt) return kaArm($, 'main', 'reload');
  return kaBeginIdle($, 'main');
}

// /usage-saver:profile, served by the mod. Claude Code substitutes a command's arguments
// into its markdown before it runs the `!` lines, so arguments holding a line equal to a heredoc delimiter
// ran shell text (probe: a `touch` in the arguments ran). Here the arguments never meet a
// shell: the script runs by its argument vector (`$.process.run`, no shell) and reads them on stdin,
// verbatim. Answering without `next` runs no markdown at all; every other command passes unchanged.
// commands/profile.md stays as the fallback for a session where the mod is not loaded: it takes no
// arguments into a `!` line.
export const PROFILE_COMMAND = 'usage-saver:profile';
const COMMAND_MS = 20000;

// 0.4.6 item 1: what a served command runs (argv, init) is worked out once (plain data); runJob runs it by the `$`
// of the hook, or of the outside loop when the turn's signal killed the first run.
function processJob(argv, init) {
  return { argv, init };
}

async function runJob($, job) {
  const r = await $.process.run(job.argv, job.init);
  const out = [r && r.stdout, r && r.stderr].filter((x) => typeof x === 'string' && x.trim() !== '').join('\n').replace(/\s+$/, '');
  const code = r && Number.isInteger(r.exitCode) && r.exitCode >= 0 && r.exitCode <= 255 ? r.exitCode : 1;
  return { argv: job.argv, text: out || '(no output)', exitCode: code };
}

async function profileJob($, args) {
  const he = await $.process.hookEnv();
  const env = he && typeof he === 'object' ? he : {};
  const argv = ['node', joinPath($.plugin.root, 'scripts', 'profile.mjs')];
  if (typeof env.CLAUDE_PLUGIN_DATA === 'string' && env.CLAUDE_PLUGIN_DATA !== '') argv.push('--plugin-data', env.CLAUDE_PLUGIN_DATA);
  argv.push('--args-stdin');
  return processJob(argv, { stdin: typeof args === 'string' ? args : '', env, timeoutMs: COMMAND_MS });
}

export async function runProfileCommand($, args) {
  return runJob($, await profileJob($, args));
}

// /usage-saver:stats, served the same way: no shell, the arguments verbatim on stdin, this session's
// id as the default session. A report over a long session may take a while: 60 s.
export const STATS_COMMAND = 'usage-saver:stats';
const STATS_MS = 60000;

async function statsJob($, args) {
  const he = await $.process.hookEnv();
  const env = he && typeof he === 'object' ? he : {};
  const argv = ['node', joinPath($.plugin.root, 'scripts', 'stats.mjs')];
  if (typeof env.CLAUDE_PLUGIN_DATA === 'string' && env.CLAUDE_PLUGIN_DATA !== '') argv.push('--plugin-data', env.CLAUDE_PLUGIN_DATA);
  let sid = null;
  try {
    sid = await $.session.id();
  } catch (err) {
    sid = lastSessionId;
  }
  if (typeof sid === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(sid)) argv.push('--current-session', sid);
  argv.push('--args-stdin');
  return processJob(argv, { stdin: typeof args === 'string' ? args : '', env, timeoutMs: STATS_MS });
}

export async function runStatsCommand($, args) {
  return runJob($, await statsJob($, args));
}

// /usage-saver:doctor (B8, PLAN §9 R5), served the same way: no shell, no model call, the arguments
// verbatim on stdin; the doctor gets this session's id and the engine version (hooks cannot ask for it).
export const DOCTOR_COMMAND = 'usage-saver:doctor';
const DOCTOR_MS = 15000;

async function doctorJob($, args) {
  const he = await $.process.hookEnv();
  const env = he && typeof he === 'object' ? he : {};
  const argv = ['node', joinPath($.plugin.root, 'scripts', 'doctor.mjs')];
  if (typeof env.CLAUDE_PLUGIN_DATA === 'string' && env.CLAUDE_PLUGIN_DATA !== '') argv.push('--plugin-data', env.CLAUDE_PLUGIN_DATA);
  let sid = null;
  try {
    sid = await $.session.id();
  } catch (err) {
    sid = lastSessionId;
  }
  if (typeof sid === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(sid)) argv.push('--current-session', sid);
  const v = await bounded($, engineVer($, st), LOG_MS);
  if (typeof v === 'string' && compat.versionKey(v) === v) argv.push('--engine-version', v);
  argv.push('--served', '--args-stdin');
  return processJob(argv, { stdin: typeof args === 'string' ? args : '', env, timeoutMs: DOCTOR_MS });
}

export async function runDoctorCommand($, args) {
  return runJob($, await doctorJob($, args));
}

// B8 review F3: `/usage-saver:doctor reset <component ...> | --all` run inside the session also clears what
// this load holds in memory for those components (its own trips and failure counts, the verdicts it cached,
// the once-per-load check), so the doctor's "acts again for new agents and new results" holds in this
// session too. Only after the doctor's reset ran (exit 0). Returns the ids cleared.
export function resetInMemory(st, args) {
  const words = typeof args === 'string' ? args.trim().split(/\s+/).filter(Boolean) : [];
  const action = words.find((w) => !w.startsWith('-'));
  if (action !== 'reset') return [];
  const ids = words.includes('--all') ? [...compat.COMPONENT_IDS] : words.filter((w) => compat.COMPONENTS[w]);
  for (const id of ids) {
    for (const map of [st.trips, st.failures]) for (const k of [...map.keys()]) if (k.endsWith(`|${id}`)) map.delete(k);
    st.canaryDone.delete(id);
    if (st.compat && st.compat.verdicts) delete st.compat.verdicts[id];
  }
  if (ids.length && st.compat) st.compat.at = -Infinity;
  return ids;
}

// 0.4.6 item 1 (the long-session replay: `/usage-saver:stats` died 4.6 s after its start with "$.process.run(node)
// aborted"): a command runs under the signal of the turn that dispatched it, and every `$` call of its hook dies
// with that turn (an interrupt; a command dequeued mid-turn shares the turn's fate). The engine's process.run has
// no signal option (ProcessRunInit is cwd, env, stdin, timeoutMs). A loop started by session.start (outsideLoop)
// belongs to no turn: what it runs lives on (probe b46/pr1 on 2.1.332, an Escape 2.5 s into a 6 s run: the hook's
// own run and one from its $.clock.after died, the loop's finished; also after /clear). The hook still runs the
// command itself first: its budget clock stops while its own `$` call is in flight, while a wait on the loop is
// its own time (the engine skips it at 10 s). Only when the turn's signal killed that run does the loop run it
// once more; the hook waits for it at most CMD_GRACE_MS from the interrupt (the engine drops a hook still running
// 5 s after it, lingerMs), else it answers with the file the loop writes the output to.
export const CMD_GRACE_MS = 4000;

function outsideArm($) {
  const o = st.outside;
  if (o.armed) return;
  o.armed = true;
  void outsideLoop($, o);
}

async function outsideLoop($, o) {
  try {
    for (;;) {
      while (!o.jobs.length) await new Promise((resolve) => (o.wake = resolve));
      const j = o.jobs.shift();
      void outsideRun($, o, j);
    }
  } finally {
    o.armed = false;
  }
}

async function outsideRun($, o, j) {
  const t0 = clock();
  let r = null;
  let failed = null;
  try {
    r = await serveSpec($, j.which, j.spec);
  } catch (err) {
    failed = err;
    // The loop's own calls cut as well: it is no way out any more (the next load arms a new one).
    if (isBareAbort(err)) o.armed = false;
  }
  o.runs++;
  const text = r && typeof r.text === 'string' ? r.text : `usage-saver: /usage-saver:${j.which} could not run (${clip(String(failed && failed.message ? failed.message : failed), 200)}).`;
  if (j.file) {
    try {
      await $.fs.write(j.file, `usage-saver /usage-saver:${j.which} - run outside the interrupted turn, finished ${new Date().toISOString()}${lastSessionId ? ` (session ${lastSessionId})` : ''}\n\n${text}\n`);
    } catch (err) {
      // the answer, if still awaited, carries the text
    }
  }
  try {
    await writeLog($, st, event(lastSessionId, null, null, 'command', 'outside-turn', { command: j.which, ms: clock() - t0, ok: !failed, exitCode: r && Number.isInteger(r.exitCode) ? r.exitCode : null, file: j.file ? baseName(String(j.file)) : null }));
  } catch (err) {
    // logging only
  }
  if (failed) j.reject(failed);
  else j.resolve(r);
}

// "aborted" alone is what the engine's process.run throws when the CALLER's signal aborts; its own timeout says
// "aborted: still running after <N>ms" (2.1.332, a replay of long sessions).
function isBareAbort(err) {
  const m = String(err && err.message ? err.message : err);
  return /(^|\s)aborted$/.test(m.trim());
}

function interruptedAnswer($, which, file) {
  const script = joinPath($.plugin.root, 'scripts', which === 'handoff' ? 'agents.mjs' : `${which}.mjs`);
  const terminal = `node ${script}${which === 'handoff' ? ' handoff <agent>' : ' <arguments>'}`;
  // The engine heads a served answer with the plugin's name: no prefix of its own.
  const text = file
    ? `the turn was interrupted while /usage-saver:${which} ran, so it runs again outside the turn: its output will be in ${file} in a few seconds. Or run it in a terminal: ${terminal}`
    : `the turn was interrupted while /usage-saver:${which} ran, which stopped it. Run it again when the session is idle, or in a terminal: ${terminal}`;
  return { text, isTextDisplayOnly: true, exitCode: 1, interrupted: true };
}

// 0.4.6 fix 1 (RR F1): a command that changes files (a profile write action, doctor reset) cut by the interrupt may
// or may not have written: it is not run again (an Escape meant to cancel it is not overridden); the person checks.
function interruptedWriteAnswer($, which) {
  const check = which === 'doctor' ? '/usage-saver:doctor' : `/usage-saver:${which} show`;
  return { text: `the turn was interrupted while /usage-saver:${which} ran, which changes files, so it is not run again: the cut run may or may not have changed them. Check with ${check} before re-running it.`, isTextDisplayOnly: true, exitCode: 1, interrupted: true };
}

// One served command by a `$`: `spec` is plain data, `{ args }` (agents, handoff: answered in this module) or
// `{ args, job }` (profile, stats, doctor, audit: a script; `job` worked out by the first run's `$`, else here).
async function serveSpec($, which, spec) {
  if (which === 'agents') return serveAgents($, spec.args);
  if (which === 'handoff') return serveHandoff($, spec.args);
  if (!spec.job) spec.job = await jobFor($, which, spec.args);
  return runJob($, spec.job);
}

function jobFor($, which, args) {
  if (which === 'profile') return profileJob($, args);
  if (which === 'stats') return statsJob($, args);
  if (which === 'audit') return auditJob($, args);
  return doctorJob($, args);
}

// Serves `spec` for the hook; when the turn's signal killed it (a rejection: the hook's run, or an in-process view's
// engine list read, failed under it), once more by the outside loop. Resolves the answer, or `interruptedAnswer(...)`
// (interrupted: true). Any other failure rejects as before.
// 0.4.6 fix 1 (RR F1): a run that finished is the answer even when the signal aborted meanwhile (it was thrown away
// and run again: a write ran twice); a command that changes files is never run again after an interrupt.
export async function outsideTurn($, signal, which, spec) {
  let abortAt = null;
  const onAbort = () => {
    if (abortAt === null) abortAt = clock();
  };
  const listens = !!(signal && typeof signal.addEventListener === 'function');
  try {
    if (signal && signal.aborted) onAbort();
    else if (listens) signal.addEventListener('abort', onAbort, { once: true });
  } catch (err) {
    // no signal to follow: a bare "aborted" still counts
  }
  try {
    return await serveSpec($, which, spec);
  } catch (err) {
    if (abortAt === null && !isBareAbort(err)) throw err;
    if (abortAt === null) abortAt = clock();
  } finally {
    try {
      if (listens) signal.removeEventListener('abort', onAbort);
    } catch (err) {
      // nothing to remove
    }
  }
  if (commandWrites(which, spec && spec.args)) return interruptedWriteAnswer($, which);
  const o = st.outside;
  if (!o.armed) return interruptedAnswer($, which, null);
  const file = st.dataDir ? joinPath(st.dataDir, 'commands', `${which}.txt`) : null;
  const job = new Promise((resolve, reject) => {
    o.jobs.push({ which, spec, file, resolve, reject });
    if (o.wake) {
      const w = o.wake;
      o.wake = null;
      w();
    }
  });
  job.then(null, () => null);
  const wait = Math.max(1, CMD_GRACE_MS - Math.max(0, clock() - abortAt));
  let r;
  try {
    r = await bounded($, job, wait);
  } catch (err) {
    return interruptedAnswer($, which, null);
  }
  return r === TIMED_OUT ? interruptedAnswer($, which, file) : r;
}

async function onCommand($, e, next) {
  const which = e && e.command === PROFILE_COMMAND ? 'profile' : e && e.command === STATS_COMMAND ? 'stats' : e && e.command === DOCTOR_COMMAND ? 'doctor' : e && e.command === AGENTS_COMMAND ? 'agents' : e && e.command === HANDOFF_COMMAND ? 'handoff' : e && e.command === AUDIT_COMMAND ? 'audit' : null;
  if (!which) {
    // I5: the person types `/autocompact <value>` while the plugin's own window is in force: it steps back first, so Claude Code
    // applies the value as it would without the plugin (the variable would answer "set and takes precedence"). Fails open.
    if (e && e.command === 'autocompact' && typeof e.args === 'string' && e.args.trim() !== '') {
      // The handler's own guard: once it stops waiting, a step-back that has not yet unset anything is cancelled (Claude Code has
      // already answered the command by then); one whose unset has happened finishes its bookkeeping.
      const guard = { expired: false };
      try {
        await bounded($, autocompactStepBack($, guard), LOG_MS);
      } catch (err) {
        // the command runs as it would without the plugin
      }
      guard.expired = true;
    }
    return next(e);
  }
  let signal = null;
  try {
    signal = next && next.signal ? next.signal : null;
  } catch (err) {
    signal = null;
  }
  // B9: the agents table and the successor prompt are for the model too (the lead reads sizes from them, and
  // spawns the successor itself); the audit is a report for the person, as stats.
  if (which === 'agents' || which === 'handoff') {
    try {
      const r = await outsideTurn($, signal, which, { args: e.args });
      if (r.interrupted) return { text: r.text, isTextDisplayOnly: true, exitCode: r.exitCode };
      // The engine heads a served answer with the plugin's name: the text's own prefix would repeat it.
      return { text: r.text.replace(/^usage-saver:? /, ''), exitCode: r.exitCode };
    } catch (err) {
      await logError($, st, 'command.run', err);
      return { text: `usage-saver: /${e.command} could not run (${clip(String(err && err.message ? err.message : err), 200)}). In a terminal: node ${joinPath($.plugin.root, 'scripts', 'agents.mjs')}${which === 'handoff' ? ' handoff <agent>' : ''}`, isTextDisplayOnly: true, exitCode: 1 };
    }
  }
  try {
    // What to run is worked out by the hook's `$` once; a run again outside the turn reuses it (or works it out
    // there when the interrupt came first).
    const r = await outsideTurn($, signal, which, { args: e.args, job: null });
    if (r.interrupted) return { text: r.text, isTextDisplayOnly: true, exitCode: r.exitCode };
    if (which === 'doctor' && r.exitCode === 0) {
      try {
        resetInMemory(st, e.args);
      } catch (err) {
        // the files are reset; this load catches up when its cache expires
      }
    }
    return { text: r.text, isTextDisplayOnly: true, exitCode: r.exitCode };
  } catch (err) {
    await logError($, st, 'command.run', err);
    return {
      text: `usage-saver: /${e.command} could not run (${clip(String(err && err.message ? err.message : err), 200)}). Nothing ran through a shell. In a terminal: node ${joinPath($.plugin.root, 'scripts', `${which}.mjs`)} <arguments>`,
      isTextDisplayOnly: true,
      exitCode: 1,
    };
  }
}

// The step back (see onCommand). Only for the plugin's own window with the levers on (a cold cut's lower value counts as
// the plugin's own while the cut is pending). The variable is unset by the one set path (setSwitch); the process then holds
// no window of its own: the session plan and both heartbeats say "respected, source: the slash command" (no value), an armed
// cold cut is disarmed (its timer sets nothing), and one line names the switch and the source, never the argument.
async function autocompactStepBack($, guard) {
  const plan = st.sessionPlan;
  if (!plan || !Array.isArray(plan.decisions)) return;
  const cfg = await getConfig($, st, clock());
  if (!(cfg && leversOn(cfg))) return;
  if (guard && guard.expired) return;
  const pend = st.cold.pending;
  const cut = pend ? pend.prev : st.cold.unrestored;
  const ownValue = switchesInForce(plan.decisions)[WINDOW_SWITCH];
  const lowered = typeof cut === 'string' && ownValue !== undefined && String(ownValue) === cut ? String(cold.COLD_WINDOW) : null;
  const w = await windowIsOwn($, null, lowered);
  if (!w.own) return;
  if (guard && guard.expired) return; // the command already ran: nothing is unset, nothing said
  const r = await setSwitch($, WINDOW_SWITCH, undefined);
  if (!r || typeof r !== 'object' || typeof r.deny === 'string' || typeof r.refused === 'string') return;
  // From here the window is the person's for the rest of this process.
  const decision = { name: WINDOW_SWITCH, knob: 'window.tokens', action: 'respect', source: SLASH_WINDOW_SOURCE };
  const at = plan.decisions.findIndex((d) => d && d.name === WINDOW_SWITCH);
  if (at >= 0) plan.decisions[at] = decision;
  else plan.decisions.push(decision);
  st.cold.pending = null;
  st.cold.unrestored = null;
  try {
    if (pend && pend.timer && typeof pend.timer.cancel === 'function') pend.timer.cancel();
  } catch (err) {
    // the timer then finds nothing to restore
  }
  const sid = plan.sessionId || lastSessionId;
  const files = [];
  if (st.dataDir) {
    if (plan.pid) files.push(processHeartbeatPath(st.dataDir, plan.pid));
    if (sid) files.push(heartbeatPath(st.dataDir, sid));
  }
  for (const f of files) {
    try {
      const hb = parseHeartbeat(await readOrNull($, f));
      if (!hb) continue;
      const sw = hb.switches && typeof hb.switches === 'object' && !Array.isArray(hb.switches) ? hb.switches : {};
      await writeBounded($, f, JSON.stringify({ ...hb, switches: { ...sw, [WINDOW_SWITCH]: { action: 'respect', source: SLASH_WINDOW_SOURCE } }, window: null }));
    } catch (err) {
      // a reload then finds the older heartbeat; this load stands down all the same
    }
  }
  if (cut !== null && cut !== undefined) await coldMarkerDone($, plan.pid || null, 'slash');
  await writeLog($, st, event(sid, null, null, 'lifecycle', 'respected-user-value', { name: WINDOW_SWITCH, knob: 'window.tokens', source: SLASH_WINDOW_SOURCE, value: null }));
}

// session.measure (after each main-thread turn, and when a rate-limit window moves): a `limits` record,
// written in the background. Observe only.
async function onMeasure($, e, next) {
  try {
    // B9b: the rate-limit figures of the last response (keep-alive stops at keepalive.stopAtUsagePercent).
    if (e && Array.isArray(e.rateLimits) && e.rateLimits.length) st.ka.rate = e.rateLimits.slice(0, 8);
    // B9b review F8: a measurement follows a response (the figures' age).
    if (e && Array.isArray(e.rateLimits) && e.rateLimits.length && Array.isArray(e.changed) && e.changed.includes('rateLimits')) kaResponded();
  } catch (err) {
    // keep-alive then reads $.session.usage()
  }
  try {
    // 0.5.0 WP5 (round 4b): the cost figure of the turn closes the price learner's interval (sync, fails open).
    cardMeasure($, st, e);
  } catch (err) {
    // the learner only
  }
  try {
    telemetryLimits($, st, e, clock());
  } catch (err) {
    // telemetry never fails anything
  }
  try {
    // B9: the ledger's mirror after each main turn (background, at most every 2 s).
    lifeMirror($, st, false);
  } catch (err) {
    // the mirror only
  }
  return next(e);
}

// session.end (exit, /clear, resume, a -p run done): an `end` record with the writer's counters, then
// what is still unwritten is written, within the chain's short bound (at most END_MS), before `next`.
const END_MS = 1000;

async function onSessionEnd($, e, next) {
  try {
    // B9b: no ping after the end; idle periods with pings are settled `ended` (their records go with the flush).
    // B9b review F3: the summary (the net guard's input) is written within a short bound before the end goes on.
    const written = kaEnd($, e);
    if (written) await bounded($, written, 300);
  } catch (err) {
    // the session ends whatever happens here
  }
  try {
    // B9c: never leave the window lowered.
    if (st.cold.pending || st.cold.unrestored) await bounded($, coldRestore($, 'session-end'), 400);
  } catch (err) {
    // the process ends; a resumed session sets its own window
  }
  try {
    // 0.5.0 `ttl.main`: this headless session joins the file of runs (bounded; a failure costs only the record)
    await bounded($, ttlMainEnd($), 600);
  } catch (err) {
    // the record only
  }
  try {
    // 0.5.0 WP7 W5: a hint still waiting for its outcome is dropped (neither followed nor ignored); after /clear or a resume its line goes.
    coldLineCancel();
    // /clear after a `cold-return` line is the person doing what it said (a fresh start): followed (bounded; saved in the background)
    if (e && e.reason === 'clear' && st.hints.pending.has('cold-return')) {
      st.hints.pending.delete('cold-return');
      await bounded($, hintOutcome($, 'cold-return', 'followed'), 300);
    }
    st.hints.pending.clear();
    if (st.hints.statusId && e && (e.reason === 'clear' || e.reason === 'resume')) await bounded($, hintClear($), 300);
  } catch (err) {
    // the hint only
  }
  try {
    // 0.5.0 WP5: the model cards still unwritten (and a write in flight) go out within a short bound.
    const p = cardMirror($, st, true);
    if (p) await bounded($, p, 400);
  } catch (err) {
    // the cards are written again by the next session that sees the model
  }
  try {
    // After /clear or a resume the process goes on with no session start and Claude Code's figure starts over: the
    // price learner's baseline, flag, rows and markers belong to the session that ended (requests in flight stay counted).
    if (e && (e.reason === 'clear' || e.reason === 'resume')) {
      const acc = st.cardAcc;
      acc.lastUsd = null;
      acc.lastUnknown = false;
      acc.rows = [];
      acc.unclean = null;
      acc.carryUnclean = false;
    }
  } catch (err) {
    // the learner starts clean at its next figure anyway
  }
  try {
    // B9b / B9c: their events (settled idle periods, restores) within the end's short bound.
    if (st.life.events.length) await bounded($, lifeFlushEvents($, st), 300);
  } catch (err) {
    // the records go with the telemetry flush below
  }
  try {
    const tel = telState(st);
    const sink = tel.sink;
    if (!tel.off && sink.records > 0) {
      const left = next && next.budget && typeof next.budget.remainingMs === 'number' ? next.budget.remainingMs - 200 : END_MS;
      const ms = Math.max(0, Math.min(END_MS, left));
      const rec = { t: 'end', v: SCHEMA_VERSION, ts: new Date(clock()).toISOString(), session: e && typeof e.sessionId === 'string' ? clip(e.sessionId, 80) : lastSessionId, load: st.loadId, reason: e && typeof e.reason === 'string' ? clip(e.reason, 40) : null, records: sink.records + 1, dropped: sink.dropped, failedWrites: sink.failedWrites, tripped: sink.tripped };
      if (ms > 0) await bounded($, telEmit($, st, rec), ms);
    }
    // After /clear or a resume the process goes on under another session id (no session.start): look
    // it up again for the next record.
    if (e && (e.reason === 'clear' || e.reason === 'resume')) {
      lastSessionId = null;
      // B5 review F4: the loops' states and the spawn-prompt windows belong to the session that ended.
      tel.agents.clear();
      tel.seen.clear();
      // B6: the main loop of the next session is a new thread: its listing and its diet event are its own.
      st.diet.decided.delete('main');
      st.diet.pending.delete('main');
      st.diet.loops.delete('main');
      st.diet.noted.delete('main');
      // 0.4.5 FR1: the main loop's compaction records belong to the session that ended too: a 400 of the next
      // session's main loop is never counted as this load's stub failing.
      if (st.compact) for (const m of [st.compact.stubbed, st.compact.stubbedBy, st.compact.verify, st.compact.loops, st.compact.restubAuto]) if (m instanceof Map) m.delete('main');
      // B9: the ledger of the session that ended (its mirror stays in its folder); open follow-ups end here.
      for (const f of st.life.followups) st.life.events.push(event(e.sessionId || lastSessionId, f.target, null, 'advice', 'refuse-followup', { followed: 'session-ended', afterMs: clock() - f.at, calls: f.calls, final: true }));
      const keep = st.life.refusedMem;
      const evs = st.life.events;
      st.life = createLifeState();
      st.life.refusedMem = keep;
      st.life.events = evs;
    }
  } catch (err) {
    // the session ends whatever happens here
  }
  return next(e);
}

// The stop reasons of a response the API completed: the telemetry check looks only at these.
const USAGE_STOPS = new Set(['end_turn', 'tool_use', 'max_tokens', 'stop_sequence']);

// ---------------------------------------------------------------- foreground rewrites (0.4.0 items 3, 4)

// One record per response: its loop, the Agent tool chunks seen so far, the candidate calls among them (review O-F3 /
// R-F6: read from each Agent block's arguments), the chunks seen and when the last came (R-F2), whether it is whole,
// the calls waiting.
function fgStepOpen(e) {
  const rec = { defs: 0, loop: loopId(e), agents: 0, cands: new Set(), others: new Set(), blocks: new Map(), timing: [], chunks: 0, lastChunkAt: null, done: false, waiters: [], ids: [], at: clock() };
  st.fg.steps.push(rec);
  if (st.fg.steps.length > fg.MAX_STEPS) {
    for (const old of st.fg.steps.splice(0, st.fg.steps.length - fg.MAX_STEPS)) {
      fgSettle(old);
      for (const id of old.ids) if (st.fg.byId.get(id) === old) st.fg.byId.delete(id);
    }
  }
  return rec;
}
function fgWake(rec) {
  for (const w of rec.waiters.splice(0, rec.waiters.length)) {
    try {
      w();
    } catch (err) {
      // a waiter that fails ends only its own wait
    }
  }
}
function fgSettle(rec) {
  if (!rec || rec.done) return;
  rec.done = true;
  fgWake(rec);
}
// One Agent call of the response is known as a candidate or not (its arguments read whole, or its own call came).
function fgNote(rec, id, cand) {
  if (cand) {
    rec.cands.add(id);
    rec.others.delete(id);
  } else if (!rec.cands.has(id)) rec.others.add(id);
  fgWake(rec);
}
function fgChunk(rec, c, $) {
  if (!c || typeof c !== 'object') return;
  rec.chunks++;
  rec.lastChunkAt = clock();
  if (c.kind === 'tool' && typeof c.id === 'string' && c.id !== '') {
    if (rec.ids.length < 500) {
      st.fg.byId.set(c.id, rec);
      rec.ids.push(c.id);
    }
    if (fg.AGENT_TOOLS.includes(c.name)) {
      rec.agents++;
      if (Number.isInteger(c.index) && rec.blocks.size < 64) {
        // (when the block's tool chunk and its argument pieces came: whether chunks stream from the block's start)
        const b = { id: c.id, json: '', t: rec.lastChunkAt, n: 0, first: null, last: null };
        rec.blocks.set(c.index, b);
        if (rec.timing.length < 8) rec.timing.push(b);
      }
      fgWake(rec);
    }
  } else if (c.kind === 'input' && typeof c.json === 'string' && rec.blocks.has(c.index)) {
    // Review O-F3: the block's arguments, read once their JSON is whole: only an unnamed subagent the model left
    // without run_in_background counts toward the two.
    const b = rec.blocks.get(c.index);
    b.json += c.json;
    b.n++;
    if (b.first === null) b.first = rec.lastChunkAt;
    b.last = rec.lastChunkAt;
    if (b.json.length > fg.MAX_ARGS_CHARS) rec.blocks.delete(c.index);
    else if (/\}\s*$/.test(b.json)) {
      let args = null;
      try {
        args = JSON.parse(b.json);
      } catch (err) {
        args = null;
      }
      if (args && typeof args === 'object' && !Array.isArray(args)) {
        rec.blocks.delete(c.index);
        const ok = fg.fanOutCandidate({ ...args, tool: 'Agent' }).ok;
        // Final fix 5: a custom type whose definition sets `background: true` is no candidate (read once per type
        // and minute; until the read answers, the block is undecided).
        const known = ok ? fgBgKnown(args.subagent_type) : false;
        if (known === undefined) {
          // (a response that ends while a read is open is decided once the read answered: rec.defs)
          rec.defs++;
          const decided = (cand) => {
            rec.defs--;
            fgNote(rec, b.id, cand);
          };
          bounded($, fgBgType($, args.subagent_type), BG_TYPE_READ_MS).then(
            (bg) => decided(bg !== true),
            () => decided(true),
          );
        } else fgNote(rec, b.id, ok && known !== true);
      }
    }
  } else if (c.kind === 'stop') fgSettle(rec);
}
// The stream beneath, observed: every chunk, the result, an error, a return and a throw go through unchanged (the
// engine's own promises, one `.then` each: no extra async frame per chunk).
function fgTap(inner, rec, $) {
  const seen = (r) => {
    try {
      if (!r || r.done) fgSettle(rec);
      else fgChunk(rec, r.value, $);
    } catch (err) {
      // observation only
    }
    return r;
  };
  const failed = (err) => {
    fgSettle(rec);
    throw err;
  };
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    next(v) {
      // Review R-F5: an inner `next` that answers a plain value (no promise) is taken as one.
      const p = inner.next(v);
      return Promise.resolve(p).then(seen, failed);
    },
    return(v) {
      fgSettle(rec);
      return typeof inner.return === 'function' ? inner.return(v) : Promise.resolve({ done: true, value: v });
    },
    throw(err) {
      fgSettle(rec);
      return typeof inner.throw === 'function' ? inner.throw(err) : Promise.reject(err);
    },
  };
}
// Waits until the response holds a second candidate Agent call or is whole: { ok: true }; or the wait ends (review
// R-F2): no chunk came for FANOUT_WAIT_MS ({ ok: false, stalled: true }), or chunks kept coming for
// FANOUT_WAIT_ROUNDS such periods ({ ok: false, stalled: false }). Engine clock.
function fgWait($, rec) {
  return new Promise((resolve) => {
    let timer = null;
    let over = false;
    let rounds = 0;
    let seen = rec.chunks;
    const ready = () => rec.cands.size >= 2 || (rec.done && !rec.defs);
    const finish = (v) => {
      if (over) return;
      over = true;
      try {
        if (timer && typeof timer.cancel === 'function') timer.cancel();
      } catch (err) {
        // the timer then finds nothing to do
      }
      const i = rec.waiters.indexOf(w);
      if (i >= 0) rec.waiters.splice(i, 1);
      resolve(v);
    };
    const w = () => (ready() ? finish({ ok: true }) : over ? null : rec.waiters.push(w));
    if (ready()) return finish({ ok: true });
    rec.waiters.push(w);
    const arm = () => {
      try {
        timer = $.clock.after(fg.FANOUT_WAIT_MS, () => {
          rounds++;
          const moved = rec.chunks !== seen;
          seen = rec.chunks;
          if (ready()) return finish({ ok: true });
          // Final fix 4: one candidate seen and no other Agent block whose arguments are still streaming: 2 periods
          // at most (30 s); 4 while such a block may still turn out a second candidate.
          const cap = rec.blocks.size > 0 ? fg.FANOUT_WAIT_ROUNDS : fg.FANOUT_WAIT_ROUNDS_ONE;
          if (moved && rounds < cap) return arm();
          finish({ ok: false, stalled: !moved, rounds });
        });
      } catch (err) {
        timer = null;
      }
    };
    arm();
  });
}

// Final fix 5 (Fable Q1): whether a custom agent type's definition (project, then user: as the diet reads it) sets
// `background: true`. Built-in types and types without a readable definition (a plugin's agent): false. A custom
// type that stays a candidate gets no went-background verdict (agentWentBackground counts built-in types only).
// fgBgKnown answers from the cache (undefined: not read in the last minute).
const BG_TYPE_MS = 60000;
const BG_TYPE_READ_MS = 2 * PLAN_MS + 1000;
function fgBgKnown(type) {
  if (typeof type !== 'string' || type === '' || fg.BUILTIN_AGENT_TYPES.includes(type)) return false;
  const c = st.fg.bgTypes.get(type);
  return c && clock() - c.at <= BG_TYPE_MS ? c.bg : undefined;
}
async function fgBgType($, type) {
  const known = fgBgKnown(type);
  if (known !== undefined) return known;
  let bg = false;
  if (/^[A-Za-z0-9_.-]+$/.test(type)) {
    const env = st.env || {};
    const cfgDir = configDirFromEnv(env, platformOf($, st));
    const project = await projectDir($, env);
    for (const file of [project ? joinPath(project, '.claude', 'agents', `${type}.md`) : null, cfgDir ? joinPath(cfgDir, 'agents', `${type}.md`) : null]) {
      if (!file) continue;
      const text = await bounded($, readOrNull($, file), PLAN_MS);
      // (a read that does not answer: a candidate as before, asked again at the next call)
      if (text === TIMED_OUT) return false;
      if (text !== null) {
        bg = frontmatterBackground(text) === true;
        break;
      }
    }
  }
  if (st.fg.bgTypes.size >= 200) st.fg.bgTypes.clear();
  st.fg.bgTypes.set(type, { bg, at: clock() });
  return bg;
}

// Item 3: the plan for one Agent call of the model. Null: nothing to decide (not a candidate, levers off, knob off).
export async function planFanOut($, st, e, now) {
  const cand = fg.fanOutCandidate(e);
  if (!cand.ok) return null;
  const rec = typeof e.tool_use_id === 'string' ? st.fg.byId.get(e.tool_use_id) : null;
  if (!rec) return null;
  // Final fix 5: a type whose definition runs it in the background is not rewritten and does not wait.
  if ((await fgBgType($, e.subagent_type)) === true) {
    fgNote(rec, e.tool_use_id, false);
    return null;
  }
  // (the call's own arguments say it is a candidate, whether or not its input chunks were read)
  fgNote(rec, e.tool_use_id, true);
  const cfg = await getConfig($, st, now);
  if (!leversOn(cfg) || !st.dataDir || !st.defaults) return null;
  const caller = st.life.ledger.agents.get(loopId(e)) || ledger.recordOf(st.life.ledger, loopId(e));
  const knobs = await lifeKnobs($, st, caller, null, now);
  if (!knobs || knobs.fanOut !== true) return null;
  await loadCompat($, st, now);
  if (!compOn(st, 'foreground', cfg)) return { rewrite: false, reason: `component-${compState(st, 'foreground', cfg).status}`, agents: rec.agents, candidates: rec.cands.size, rule: knobs.rules.fanOut };
  let w = { ok: true };
  if (rec.cands.size < 2 && !(rec.done && !rec.defs)) w = await fgWait($, rec);
  // (per Agent block, ms from the response's start: its tool chunk, its first and last argument piece, the pieces)
  const rel = (x) => (typeof x === 'number' ? x - rec.at : null);
  const timing = rec.timing.map((b) => [rel(b.t), rel(b.first), rel(b.last), b.n]);
  return { ...fg.fanOutDecision({ agents: rec.cands.size, done: rec.done, timedOut: !w.ok }), agents: rec.agents, candidates: rec.cands.size, stalled: w.ok ? null : w.stalled, rounds: w.ok ? null : w.rounds, msSinceChunk: w.ok || rec.lastChunkAt === null ? null : clock() - rec.lastChunkAt, timing, rule: knobs.rules.fanOut };
}

// Item 4: the plan for one Bash call of a subagent asked for the background. Null: nothing to decide.
export async function planAgentBash($, st, e, now) {
  if (!e || e.tool !== 'Bash' || e.run_in_background !== true || typeof e.agentId !== 'string' || e.agentId === '') return null;
  const rec = st.life.ledger.agents.get(e.agentId);
  if (!rec) return null;
  const cfg = await getConfig($, st, now);
  if (!leversOn(cfg) || !st.dataDir || !st.defaults) return null;
  const knobs = await lifeKnobs($, st, rec, null, now);
  if (!knobs || knobs.agentBash !== true) return null;
  const cand = fg.agentBashCandidate(e, { kind: rec.kind, ttl: rec.ttl });
  if (!cand.ok) return { rewrite: false, reason: cand.reason, rule: knobs.rules.agentBash };
  await loadCompat($, st, now);
  if (!compOn(st, 'foreground-bash', cfg)) return { rewrite: false, reason: `component-${compState(st, 'foreground-bash', cfg).status}`, rule: knobs.rules.agentBash };
  return { rewrite: true, reason: 'agent-bash', rule: knobs.rules.agentBash };
}

// The Agent call of the model (item 3): two or more Agent calls in one response: an unnamed subagent the model left
// without `run_in_background` runs in the foreground. Decided first (it may wait for the rest of the response),
// then the call goes on to the B9 advice (onAgentCall) as rewritten or as it came. A call that is no candidate, or
// whose response this load did not see, costs no `$` call.
const FANOUT_OUTER_MS = fg.FANOUT_WAIT_MS * fg.FANOUT_WAIT_ROUNDS + PLAN_MS + 5000;
async function onAgentTool($, e, next) {
  let fgPlan = null;
  let fgFailed = null;
  let fgWhere = 'tool.call.foreground';
  if (fg.fanOutCandidate(e).ok && typeof e.tool_use_id === 'string' && st.fg.byId.has(e.tool_use_id)) {
    try {
      // Final fix 3: the outer bound leaves the wait's own end 5 s of slack, and its expiry is logged apart from
      // the component's failures (`tool.call.foreground-wait`: a wait that ran long never trips the component).
      fgPlan = await bounded($, planFanOut($, st, e, clock()), FANOUT_OUTER_MS);
      if (fgPlan === TIMED_OUT) {
        fgPlan = null;
        fgFailed = timedOut(FANOUT_OUTER_MS, 'spawn sent as asked');
        fgWhere = 'tool.call.foreground-wait';
      }
      // Review R-F2 / O-F4: a wait that ran out (the stream stalled, or a long block kept streaming) is logged only
      // (`fan-out-skip`, reason wait-timeout): only a rewritten spawn that still went to the background trips the
      // component.
    } catch (err) {
      fgPlan = null;
      fgFailed = err;
    }
  }
  const fgCall = fgPlan && fgPlan.rewrite ? fg.foregroundAgent(e) : e;
  try {
    if (fgCall !== e) {
      if (st.fg.rewritten.size > 500) st.fg.rewritten.clear();
      st.fg.rewritten.set(e.tool_use_id, { at: clock() });
    }
    // The decision is queued now (a foreground child may run long; onAgentCall writes it after the call).
    if (fgPlan && (fgPlan.rewrite || fgPlan.reason !== 'single-agent')) st.life.events.push(event(lastSessionId, e.agentId || null, null, 'foreground', fgPlan.rewrite ? 'fan-out' : 'fan-out-skip', { tool_use_id: e.tool_use_id || null, reason: fgPlan.reason, agents: fgPlan.agents, candidates: fgPlan.candidates, stalled: fgPlan.stalled ?? null, rounds: fgPlan.rounds ?? null, msSinceChunk: fgPlan.msSinceChunk ?? null, timing: fgPlan.timing || null, rule: fgPlan.rule || null }));
  } catch (err) {
    // the spawn check only
  }
  const r = await onAgentCall($, fgCall, next);
  try {
    // Review R-F4: the rewritten call's own result record says it launched in the background (a built-in type, whose
    // definition cannot force it): the rewrite was not honoured on this version.
    if (fgCall !== e && r && typeof r === 'object' && !r.deny && fg.agentWentBackground(e, r) === 'yes') void canary($, st, 'foreground', 'fail', 'spawn-background', st.cfg);
  } catch (err) {
    // the check only
  }
  if (fgFailed) {
    try {
      await bounded($, logError($, st, fgWhere, fgFailed), LOG_MS);
    } catch (err) {
      // the result stands
    }
  }
  return r;
}

// The Bash call of a subagent (item 4): the plan, then the call (rewritten or as asked), then its check.
async function onBashCall($, e, next) {
  let plan = null;
  let failed = null;
  try {
    plan = await bounded($, planAgentBash($, st, e, clock()), PLAN_MS);
    if (plan === TIMED_OUT) {
      plan = null;
      failed = timedOut(PLAN_MS, 'Bash run as asked');
    }
  } catch (err) {
    plan = null;
    failed = err;
  }
  const fgCall = plan && plan.rewrite ? fg.foregroundBash(e) : e;
  const r = await next(fgCall);
  try {
    if (failed) await logError($, st, 'tool.call.foreground-bash', failed);
    if (plan) {
      // Review R-F4 / O-F6: the Bash record (never its free output): no background task: pass; one the engine started
      // on its own, or the async-subagent cap: fail; moved for a reason of its own: no verdict.
      const v = plan.rewrite && r && typeof r === 'object' && !r.deny ? fg.bashWentBackground(r) : null;
      if (v) void canary($, st, 'foreground-bash', v === 'yes' ? 'fail' : 'pass', 'bash-foreground', st.cfg);
      await bounded($, writeLog($, st, event(lastSessionId, e.agentId || null, null, 'foreground', plan.rewrite ? 'agent-bash' : 'agent-bash-skip', { reason: plan.reason, timeoutMs: plan.rewrite ? fg.BASH_FOREGROUND_MAX_MS : null, rule: plan.rule || null })), LOG_MS);
    }
  } catch (err) {
    // the result stands
  }
  return r;
}

async function* onStep($, e, next) {
  // B9b: a request of this plugin's own keep-alive fork passes by identity (its usage is the ping's cost).
  if (isKaFork(e)) return yield* kaForkStep($, e, next);
  // 0.5.0 WP5 (round 4b): a request in flight is counted until its result or its error (ended once, in `finally`).
  const counted = cardStepStart(st);
  let whole = false;
  let failed = null;
  let startMs = null;
  try {
    startMs = clock();
    noteStep(st, e, startMs);
  } catch (err) {
    // a note that fails costs only the next spawn's parent effort (unknown: the conservative branch)
  }
  try {
    // 0.5.0 WP5: the card of the model this request asks for, read once per key in the background (it never waits).
    cardEnsure($, st, e && e.model);
  } catch (err) {
    // the model is seed / unknown until a card lands
  }
  try {
    // An agent's request count (noteCell's `requests`), and the config kept fresh for the records below.
    if (e && e.agentId) {
      st.seen.set(e.agentId, (st.seen.get(e.agentId) || 0) + 1);
      if ((await bounded($, getConfig($, st, clock()), PLAN_MS)) === TIMED_OUT) failed = timedOut(PLAN_MS, 'request sent unchanged');
    }
  } catch (err) {
    failed = err;
  }
  try {
    // B9: the loop runs now (the ledger reads the model and effort the request carries; it changes nothing).
    lifeStepStart(st, e);
  } catch (err) {
    // the ledger only
  }
  try {
    // B9c: the loop a cold cut was armed for has passed its pre-request check (the engine asks session.compact
    // before turn.step, a probe run): the plugin's window goes back now, bounded. A restore that failed earlier is
    // retried at any loop's request.
    if (st.cold.pending || st.cold.unrestored) await bounded($, coldStepStart($, e), LOG_MS + 500);
  } catch (err) {
    // the request goes on; the safety timer restores
  }
  let result;
  // 0.4.0 item 3: the response's chunks are watched, never changed (each passes by identity): which tool calls it
  // holds and when it is whole, for the fan-out decision of its Agent calls.
  let fgRec = null;
  try {
    fgRec = fgStepOpen(e);
  } catch (err) {
    fgRec = null;
  }
  try {
    if (fgRec) {
      const inner = next(e);
      result = yield* fgTap(inner, fgRec, $);
    } else result = yield* next(e);
    whole = true;
  } catch (err) {
    try {
      lifeStepEnd(st, e, null, startMs);
    } catch (e3) {
      // the ledger only
    }
    // B7: a request that failed right after a stub answer is that answer's check; the error passes on as is.
    try {
      noteCompactError($, st, e, err);
    } catch (e2) {
      // never changes the error
    }
    throw err;
  } finally {
    cardStepEnd(st, counted, whole);
  }
  try {
    // B9b review F8: a response came back (the rate-limit figures are this fresh).
    if (result && result.usage && typeof result.usage === 'object') kaResponded();
  } catch (err) {
    // keep-alive only
  }
  try {
    // 0.5.0 WP5: the request's side facts (TTL split, effort, answered id, window exceeded) into its model's card.
    cardStep($, st, e, result);
  } catch (err) {
    // the card only
  }
  let stubCheck = null;
  try {
    stubCheck = noteCompactStep($, st, e, result, startMs);
  } catch (err) {
    stubCheck = null;
  }
  try {
    lifeStepEnd(st, e, result, startMs);
  } catch (err) {
    // the ledger only
  }
  try {
    // 0.5.0 `ttl.main`: the request into this headless session's record (numbers only)
    ttlMainNote(e, result, startMs);
  } catch (err) {
    // the record only
  }
  try {
    // B9b: the loop came back after an idle period that had keep-alive pings: its outcome.
    kaAfterRequest($, e, result, startMs);
  } catch (err) {
    // keep-alive only
  }
  try {
    // B5: the request's record, built now and written in the background (never awaited here).
    telemetryStep($, st, e, result, startMs, clock(), e && e.effort);
  } catch (err) {
    // telemetry never fails a request
  }
  try {
    if (failed) await logError($, st, 'turn.step', failed);
    const after = async () => {
      // 0.5.0 WP5 (round 4b): this request's own interval of the price learner. Not awaited (learning never delays a
      // result; it never throws and re-checks the accumulator after its read).
      void cardStepClose($, st);
      // B8 (class A, report only): the request's result carries the usage the records are built from.
      // B8 review F4: only a response the API completed (an aborted or refused one may carry no usage).
      if (!st.canaryDone.has('telemetry') && st.cfg && telemetryWanted(st.cfg) && result && USAGE_STOPS.has(result.stopReason)) {
        const u = result.usage;
        await canary($, st, 'telemetry', u && typeof u === 'object' && typeof u.input_tokens === 'number' && typeof u.output_tokens === 'number' ? 'pass' : 'fail', 'usage-fields', st.cfg);
      }
      // 0.5.0 WP5 (D14): the check of a listed id outside the probed ones is that id's card verdict, not a component verdict.
      if (stubCheck && !stubVerdictToCard($, st, stubCheck)) await canary($, st, stubCheck.component, stubCheck.result, 'next-request-cache', st.cfg);
      // 0.4.0 item 5 (review R-F1): a re-stub still armed for this loop: the window for its next check.
      if (st.compact.restubAuto.size) await restubAfterResponse($, e, result, startMs);
      await noteCell($, st, e, result, clock());
      await noteDiet($, st, e, result, clock());
      if (st.addOn.pending.size) await addOnAfterStep($, st, e, result);
      try {
        // 0.4.4 (report only): bounded on its own, so the ledger's after-step below runs whatever it does.
        await bounded($, noteTeammate5m($, st, e, result), LOG_MS);
      } catch (err) {
        // the alarm only
      }
      await lifeAfterStep($, st, e, result);
      try {
        // 0.5.0 WP7 W5: the hints (a status line, never a model call); bounded and failing open on their own.
        await bounded($, hintAfterStep($, e, result), LOG_MS * 3);
      } catch (err) {
        // the hint only
      }
      // 0.5.0 WP7 W6: the start prefix listing (counts only, once per session): in the background (the step's result never waits
      // for it; the session is marked first, so it runs once), bounded on its own, failing open.
      void prefixListingLater($, e, result);
    };
    if ((await bounded($, after(), AFTER_MS)) === TIMED_OUT) await logError($, st, 'turn.step.after', timedOut(AFTER_MS, 'result returned unchanged'));
  } catch (err) {
    await logError($, st, 'turn.step.after', err);
  }
  return result;
}

// ---------------------------------------------------------------- Read shaping (B3, PLAN K6)

// The plan of a Read must come within this deadline (the call waits for it); past it the Read runs as asked.
const READ_PLAN_MS = 3000;

// The loop a tool call belongs to, as the key of its per-loop state.
const loopKey = (sid, e) => `${sid || 'none'}|${e && typeof e.agentId === 'string' && e.agentId !== '' ? e.agentId : 'main'}`;

// The marker that says this loop got the head + outline of a file (survives a reload of the mod).
function outlinedMarkerPath(dataDir, sid, e, pathKey) {
  const agent = e && typeof e.agentId === 'string' && e.agentId !== '' ? e.agentId : 'main';
  return joinPath(dataDir, 'state', shortId(sid || 'none'), shortId(agent), `read-outlined-${hashKey(pathKey)}`);
}

// B3 review F15: whether code outlines can act anywhere: an explicit shape.read.code in the config, or any
// shipped or overlay rule that sets it true. Computed once per config and policy load (both cached 5 s).
async function codeOutlinesPossible($, st, cfg, now) {
  const pol = await getPolicies($, st, now);
  if (st.codeAnywhere && st.codeAnywhere.cfg === cfg && st.codeAnywhere.pol === pol) return st.codeAnywhere.value;
  const rulesOf = (p) => (p && Array.isArray(p.rules) ? p.rules : []);
  const all = [...Object.values(pol.shipped || {}).flatMap(rulesOf), ...rulesOf(pol.overlay)];
  const value = (cfg.shape && cfg.shape.read && cfg.shape.read.code === true) || all.some((r) => r && r.set && r.set['shape.read.code'] === true);
  st.codeAnywhere = { cfg, pol, value };
  return value;
}

// What the user asked for cannot be known: config.json or USAGE_SAVER_CONFIG does not parse, or a
// policy layer has errors. Then nothing is shaped (as for the rules and the switches).
function readBlocked(st, pol, res) {
  const bad = (t) => typeof t === 'string' && t.trim() !== '' && !!parseJsonText(t).error;
  if (bad(st.cfgText)) return 'config.json could not be parsed';
  if (typeof st.envCfgRaw === 'string' && st.envCfgRaw !== '' && (typeof st.envCfgText !== 'string' || bad(st.envCfgText))) return 'USAGE_SAVER_CONFIG could not be read or parsed';
  const problems = policyProblems({ resErrors: res.errors, overlayListed: false, overlay: pol.overlay });
  return problems.length ? `policy problems: ${problems.slice(0, 3).join('; ')}` : null;
}

// The cell of the loop a Read belongs to: its model and effort from its latest request, its kind, type and
// name from the spawn this load saw (or $.agent.list()), the main session's kind from session.start.
async function readCell($, st, e, cfg, now) {
  const id = e && typeof e.agentId === 'string' && e.agentId !== '' ? e.agentId : null;
  const agent = id ? await resolveAgent($, st, id, now) : null;
  const last = st.lastStep.get(id || 'main') || null;
  const teams = teamsOn(st.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS);
  return makeCell(
    {
      model: last ? last.model : null,
      effort: last ? last.effort : null,
      kind: agent ? agent.kind : id ? null : st.mainKind,
      kindGroup: id ? (agent ? agent.group : null) : 'main',
      agentType: agent ? agent.type : null,
      name: agent ? agent.name : null,
      hunterText: agent && typeof agent.hunter === 'boolean' ? agent.hunter : null,
      teams,
    },
    cfg,
  );
}

// Decides a Read: null (not a whole-file Read of a document this plugin shapes: it runs as asked), a plan
// to act on ({ headLines, message, ... }), or a note for the log ({ skip | repeat | blocked }).
// `guard.expired`: the caller stopped waiting; a late plan decides nothing.
export async function planRead($, st, e, now, guard) {
  if (!e || e.tool !== 'Read' || !wholeFileRead(e)) return null;
  const cfg = await getConfig($, st, now);
  if (!leversOn(cfg) || !cfg.shape || !cfg.shape.read || !cfg.shape.read.enabled || !st.dataDir || !st.defaults) return null;
  // B8: off by this session's breaker or a trip of this version (a Read already limited keeps its guard).
  await loadCompat($, st, now);
  if (!compOn(st, 'read', cfg)) return null;
  const file = e.file_path;
  // Markdown and JSON documents matching shape.read.include; a source file only with shape.read.code (the
  // cell decides below; the include list names documents).
  const docKind = readKind(file, false);
  const codeFile = !docKind && readKind(file, true) === 'code';
  if (!docKind && !codeFile) return null;
  // B3 review F15: a code file is looked at only when some rule or the config can turn code outlines on.
  if (codeFile && !(await codeOutlinesPossible($, st, cfg, now))) return null;
  const platform = platformOf($, st);
  if (docKind) {
    const env = st.env || {};
    const pctx = { home: env.HOME || env.USERPROFILE || '', configDir: configDirFromEnv(env, platform) || '', workspace: null };
    const include = Array.isArray(cfg.shape.read.include) ? cfg.shape.read.include : [];
    if (include.some((p) => String(p).includes('{workspace}'))) pctx.workspace = (await projectDir($, env)) || null;
    if (!matchesAnyGlob(file, include, pctx, platform)) return null;
  }
  if (isExcludedPath(file, cfg.shape.neverTrim.dirs, platform)) return null;
  const sid = lastSessionId || (await sessionId($));
  const key = loopKey(sid, e);
  const pathKey = normPath(file, platform);
  // B3 review F10: a file this loop wrote or edited is never shaped (it is being worked on).
  if (st.writtenByLoop.has(loopKey(lastSessionId, e)) && st.writtenByLoop.get(loopKey(lastSessionId, e)).has(pathKey)) return null;
  if (st.readsOutlined.has(key) && st.readsOutlined.get(key).has(pathKey)) return { repeat: true, file };
  const pol = await getPolicies($, st, now);
  const cell = await readCell($, st, e, cfg, now);
  const res = resolveCell({ cell, cfg, defaults: st.defaults, explicit: st.explicit, shipped: pol.shipped, overlay: pol.overlay });
  const blocked = readBlocked(st, pol, res);
  if (blocked) return { blocked, file };
  if (!res.active) return null;
  const code = res.knobs['shape.read.code'].value === true;
  const kind = readKind(file, code);
  if (!kind) return null;
  // The same Read again after a reload of this mod: the marker file says this loop had the outline.
  const marker = outlinedMarkerPath(st.dataDir, sid, e, pathKey);
  if ((await readOrNull($, marker)) !== null) return { repeat: true, file, marker: true };
  // 0.4.1 (found by the build probe): a Read of a file that does not exist (yet) is the engine's to answer, not a
  // failure of the Read shaping (it counted against the `read` breaker: an agent reading a handoff file it has not
  // written yet).
  let info = null;
  try {
    info = await $.fs.stat(file);
  } catch (err) {
    if (/ENOENT|ENOTDIR/.test(String((err && (err.code || err.message)) || ''))) return null;
    throw err;
  }
  const size = info && typeof info.size === 'number' ? info.size : -1;
  if (!info || info.kind !== 'file' || size <= READ_SHAPE.minGainChars || size > cfg.shape.read.maxFileBytes) return null;
  const text = await $.fs.read(file);
  if (typeof text !== 'string') return null;
  const minChars = res.knobs['shape.read.minChars'].value;
  const p = readPlan(file, text, { minChars, minLines: cfg.shape.read.minLines, headLines: cfg.shape.read.headLines, maxEntries: cfg.shape.read.maxEntries, code });
  if (guard && guard.expired) return null;
  if (p.skip) return p.skip === 'no-structure' || p.skip === 'no-gain' ? { skip: p.skip, file, chars: p.chars, lines: p.lines, cell } : null;
  return { ...p, file, cell, res, sid, key, pathKey, marker };
}

// After the Read: the log line, the marker for the same Read again. Never changes the result.
async function afterRead($, st, e, plan, acted) {
  if (!plan) return;
  const agent = e && typeof e.agentId === 'string' && e.agentId !== '' ? e.agentId : null;
  const a = agent ? st.agents.get(agent) : null;
  const sid = plan.sid || lastSessionId || (await sessionId($));
  // B5 review F5: the path as its salted hash, never the path.
  const logIt = (action, fields) => writeLog($, st, event(sid, agent, a ? a.names[0] || null : null, 'outline', action, { via: 'mod', pathHash: pathHash(plan.file, st.salt || ''), ...fields }));
  if (plan.blocked) {
    if (st.readBlockedLogged) return;
    st.readBlockedLogged = true;
    await writeLog($, st, event(sid, agent, null, 'error', 'shape-blocked', { channel: 'tool.call', reason: clip(plan.blocked, 600) }));
    return;
  }
  if (plan.repeat) return logIt('pass-repeat', { marker: !!plan.marker });
  if (plan.skip) return logIt(`skip-${plan.skip}`, { chars: plan.chars ?? null, lines: plan.lines ?? null, cell: plan.cell ? cellTag(plan.cell) : null });
  if (acted !== true) return logIt('head-unexpected', { reason: 'the limited Read did not answer with a text result of at most the head', contextAdded: acted === 'limited' });
  await logIt('outline', {
    kind: plan.kind,
    lines: plan.lines,
    chars: plan.chars,
    headLines: plan.headLines,
    headChars: plan.headChars,
    outlineChars: plan.message.length,
    savedChars: plan.savedChars,
    entries: plan.entries,
    listed: plan.listed,
    cell: cellTag(plan.cell),
    sources: Object.fromEntries(Object.entries(knobSources(plan.res)).filter(([k]) => k.startsWith('shape.read.'))),
  });
  await $.fs.write(plan.marker, new Date(clock()).toISOString());
}

// tool.call: only a whole-file Read of a large document is changed, and only by a line limit (headCall)
// plus one context string (the outline); every other call goes to `next` as the identical object. The plan
// is bounded (READ_PLAN_MS) and fails open; the log and the marker come after `next`, bounded too.
// B3 review F2: only the model's own tool calls are shaped or counted (`next.origin` names the engine); a
// call another plugin makes with `$.tool.call` passes untouched.
export function fromModel(next) {
  const o = next && next.origin;
  return !!(o && typeof o === 'object' && o.plugin === 'engine');
}

// B3 review F10 / F16: the files each loop wrote or edited (a Read of them is never shaped), the files whose
// last Read in the loop the plugin limited (a Write replacing one is refused once), the refusals made.
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const MAX_TRACKED = 2000;
function trackSet(map, key) {
  if (!map.has(key)) {
    if (map.size >= MAX_TRACKED) map.clear();
    map.set(key, new Set());
  }
  return map.get(key);
}
function loopPath($, e, file) {
  return { key: loopKey(lastSessionId, e), pathKey: normPath(file, platformOf($, st)) };
}
export const WRITE_GUARD_TEXT = (lines, file) => `usage-saver: you read only lines 1-${lines} of ${file}; Read it fully (or use Edit) before replacing it. (Asked once per file: the same Write again runs.)`;

async function onWriteCall($, e, next) {
  const file = e.tool === 'NotebookEdit' ? e.notebook_path : e.file_path;
  if (typeof file !== 'string' || file === '') return next(e);
  let deny = null;
  try {
    const { key, pathKey } = loopPath($, e, file);
    const lim = st.limitedLast.has(key) ? st.limitedLast.get(key).get(pathKey) : undefined;
    if (e.tool === 'Write' && lim && !(st.writeDenied.has(key) && st.writeDenied.get(key).has(pathKey))) {
      trackSet(st.writeDenied, key).add(pathKey);
      deny = WRITE_GUARD_TEXT(lim, file);
    } else trackSet(st.writtenByLoop, key).add(pathKey);
  } catch (err) {
    deny = null;
  }
  if (deny) {
    try {
      await bounded($, writeLog($, st, event(lastSessionId, e.agentId || null, null, 'outline', 'write-guard', { pathHash: pathHash(file, st.salt || '') })), LOG_MS);
    } catch (err) {
      // the refusal stands without its log line
    }
    return { deny };
  }
  return next(e);
}

// The read check's result: 'pass' (the head as asked), 'fail' (a text result longer than the head), null.
export function readCheck(r, act, acted) {
  if (acted === true) return 'pass';
  const f = r && r.result && r.result.type === 'text' && r.result.file && typeof r.result.file === 'object' ? r.result.file : null;
  return f && typeof f.numLines === 'number' && act && f.numLines > act.headLines ? 'fail' : null;
}

// B9b review F1: a keep-alive agent fork copies its parent's tools and permission mode; it is there to read the
// cache, never to act: every tool call it makes is refused here, before anything runs (its prompt alone is no guard).
export const KA_FORK_DENY = 'usage-saver keep-alive ping: no tools here; reply OK';

// 0.5.0 WP7 W2, rule P: whether a call comes from the plugin's own main-loop ping fork. Measured on Claude Code 2.1.332
// (R7-PING): a `$.model.fork`'s tool call carries a fresh agent id that is in no agent list, no ledger and no spawn
// answer (every fork call; none of the others). A call is a fork's when an agent id is present, a ping fork is in flight
// inside its time window, and the id is none of the plugin's own spawn forks, the ledger's agents or the engine's list.
async function kaKnownLoop($, id) {
  if (st.life.ledger.agents.has(id) || st.ka.forks.has(id)) return true;
  // Fails OPEN (W2 fix round F2, project decision): a list that cannot be read (throws, times out, not an array) says "known": a real
  // agent's call is never refused for a failed read, and a fork's call let through costs nothing (Claude Code refuses it itself).
  try {
    const l = await bounded($, $.agent.list(), LOG_MS);
    if (!Array.isArray(l)) return true;
    return l.some((a) => a && typeof a === 'object' && a.id === id);
  } catch (err) {
    return true;
  }
}
async function kaForkCall($, e) {
  try {
    if (!(e && typeof e.agentId === 'string' && e.agentId !== '' && st.ka.modelForks > 0 && clock() <= st.ka.modelForkUntil)) return false;
    if (await kaKnownLoop($, e.agentId)) return false;
    // the fork may have ended while the list was read: a call after its end is nobody's fork
    if (!(st.ka.modelForks > 0 && clock() <= st.ka.modelForkUntil)) return false;
    st.ka.forkDenied += 1;
    if (!st.ka.forkLogged) {
      st.ka.forkLogged = true;
      st.life.events.push(kaLog('main', 'fork-call-denied', { tool: clip(e.tool, 40), n: st.ka.forkDenied }));
    }
    return true;
  } catch (err) {
    return false; // fails open: Claude Code refuses a fork's tool call itself
  }
}

async function onToolCall($, e, next) {
  if (isKaFork(e)) return { deny: KA_FORK_DENY };
  if (await kaForkCall($, e)) return { deny: KA_FORK_DENY };
  if (!fromModel(next)) return next(e);
  try {
    noteToolUse(st, e);
  } catch (err) {
    // only the diet's "used in this session" keep rule reads it
  }
  try {
    // B8: a model call of a tool the keep-list removed from this loop reached tool.call: the engine did not
    // honour `isOffered: false` (tool-remove check failed; off for new agents).
    const l = e && typeof e.agentId === 'string' && e.agentId !== '' ? st.diet.loops.get(e.agentId) : null;
    if (l && l.removed.has(e.tool)) void canary($, st, 'tool-remove', 'fail', 'removed-tool-called', st.cfg);
    // 0.4.1 item 1: the same for a claude.ai tool the connector decision dropped.
    if (l && l.connDropped instanceof Set && l.connDropped.has(e.tool)) {
      noteFailure($, st, 'connector-drop', { code: 'dropped-tool-called' }, true);
      void canary($, st, 'connector-drop', 'fail', 'dropped-tool-called', st.cfg);
    }
  } catch (err) {
    // the check only
  }
  try {
    // B9: what the lead did after a refusal (sync).
    noteFollowups(st, e, clock());
  } catch (err) {
    // the follow-up log only
  }
  if (e && WRITE_TOOLS.has(e.tool)) return onWriteCall($, e, next);
  // B9: a message (stale-wake advice, the opt-in refuse-once), a spawn (size note), any other call of the main
  // loop (the lines waiting for the lead).
  if (e && e.tool === 'SendMessage') return onSendCall($, e, next);
  if (e && e.tool === 'Agent') return onAgentTool($, e, next);
  // 0.4.0 item 4: a subagent's Bash asked for the background.
  if (e && e.tool === 'Bash' && e.run_in_background === true && typeof e.agentId === 'string' && e.agentId !== '') return onBashCall($, e, next);
  if (!e || e.tool !== 'Read') return onOtherCall($, e, next);
  let plan = null;
  let failed = null;
  const guard = { expired: false };
  try {
    plan = await bounded($, planRead($, st, e, clock(), guard), READ_PLAN_MS);
    if (plan === TIMED_OUT) {
      plan = null;
      guard.expired = true;
      failed = timedOut(READ_PLAN_MS, 'Read run as asked');
    }
  } catch (err) {
    plan = null;
    failed = err;
  }
  const act = plan && plan.message && plan.headLines ? plan : null;
  const r = await next(act ? headCall(e, act) : e);
  let out = r;
  let acted = false;
  try {
    const f = act && r && !r.deny && !r.isError && r.result && r.result.type === 'text' && r.result.file ? r.result.file : null;
    if (f && typeof f.numLines === 'number' && f.numLines <= act.headLines) {
      out = { ...r, context: [...(Array.isArray(r.context) ? r.context : []), act.message] };
      acted = true;
    } else if (act && r && typeof r === 'object' && !r.deny && !r.isError) {
      // B3 review F8: the plugin limited the Read and the answer is not the expected head: it still says so.
      out = { ...r, context: [...(Array.isArray(r.context) ? r.context : []), `usage-saver: this Read was limited to lines 1-${act.headLines} of ${act.file}; Read with offset/limit or repeat it for the whole file.`] };
      acted = 'limited';
    }
    if (acted) {
      if (!st.readsOutlined.has(act.key)) st.readsOutlined.set(act.key, new Set());
      st.readsOutlined.get(act.key).add(act.pathKey);
    }
    // B3 review F16: which file's last Read in this loop the plugin limited (a later Read of it clears it).
    if (typeof e.file_path === 'string' && e.file_path !== '') {
      const { key, pathKey } = loopPath($, e, e.file_path);
      if (!st.limitedLast.has(key)) {
        if (st.limitedLast.size >= MAX_TRACKED) st.limitedLast.clear();
        st.limitedLast.set(key, new Map());
      }
      if (acted) st.limitedLast.get(key).set(pathKey, act.headLines);
      else {
        // B6 review F5: only a whole-file Read that returned the whole file clears the guard (never the
        // agent's own ranged Read, an error or a denied call).
        const fr = r && typeof r === 'object' && !r.deny && !r.isError && r.result && r.result.file ? r.result.file : null;
        if (wholeFileRead(e) && fr && typeof fr.numLines === 'number' && typeof fr.totalLines === 'number' && fr.numLines >= fr.totalLines) st.limitedLast.get(key).delete(pathKey);
      }
    }
  } catch (err) {
    out = r;
    acted = false;
    failed = failed || err;
  }
  try {
    if (failed) await logError($, st, 'tool.call', failed);
    // B8 verify-on-first-use: the limited Read answered with at most the head (the engine honoured `limit`).
    // B8 review F2: it fails only on a text result of MORE lines than the head (the engine ignored `limit`);
    // any other answer ("File unchanged since last read", an image, a notebook, a missing count) cannot tell.
    if (act && r && typeof r === 'object' && !r.deny && !r.isError) void canary($, st, 'read', readCheck(r, act, acted), 'head-lines', st.cfg);
    if ((await bounded($, afterRead($, st, e, plan, acted), AFTER_MS)) === TIMED_OUT) await logError($, st, 'tool.call.after', timedOut(AFTER_MS, 'Read result returned'));
  } catch (err) {
    await logError($, st, 'tool.call.after', err);
  }
  return out;
}

// ---------------------------------------------------------------- tool-pool diet (B6, PLAN K5)

const MAX_DIET_LOOPS = 500;
const MAX_POOL_NAMES = 400;
const MAX_USED_NAMES = 300;
const NO_DIET = (reason) => ({ mode: 'off', skillListing: 'keep', removal: false, keeps: [], why: {}, reason });

function dietLoop(st, id) {
  let l = st.diet.loops.get(id);
  if (!l) {
    if (st.diet.loops.size >= MAX_DIET_LOOPS) {
      for (const oldest of st.diet.loops.keys()) {
        st.diet.loops.delete(oldest);
        break;
      }
    }
    // `offered`: the tools a list-time offer of this load left offered; `listSeen`: this load
    // answered at least one list-time offer of the loop.
    // 0.4.1 item 1: `connDropped` the claude.ai tools this load answered not offered; `conn` the instruction-block
    // strip and the connector canary's record of the loop.
    l = { pool: new Set(), removed: new Set(), listing: null, offered: new Set(), listSeen: false, connDropped: new Set(), conn: { stripped: 0, strippedChars: 0, sections: 0, kept: 0 } };
    st.diet.loops.set(id, l);
  }
  return l;
}

function dietPath(dataDir, sid, id) {
  return joinPath(dataDir, 'state', shortId(sid || 'none'), shortId(id), 'diet.json');
}

// After agent.spawn's next: what the diet needs to know before the agent's first tool.offer (the engine
// asks it only after the spawn resolved): its kind, type and name, and the REMOVABLE tools its spawn text
// mentions (kept by a keep-list). Only names are kept, never the text.
export function noteSpawned(st, e, r) {
  if (!r || typeof r.agentId !== 'string' || r.agentId === '') return;
  const names = [e && e.subagentType, e && e.name].filter((x) => typeof x === 'string' && x !== '');
  const s = (v) => (typeof v === 'string' && v !== '' ? v : null);
  const kind = spawnKind(e);
  const known = st.agents.get(r.agentId);
  if (!known) st.agents.set(r.agentId, { names, type: s(e && e.subagentType), name: s(e && e.name), kind, group: kind === 'teammate' ? 'teammate' : 'subagent', model: typeof r.model === 'string' ? r.model : null, fork: !!(e && (e.fork === true || e.subagentType === 'fork')), isolated: spawnIsolated(e), hunter: hunterSpawn(e, st.cfg) });
  // B9b review F5: a resume of a known subagent makes it a resumed one (its cell, B7's resumable-subagent rule); a
  // teammate brought back stays a teammate.
  else if (e && e.resume && known.kind !== 'teammate' && known.group !== 'teammate') {
    known.kind = 'subagent-resumed';
    known.group = 'subagent';
  }
  // B6 review F6: a workflow's agent (its prompt a placeholder the workflow fills) is like a fork: no spawn
  // facts, so no keep-list removal for it.
  if (e && (e.fork || e.workflow)) return;
  const text = [e && e.prompt, e && e.description].filter((x) => typeof x === 'string').join('\n');
  st.diet.spawnFacts.set(r.agentId, { type: s(e && e.subagentType), kind, mentioned: mentionedTools(text), conn: connectorMentions(text, st.diet.connectors instanceof Set ? [...st.diet.connectors] : []), model: typeof r.model === 'string' ? r.model : null });
}

// The tools any loop of the session has called (the keep-list keeps them for later agents). The main
// session's own Agent calls do not count: that is how agents exist at all, not a sign that an agent needs
// to delegate (measured: counting them kept Agent in every STRONG subagent); an agent's Agent call counts.
export function noteToolUse(st, e) {
  if (!e || typeof e.tool !== 'string' || e.tool === '' || st.diet.used.has(e.tool)) return;
  if (e.tool === 'Agent' && !(typeof e.agentId === 'string' && e.agentId !== '')) return;
  if (st.diet.used.size < MAX_USED_NAMES) st.diet.used.add(e.tool);
}

function noteOffer(st, e) {
  if (!e || typeof e.tool !== 'string') return;
  const l = dietLoop(st, typeof e.agentId === 'string' && e.agentId !== '' ? e.agentId : 'main');
  if (l.pool.size < MAX_POOL_NAMES) l.pool.add(e.tool);
  noteConnector(st, e);
}

// 0.4.1 item 1: a claude.ai server any loop was offered or shown (the spawn text is scanned for these names).
// Review F3: any other MCP server's name too (normalised, from its provider `mcp:<server>` and its tool names
// `mcp__<server>__<tool>`): a section of the instruction block that follows a dropped one must be one of these.
function noteConnector(st, e) {
  const n = connectorOf(e.tool, e.provider);
  if (!n) {
    if (!(st.diet.mcpServers instanceof Set)) st.diet.mcpServers = new Set();
    if (st.diet.mcpServers.size >= MAX_CONNECTOR_SERVERS) return;
    const pl = e.provider && typeof e.provider === 'object' && typeof e.provider.plugin === 'string' ? e.provider.plugin : '';
    if (pl.startsWith('mcp:')) {
      const p = connectorNorm(pl.slice(4));
      if (p) st.diet.mcpServers.add(p);
    }
    const m = typeof e.tool === 'string' ? /^mcp__(.+?)__/.exec(e.tool) : null;
    const t = m ? connectorNorm(m[1]) : '';
    if (t) st.diet.mcpServers.add(t);
    return;
  }
  if (!(st.diet.connectors instanceof Set)) st.diet.connectors = new Set();
  if (st.diet.connectors.size < MAX_CONNECTOR_SERVERS) st.diet.connectors.add(n);
}

// B8 review F5: what a LIST-time offer answered (2.1.331 asks again at each call, `for: 'call'`; 2.1.330 has
// no `for` and asks for the list only): the pool the loop's model was shown, as this load answered it.
function noteOffered(st, e, out) {
  if (!e || typeof e.tool !== 'string' || (e.for !== undefined && e.for !== 'list')) return;
  const l = dietLoop(st, typeof e.agentId === 'string' && e.agentId !== '' ? e.agentId : 'main');
  l.listSeen = true;
  if (out && typeof out === 'object' && out.isOffered === false) return;
  if (l.offered.size < MAX_POOL_NAMES) l.offered.add(e.tool);
}

function noteDescribe(st, e, r) {
  if (!e || typeof e.tool !== 'string') return;
  noteConnector(st, e);
  const desc = r && typeof r.description === 'string' ? r.description : typeof e.description === 'string' ? e.description : '';
  const prev = st.diet.tools.get(e.tool);
  st.diet.tools.set(e.tool, { chars: desc.length, engineDeferred: !!(r && r.isDeferred === true), pluginDeferred: prev ? prev.pluginDeferred : false });
}

// Whether the agent's type has the full default tool pool: a generic type, or a definition file (project,
// then user) without a `tools:` line. Unknown (a plugin's agent, a built-in with its own list, no file):
// null, which is no removal.
async function fullPoolOf($, st, type) {
  const t = typeof type === 'string' && type !== '' ? type : 'teammate';
  if (FULL_POOL_TYPES.includes(t)) return true;
  if (!/^[A-Za-z0-9_.-]+$/.test(t)) return null;
  const env = st.env || {};
  const cfgDir = configDirFromEnv(env, platformOf($, st));
  const project = await projectDir($, env);
  for (const file of [project ? joinPath(project, '.claude', 'agents', `${t}.md`) : null, cfgDir ? joinPath(cfgDir, 'agents', `${t}.md`) : null]) {
    if (!file) continue;
    const text = await readOrNull($, file);
    if (text !== null) return frontmatterListsTools(text) === true ? false : true;
  }
  return null;
}

// 0.4.1 item 1: an agent type's definition for the connector decision: { known, tools, body } where `tools` is its
// `tools:` list (null: none) and `body` its file's text (review F4: a connector it names keeps that connector, as in
// the spawn text; at most MENTION_SCAN_CHARS, kept in memory only). A definition file (project, then the user's)
// wins; else a built-in or generic type is known with no list; anything else (a plugin's `plugin:type`, a name without
// a file) is unknown. Cached per type.
const BUILTIN_TYPES = ['general-purpose', 'claude', 'teammate', 'Explore', 'Plan', 'statusline-setup', 'claude-code-guide', 'output-style-setup'];
async function agentDefinition($, st, type) {
  const t = typeof type === 'string' && type !== '' ? type : 'teammate';
  if (!(st.diet.defs instanceof Map)) st.diet.defs = new Map();
  if (st.diet.defs.has(t)) return st.diet.defs.get(t);
  let out = { known: false, tools: null, body: null };
  if (/^[A-Za-z0-9_.-]+$/.test(t)) {
    const env = st.env || {};
    const cfgDir = configDirFromEnv(env, platformOf($, st));
    const project = await projectDir($, env);
    let found = false;
    for (const file of [project ? joinPath(project, '.claude', 'agents', `${t}.md`) : null, cfgDir ? joinPath(cfgDir, 'agents', `${t}.md`) : null]) {
      if (!file) continue;
      const text = await readOrNull($, file);
      if (text !== null) {
        out = { known: true, tools: frontmatterToolNames(text), body: text.slice(0, MENTION_SCAN_CHARS) };
        found = true;
        break;
      }
    }
    if (!found && BUILTIN_TYPES.includes(t)) out = { known: true, tools: null, body: null };
  }
  if (st.diet.defs.size > 200) st.diet.defs.clear();
  st.diet.defs.set(t, out);
  return out;
}

// The session placement: decided once per load from the main session's cell (its kind from session.start,
// its model), `defer` when that cell's prefix.toolDiet is defer or keep-list.
async function decidePlacement($, st, now) {
  const cfg = await getConfig($, st, now);
  if (!leversOn(cfg) || !st.dataDir || !st.defaults) return { defer: false, reason: 'levers off' };
  if (!st.mainKind) return { defer: false, reason: 'main session kind unknown (no session.start in this load)' };
  // B8: tool deferral is class B: off in safe mode, by this session's breaker or a trip of this version.
  await loadCompat($, st, now);
  const ds = compState(st, 'tool-defer', cfg);
  if (!ds.on) return { defer: false, reason: `tool-defer ${ds.status}: ${ds.reason}` };
  // B6 review F7: no tool search in this session: nothing is deferred. (A loop without ToolSearch in its pool
  // gets the deferred tools declared in full by the engine itself: measured live.)
  // B8 review F10: every way the engine reads as "off" (toolSearchOff).
  const off = toolSearchOff(st.env);
  if (off) return { defer: false, reason: `${off}: no tool search, nothing deferred` };
  const pol = await getPolicies($, st, now);
  let model = st.sessionPlan && st.sessionPlan.model ? st.sessionPlan.model : null;
  let oneM = !!(st.sessionPlan && st.sessionPlan.modelOneM);
  if (!model) {
    try {
      const sm = sessionModelOf(await $.session.model());
      model = sm.model;
      oneM = sm.oneM;
    } catch (err) {
      model = null;
    }
  }
  const cell = makeCell({ model, oneM, kind: st.mainKind, teams: teamsOn(st.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS) }, cfg);
  const res = resolveCell({ cell, cfg, defaults: st.defaults, explicit: st.explicit, shipped: pol.shipped, overlay: pol.overlay });
  const blocked = readBlocked(st, pol, res);
  if (blocked) return { defer: false, reason: blocked, blocked: true };
  if (!res.active) return { defer: false, reason: res.inactiveReason || 'the main session cell is inactive' };
  const k = res.knobs['prefix.toolDiet'];
  const defer = placementFor(k.value) === 'defer';
  return { defer, value: k.value, rule: k.source, cell: cellTag(cell), reason: `main session cell: prefix.toolDiet ${k.value}` };
}

// Whether the engine runs this session without tool search, as the 2.1.330 and 2.1.331 binaries decide it
// (B6 review F7, B8 review F10; the same code in both): ENABLE_TOOL_SEARCH `0|false|no|off` (any case), or
// `auto:N` with N at least 100 (clamped to 100: "standard", never search); CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
// set to anything (the engine tests the raw value) unless ENABLE_TOOL_SEARCH is `force`. Returns the reason, or
// null (on, or not known to be off: a non-first-party provider is the engine's own fallback, F7 probe).
export function toolSearchOff(env) {
  const raw = env && typeof env.ENABLE_TOOL_SEARCH === 'string' ? env.ENABLE_TOOL_SEARCH.trim() : '';
  const ts = raw.toLowerCase();
  if (['0', 'false', 'no', 'off'].includes(ts)) return `ENABLE_TOOL_SEARCH=${ts}`;
  if (raw.startsWith('auto:')) {
    const n = Number.parseInt(raw.slice(5).trim(), 10);
    if (!Number.isNaN(n) && n >= 100) return `ENABLE_TOOL_SEARCH=${raw.slice(0, 20)}`;
  }
  const betas = env && typeof env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS === 'string' ? env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS : '';
  if (betas !== '' && raw !== 'force') return 'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS is set';
  return null;
}

function placementDecision($, st, now) {
  if (st.diet.placement) return Promise.resolve(st.diet.placement);
  if (!st.diet.placementPromise) {
    st.diet.placementPromise = decidePlacement($, st, now).then(
      (v) => (st.diet.placement = st.diet.placement || v),
      (err) => {
        st.diet.placement = st.diet.placement || { defer: false, reason: 'error' };
        throw err;
      },
    );
  }
  return st.diet.placementPromise;
}

// One loop's diet ('main' or an agent id), computed once: a decision persisted by an earlier load of this
// mod wins (the engine was told its answers); else the cell decides (B1 policy) with the facts this load has.
async function computeDiet($, st, id, now) {
  const cfg = await getConfig($, st, now);
  if (!leversOn(cfg) || !st.dataDir || !st.defaults) return { ...NO_DIET('levers off'), persist: false };
  const sid = lastSessionId || (await sessionId($));
  const file = dietPath(st.dataDir, sid, id);
  const saved = parseDecision(await readOrNull($, file));
  if (saved) return { ...saved, from: 'file', persist: false };
  const pol = await getPolicies($, st, now);
  const main = id === 'main';
  const facts = main ? null : st.diet.spawnFacts.get(id) || null;
  const agent = main ? null : st.agents.get(id) || (await resolveAgent($, st, id, now));
  // An agent the engine lists but this load did not see spawn: a teammate by its kind, else taken as a
  // one-shot subagent (as the rules text does, B2); never removal without the spawn facts.
  const kind = main ? st.mainKind : agent && agent.kind ? agent.kind : agent ? 'subagent-oneshot' : null;
  const last = st.lastStep.get(main ? 'main' : id) || null;
  const model = (agent && agent.model) || (facts && facts.model) || (last && last.model) || (main && st.sessionPlan ? st.sessionPlan.model : null);
  const cell = makeCell({ model, effort: last ? last.effort : null, kind, kindGroup: main ? 'main' : agent && agent.group ? agent.group : 'subagent', agentType: agent ? agent.type : null, name: agent ? agent.name : null, hunterText: agent && typeof agent.hunter === 'boolean' ? agent.hunter : null, teams: teamsOn(st.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS) }, cfg);
  const res = resolveCell({ cell, cfg, defaults: st.defaults, explicit: st.explicit, shipped: pol.shipped, overlay: pol.overlay });
  const blocked = readBlocked(st, pol, res);
  if (blocked) return { ...NO_DIET(blocked), persist: false, blocked: true };
  if (!res.active) return { ...NO_DIET(res.inactiveReason || 'cell inactive'), cell: cellTag(cell), persist: true };
  const mode = res.knobs['prefix.toolDiet'].value;
  const listing = res.knobs['prefix.skillListing'].value;
  const fullPool = !main && mode === 'keep-list' && facts ? await fullPoolOf($, st, facts.type || (agent && agent.type)) : null;
  const keepTools = cfg.prefix && Array.isArray(cfg.prefix.keepTools) ? cfg.prefix.keepTools : [];
  const d = decideAgent({ main, mode, skillListing: listing, kind, factsKnown: !!facts, fullPool, mentioned: facts ? facts.mentioned : [], used: [...st.diet.used], keepTools, front: frontRemovable(st.diet.tools) });
  // B8: removal and the listing trim are class B: a new loop gets neither while its component is off (a
  // loop already decided keeps its answers: its prefix never changes).
  await loadCompat($, st, now);
  if (d.removal) {
    const rs = compState(st, 'tool-remove', cfg);
    if (!rs.on) Object.assign(d, { removal: false, keeps: [], why: {}, reason: `tool-remove ${rs.status}: ${rs.reason}` });
  }
  if (d.skillListing !== 'keep') {
    const ls = compState(st, 'skill-listing', cfg);
    if (!ls.on) d.skillListing = 'keep';
  }
  // 0.4.1 item 1: the agent's claude.ai connectors (class B, component connector-drop).
  const connMode = res.knobs['prefix.agentConnectors'] ? res.knobs['prefix.agentConnectors'].value : 'keep';
  const def = !main && connMode === 'drop-unmentioned' && facts ? await agentDefinition($, st, facts.type || (agent && agent.type)) : { known: false, tools: null, body: null };
  const mention = facts ? facts.conn || null : null;
  // Review F4: the definition's own text names a connector like the spawn text does (scanned for the same servers).
  const defMention = def.body && mention ? connectorMentions(def.body, mention.scanned) : null;
  const conn = decideConnectors({ main, mode: connMode, kind, factsKnown: !!facts, definitionKnown: def.known, defTools: def.tools, defMention, mention, used: [...st.diet.used], keepServers: connectorKeeps(keepTools) });
  if (conn.drop) {
    const cs = compState(st, 'connector-drop', cfg);
    if (!cs.on) Object.assign(conn, { drop: false, keep: [], why: {}, reason: `connector-drop ${cs.status}: ${cs.reason}` });
  }
  return { ...d, conn, cell: cellTag(cell), rules: { toolDiet: res.knobs['prefix.toolDiet'].source, skillListing: res.knobs['prefix.skillListing'].source, agentConnectors: res.knobs['prefix.agentConnectors'] ? res.knobs['prefix.agentConnectors'].source : null }, persist: true, file };
}

// The decision of one loop, settled once: the first answer stands for the loop's life (a timeout settles
// "no diet" first, and a late computation then changes nothing and is not persisted).
function dietDecision($, st, id, now) {
  const have = st.diet.decided.get(id);
  if (have) return Promise.resolve(have);
  let p = st.diet.pending.get(id);
  if (!p) {
    p = computeDiet($, st, id, now).then((d) => {
      if (!st.diet.decided.has(id)) st.diet.decided.set(id, d);
      const fin = st.diet.decided.get(id);
      // Written in the background: the answer never waits for the disk.
      if (fin === d && d.persist && d.file) void persistDiet($, d);
      return fin;
    });
    st.diet.pending.set(id, p);
  }
  return p;
}

async function persistDiet($, d) {
  try {
    await $.fs.write(d.file, JSON.stringify(decisionRecord(d, new Date(clock()).toISOString())));
  } catch (err) {
    // a reload then finds no record: without this load's spawn facts it removes nothing
  }
}

function settleDiet(st, id, d) {
  if (!st.diet.decided.has(id)) st.diet.decided.set(id, d);
  return st.diet.decided.get(id);
}

// tool.describe: only a DEFER_TOOLS engine tool the engine keeps in front is asked about; the session
// placement moves it behind ToolSearch (`isDeferred: true`). Never `breakPromptCache`: a loop already
// running keeps its tool block. Fails open: on any error or past the deadline the engine's answer stands,
// and the session placement settles at "off" so later tools agree.
async function onDescribe($, e, next) {
  const r = await next(e);
  let out = r;
  let failed = null;
  try {
    noteDescribe(st, e, r);
    if (r && typeof r === 'object' && r.isDeferred !== true && deferable(e.tool, e.provider)) {
      const d = await bounded($, placementDecision($, st, clock()), PLAN_MS);
      // Past the deadline the placement settles at "off" unless it was decided meanwhile.
      const pl = d === TIMED_OUT ? st.diet.placement || (st.diet.placement = { defer: false, reason: 'timed out' }) : d;
      if (d === TIMED_OUT && pl.reason === 'timed out') failed = timedOut(PLAN_MS, 'tool placement left as the engine has it');
      // B6 review F8: a tool the user keeps (prefix.keepTools) is never deferred either (the config is
      // loaded by the placement decision above).
      const keep = st.cfg && st.cfg.prefix && Array.isArray(st.cfg.prefix.keepTools) ? st.cfg.prefix.keepTools : [];
      if (pl && pl.defer === true && !keepByConfig(e.tool, keep)) {
        out = { ...r, isDeferred: true };
        const t = st.diet.tools.get(e.tool);
        if (t) t.pluginDeferred = true;
      }
    }
  } catch (err) {
    out = r;
    failed = err;
  }
  if (failed) {
    try {
      await logError($, st, 'tool.describe', failed);
    } catch (err) {
      // logging never changes the answer
    }
  }
  return out;
}

// tool.offer: the main loop and every tool outside REMOVABLE pass at once (no `$` call); for an agent's
// REMOVABLE engine tool the agent's decision is asked (computed once, bounded). Only a STRONG keep-list
// decision answers `isOffered: false`, and only for a tool it does not keep. Fails open: the tool stays.
async function onOffer($, e, next) {
  // B9b: a keep-alive fork keeps its parent's tools exactly (its cache read depends on them: the list is never
  // changed). B9b review F1: each CALL it makes is not offered (a fork's calls are asked, d.ts ToolOfferInput `for`;
  // 2.1.330 asks for the list only, so tool.call's deny is the guard there too).
  if (isKaFork(e)) return e && e.for === 'call' ? { isOffered: false } : next(e);
  try {
    noteOffer(st, e);
  } catch (err) {
    // telemetry of the pool only
  }
  // 0.4.1 item 1: an agent's claude.ai connector tool is asked about too (prefix.agentConnectors).
  const conn = !!e && typeof e.agentId === 'string' && e.agentId !== '' && connectorOf(e.tool, e.provider) !== null;
  if (!e || typeof e.agentId !== 'string' || e.agentId === '' || (!conn && !removable(e.tool, e.provider))) {
    const r0 = await next(e);
    try {
      noteOffered(st, e, r0);
    } catch (err) {
      // the check's record only
    }
    return r0;
  }
  let remove = false;
  let drop = false;
  let failed = null;
  try {
    const d = await bounded($, dietDecision($, st, e.agentId, clock()), PLAN_MS);
    // Past the deadline the loop's decision settles at "no diet" unless it was decided meanwhile.
    const fin = d === TIMED_OUT ? settleDiet(st, e.agentId, NO_DIET('timed out')) : d;
    if (d === TIMED_OUT && fin.reason === 'timed out') failed = timedOut(PLAN_MS, 'tool offered');
    if (conn) {
      const keep = st.cfg && st.cfg.prefix && Array.isArray(st.cfg.prefix.keepTools) ? st.cfg.prefix.keepTools : [];
      drop = connectorDrops(fin.conn, e.tool, e.provider, keep);
    } else remove = offerRemoves(fin, e.tool, e.provider);
  } catch (err) {
    remove = false;
    drop = false;
    failed = err;
  }
  const r = await next(e);
  let out = r;
  if (remove || drop) {
    out = { ...(r && typeof r === 'object' ? r : {}), isOffered: false };
    try {
      const l = dietLoop(st, e.agentId);
      if (remove) l.removed.add(e.tool);
      else {
        if (!(l.connDropped instanceof Set)) l.connDropped = new Set();
        if (l.connDropped.size < MAX_POOL_NAMES) l.connDropped.add(e.tool);
      }
    } catch (err) {
      // telemetry only
    }
  }
  try {
    noteOffered(st, e, out);
  } catch (err) {
    // the check's record only
  }
  if (failed) {
    try {
      await logError($, st, conn ? 'tool.offer.connectors' : 'tool.offer', failed);
    } catch (err) {
      // logging never changes the answer
    }
  }
  return out;
}

// The names-only rewrite (a test seam swaps it, so the invariant below is tested against a lossy rewrite).
let rewriteListing = skillNamesOnly;
export function listingRewriterForTest(fn) {
  rewriteListing = typeof fn === 'function' ? fn : skillNamesOnly;
}

// prompt.attachment: only the skill listing is looked at; every other attachment passes by identity. The
// loop's decision (agents: names only in STANDARD; main: kept) rewrites it; an unparsable listing stays.
async function onAttachment($, e, next) {
  // 0.4.1 item 1: an agent loop's attachments once a claude.ai connector is known in this load.
  if (e && e.type !== 'skill_listing' && typeof e.agentId === 'string' && e.agentId !== '' && st.diet.connectors instanceof Set && st.diet.connectors.size > 0 && !isKaFork(e)) return onConnAttachment($, e, next);
  if (!e || e.type !== 'skill_listing' || isKaFork(e)) return next(e);
  const r = await next(e);
  let out = r;
  let failed = null;
  try {
    if (r && typeof r === 'object' && typeof r.text === 'string' && r.text !== '') {
      const id = typeof e.agentId === 'string' && e.agentId !== '' ? e.agentId : 'main';
      const l = dietLoop(st, id);
      st.diet.lastListingChars = r.text.length;
      const got = await bounded($, dietDecision($, st, id, clock()), PLAN_MS);
      const d = got === TIMED_OUT ? settleDiet(st, id, NO_DIET('timed out')) : got;
      if (got === TIMED_OUT && d.reason === 'timed out') failed = timedOut(PLAN_MS, 'skill listing left as it is');
      if (d && d.skillListing === 'names-only') {
        let t = rewriteListing(r.text);
        // B8 invariant before answering: every skill name of the listing is in the names-only text; else the
        // listing goes as it is and the breaker switches the trim off for new loops of this session.
        if (t && !listingKeepsNames(r.text, t.text)) {
          t = null;
          noteFailure($, st, 'skill-listing', { code: 'names-lost' }, true);
        }
        if (t) {
          out = { ...r, text: t.text };
          l.listing = { action: 'names-only', items: t.items, beforeChars: t.beforeChars, afterChars: t.afterChars };
        } else l.listing = { action: 'unparsed', beforeChars: r.text.length, afterChars: r.text.length };
      } else if (d && d.skillListing === 'drop') {
        out = { ...r, text: null };
        l.listing = { action: 'drop', beforeChars: r.text.length, afterChars: 0 };
      } else l.listing = { action: 'keep', beforeChars: r.text.length, afterChars: r.text.length };
    }
  } catch (err) {
    out = r;
    failed = err;
  }
  if (failed) {
    try {
      await logError($, st, 'prompt.attachment', failed);
    } catch (err) {
      // logging never changes the answer
    }
  }
  return out;
}

// 0.4.1 item 1: an agent loop's attachment (never the main session's, never a skill listing):
//   - the MCP instruction block ("# MCP Server Instructions" ...): the `## claude.ai <Server>` sections of the
//     servers the agent's decision drops are taken out (an agent whose definition lists its tools gets the block
//     although its pool holds no claude.ai tool: diet patch B). Invariant before answering: the header and every other
//     section byte-identical (else the block goes as it is and the connector-drop breaker trips);
//   - the connector canary: a deferred-tool listing (`deferred_tools_delta` only: review F2, any other text may name
//     a tool in prose) that still offers a tool this load answered not offered fails it (`listed-after-drop`); one
//     that offers none, or an instruction block of such a loop left without a dropped section, passes it.
async function onConnAttachment($, e, next) {
  const r = await next(e);
  let out = r;
  let failed = null;
  try {
    const text = r && typeof r === 'object' && typeof r.text === 'string' && r.text !== '' ? r.text : null;
    if (!text) return r;
    const l = dietLoop(st, e.agentId);
    const isBlock = text.trimStart().startsWith(MCP_INSTRUCTIONS_HEAD);
    if (l.connDropped.size && e.type === 'deferred_tools_delta') {
      const still = listedDropped(text, l.connDropped);
      if (still.length) {
        noteFailure($, st, 'connector-drop', { code: 'listed-after-drop' }, true);
        void canary($, st, 'connector-drop', 'fail', 'listed-after-drop', st.cfg);
      }
      else void canary($, st, 'connector-drop', 'pass', 'listing-clean', st.cfg);
    }
    if (!isBlock) return r;
    const got = await bounded($, dietDecision($, st, e.agentId, clock()), PLAN_MS);
    const d = got === TIMED_OUT ? settleDiet(st, e.agentId, NO_DIET('timed out')) : got;
    if (got === TIMED_OUT && d.reason === 'timed out') failed = timedOut(PLAN_MS, 'instruction block left as it is');
    const c = d && d.conn ? d.conn : null;
    const strip = c && c.drop === true ? stripConnectorSections(text, (n) => serverDropped(c, n), st.diet.mcpServers) : null;
    // No strip: the engine left out every dropped server's section itself (the offer route: what the measurement
    // showed), or nothing is dropped (a timed-out decision is logged below). Review F3: a cut that could take what
    // is not the server's is not made (the block goes whole; no breaker, no canary verdict; one event says so).
    if (strip && strip.aborted) {
      l.conn.kept++;
      if (l.conn.kept <= 3) void bounded($, writeLog($, st, event(lastSessionId, e.agentId, null, 'prefix', 'connectors-block-kept', { type: typeof e.type === 'string' ? e.type.slice(0, 40) : null, why: strip.aborted, chars: text.length })), LOG_MS);
    } else if (!strip) {
      if (c && c.drop === true && l.connDropped.size) void canary($, st, 'connector-drop', 'pass', 'block-left', st.cfg);
    } else if (!sectionsIntact(text, strip.text, strip.dropped)) noteFailure($, st, 'connector-drop', { code: 'sections-changed' }, true);
    else {
      out = { ...r, text: strip.text };
      l.conn.stripped++;
      l.conn.sections += strip.dropped.length;
      l.conn.strippedChars += text.length - (strip.text === null ? 0 : strip.text.length);
      // One event per strip (counts only): how many sections and chars left the agent's instruction block.
      if (l.conn.stripped <= 3) void bounded($, writeLog($, st, event(lastSessionId, e.agentId, null, 'prefix', 'connectors-block', { type: typeof e.type === 'string' ? e.type.slice(0, 40) : null, sections: strip.dropped.length, keptSections: strip.keptSections, beforeChars: text.length, afterChars: strip.text === null ? 0 : strip.text.length, offerDrops: l.connDropped.size })), LOG_MS);
    }
  } catch (err) {
    out = r;
    failed = err;
  }
  if (failed) {
    try {
      await logError($, st, 'prompt.attachment.connectors', failed);
    } catch (err) {
      // logging never changes the answer
    }
  }
  return out;
}

// One `prefix/diet` event per loop, after its first request (turn.step after-phase): the pool before and
// after (counts, description chars), the listing sizes, the decision and its rules, the first request's
// prompt size. Nothing when the levers are off. Returns the fields, or null.
export async function noteDiet($, st, e, result, now) {
  if (!e) return null;
  const id = typeof e.agentId === 'string' && e.agentId !== '' ? e.agentId : 'main';
  if (st.diet.noted.has(id)) return null;
  const cfg = await getConfig($, st, now);
  if (!leversOn(cfg) || !st.dataDir) return null;
  st.diet.noted.add(id);
  const l = st.diet.loops.get(id) || { pool: new Set(), removed: new Set(), listing: null };
  // A loop whose Skill tool was removed gets no listing at all: the size of the last listing seen is what it saved.
  const listing = l.listing || (l.removed.has('Skill') && st.diet.lastListingChars > 0 ? { action: 'gone-with-skill', beforeChars: st.diet.lastListingChars, afterChars: 0 } : null);
  const agent = id === 'main' ? null : st.agents.get(id) || null;
  const fields = dietFields({
    loop: id === 'main' ? 'main' : 'agent',
    kind: id === 'main' ? st.mainKind : agent ? agent.kind : null,
    pool: [...l.pool],
    removed: [...l.removed],
    tools: st.diet.tools,
    listing,
    decision: st.diet.decided.get(id) || null,
    placement: st.diet.placement,
    usage: result && result.usage && typeof result.usage === 'object' ? result.usage : null,
    connDropped: l.connDropped instanceof Set ? l.connDropped.size : 0,
    connBlock: l.conn || null,
  });
  await writeLog($, st, event(await sessionId($), id === 'main' ? null : id, agent ? agent.names[0] || null : null, 'prefix', 'diet', fields));
  await dietCanaries($, st, id, l, result, cfg);
  return fields;
}

// B8 verify-on-first-use of the diet, after a loop's first request (class B). A check that cannot observe
// the effect records nothing (B8 review F5: unverified, never passed):
//   tool-defer     the main loop with tools the plugin deferred: pass when the list-time pool it was offered
//                  holds ToolSearch (the deferred tools stay reachable) and the request was answered. ToolSearch
//                  missing is a setting of that session (`--disallowedTools ToolSearch`, a resumed conversation
//                  that ran without it, a provider or endpoint without tool search; the engine then declares
//                  the deferred tools in full: B6 review F7 probe): cannot tell, never a failure.
//   tool-remove    an agent loop with tools removed: pass only when this load answered the loop's list-time
//                  offers and no removed tool is in that offered pool, and the first response called none of
//                  them; else cannot tell. A model call of a removed tool reaching tool.call fails it (onToolCall).
//   skill-listing  the names-only listing's invariant runs before answering (onAttachment); whether the engine
//                  sent that text is not observable to the mod: no pass is recorded.
// A request with no response is "cannot tell" (a network failure is no verdict on the mechanism).
async function dietCanaries($, st, id, l, result, cfg) {
  const answered = !!(result && result.stopReason && result.usage && typeof result.usage === 'object');
  if (!answered) return null;
  if (id === 'main') {
    const deferred = [...st.diet.tools.values()].some((x) => x && x.pluginDeferred);
    if (!deferred) return null;
    const offered = l.offered instanceof Set ? l.offered : new Set();
    if (l.listSeen === true && offered.has('ToolSearch')) return canary($, st, 'tool-defer', 'pass', 'toolsearch-in-pool', cfg);
    return null;
  }
  if (l.removed.size && l.listSeen === true && l.offered instanceof Set) {
    const shown = [...l.removed].some((t) => l.offered.has(t));
    const called = (Array.isArray(result.toolUses) ? result.toolUses : []).some((u) => u && typeof u.name === 'string' && l.removed.has(u.name));
    if (!shown && !called) await canary($, st, 'tool-remove', 'pass', 'list-pool', cfg);
  }
  return null;
}

// B8: observers of the classic (command) hook chain. The engine runs this plugin's command hooks beneath
// the mod and folds their answers; `next` resolves that folded answer, which these return unchanged (by
// identity). They only look: the rules text and the Bash view the hooks gave did reach the engine (the
// verify-on-first-use checks of `rules` and `spill`, class A, report only).
const ONCE_MARKER = 'inject-once.json';
const hasMark = (v, mark) => (Array.isArray(v) ? v : typeof v === 'string' ? [v] : []).some((x) => typeof x === 'string' && x.includes(mark));
const hasContext = (r) => !!r && typeof r === 'object' && (Array.isArray(r.additionalContext) ? r.additionalContext : typeof r.additionalContext === 'string' ? [r.additionalContext] : []).some((x) => typeof x === 'string' && x.trim() !== '');

async function checkRules($, st, e, r, startMs) {
  if (st.canaryDone.has('rules') || !e || typeof e.session_id !== 'string') return null;
  // classic.SessionStart can come before this load's session.start (in -p: measured): find the data folder.
  if (!st.dataDir) await getConfig($, st, clock());
  if (!st.dataDir) return null;
  const agent = typeof e.agent_id === 'string' && e.agent_id !== '' ? e.agent_id : 'main';
  const once = parseJsonText(await readOrNull($, joinPath(st.dataDir, 'state', shortId(e.session_id), shortId(agent), ONCE_MARKER))).value;
  // Expected only when this start's hook sent a built-in text (its once marker is new).
  const expected = !!(once && typeof once === 'object' && Number(once.at) >= startMs - 2000 && typeof once.source === 'string' && once.source.startsWith('builtin'));
  const seen = !!(r && typeof r === 'object' && RULES_MARKS.some((m) => hasMark(r.additionalContext, m)));
  if (seen) return canary($, st, 'rules', 'pass', 'context-folded', st.cfg);
  // B8 review F4: a failure needs the folded answer to carry hook context at all (other texts, not ours).
  // An answer with none is what a guarded install shows a user's mod (PLAN R4: hook context hidden there):
  // cannot tell.
  if (expected && hasContext(r)) return canary($, st, 'rules', 'fail', 'context-missing', st.cfg);
  return null;
}

async function onClassicSessionStart($, e, next) {
  const t0 = clock();
  try {
    // 0.5.0 WP7 W7 fix round: how this session began (a resume or `--continue` shows its whole conversation to the first request seen:
    // that is no start prefix for the `cold-return` line's /clear figure). `compact` and any other source leave it as it was.
    const src = e && typeof e.source === 'string' ? e.source : null;
    if (src === 'startup' || src === 'resume' || src === 'clear') st.hints.resumed = src === 'resume';
  } catch (err) {
    // the line's figure only
  }
  const r = await next(e);
  try {
    if (!st.canaryDone.has('rules')) void bounded($, checkRules($, st, e, r, t0), AFTER_MS);
  } catch (err) {
    // observe only
  }
  return r;
}

// B9b review F9: whether a SubagentStart is one of this plugin's keep-alive forks: its id is known, or a fork starts
// while this plugin is starting one (the event can come before the spawn answers with the id).
function isKaForkStart(e) {
  if (!e || !st.ka) return false;
  if (typeof e.agent_id === 'string' && st.ka.forks.has(e.agent_id)) return true;
  const sp = st.ka.spawning;
  const type = typeof e.agent_type === 'string' ? e.agent_type.trim() : '';
  return !!(sp && clock() - sp.at < KA_FIRE_MS + 2000 && (type === 'fork' || type === ''));
}

// Pre-release M1: a resumed subagent's add-on (the long-agent lines its first text lacked). Claude Code drops a
// repeat SubagentStart context while the agent's first copy is in its resumed messages, so the SubagentStart hook
// leaves it in <state>/<session>/<agent>/addon-pending.json (lib/handlers.mjs repeatStart) and the mod appends it
// to that agent's own conversation: `$.session.append({ message: user text, agentId })`, the G3 note's channel.
// d.ts: an agentId must name a RUNNING loop, "a run counts from its turn.start, where an awaited user row rides
// its first request"; an agent's first request waits for the turn.start hooks 3 s at most. So the row is
// appended at the agent's turn.start (or at its SubagentStart when its turn.start came first), awaited, bounded.
// `rules/injected part add-on` (what stats counts) and the once marker's `addOn` are written only when the engine
// accepted the row; otherwise `rules/add-on-undelivered` with the reason, and the next resume offers the lines
// again. Mechanism health is the `agent-note` component's (same call; class B: off in safe mode / tripped).
// 2.1.330 (live, pre-release round): the append at turn.start / SubagentStart is refused ("no running loop": that
// version neither counts a run from its turn.start nor waits for those hooks). Then the add-on waits for the
// run's first request to end: a `tool_use` stop means a next request of this run follows and carries the row (the
// G3 note's live path on 2.1.330), so it is appended there; any other stop ends the run: not sent (logged
// undelivered `run-ended`; the next resume offers the lines again).
const ADDON_PENDING_FILE = 'addon-pending.json';
const ADDON_MS = 2000;
const ADDON_FRESH_MS = 10000;
const ADDON_STEP_MS = 30 * 60000;
const ADDON_MAX_CHARS = 10000;
const NOT_RUNNING = /not running|no running|names no/i;

function addOnValid(p, id) {
  return !!(p && typeof p === 'object' && !Array.isArray(p) && p.v === 1 && p.agentId === id && typeof p.text === 'string' && p.text !== '' && p.text.length <= ADDON_MAX_CHARS && Number.isFinite(Number(p.at)) && Array.isArray(p.lines) && p.lines.every((l) => typeof l === 'string'));
}

// SubagentStart (after the command hooks ran): take a pending add-on this start's hook wrote (written at or after
// `startMs`), mark the file taken (a later start never takes it again), deliver now when the agent's turn.start
// came first.
async function addOnTake($, st, e, startMs) {
  const id = typeof e.agent_id === 'string' ? e.agent_id : '';
  if (!id || typeof e.session_id !== 'string' || e.session_id === '') return;
  if (!st.dataDir) await getConfig($, st, clock());
  if (!st.dataDir) return;
  const file = joinPath(st.dataDir, 'state', shortId(e.session_id), shortId(id), ADDON_PENDING_FILE);
  const p = parseJsonText(await readOrNull($, file)).value;
  if (!addOnValid(p, id) || Number(p.at) < startMs - 1000) return;
  try {
    await $.fs.write(file, JSON.stringify({ v: 1, agentId: id, at: Number(p.at), textSha256: typeof p.textSha256 === 'string' ? p.textSha256 : null, taken: true, takenAt: clock() }) + '\n');
  } catch (err) {
    // the freshness test alone keeps a later start from taking it
  }
  st.addOn.pending.set(id, { sid: e.session_id, agentType: typeof e.agent_type === 'string' ? e.agent_type : null, text: p.text, textSha256: typeof p.textSha256 === 'string' ? p.textSha256 : null, chars: p.text.length, lines: p.lines.slice(0, 20), event: p.event && typeof p.event === 'object' && !Array.isArray(p.event) ? p.event : {}, at: clock() });
  const seen = st.addOn.turns.get(id);
  if (typeof seen === 'number' && clock() - seen <= ADDON_FRESH_MS) await addOnDeliver($, st, id, 'SubagentStart');
}

// The append itself; one try per pending add-on. The once marker (inject-once.json) gets the delivered lines so
// the next resume does not offer them again.
async function addOnDeliver($, st, id, via) {
  const p = st.addOn.pending.get(id);
  st.addOn.pending.delete(id);
  st.addOn.turns.delete(id);
  if (!p || clock() - p.at > (p.atStep ? ADDON_STEP_MS : ADDON_FRESH_MS)) {
    if (p) void bounded($, writeLog($, st, event(p.sid, id, p.agentType, 'rules', 'add-on-undelivered', { part: 'add-on', via, reason: 'stale', chars: p.chars, textSha256: p.textSha256, lines: p.lines })), LOG_MS).then(null, () => {});
    return;
  }
  let reason = null;
  if (!compOn(st, 'agent-note', st.cfg)) reason = 'component-off';
  else {
    try {
      const r = await bounded($, Promise.resolve().then(() => $.session.append({ message: { type: 'user', content: [{ type: 'text', text: p.text }] }, agentId: id })), ADDON_MS);
      if (r === TIMED_OUT) {
        reason = 'timeout';
        noteFailure($, st, 'agent-note', { code: 'timeout' });
      } else if (!r || typeof r !== 'object' || r.deny !== undefined) {
        reason = r && typeof r === 'object' && typeof r.deny === 'string' ? clip(r.deny, 200) : 'no-answer';
        if (!NOT_RUNNING.test(reason)) noteFailure($, st, 'agent-note', { code: 'refused' });
      }
    } catch (err) {
      reason = clip(scrubPaths(String((err && err.message) || err)), 200) || 'error';
      if (!NOT_RUNNING.test(reason)) noteFailure($, st, 'agent-note', err);
    }
  }
  // Not running yet (2.1.330): wait for the end of the run's first request (addOnAfterStep).
  if (reason !== null && NOT_RUNNING.test(reason) && !p.atStep) {
    st.addOn.pending.set(id, { ...p, atStep: true, firstRefusal: reason, at: clock() });
    return;
  }
  if (reason !== null) {
    void bounded($, writeLog($, st, event(p.sid, id, p.agentType, 'rules', 'add-on-undelivered', { part: 'add-on', via, reason, firstRefusal: p.firstRefusal, chars: p.chars, textSha256: p.textSha256, lines: p.lines })), LOG_MS).then(null, () => {});
    return;
  }
  void canary($, st, 'agent-note', 'pass', 'append-resolved', st.cfg);
  // The row is accepted: the request goes on; the bookkeeping runs beside it.
  void bounded($, addOnRecord($, st, id, p, via), AFTER_MS).then(null, () => {});
}

async function addOnRecord($, st, id, p, via) {
  let onceSaved = false;
  try {
    const f = joinPath(st.dataDir, 'state', shortId(p.sid), shortId(id), ONCE_MARKER);
    const once = parseJsonText(await bounded($, readOrNull($, f), LOG_MS)).value;
    if (once && typeof once === 'object' && !Array.isArray(once)) {
      const before = once.addOn && Array.isArray(once.addOn.lines) ? once.addOn.lines.filter((l) => typeof l === 'string') : [];
      once.addOn = { at: clock(), channel: 'session.append', textSha256: p.textSha256, chars: p.chars, lines: [...before, ...p.lines.filter((l) => !before.includes(l))] };
      const w = await bounded($, Promise.resolve().then(() => $.fs.write(f, JSON.stringify(once, null, 2) + '\n')), LOG_MS);
      onceSaved = w !== TIMED_OUT;
    }
  } catch (err) {
    onceSaved = false;
  }
  await bounded($, writeLog($, st, event(p.sid, id, p.agentType, 'rules', 'injected', { ...p.event, channel: 'session.append', part: 'add-on', reinject: 'resumed', via, delivered: via === 'turn.step' ? 'next-request' : 'first-request', firstRefusal: p.firstRefusal, onceSaved })), LOG_MS);
}

// turn.step after-phase of an agent whose add-on waits for its run (2.1.330): a `tool_use` stop = a next request
// of this run follows and carries the row; any other stop ends the run (not sent).
async function addOnAfterStep($, st, e, result) {
  const id = e && typeof e.agentId === 'string' && e.agentId !== '' ? e.agentId : null;
  const p = id ? st.addOn.pending.get(id) : null;
  if (!p || !p.atStep) return;
  const stop = result && typeof result === 'object' ? result.stopReason : null;
  if (stop === 'tool_use') return addOnDeliver($, st, id, 'turn.step');
  st.addOn.pending.delete(id);
  await bounded($, writeLog($, st, event(p.sid, id, p.agentType, 'rules', 'add-on-undelivered', { part: 'add-on', via: 'turn.step', reason: 'run-ended', stop: typeof stop === 'string' ? clip(stop, 30) : null, firstRefusal: p.firstRefusal, chars: p.chars, textSha256: p.textSha256, lines: p.lines })), LOG_MS);
}

// turn.start of an agent run (after core minted the turn): deliver its pending add-on, or note the run so a
// SubagentStart that comes after it delivers.
async function addOnTurnStart($, st, id) {
  if (st.addOn.pending.has(id)) return addOnDeliver($, st, id, 'turn.start');
  st.addOn.turns.set(id, clock());
  if (st.addOn.turns.size > 50) {
    const cut = clock() - ADDON_FRESH_MS;
    for (const [k, v] of st.addOn.turns) if (v < cut) st.addOn.turns.delete(k);
  }
  return undefined;
}

async function onClassicSubagentStart($, e, next) {
  const t0 = clock();
  const r = await next(e);
  // B9b review F9: the plugin's own keep-alive fork gets no rules text (nor any other hook context: it is a cache
  // read with every tool refused, and its parent's conversation, rules included, is already in its prompt). The
  // command hooks beneath (the user's SubagentStart hooks too) have run for it; only their added context is left
  // out. A block or a stop they answered stands.
  try {
    if (isKaForkStart(e) && r && typeof r === 'object' && Object.prototype.hasOwnProperty.call(r, 'additionalContext')) {
      const { additionalContext, ...rest } = r;
      const fe = typeof e.agent_id === 'string' ? st.ka.forks.get(e.agent_id) : null;
      st.life.events.push(kaLog((fe && fe.target) || (st.ka.spawning && st.ka.spawning.parent) || 'main', 'fork-context-dropped', { chars: (Array.isArray(additionalContext) ? additionalContext.join('') : String(additionalContext || '')).length }));
      return rest;
    }
  } catch (err) {
    // the answer as the hooks gave it
  }
  try {
    if (!st.canaryDone.has('rules') && !isKaForkStart(e)) void bounded($, checkRules($, st, e, r, t0), AFTER_MS);
  } catch (err) {
    // observe only
  }
  // Pre-release M1: a resumed subagent's add-on, handed over by the hook beneath (never for this plugin's fork).
  try {
    if (e && typeof e.agent_id === 'string' && e.agent_id !== '' && !isKaForkStart(e)) await bounded($, addOnTake($, st, e, t0), ADDON_MS + LOG_MS);
  } catch (err) {
    // the answer stands
  }
  return r;
}

async function onClassicPostToolUse($, e, next) {
  const r = await next(e);
  try {
    if (!st.canaryDone.has('spill') && e && e.tool_name === 'Bash' && r && typeof r === 'object') {
      const u = r.updatedToolOutput;
      if (u && typeof u === 'object' && typeof u.stdout === 'string' && u.stdout.includes('[usage-saver]')) void canary($, st, 'spill', 'pass', 'view-folded', st.cfg);
    }
  } catch (err) {
    // observe only
  }
  return r;
}

// agent.spawn only observes: no .catch handler, because a catch that calls next(e) could start a
// second agent if next itself failed. A failing observer is skipped and the spawn stands.
// ---------------------------------------------------------------- compaction (B7, PLAN K3, T4)
//
// `session.compact` asks every hooks module before core compacts a loop (main: no agentId). Defaults:
// `next(e)` with the identical event (the native summary, with the PreCompact instructions). Acting only
// with the plugin on, config and policy clean, the loop's cell, and the component on:
// - `{ skip }` (component window-skip): an auto trigger of a loop whose cell wants a higher window than the
//   session floor this plugin set, while an upper size estimate is 20k below the loop's own firing point;
// - `{ messages }` (component compaction-stub, opt-in `compaction.onAuto: stub`; never resumed or
//   background subagents — policy constraint stub-scope): old large tool results replaced by stubs, every
//   other message the engine's own object; the cleared texts written and size-checked first (one file per
//   tool_use_id: the same stub bytes at every compaction and after a resume), the invariants re-checked
//   (lib/compact.mjs checkStub), the answer standing only when it frees at least `compaction.minFreedShare`
//   of the loop and leaves it below the firing point; otherwise, and on ANY doubt (error, deadline, a
//   failed write or check), `next(e)`.
// - precompute: `{ skip }` only where the loop will be stubbed (a precomputed summary would be paid for and
//   thrown away); every other precompute passes.
// - an interactive resume of a session whose main loop was stubbed: the originals come back (R2-10), so
//   `session.start` calls `$.session.compact()` and this hook re-stubs exactly the recorded results; for
//   that call it answers `{ skip }` rather than ever letting core summarize.
// Verify on first use: the loop's next request must succeed and write under half its prompt to the cache;
// an invalid-request error trips the component for the session and the Claude Code version.
const COMPACT_MS = 6000;
const RESTUB_MS = 4000;
// 0.4.6 fix 1 (RR F4): how long a precomputed summary of a loop is taken to be the engine's (the long-session replay: the one older
// than an hour, long before its auto check, was not used: the engine made a new summary).
export const PRECOMPUTE_KEEP_MS = 60 * 60000;
// The models a stub answer was probed on (PLAN K3: Haiku 5.5, Sonnet 5.5, Opus 5.5, Fable 5.2; B7 probes;
// 0.4.2: Mythos 5.2 at max effort on 2.1.332, the probe runs of this project: stub at auto compaction interactive /
// headless / one-shot subagent, cold cut, re-stub at -p --resume, effort and thinking identical, all answers right;
// Opus 4.8 at xhigh on 2.1.332, the probe runs of this project: the same checks, all passed in-process; a --resume of a stubbed
// Opus 4.8 session gets one HTTP 400 from Claude Code's resume loader, which retries without thinking: README).
// Any other model keeps the native summary. One gate: the stub answer, the cold cut and both re-stub arms.
export const STUB_MODELS = /^claude-(haiku-5-5|sonnet-5-5|opus-5-5|fable-5-2|mythos-5-2|opus-4-8)$/;
// 0.4.5 OP1(a): the one gate. A model of STUB_MODELS, or one the user added in config.json
// `compaction.stubModelsExtra` (validated ids; documented: only after a short probe on that model). The compaction-stub
// canary guards an added model the same way: a failed check turns the stub off.
export function stubModelOk(model, cfg) {
  const id = typeof model === 'string' ? normalizeModelId(model) : null;
  if (!id) return false;
  return STUB_MODELS.test(id) || stubModelsExtra(cfg).includes(id);
}
// 0.5.0 WP5 (round 5, D14): the gate the three call sites ask. The same ids as `stubModelOk` (the six probed ones and
// `compaction.stubModelsExtra`), and in addition a verdict of the model's own card: a first-use check of a LISTED id that
// failed on this Claude Code version refuses that id (`model-failed-here`), whatever the config says. Never a name test of
// its own: `mc.stubGate` is the one rule (the library's list of probed ids is pinned equal to STUB_MODELS by a test).
// A card not read yet is read first (bounded) for an id outside the probed list; a read that fails leaves the config's answer.
async function stubGateOf($, st, model, cfg) {
  try {
    const key = mc.cardKey(model);
    if (!key) return { ok: false, reason: 'model-not-probed' };
    if (!mc.STUB_SEED_IDS.includes(key) && cardOn(st) && !st.cardMeta.tried.has(key)) await bounded($, cardLoad($, st, key), LOG_MS);
    return mc.stubGate(key, cfg, st.cards.get(key) || null, st.engineVersion || null);
  } catch (err) {
    return { ok: false, reason: 'model-not-probed' };
  }
}
// The first-use check of a stub answer, as `{ component, result, model }` (noteCompactStep / noteCompactError). For an id
// OUTSIDE the probed list the verdict goes into that id's card for this Claude Code version (D14), written at once; it
// trips nothing for any other model. Returns true when the card took it; false (a probed id, no card store, no version,
// another component) leaves the check to the component canary as before.
function stubVerdictToCard($, st, chk) {
  try {
    if (!chk || (chk.component !== 'compaction-stub' && chk.component !== 'cold-cut') || (chk.result !== 'pass' && chk.result !== 'fail')) return false;
    const key = mc.cardKey(chk.model);
    const ver = st.engineVersion || null;
    if (!key || !ver || mc.STUB_SEED_IDS.includes(key)) return false;
    const verdict = chk.result === 'pass' ? 'verified' : 'failed';
    // Fix round 5: the check word is the one the check ran under (a 400 is `next-request-400`).
    const check = typeof chk.check === 'string' && chk.check !== '' ? chk.check : 'next-request-cache';
    const res = cardOn(st)
      ? cardApply(st, key, () => {
          const ctx = cardCtx(st);
          const cur = st.cards.get(key) || mc.emptyCard(chk.model, ctx);
          if (!cur) return { dirty: false, held: false };
          const nx = mc.setStubVerdict(cur, ver, verdict, ctx, check);
          if (nx !== cur) st.cards.set(key, nx);
          return { dirty: nx !== cur, held: true };
        })
      : null;
    if (res && res.held) {
      void cardMirror($, st, true);
      return true;
    }
    // Fix round 5: the card cannot take the verdict (the card cap, no card, the store off): the per-id rule still
    // holds. A failure counts for THIS SESSION only (the session breaker), never the component canary, which would
    // turn the stub off for every model of this Claude Code version; a pass records nothing.
    if (chk.result === 'fail') noteFailure($, st, chk.component, { code: check }, true);
    return 'session';
  } catch (err) {
    return false;
  }
}

export function createCompactState() {
  // B7 review F5/F10: `skips` per loop { at, since } (a request answered since the skip); `stubbed` per loop:
  // when this load last answered its compaction with stubs (a 400 after it is always the stub's failure).
  // Release fixes F5: `sys` per loop: its system prompt + tools in tokens (the cache read of the first request this load
  // saw of it; a main session's first request that read nothing takes the B6 shared-prefix measurement).
  // 0.4.0 item 8: `afterRound` per loop: it skipped one auto check right after a tool round (cleared at its next
  // compaction answer, so each cut or summary is deferred once at most).
  // 0.4.5 FR3: `flight` per loop { open, returnedAt }: the model's tool calls open now and when the last one returned
  // (kept only while a re-stub is armed).
  // 0.4.6 item 4c: `precomputed` per loop: when the engine last precomputed its summary (a precompute this load did
  // not skip), cleared by the loop's next compaction answer.
  return { loops: new Map(), verify: new Map(), restub: null, restubAuto: new Map(), folders: new Map(), noted: 0, skips: new Map(), defNoted: new Set(), stubbed: new Map(), stubbedBy: new Map(), sys: new Map(), afterRound: new Map(), flight: new Map(), precomputed: new Map() };
}

// 0.4.1 item 6: a model-spawned fork of a loop (agent.spawn `fork`, type `fork`); this plugin's own keep-alive forks
// never reach the compaction code.
export function isForkLoop(st, loop) {
  if (typeof loop !== 'string' || loop === '' || loop === 'main') return false;
  const a = st.agents.get(loop);
  return !!a && (a.fork === true || a.type === 'fork');
}

// 0.4.5 fix round 2 (N3): the cache age the stub's cache test still trusts for a loop: its TTL less 30 s (1h less 100 s).
export const STUB_CHECK_AGE_MS = Object.freeze({ '5m': 270000, '1h': 3500000 });
function stubCheckAgeMs(st, loop) {
  const rec = st.life && st.life.ledger && st.life.ledger.agents instanceof Map ? st.life.ledger.agents.get(loop) : null;
  return rec && rec.ttl === '1h' ? STUB_CHECK_AGE_MS['1h'] : STUB_CHECK_AGE_MS['5m'];
}

// When this load last saw a request of the loop (null: none seen). 0.4.5 FR2: its START, when it read (and renewed)
// the cached prefix; a long request (thinking, a long answer) ends minutes later, and an age counted from its end
// let a lapsed 5m cache pass the guard below. `at` (its end) stays for the records that use it.
function prevRequestAt(st, loop) {
  const l = st.compact.loops.get(loop);
  return l && Number.isFinite(l.startAt) ? l.startAt : l && Number.isFinite(l.at) ? l.at : null;
}

// After each request: the loop's size (for the acceptance test) and the stub's verify-on-first-use. `startMs`: when
// this request started (null: unknown; then its end stands for it).
function noteCompactStep($, st, e, result, startMs = null) {
  const reqStart = Number.isFinite(startMs) ? startMs : clock();
  const id = e && typeof e.agentId === 'string' && e.agentId !== '' ? e.agentId : 'main';
  const u = result && result.usage && typeof result.usage === 'object' ? result.usage : null;
  const num = (x) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : 0);
  const prompt = u ? num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens) : 0;
  if (prompt > 0) {
    if (st.compact.loops.size > 2000 && !st.compact.loops.has(id)) st.compact.loops.clear();
    if (!st.compact.sys.has(id)) {
      if (st.compact.sys.size > 2000) st.compact.sys.clear();
      const cr = num(u.cache_read_input_tokens);
      const b6 = id === 'main' ? SHARED_PREFIX_TOKENS[st.mainKind] : null;
      // 0.4.1 item 6: a fork's first request reads its parent's whole history (measured), not
      // its system prompt and tools: unknown.
      st.compact.sys.set(id, isForkLoop(st, id) ? null : cr > 0 ? cr : Number.isFinite(b6) && b6 > 0 ? b6 : null);
    }
    st.compact.loops.set(id, { ctx: prompt, at: clock(), startAt: reqStart, ok: true });
    const sk = st.compact.skips.get(id);
    if (sk) sk.since = true;
  }
  const v = st.compact.verify.get(id);
  if (!v || !u || !result.stopReason) return null;
  // 0.4.1 item 6: Claude Code rebuilds a FORK's system prompt after any compaction of the fork (its own summary or
  // this stub: the parent's prompt is replaced by the session's), so the fork's first request after the answer reads
  // nothing and writes the whole stubbed prompt (seen on 2.1.331: the first request read nothing and wrote the whole prompt; the next request
  // read it back). That request tells nothing about the stub: the check moves to the fork's next request, judged
  // against the prompt this one wrote (an invalid request still fails it at once, noteCompactError).
  if (v.forkDefer && !v.errorsOnly) {
    if (!USAGE_STOPS.has(result.stopReason) || !(prompt > 0)) {
      st.compact.verify.delete(id);
      return null;
    }
    const now = clock();
    st.compact.verify.set(id, { ...v, forkDefer: false, deferred: true, at: now, prevAt: Math.min(reqStart, now), prefixEst: prompt, sysTools: null, head: null });
    return null;
  }
  st.compact.verify.delete(id);
  // After a re-stub at a resume the cache is cold by construction (the resumed process re-writes its prefix:
  // measured on 2.1.331 and 2.1.330): the cache test cannot tell; only an error would count.
  if (v.errorsOnly) return v.passOnSuccess && USAGE_STOPS.has(result.stopReason) ? { component: v.component, result: 'pass', model: v.model || null } : null;
  // A request long after the answer (a /compact, then a pause) may meet a lapsed cache: cannot tell either.
  // 0.4.5 fix round 2 (N3): the bound is the loop's cache TTL (the TTL its last request wrote under, from the ledger,
  // not yet updated by this request): 5m (or unknown) 270 s, 1h 3,500 s; measured from the answer to this request's
  // start.
  const ageMax = stubCheckAgeMs(st, id);
  if (reqStart - v.at > ageMax) return null;
  // B8 review F5 (B7 checks reviewed): so may one whose loop was idle before the answer (a long tool run, a
  // pause before /compact), or whose last request this load did not see: the cache test cannot tell.
  // 0.4.5 FR2: the age is the cache's own: from the start of the loop's previous request (its last read) to the start
  // of this one (this read), never from the previous request's end.
  if (!Number.isFinite(v.prevAt) || Math.max(v.at, reqStart) - v.prevAt > ageMax) return null;
  // B7 review F6: judged against the prefix the request can still read (the unchanged part before the first
  // stub; a skip changes nothing): read at least half of it = pass, under a tenth = fail, else no verdict.
  // Release fixes F5: a stub's check also knows the loop's system prompt + tools and the head before the first stub.
  const verdict = compact.cacheVerdict(num(u.cache_read_input_tokens), v.prefixEst, { sysTools: v.sysTools, head: v.head });
  // 0.4.1 review F6: a fork's deferred check reads back what its rebuilt first request wrote: a pass shows that prefix
  // is stable, not that the stub kept the cache, so it writes no `verified` verdict for the version; a fail still
  // counts (the stubbed prompt was not reusable).
  if (v.deferred === true && verdict === 'pass') return null;
  // 0.4.5 N4: past the 5m bound (270 s from the answer or from the previous request's start) only a PASS counts: a 1h
  // entry read back proves the stub kept the cache, but one that reads nothing after minutes may be a server eviction
  // or a tool-list change, not the stub (a fail there wrote a version-wide trip): no verdict.
  const beyond5m = reqStart - v.at > STUB_CHECK_AGE_MS['5m'] || Math.max(v.at, reqStart) - v.prevAt > STUB_CHECK_AGE_MS['5m'];
  if (beyond5m && verdict === 'fail') return null;
  return verdict ? { component: v.component, result: verdict, model: v.model || null } : null;
}

// A request of a stubbed loop that failed: an invalid request (HTTP 400) right after a stub answer is
// the stub's failure; any other error (network, rate limit, overload) tells nothing.
// B7 review F10: a 400 / invalid_request_error on a loop this load answered with stubs turns the component off for
// the session (invariant), and an error event tells the person to run /compact (a native summary replaces the
// stubbed history).
// 0.4.5 FR1: only the request right after the answer (its `verify` record still held) is the stub's check: a 400 there
// goes to the canary (a version verdict). A later 400 on a stubbed loop counts for THIS SESSION only (an image over the
// size limit hours later is not the stub's failure on this Claude Code version). A 400 that is a size limit (the
// prompt too long, an image over its limits or unreadable, a PDF over its pages or size) tells nothing about the stub
// at all (UNRELATED_400).
// Fix round 2 (N1): only the LIMIT shapes; a schema 400 that lists the allowed block types ('text', 'image',
// 'document') still counts.
const UNRELATED_400 = /prompt is too long|prompt too long|\bimage (?:exceeds|dimensions|is too large|too large)|could not process image|\bpdf\b[^\n"]{0,80}?\b(?:pages|exceeds|too large)/i;
function noteCompactError($, st, e, err) {
  const id = e && typeof e.agentId === 'string' && e.agentId !== '' ? e.agentId : 'main';
  const l = st.compact.loops.get(id);
  if (l) l.ok = false;
  else st.compact.loops.set(id, { ctx: null, at: clock(), ok: false });
  const status = err && (err.status || err.statusCode || (err.error && err.error.status));
  const text = String((err && err.message) || '') + ' ' + String((err && err.error && (err.error.type || (err.error.error && err.error.error.type))) || '');
  const detail = String((err && err.message) || '') + ' ' + String((err && err.error && (err.error.message || (err.error.error && err.error.error.message))) || '');
  const invalid = (status === 400 || /invalid_request_error/.test(text)) && !UNRELATED_400.test(detail);
  const v = st.compact.verify.get(id);
  if (invalid && v) {
    st.compact.verify.delete(id);
    const component = v.component;
    const chk = { component, result: 'fail', model: v.model || null, check: 'next-request-400' };
    // 0.5.0 WP5 (D14): a listed id outside the probed ones fails into its own card (this version), tripping nothing else.
    const took = stubVerdictToCard($, st, chk);
    if (took) {
      // Fix round 5b: `'session'` = the card could not hold it, so the session breaker (every model of this session) acted.
      const fix = took === 'session' ? 'run /compact: a native summary replaces the stubbed history; the stub answer is off for the rest of this session (the model\'s card could not record it)' : 'run /compact: a native summary replaces the stubbed history; the stub answer is off for this model on this Claude Code version';
      void bounded($, writeLog($, st, event(lastSessionId, id === 'main' ? null : id, null, 'error', 'compaction-400', { code: 'invalid_request', check: 'next-request-400', fix })), LOG_MS);
      return chk;
    }
    void canary($, st, component, 'fail', 'next-request-400', st.cfg);
    if (component === 'compaction-stub' || component === 'cold-cut') compaction400($, st, id, component, 'next-request-400');
    return chk;
  } else if (invalid && st.compact.stubbed.has(id)) {
    const component = st.compact.stubbedBy.get(id) || 'compaction-stub';
    if (component === 'compaction-stub' || component === 'cold-cut') compaction400($, st, id, component, 'later-request-400');
  } else if (v && ++v.errors >= 3) st.compact.verify.delete(id);
}
function compaction400($, st, id, component, code) {
  noteFailure($, st, component, { code }, true);
  void bounded($, writeLog($, st, event(lastSessionId, id === 'main' ? null : id, null, 'error', 'compaction-400', { code: 'invalid_request', check: code, fix: 'run /compact: a native summary replaces the stubbed history; the stub answer is off for this session' })), LOG_MS);
}

// The folder of the cleared results: Claude Code's own saved-output folder of the session (readable by
// the agent without a prompt, kept with the transcript), else the session scratchpad, else the data folder.
async function stubFolder($, st, sid) {
  if (st.compact.folders.has(sid)) return st.compact.folders.get(sid);
  let dir = null;
  try {
    const info = await $.session.info();
    const tp = info && typeof info.transcriptPath === 'string' ? info.transcriptPath : '';
    if (tp && /\.jsonl$/.test(tp) && typeof sid === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(sid)) {
      const cut = Math.max(tp.lastIndexOf('/'), tp.lastIndexOf('\\'));
      if (cut > 0) dir = joinPath(tp.slice(0, cut), sid, 'tool-results');
    }
    if (!dir && info && typeof info.scratchpadDir === 'string' && info.scratchpadDir !== '') dir = joinPath(info.scratchpadDir, 'usage-saver-compact');
  } catch (err) {
    dir = null;
  }
  if (!dir && st.dataDir) dir = joinPath(st.dataDir, 'spill', shortId(sid), 'compact');
  if (dir) st.compact.folders.set(sid, dir);
  return dir;
}

const utf8Length = (s) => {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
};

// Writes each cleared result to its file (unless the file already holds it: same size), then checks each
// file's size. Any failure → false (the answer is not given).
async function writeCleared($, stubs, guard) {
  const one = async (s) => {
    const want = utf8Length(s.original);
    let info = null;
    try {
      info = await $.fs.stat(s.file);
    } catch (err) {
      info = null;
    }
    if (!(info && info.kind === 'file' && info.size === want)) {
      if (guard.expired) return false;
      await $.fs.write(s.file, s.original);
      info = await $.fs.stat(s.file);
    }
    return !!(info && info.kind === 'file' && info.size === want);
  };
  for (let i = 0; i < stubs.length; i += 16) {
    const ok = await Promise.all(stubs.slice(i, i + 16).map(one));
    if (ok.includes(false)) return false;
  }
  return true;
}

function stubRecordPath(dataDir, sid, loop) {
  return joinPath(dataDir, 'state', shortId(sid), shortId(loop), 'stub-compact.json');
}

// 0.5.0 R1.2 (review F7): the stub record of a loop as { text, old }. The upgrade gives this plugin a new data folder, so
// a loop 0.4.6 stubbed has its record in the old one: when the new folder has none, the same path under a 0.4.6 data
// folder is READ (never written); such a record is a 0.4.6 record (`old: true`). Fails open: any error is "no record".
async function readStubRecord($, st, sid, loop) {
  const own = await readOrNull($, stubRecordPath(st.dataDir, sid, loop));
  if (own !== null) return { text: own, old: false };
  try {
    const cfgDir = configDirFromEnv(st.env || {}, platformOf($, st));
    if (!cfgDir) return { text: null, old: false };
    const base = joinPath(cfgDir, 'plugins', 'data');
    for (const name of ((await listNames($, base)) || []).filter((n) => n.startsWith(LEGACY_DATA_PREFIX))) {
      const dir = joinPath(base, name);
      if (dir === st.dataDir) continue;
      const text = await readOrNull($, stubRecordPath(dir, sid, loop));
      if (text !== null) return { text, old: true };
    }
  } catch (err) {
    // no record
  }
  return { text: null, old: false };
}

// The policy facts of the compacting loop and whether anything may act (null: pass).
async function compactCell($, st, e, now) {
  const cfg = await getConfig($, st, now);
  if (!leversOn(cfg) || !st.dataDir || !st.defaults) return null;
  await loadCompat($, st, now);
  const pol = await getPolicies($, st, now);
  const cell = await readCell($, st, e, cfg, now);
  const res = resolveCell({ cell, cfg, defaults: st.defaults, explicit: st.explicit, shipped: pol.shipped, overlay: pol.overlay });
  const blocked = readBlocked(st, pol, res);
  return { cfg, cell, res, blocked };
}

// The last TRANSCRIPT_TAIL bytes of a loop's transcript (main: the session's; an agent's: its file under
// <session>/subagents/), read in ranges of at most 4 MiB, the first partial line dropped. Null when unreadable.
const TRANSCRIPT_TAIL = 32 * 1024 * 1024;
const RANGE = 4 * 1024 * 1024;
async function transcriptTail($, st, sid, loop) {
  let file = null;
  try {
    const info = await $.session.info();
    const tp = info && typeof info.transcriptPath === 'string' ? info.transcriptPath : '';
    if (!tp || !/\.jsonl$/.test(tp)) return null;
    if (loop === 'main') file = tp;
    else {
      if (typeof sid !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(sid) || !/^[A-Za-z0-9_@.-]{1,128}$/.test(loop)) return null;
      const cut = Math.max(tp.lastIndexOf('/'), tp.lastIndexOf('\\'));
      file = joinPath(tp.slice(0, cut), sid, 'subagents', `agent-${loop}.jsonl`);
    }
    const s = await $.fs.stat(file);
    const size = s && typeof s.size === 'number' ? s.size : null;
    if (size === null) return null;
    const from = Math.max(0, size - TRANSCRIPT_TAIL);
    const parts = [];
    for (let off = from; off < size; off += RANGE) {
      const t = await $.fs.read(file, { offset: off, length: Math.min(RANGE, size - off) });
      if (typeof t !== 'string') return null;
      parts.push(t);
    }
    const text = parts.join('');
    return from > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } catch (err) {
    return null;
  }
}

// The plan for one compaction: { answer, action, reason, fields } — `answer` null means next(e).
export async function planCompaction($, st, e, now, guard) {
  if (!e || typeof e !== 'object' || !Array.isArray(e.messages)) return null;
  const trigger = typeof e.trigger === 'string' ? e.trigger : null;
  let restub = st.compact.restub && trigger === 'plugin' ? st.compact.restub : null;
  const loop = typeof e.agentId === 'string' && e.agentId !== '' ? e.agentId : 'main';
  // 0.4.0 item 5: a re-stub armed for this loop's next automatic check (a headless resume of the main loop; a
  // subagent resumed by SendMessage): one answer.
  let autoRestub = null;
  if (!restub && trigger === 'auto' && st.compact.restubAuto.has(loop)) {
    autoRestub = st.compact.restubAuto.get(loop);
    st.compact.restubAuto.delete(loop);
    autoRestub.awaitRound = false;
    restub = autoRestub;
  }
  // B9b review F7: a pending cut older than PENDING_MS, or a restore that failed: the window in force may still be
  // the lowered one. It is put back now; an auto check or precompute that only the lowered window raised (the
  // loop's size below the plugin's own firing point) is skipped, never summarised; one the plugin's own window
  // would have raised as well goes on as usual (a session is never held below its real limit).
  const staleCut = !restub && st.cold ? (st.cold.pending && now - st.cold.pending.at >= cold.PENDING_MS ? st.cold.pending.prev : !st.cold.pending && st.cold.unrestored ? st.cold.unrestored : null) : null;
  if (staleCut !== null && staleCut !== undefined) {
    await coldRestore($, 'stale');
    if (trigger === 'auto' || trigger === 'precompute') {
      const lr = st.compact.loops.get(loop) || null;
      const size = compact.sizeNow(lr && Number.isFinite(lr.ctx) ? lr.ctx : null, compact.historyChars(e.messages));
      const firing = compact.firingPoint(Number(staleCut), null);
      if (firing === null || size < firing) return { answer: { skip: 'usage-saver: the window was lowered for a moment; it is back now' }, action: 'cold-skip', reason: 'stale-window', fields: { loop, trigger, msgs: e.messages.length, size, firing } };
    }
  }
  // B9c: while a cold cut is armed (the window lowered for a moment), another loop's auto check or precompute is
  // skipped (it compacts at the plugin's window again a moment later), and so is the armed loop's precompute; the
  // armed loop's auto trigger is the cut (B7's stub answer, or `{ skip }`: never a summary the person did not ask
  // for).
  const pend = !restub && st.cold && st.cold.pending && now - st.cold.pending.at < cold.PENDING_MS ? st.cold.pending : null;
  if (pend && loop !== pend.loop && (trigger === 'auto' || trigger === 'precompute')) return { answer: { skip: 'usage-saver: the window is lowered for a moment for another loop' }, action: 'cold-skip', reason: 'other-loop', fields: { loop, trigger, msgs: e.messages.length } };
  if (pend && loop === pend.loop && trigger === 'precompute') return { answer: { skip: 'usage-saver: a cold cut is armed for this loop' }, action: 'cold-skip', reason: 'precompute', fields: { loop, trigger, msgs: e.messages.length } };
  const coldMode0 = !!(pend && loop === pend.loop && trigger === 'auto');
  // 0.4.0 item 5: a resumed subagent's check, armed for its recorded stubs: the re-stub (never a cold cut).
  const agentRestub = coldMode0 && pend.restub ? pend.restub : autoRestub && loop !== 'main' ? autoRestub : null;
  const coldMode = coldMode0 && !agentRestub;
  if (agentRestub) restub = agentRestub;
  const c = await compactCell($, st, e, now);
  if (!c) return restub ? { answer: agentRestub ? { skip: 'usage-saver: not re-stubbed' } : null, action: 'restub-skip', reason: 'plugin-off' } : null;
  const { cfg, cell, res, blocked } = c;
  const base = { loop, trigger, kind: cell.kind || null, msgs: e.messages.length, cell: cellTag(cell) };
  const native = (reason, extra) => ({ answer: null, action: restub ? 'restub-skip' : 'native', reason, fields: { ...base, ...(extra || {}) } });
  if (blocked) return native('blocked');
  if (!res.active) return native('cell-inactive');
  // B7 review F8: an agent loop whose kind this load does not know (no spawn seen, no list entry) never gets
  // a skip or stubs: its kind decides both (a resumed subagent must keep the native summary).
  if (loop !== 'main' && !cell.kind) return native('kind-unknown');
  const k = (name) => (res.knobs[name] ? res.knobs[name].value : undefined);
  const sid = lastSessionId || (await sessionId($));
  // 0.5.0 X2 F9: the switch and related environment are read once for this check and passed down; whether the window
  // in force is the plugin's own is windowIsOwn's answer (a percent override or auto compaction switched off by the
  // user: not its own, no hold-back).
  const env = await readSwitchEnv($);
  const related = await readRelatedEnv($);
  const floorRaw = env[WINDOW_SWITCH];
  const floor = typeof floorRaw === 'string' && /^\d{6,7}$/.test(floorRaw) ? Number(floorRaw) : null;
  const own = st.sessionPlan ? switchesInForce(st.sessionPlan.decisions)[WINDOW_SWITCH] : undefined;
  const floorIsOwn = floor !== null && (await windowIsOwn($, { env, related, own })).own;
  let want = k('window.tokens');
  let wantIsUser = false;
  // 0.5.0 (your values win): an agent definition that sets its own `autoCompactWindow` fixes that agent's compaction
  // point: its loop is waited for until THAT window (never the cell's value), and the plugin says so once. A teammate
  // has no skip: the process window is the lower one and Claude Code takes the lowest of the two.
  if (loop !== 'main') {
    const agentRec = st.agents.get(loop) || null;
    const own = await agentOwnWindow($, st, agentRec);
    const userWin = own.window;
    if ((own.state === 'plugin' || own.state === 'ignored') && agentRec && cell.kind !== 'teammate' && !st.compact.defNoted.has(`${own.state}:${agentRec.type}`)) {
      // The cell's hold-back stands as before. An agent of a plugin: its own window cannot be seen. A key Claude Code
      // ignores: it has no effect. Said once per agent type, never the value.
      st.compact.defNoted.add(`${own.state}:${agentRec.type}`);
      const reason = own.state === 'plugin'
        ? "this agent comes from a plugin: its own autoCompactWindow, if it has one, cannot be seen; the plugin waits for its cell's window as before"
        : "this agent's autoCompactWindow is not a value Claude Code reads (a plain number of at least 100000): it has no effect; the plugin waits for its cell's window as before";
      await writeLog($, st, event(sid, loop, agentRec.type, 'lifecycle', 'not-applied', { name: WINDOW_SWITCH, knob: 'window.tokens', reason }));
    }
    if (userWin !== null && agentRec) {
      if (cell.kind === 'teammate') {
        if (userWin > floor && floorIsOwn) {
          if (!agentRec.defWindowLogged) {
            agentRec.defWindowLogged = true;
            await writeLog($, st, event(sid, loop, agentRec.type, 'lifecycle', 'not-applied', { name: WINDOW_SWITCH, knob: 'window.tokens', reason: "this teammate's agent definition sets its own autoCompactWindow, which the plugin respects; the process window is lower and Claude Code takes the lowest, so the teammate compacts at the process window" }));
          }
        } else if ((floor === null || userWin <= floor) && !st.compact.defNoted.has(`t:${agentRec.type}`)) {
          // its own window is the one in force (at or below the process window): the user's value, said once per agent type
          st.compact.defNoted.add(`t:${agentRec.type}`);
          await writeLog($, st, event(sid, loop, agentRec.type, 'lifecycle', 'respected-user-value', { name: WINDOW_SWITCH, knob: 'window.tokens', source: 'agent definition autoCompactWindow', value: null }));
        }
      } else {
        want = userWin;
        wantIsUser = true;
        if (!agentRec.defWindowLogged) {
          agentRec.defWindowLogged = true;
          await writeLog($, st, event(sid, loop, agentRec.type, 'lifecycle', 'respected-user-value', { name: WINDOW_SWITCH, knob: 'window.tokens', source: 'agent definition autoCompactWindow', value: null }));
        }
      }
    }
  }
  const loopRec = st.compact.loops.get(loop) || null;
  const lastCtx = loopRec && Number.isFinite(loopRec.ctx) ? loopRec.ctx : null;
  // The model's context window of an agent loop: $.agent.list() contextWindowSize.
  let modelWindow = null;
  if (loop !== 'main') {
    try {
      const l = await $.agent.list();
      const a = Array.isArray(l) ? l.find((x) => x && x.id === loop) : null;
      modelWindow = a && Number.isFinite(a.contextWindowSize) && a.contextWindowSize > 0 ? a.contextWindowSize : null;
    } catch (err) {
      modelWindow = null;
    }
  }
  // 0.5.0 round X2: where the step guard is on for this cell and the agent's own model has a price step, the hold-back
  // target is at most the guard's value for that model (the pure function of the main cell's guard); a value the user set (the
  // definition's own window) is never lowered, and a model with no step is unchanged.
  if (loop !== 'main' && cell.kind !== 'teammate' && !wantIsUser && Number.isInteger(want) && typeof cell.model === 'string') {
    const g = stepGuardOf(st, cfg, cell.model, res.knobs, { value: want }, false, modelWindow);
    if (g && g.guarded === true && Number.isInteger(g.value) && g.value < want) want = g.value;
  }
  // 1. per-agent window
  if (trigger === 'auto' && !restub && !coldMode && compOn(st, 'window-skip', cfg)) {
    const size = compact.sizeNow(lastCtx, compact.historyChars(e.messages));
    const sk = st.compact.skips.get(loop);
    const w = compact.windowSkip({ trigger, kind: cell.kind, floor, floorIsOwn, wantWindow: Number.isInteger(want) ? want : null, size, modelWindow, lastOk: !(loopRec && loopRec.ok === false), sinceSkip: !sk || sk.since, sizeSure: lastCtx !== null });
    if (w.reason === 'below-floor-firing') {
      // a lower limit of this agent's own is in force (not the user's definition we can read): said once per agent type, no value
      const rec = st.agents.get(loop) || null;
      if (rec && !st.compact.defNoted.has(`low:${rec.type}`)) {
        st.compact.defNoted.add(`low:${rec.type}`);
        await writeLog($, st, event(sid, loop, rec.type, 'lifecycle', 'respected-user-value', { name: WINDOW_SWITCH, knob: 'window.tokens', source: 'an agent window below the process window, inferred from its compaction point', value: null }));
      }
    }
    if (w.skip) {
      // Verify on first use: the loop's next request reads its cache (the skip left the conversation as it was).
      if (!st.compact.verify.has(loop)) st.compact.verify.set(loop, { component: 'window-skip', at: clock(), errors: 0, prevAt: prevRequestAt(st, loop), prefixEst: lastCtx });
      if (st.compact.skips.size > 2000) st.compact.skips.clear();
      st.compact.skips.set(loop, { at: clock(), since: false });
      return { answer: { skip: `usage-saver: this agent compacts at its own window (${want})` }, action: 'skip', reason: w.reason, fields: { ...base, floor, wantWindow: want, size, firing: w.firing, modelWindow } };
    }
  }
  // 0.4.0 item 8: the moment. The model's own window (an agent's contextWindowSize, the main session's from the
  // context breakdown) bounds a skip.
  const hardWindow = async () => {
    if (loop !== 'main') return modelWindow;
    try {
      const u = await $.session.usage({ breakdown: 'summary' });
      const w = u && u.context && Number.isFinite(u.context.window) ? u.context.window : null;
      return w && w > 0 ? w : null;
    } catch (err) {
      return null;
    }
  };
  const afterRound = async (what) => {
    const on = what === 'cut' ? k('compaction.cutAfterReply') === true : k('compaction.skipAfterToolRound') === true;
    // Review O-F1: the loop's last request size unknown: no skip (a prompt-too-long check is never put off).
    if (!on || trigger !== 'auto' || restub || coldMode || lastCtx === null || !compact.endsInToolRound(e.messages)) return null;
    // 0.4.6 item 4c (the long-session replay: summary requests were discarded, some right after this wait): the engine has the
    // summary of this native compaction precomputed; a wait discards it and the engine makes another one.
    // 0.4.6 fix 1 (RR F4): only a precompute under PRECOMPUTE_KEEP_MS old counts; an older one is forgotten.
    const pre = what === 'native' && st.compact.precomputed ? st.compact.precomputed.get(loop) : undefined;
    if (typeof pre === 'number') {
      if (clock() - pre < PRECOMPUTE_KEEP_MS) {
        base.precomputeKept = true;
        return null;
      }
      st.compact.precomputed.delete(loop);
    }
    const size = compact.sizeNow(lastCtx, compact.historyChars(e.messages));
    // 0.5.0 (WP3 D3): the wait is bounded by the firing point in force. The main loop uses the point the engine
    // reported at the start while the window in force is the one it was read under (no cold cut or user change
    // since); every other case the engine's rule for the window (floor capped by the model's, the percent override).
    const mw = await hardWindow();
    const pn = typeof related.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE === 'string' ? parseFloat(related.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE.trim()) : NaN;
    const pctNow = Number.isFinite(pn) && pn > 0 && pn <= 100 ? pn : null;
    const fw = mw === null ? null : floor !== null ? Math.min(floor, mw) : mw;
    let firing = fw === null ? null : compact.firingPoint(fw, pctNow);
    const ob = loop === 'main' && st.sessionPlan ? st.sessionPlan.observed : null;
    if (ob && ob.window === mw && Number.isFinite(ob.threshold) && ob.threshold > 0 && (floor === null ? ob.source !== 'env' : ob.source === 'env' && Number.isFinite(ob.raw) && Math.min(floor, ob.window ?? floor) === ob.raw)) firing = ob.threshold;
    const d = compact.afterRoundSkip({ trigger, on, kind: cell.kind, messages: e.messages, size, lastCtx, modelWindow: mw, firing, skipped: st.compact.afterRound.has(loop) });
    if (!d.skip) return null;
    if (st.compact.afterRound.size > 2000) st.compact.afterRound.clear();
    st.compact.afterRound.set(loop, { at: clock(), what });
    return { answer: { skip: 'usage-saver: compacts after the reply to this tool round' }, action: what === 'cut' ? 'cut-after-reply' : 'skip-after-tool-round', reason: d.reason, fields: { ...base, size, firing } };
  };
  // 2. stub
  const onAuto = k('compaction.onAuto');
  // with onAuto stub, a stub the plugin does not make (refused, off, unreadable) is the
  // engine's summary: it too waits one round after a batch when compaction.skipAfterToolRound is on (afterRound is
  // null for a re-stub, a cold cut, a check after the reply, a loop with no headroom).
  const refused = async (reason, extra) => {
    const sk = await afterRound('native');
    return sk ? { ...sk, fields: { ...sk.fields, stubRefused: reason } } : native(reason, extra);
  };
  // B9c: the cold cut is its own component; its knob was read at arming for the loop's cell (a resumed subagent's
  // cell is `subagent-resumed`); the kinds it serves: the interactive main loop and a resumed subagent.
  const stubComp = coldMode ? 'cold-cut' : 'compaction-stub';
  if (coldMode) {
    if (!cold.CUT_VALUES.includes(pend.onCold)) return native('cold-knob-off');
    if (!compOn(st, 'cold-cut', cfg)) return native(`component-${compState(st, 'cold-cut', cfg).status}`);
    const lk = loop === 'main' ? cell.kind : (st.life.ledger.agents.get(loop) || {}).kind;
    if (loop === 'main' ? lk !== 'main-interactive' : lk !== 'subagent-resumed') return native('cold-kind');
    // 0.4.0 item 8: the cold cut is armed at a new prompt or a resume, after the model's reply; a check that comes
    // right after a tool round is not the one it was armed for (the window goes back, nothing is cut). Review R-F8,
    // not re-armed on purpose: a request of this loop already went out after the arming (the tool round answers it)
    // and wrote the whole context to the cache again; a cut at a later check would cost a second full write.
    if (compact.endsInToolRound(e.messages)) return native('cold-after-tool-round');
  } else {
    // B7 review F12: a later opt-out holds for the re-stub at a resume too. 0.4.0 item 5: a resumed subagent's
    // re-stub was checked against its one-shot cell when it was armed (the cell its stubs were made in): the
    // re-stub only puts back what that cell stubbed; a resumable subagent never gets new stubs.
    if (!agentRestub && onAuto !== 'stub') {
      // 0.4.0 item 8 (knob compaction.skipAfterToolRound, off unless its probe passed): the engine's summary waits one
      // round when it would come right after a batch.
      const sk = restub ? null : await afterRound('native');
      if (sk) return sk;
      return native(restub ? 'opted-out' : onAuto === 'cliff' ? 'cliff-not-built' : 'policy-native');
    }
    if (!compOn(st, 'compaction-stub', cfg)) return refused(`component-${compState(st, 'compaction-stub', cfg).status}`);
    if (!agentRestub && (cell.kind === 'subagent-resumed' || cell.kind === 'subagent-background')) return refused('resumable-subagent');
  }
  if (!restub && trigger !== 'auto' && trigger !== 'manual' && trigger !== 'precompute') return refused(`trigger-${trigger || 'none'}`);
  if (trigger === 'manual' && typeof e.instructions === 'string' && e.instructions.trim() !== '') return refused('instructions-given');
  const model = cell.model || null;
  const gate = model ? await stubGateOf($, st, model, cfg) : { ok: false, reason: 'model-not-probed' };
  if (!gate.ok) return refused(gate.reason);
  const dir = restub ? restub.dir : await stubFolder($, st, sid);
  if (!dir) return refused('no-folder');
  const keepRecent = Number.isInteger(k('compaction.keepRecentRequests')) ? k('compaction.keepRecentRequests') : 10;
  const markers = Array.isArray(k('shape.bash.markers')) ? k('shape.bash.markers') : [];
  const extraTools = cfg.compaction && Array.isArray(cfg.compaction.extraStubTools) ? cfg.compaction.extraStubTools : [];
  // B7 review F1: what the engine stores after each row in its API user message decides which rows may be
  // rebuilt; a history the engine cannot give in that form is compacted natively.
  let api = null;
  try {
    api = await $.session.messages(loop === 'main' ? { as: 'api' } : { as: 'api', agentId: loop });
  } catch (err) {
    api = null;
  }
  if (!Array.isArray(api)) return refused('api-unreadable');
  const allowIds = compact.stubEligibleIds(e.messages, api);
  // The transcript (measured: the API form shows no attachment): a result row with a queued message, hook
  // context or another model-read attachment after it stays whole; a result the transcript tail does not show
  // stays whole; an unreadable transcript is a native compaction.
  const tail = await transcriptTail($, st, sid, loop);
  if (tail === null) return refused('transcript-unreadable');
  const seen = compact.attachmentsAfterResults(tail);
  let attached = 0;
  for (const id of [...allowIds]) {
    if (seen.flagged.has(id) || !seen.seen.has(id)) {
      allowIds.delete(id);
      if (seen.flagged.has(id)) attached++;
    }
  }
  base.attachedRows = attached;
  // (counts for the event: rows with results, how many the API form and the transcript leave eligible)
  const resultRows = e.messages.filter((m) => m && m.role === 'user' && Array.isArray(m.toolResults) && m.toolResults.length).length;
  base.apiMessages = api.length;
  base.resultRows = resultRows;
  base.eligibleIds = allowIds.size;
  // 0.5.0 R1.2: one naming per loop. A re-stub follows the record it re-stubs; a new stub in a loop 0.4.6 stubbed
  // (a record without `plugin`, the same folder) keeps 0.4.6's names, so the cached prefix and the handle files hold.
  const prevRead = await readStubRecord($, st, sid, loop);
  const prevRec = compact.parseStubRecord(prevRead.text);
  const legacy = restub ? !!restub.legacy : !!(prevRec && prevRec.legacy && (prevRec.dir === dir || prevRead.old));
  const plan = compact.planStub(e.messages, { keepRecent, dir, markers, minChars: compact.STUB.minChars, onlyIds: restub ? restub.ids : null, allowIds, extraTools, legacy });
  if (!plan.ok) return refused(plan.reason);
  const check = compact.checkStub(e.messages, plan.out, plan.stubs, { keepFrom: plan.keepFrom, keepRecent, minChars: compact.STUB.minChars, allowIds, extraTools });
  if (!check.ok) {
    noteFailure($, st, stubComp, { code: 'invariant' }, true);
    return refused('invariant-failed', { problems: check.problems.slice(0, 5) });
  }
  const loopWindow = floorIsOwn && Number.isInteger(want) && want > floor && cell.kind !== 'teammate' ? want : floor;
  const pct = typeof related.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE === 'string' ? related.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE : null;
  // B7 review F13: the size is the upper estimate (a large result after the last request counts); with no floor,
  // the model's own window (an agent's contextWindowSize; the main session's from the context breakdown).
  let mainWindow = null;
  if (!loopWindow && loop === 'main') {
    try {
      const u = await $.session.usage({ breakdown: 'summary' });
      const w = u && u.context && Number.isFinite(u.context.window) ? u.context.window : null;
      mainWindow = w && w > 0 ? w : null;
    } catch (err) {
      mainWindow = null;
    }
  }
  // B9c: a cold cut is not a threshold compaction (the window was lowered on purpose): only the freed share counts.
  // 0.4.0 item 7b: the loop's own characters per token (its last request without the system prompt and tools).
  const obs = compact.observedCharsPerToken({ totalChars: plan.totalChars, ctxTokens: lastCtx, sysTools: st.compact.sys.get(loop) ?? null });
  // 0.5.0 (WP3 D11): no 1M assumption. The window of the check: the floor, the agent's own, the main session's from the
  // context breakdown, then what the start observation saw; none known and an automatic check is refused (the
  // engine's summary, I4). A manual /compact, a re-stub and a cold cut are judged on the freed share alone.
  const accWindow = loopWindow || modelWindow || mainWindow || (loop === 'main' && st.sessionPlan && st.sessionPlan.observed && st.sessionPlan.observed.window) || null;
  if (accWindow === null && trigger === 'auto' && !restub && !coldMode) return refused('window-unknown', { ctx: compact.sizeNow(lastCtx, plan.totalChars) });
  const acc = compact.acceptStub({ ctxTokens: compact.sizeNow(lastCtx, plan.totalChars), totalChars: plan.totalChars, freedChars: plan.freedChars, window: accWindow, pct, minFreedShare: k('compaction.minFreedShare'), manual: trigger === 'manual' || !!restub || coldMode, charsPerToken: obs.cpt });
  const sizes = { cpt: obs.cpt, cptSource: obs.source, stubbed: plan.stubs.length, planned: plan.stubs.slice(0, 20).map((s) => s.toolUseId), freedChars: plan.freedChars, totalChars: plan.totalChars, ctx: acc.ctx, ctxSource: acc.ctxSource, freedTokens: acc.freedTokens, freedShare: acc.share, after: acc.after, firing: acc.firing, need: acc.need, keepRecent };
  if (!restub && !acc.ok) return refused(acc.reason, sizes);
  // 0.4.0 item 8 (compaction.cutAfterReply): the stub cut comes after the model's reply to the batch, not between
  // the batch and its reply, once, when the loop has the headroom.
  if (!restub && !coldMode) {
    const sk = await afterRound('cut');
    if (sk) return { ...sk, fields: { ...sk.fields, ...sizes, ...(sk.fields && sk.fields.firing !== undefined ? { waitFiring: sk.fields.firing } : {}) } };
  }
  if (trigger === 'precompute') return { answer: { skip: 'usage-saver: this loop compacts with stubs at its threshold' }, action: 'precompute-skip', reason: 'stub-planned', fields: { ...base, ...sizes } };
  if (guard.expired) return null;
  if (!(await writeCleared($, plan.stubs, guard))) {
    noteFailure($, st, stubComp, { code: 'spill-write' });
    return native('spill-write-failed', sizes);
  }
  if (guard.expired) return null;
  const generation = (prevRec ? prevRec.generation : 0) + 1;
  const rulesKept = RULES_MARKS.some((m) => compact.keptMark(plan.out, m));
  // The record holds every result stubbed so far in this loop (each generation adds its own): a resume
  // brings all their originals back, and the re-stub must reproduce all of them.
  const ids = [...new Set([...(prevRec && prevRec.dir === dir ? prevRec.ids : []), ...plan.stubs.map((s) => s.toolUseId)])];
  const rec = compact.stubRecord({ generation, at: clock(), stubs: ids.map((id) => ({ toolUseId: id })), dir, rulesKept, trigger, legacy });
  const he = await hookEnvOf($, st);
  rec.pid = he && typeof he.CLAUDE_PID === 'string' ? he.CLAUDE_PID : null;
  if (guard.expired) return null;
  // B7 review F6: the prefix the next request can still read; F17: the record is written by onCompaction once
  // the answer is the one given (after the last deadline check), never for an answer that was dropped.
  const firstIndex = plan.stubs.reduce((m, s) => Math.min(m, s.index), Infinity);
  // B9c: after a cold cut the cache is cold by construction (the whole context is written anyway): only an error
  // on the next request counts against it; a request that succeeds verifies it.
  st.compact.verify.set(loop, { component: stubComp, model, at: clock(), generation, errors: 0, errorsOnly: !!restub || coldMode, passOnSuccess: coldMode, prevAt: prevRequestAt(st, loop), prefixEst: compact.prefixEstimate(e.messages, firstIndex, lastCtx), sysTools: st.compact.sys.get(loop) ?? null, head: compact.headReach(e.messages, firstIndex), forkDefer: isForkLoop(st, loop) });
  return { answer: { messages: plan.out }, record: { file: stubRecordPath(st.dataDir, sid, loop), text: JSON.stringify(rec) }, action: restub ? 'restub' : coldMode ? 'cold-stub' : 'stub', reason: null, fields: { ...base, ...sizes, generation, rulesKept, where: dir === (st.dataDir ? joinPath(st.dataDir, 'spill', shortId(sid), 'compact') : null) ? 'data' : /tool-results$/.test(dir) ? 'tool-results' : 'scratchpad' } };
}

async function onCompaction($, e, next) {
  let plan = null;
  let failed = null;
  const guard = { expired: false };
  const ours = !!(st.compact.restub && e && e.trigger === 'plugin');
  // B9c: the loop a cold cut is armed for (its auto trigger is the cut: never a summary).
  const loop0 = e && typeof e.agentId === 'string' && e.agentId !== '' ? e.agentId : 'main';
  const pend0 = !ours && st.cold && st.cold.pending && clock() - st.cold.pending.at < cold.PENDING_MS ? st.cold.pending : null;
  const coldTarget = !!(pend0 && pend0.loop === loop0 && e && e.trigger === 'auto');
  try {
    plan = await bounded($, planCompaction($, st, e, clock(), guard), COMPACT_MS);
    if (plan === TIMED_OUT) {
      plan = null;
      guard.expired = true;
      failed = timedOut(COMPACT_MS, ours ? 'not re-stubbed' : 'native compaction');
    }
  } catch (err) {
    plan = null;
    failed = err;
  }
  let r;
  if (plan && plan.answer) r = plan.answer;
  // The plugin's own re-stub call never becomes a native summary (a model call the person did not ask for).
  else if (ours) r = { skip: 'usage-saver: nothing to re-stub' };
  else if (coldTarget) {
    r = { skip: 'usage-saver: no cold cut this time' };
    if (plan) plan.action = 'cold-skip';
    else plan = { answer: null, action: 'cold-skip', reason: failed ? 'error' : 'plugin-off', fields: { loop: loop0, trigger: e.trigger, msgs: Array.isArray(e.messages) ? e.messages.length : null } };
  } else r = await next(e);
  // 0.4.6 item 4c: the engine's own precomputed summary (a precompute the plugin did not skip) is remembered for the
  // loop's next auto check; any compaction answer of the loop forgets it. A { skip } answer does not: the engine keeps
  // the precomputed result for the next compaction while the conversation still holds what it ran over (d.ts
  // SessionCompactTrigger), and a skip leaves the conversation as it is. Fix 1 (RR F4): PRECOMPUTE_KEEP_MS bounds it.
  try {
    const skipped = !!(r && typeof r === 'object' && typeof r.skip === 'string');
    if (e && e.trigger === 'precompute') {
      if (skipped) st.compact.precomputed.delete(loop0);
      else {
        if (st.compact.precomputed.size > 2000) st.compact.precomputed.clear();
        st.compact.precomputed.set(loop0, clock());
      }
    } else if (e && (e.trigger === 'auto' || e.trigger === 'manual' || e.trigger === 'plugin') && !skipped) st.compact.precomputed.delete(loop0);
  } catch (err) {
    // at worst the next check waits one round, as before
  }
  // 0.4.0 item 8: a compaction answer (stubs, a summary, a re-stub) ends the loop's one deferral.
  try {
    if (!(plan && (plan.action === 'cut-after-reply' || plan.action === 'skip-after-tool-round')) && e && (e.trigger === 'auto' || e.trigger === 'manual' || e.trigger === 'plugin') && !(r && typeof r === 'object' && typeof r.skip === 'string')) st.compact.afterRound.delete(loop0);
  } catch (err) {
    // the next check defers once more at most
  }
  // B9c: the armed loop has been asked: the plugin's window goes back before the answer returns (bounded).
  if (pend0 && pend0.loop === loop0 && e && (e.trigger === 'auto' || e.trigger === 'manual')) {
    try {
      await coldRestore($, 'answered');
    } catch (err) {
      // the request's own restore and the timer remain
    }
  }
  try {
    // B7 review F17: the stub record only for an answer that was given.
    if (plan && plan.answer && plan.record) {
      st.compact.stubbed.set(plan.fields && plan.fields.loop ? plan.fields.loop : 'main', clock());
      st.compact.stubbedBy.set(plan.fields && plan.fields.loop ? plan.fields.loop : 'main', plan.action === 'cold-stub' ? 'cold-cut' : 'compaction-stub');
      await writeBounded($, plan.record.file, plan.record.text);
    }
  } catch (err) {
    // the answer stands; only a later resume will not re-stub it
  }
  try {
    if (failed) await logError($, st, 'session.compact', failed);
    if (plan && plan.action) {
      const f = plan.fields || {};
      const sid = lastSessionId;
      await bounded($, writeLog($, st, event(sid, f.loop === 'main' ? null : f.loop || null, null, 'compaction', plan.action, { reason: plan.reason || null, ...f })), LOG_MS);
      if (st.cfg && telemetryWanted(st.cfg)) void telEmit($, st, compactRecord({ ts: clock(), session: sid, load: st.loadId, agent: f.loop === 'main' ? null : f.loop, kind: f.kind, trigger: f.trigger, action: plan.action, reason: plan.reason || null, msgs: f.msgs, stubbed: f.stubbed, freedShare: f.freedShare, ctx: f.ctx, freedTokens: f.freedTokens, after: f.after, generation: f.generation, cell: f.cell }));
    }
    // B9c: the window's restore (and any other queued event) is written now.
    if (st.life.events.length) await bounded($, lifeFlushEvents($, st), LOG_MS);
  } catch (err) {
    // logging never changes the compaction
  }
  return r;
}

// session.start of a resume: re-stub the main loop's recorded results (R2-10). 0.4.0 item 5 (verify P14, D18): a
// headless `-p --resume` / `--continue` too: it sent all its stubbed results back whole (a very large
// write, then a forced native compaction); before 0.4.0 only an interactive resume re-stubbed.
async function restubAtResume($, e) {
  if (!e || !st.dataDir) return null;
  const cfg = await getConfig($, st, clock());
  await loadCompat($, st, clock());
  if (!cfg || !leversOn(cfg) || !compOn(st, 'compaction-stub', cfg)) return null;
  const sid = lastSessionId || (await sessionId($));
  if (typeof sid !== 'string') return null;
  const raw = (await readStubRecord($, st, sid, 'main')).text;
  const rec = compact.parseStubRecord(raw);
  if (!rec || rec.ids.length === 0) return null;
  let pid = null;
  try {
    pid = JSON.parse(raw).pid || null;
  } catch (err) {
    pid = null;
  }
  const he = await hookEnvOf($, st);
  const ownPid = he && typeof he.CLAUDE_PID === 'string' ? he.CLAUDE_PID : null;
  // The same process (a reload): its context still holds the stubs.
  if (pid && ownPid && pid === ownPid) return null;
  // No request yet in this process: the main loop's model is the session's (as session.start's cell has it).
  if (!st.lastStep.has('main')) {
    try {
      const sm = sessionModelOf(await $.session.model());
      if (sm.model) st.lastStep.set('main', { model: sm.model, effort: null, at: clock() });
    } catch (err) {
      // unknown model: the re-stub is not made (native rules)
    }
  }
  // 0.4.0 item 5 (build probe i5h, 2.1.332): in a headless session the engine refuses $.session.compact ("not
  // available in a headless (-p / SDK) session yet"). The re-stub is armed for the main loop's next automatic check
  // instead, answered with exactly the recorded stubs (never a deferral, never a native summary first). Review R-F1:
  // under the plugin's own window that check would not come for a loop below it, so the window is lowered for it
  // (restubLowerWindow): now, for the check before the first request (it fires when the stubbed size the transcript
  // recorded is above the lowered window's firing point: the re-stub comes before any request), and again after the
  // first response that ends in a tool call (restubAfterResponse: the first request went out whole, the second does
  // not). With a window the user chose, the check comes at that window.
  if (e.isInteractive !== true) {
    const rr = restubArm('main', rec.ids, rec.dir, sid, rec.legacy);
    const lw = await restubLowerWindow($, 'main', rr, 'session.start', null);
    restubLowerDone(rr, lw);
    return { result: 'armed-first-check', window: lw.arm ? cold.COLD_WINDOW : null, reason: lw.arm ? null : lw.reason, ids: rec.ids.length };
  }
  st.compact.restub = { ids: new Set(rec.ids), dir: rec.dir, sid, legacy: rec.legacy };
  try {
    const r = await bounded($, Promise.resolve().then(() => $.session.compact()), RESTUB_MS);
    return r === TIMED_OUT ? { timedOut: true } : { result: r && r.skip ? 'skipped' : 'compacted' };
  } finally {
    st.compact.restub = null;
  }
}

// B7 verify-on-first-use of the summary instructions (class B, pass only): after a native compaction the
// engine hands the summary to PostCompact; when it is laid out in at least four of the seven parts the
// instructions asked for, the engine took them. Anything else cannot tell (never a failure: the model
// words a summary its own way). Observe only: the folded answer goes back by identity.
const SUMMARY_PARTS = [/\bscope\b/i, /task table/i, /negative knowledge/i, /read map/i, /\benvironment\b/i, /open items/i, /do-not-redo/i];
async function onClassicPostCompact($, e, next) {
  const r = await next(e);
  try {
    if (!st.canaryDone.has('compaction-instructions') && e && typeof e.compact_summary === 'string') {
      const hits = SUMMARY_PARTS.filter((re) => re.test(e.compact_summary.slice(0, 200000))).length;
      if (hits >= 4) void bounded($, canary($, st, 'compaction-instructions', 'pass', 'summary-parts', st.cfg), AFTER_MS);
    }
  } catch (err) {
    // observe only
  }
  return r;
}

// ---------------------------------------------------------------- agent ledger and lifecycle advice (B9, PLAN K9)
//
// The ledger: per loop ('main' or an agent id) its names, kind, model, effort as sent, context, requests, the
// start of its last request, cache lifetime, status and declared handoff file (lib/ledger.mjs), from
// agent.spawn, turn.step, SendMessage calls and $.agent.list(); mirrored to state/<session>/ledger.json for
// scripts/agents.mjs (the commands' fallback) and scripts/audit.mjs. What it does with that, all advice (R1
// class B, behind the breaker and off in safe mode) except the opt-in refuse-once:
//   - a message to an agent whose cache lapsed and whose context is at least resume.adviceMinContext of its
//     cell: one line on the SendMessage result (it arrives after the send);
//   - refuse-once (resume.refuseOnce, from resume.refuseMinContext): that message refused ONCE per target and
//     lapse with the facts, only in an interactive session, only for a target that is not running, and only
//     after the once-marker is recorded ($.state and a state file, read back); the same call again passes;
//     what the lead did next is logged;
//   - rotate.adviceAtContext / rotate.adviceAtRequests: one line on the lead's next tool result after a big
//     agent ended its turn, and one while an idle big agent's cache nears its end (before-lapse);
//   - rotate.noteAtContext (G3, STRONG 250k/400k): one neutral note into a RUNNING agent's own conversation per
//     size ($.session.append with its agentId);
//   - spawn.noteAtFileTokens: one line on an Agent result whose prompt names large existing files.
// Nothing is started, stopped, resumed or re-routed; no request, spawn or tool call is changed (every `next`
// gets the identical event); the only answer of its own is the opt-in refusal.

const REFUSE_STATE = 'refuseOnce';
const MAX_REFUSE_KEYS = 200;
const MIRROR_EVERY_MS = 2000;
const KNOBS_TTL_MS = 30000;
// 0.4.6 fix 3 (CB N2): how long the main session's window read from the session is reused.
export const USAGE_WINDOW_TTL_MS = 10 * 60000;
const FOLLOW_CALLS = 20;
const FOLLOW_MS = 30 * 60000;
const SPAWN_STAT_MS = 2000;

export function createLifeState() {
  // B9 review F5: `forced` (a forced write asked while another ran); F6: `restoring` (the restore in flight); F8:
  // `refusing` (lapse keys a refusal is being decided for: a parallel call to the same target passes).
  return { ledger: ledger.createLedger(), restored: false, restoring: null, mirror: { writing: false, dirty: false, forced: false, at: -Infinity }, knobs: new Map(), lead: new Map(), leadLines: [], followups: [], refusedMem: new Set(), refusing: new Set(), events: [], mirrorBands: new Map(), aboveLogged: new Set(), usageWindow: new Map() };
}

const loopId = (e) => (e && typeof e.agentId === 'string' && e.agentId !== '' ? e.agentId : 'main');
const lifeLog = (sid, agent, action, fields) => event(sid || lastSessionId, agent, null, 'advice', action, fields);

// The facts of one record for a policy cell (the record's own kind unless one is given).
function recCell(st, rec, kind, cfg) {
  const teams = teamsOn(st.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS);
  const k = kind || rec.kind || (rec.id === 'main' ? st.mainKind : null);
  const a = rec.id && rec.id !== 'main' ? st.agents.get(rec.id) : null;
  return makeCell(
    {
      model: rec.model,
      effort: typeof rec.effort === 'string' ? rec.effort : null,
      kind: k,
      kindGroup: rec.id === 'main' ? 'main' : k === 'teammate' ? 'teammate' : k ? 'subagent' : null,
      ctxTokens: ledger.contextOf(rec) || undefined,
      requests: rec.requests || undefined,
      agentType: rec.type,
      name: rec.name,
      hunterText: a && typeof a.hunter === 'boolean' ? a.hunter : null,
      teams,
    },
    cfg,
  );
}

// 0.4.6 item 3: the compaction window in force for a loop: the window switch of the process (during a cold cut's
// moment the session's own value), capped by the model's own window when the engine's list gave it; with no switch
// the model's window (the engine default); null when neither is known (nothing is reported).
// 0.4.6 fix 1 (RR F3): a subagent whose cell wants a higher window than the plugin's own floor compacts at its own
// window (window-skip: `skip` { on, want }, capped by the model's); CLAUDE_AUTOCOMPACT_PCT_OVERRIDE moves the
// point (compact.firingPoint, the engine's rule); main with no switch: the session's window (context breakdown);
// auto compaction off (DISABLE_AUTO_COMPACT): no point. Returns { window, point, pct } or null.
async function loopWindow($, st, rec, kind = null, skip = null, now = clock()) {
  // (a value that could not be read, UNKNOWN, is taken as unset: this is a report)
  const related = await readRelatedEnv($);
  const known = (x) => (typeof x === 'string' && x !== UNKNOWN && x.trim() !== '' ? x.trim() : null);
  // (auto compaction off by either of the two "off" variables: the same reading, lifecycle relatedIsChoice;
  // CLAUDE_CODE_DISABLE_1M_CONTEXT is not one: compaction still runs, at the 200K boundary)
  for (const n of ['DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT']) if (known(related[n]) !== null && relatedIsChoice(n, known(related[n]))) return null;
  let sw = null;
  const raw = await $.env.get('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
  if (typeof raw === 'string' && /^\d{4,7}$/.test(raw.trim())) sw = Number(raw.trim());
  const own = st.sessionPlan ? switchesInForce(st.sessionPlan.decisions)[WINDOW_SWITCH] : undefined;
  if (sw === cold.COLD_WINDOW && own !== undefined && /^\d{4,7}$/.test(String(own)) && Number(own) !== cold.COLD_WINDOW) sw = Number(own);
  // 0.4.6 fix 2 (CO N1, privacy): the override's text is never kept or logged: only the number the engine reads from
  // it (parseFloat, compact.firingPoint), and only when 0 < p <= 100; anything else is taken as unset. (Set at all,
  // it still stops the floor from being the plugin's own, as window-skip's own test does.)
  const pctSet = known(related.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE) !== null;
  const pctNum = pctSet ? parseFloat(known(related.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE)) : NaN;
  const pct = Number.isFinite(pctNum) && pctNum > 0 && pctNum <= 100 ? pctNum : null;
  const model = rec && typeof rec.contextWindow === 'number' && Number.isFinite(rec.contextWindow) && rec.contextWindow > 0 ? rec.contextWindow : null;
  let window = null;
  let ownWindow = false;
  if (sw !== null) {
    const floorIsOwn = own !== undefined && String(own) === String(sw) && !pctSet;
    const sub = !!rec && rec.id !== 'main' && typeof kind === 'string' && kind.startsWith('subagent');
    if (skip && skip.on && sub && floorIsOwn && Number.isInteger(skip.want) && skip.want > sw && model !== null) {
      window = Math.min(skip.want, model);
      ownWindow = true;
    } else window = model !== null ? Math.min(sw, model) : sw;
  } else if (model !== null) window = model;
  else if (rec && rec.id === 'main') {
    // 0.4.6 fix 2 (CO N2): the session's window is read once per loop and model (not on every knob-cache miss);
    // a read that failed or gave no window is tried again at the next miss. Fix 3 (CB N2): the model id carries no
    // [1m], so an entry holds USAGE_WINDOW_TTL_MS only (a switch from 1M to 200k is seen and reported).
    const wkey = `${lastSessionId || '-'}|${rec.id}|${rec.model || ''}`;
    const hit = st.life.usageWindow.get(wkey);
    if (hit && now - hit.at < USAGE_WINDOW_TTL_MS) window = hit.window;
    else {
      try {
        const u = await bounded($, $.session.usage({ breakdown: 'summary' }), LOG_MS);
        const w = u && u !== TIMED_OUT && u.context && Number.isFinite(u.context.window) ? u.context.window : null;
        window = w && w > 0 ? w : null;
      } catch (err) {
        window = null;
      }
      if (window !== null) {
        if (st.life.usageWindow.size > 200) st.life.usageWindow.clear();
        st.life.usageWindow.set(wkey, { window, at: now });
      }
    }
  }
  if (window === null) return null;
  // (a percent override moves the floor's firing point, never a subagent's own window: compact.windowSkip)
  const usePct = pct !== null && !ownWindow;
  const lw = { window, point: usePct ? compact.firingPoint(window, pct) : compact.compactionPoint(window), pct: usePct ? pct : null };
  return lw;
}

// The B9 knobs of a record's cell, or null: plugin disabled or off, no data folder, config or policy problems,
// cell inactive. Cached per (record, kind) for KNOBS_TTL_MS.
export async function lifeKnobs($, st, rec, kind, now) {
  const key = `${rec.id}|${kind || ''}|${rec.model || ''}|${rec.effort || ''}|${ctxBand(ledger.contextOf(rec) || undefined) || ''}|${reqBand(rec.requests || undefined) || ''}`;
  const hit = st.life.knobs.get(key);
  if (hit && now - hit.at < KNOBS_TTL_MS) return hit.knobs;
  const cfg = await getConfig($, st, now);
  if (!leversOn(cfg) || !st.dataDir || !st.defaults) return null;
  const pol = await getPolicies($, st, now);
  const cell = recCell(st, rec, kind, cfg);
  const res = resolveCell({ cell, cfg, defaults: st.defaults, explicit: st.explicit, shipped: pol.shipped, overlay: pol.overlay });
  if (!res.active || readBlocked(st, pol, res)) return null;
  const v = (p) => (res.knobs[p] ? res.knobs[p].value : null);
  const src = (p) => (res.knobs[p] ? res.knobs[p].source : null);
  const knobs = {
    adviceMin: v('resume.adviceMinContext'),
    refuseOnce: v('resume.refuseOnce') === true ? true : v('resume.refuseOnce') === 'with-handoff' ? 'with-handoff' : false,
    refuseMin: v('resume.refuseMinContext'),
    rotateAt: v('rotate.adviceAtContext'),
    rotateReq: v('rotate.adviceAtRequests'),
    noteAt: ledger.noteThresholds(v('rotate.noteAtContext')),
    spawnAt: v('spawn.noteAtFileTokens'),
    // B9 review F16: messages starting with one of these are never refused.
    refuseExempt: Array.isArray(v('resume.refuseExemptPrefixes')) ? v('resume.refuseExemptPrefixes') : [],
    // B9b / B9c.
    ka: { enabled: v('keepalive.enabled') === true, maxPings: v('keepalive.maxPings'), minContext: v('keepalive.minContext') },
    onCold: v('compaction.onCold'),
    // 0.4.0 items 3, 4, 10a.
    onAuto: v('compaction.onAuto'),
    fanOut: v('foreground.fanOut') === true,
    agentBash: v('foreground.agentBash') === true,
    warmAdviceMin: v('resume.warmAdviceMinContext'),
    rules: { advice: src('resume.adviceMinContext'), refuse: src('resume.refuseOnce'), rotate: src('rotate.adviceAtContext'), note: src('rotate.noteAtContext'), spawn: src('spawn.noteAtFileTokens'), keepalive: src('keepalive.enabled'), cold: src('compaction.onCold'), fanOut: src('foreground.fanOut'), agentBash: src('foreground.agentBash'), warmAdvice: src('resume.warmAdviceMinContext') },
  };
  // 0.4.6 item 3 (report only): a note or advice threshold at or above the window in force minus 33k never fires
  // before the compaction, so it is effectively off, and stays so (a legitimate off-switch: nothing is changed).
  // Logged once per agent with the window, the compaction point and the thresholds.
  try {
    const lw = st.life.aboveLogged.has(rec.id) ? null : await loopWindow($, st, rec, cell.kind, { on: compOn(st, 'window-skip', cfg), want: v('window.tokens') }, now);
    const window = lw ? lw.window : null;
    const point = lw ? lw.point : null;
    if (point !== null && !st.life.aboveLogged.has(rec.id)) {
      const thresholds = [];
      for (const [field, knob] of [['noteAt', 'rotate.noteAtContext'], ['rotateAt', 'rotate.adviceAtContext'], ['adviceMin', 'resume.adviceMinContext'], ['warmAdviceMin', 'resume.warmAdviceMinContext']]) {
        const above = compact.aboveFiringPoint(knobs[field], point);
        if (above.length) thresholds.push({ knob, value: knobs[field], above, rule: src(knob) });
      }
      if (thresholds.length) {
        st.life.aboveLogged.add(rec.id);
        st.life.events.push(event(lastSessionId, rec.id === 'main' ? null : rec.id, rec.type || null, 'rotate', 'above-firing-point', { window, point, ...(lw.pct !== null ? { pct: lw.pct } : {}), thresholds }));
      }
    }
  } catch (err) {
    // the report only; the knobs are as resolved either way
    await logError($, st, 'rotate.above-firing-point', err);
  }
  if (st.life.knobs.size > 2000) st.life.knobs.clear();
  st.life.knobs.set(key, { at: now, knobs });
  return knobs;
}

// After a reload of the mod: the records the session's mirror holds and memory does not (once per load and
// session; bounded by the caller).
// B9 review F6: `restored` is set only after the mirror was read or confirmed missing (a read that failed is tried
// again; the mirror is never written over a history not yet read); callers share one restore in flight. F7: records
// of another process (another CLAUDE_PID) come back idle, nothing in flight.
// 0.4.6 fix 2 (c46-fable N2): `abort` (the read views, like their $.agent.list): a read cut by the turn's interrupt
// rejects, so the outside loop serves the view again; every other caller gets 0 on it, as before (fails open).
async function lifeRestore($, st, { abort = false } = {}) {
  const sid = lastSessionId || (await sessionId($));
  if (typeof sid !== 'string' || !st.dataDir) return 0;
  if (st.life.restored === sid) return 0;
  const settle = async (p) => {
    try {
      return await p;
    } catch (err) {
      if (abort && isBareAbort(err)) throw err;
      return 0;
    }
  };
  if (st.life.restoring && st.life.restoring.sid === sid) return settle(st.life.restoring.p);
  const p = (async () => {
    const file = joinPath(st.dataDir, 'state', shortId(sid), 'ledger.json');
    let text = null;
    try {
      text = await $.fs.read(file);
    } catch (err) {
      if (isBareAbort(err)) throw err;
      text = null;
    }
    if (typeof text !== 'string') {
      let there = null;
      try {
        there = await $.fs.exists(file);
      } catch (err) {
        if (isBareAbort(err)) throw err;
        there = null;
      }
      if (there !== false) return 0;
      st.life.restored = sid;
      st.life.ledger.session = sid;
      return 0;
    }
    st.life.restored = sid;
    st.life.ledger.session = sid;
    const parsed = parseJsonText(text);
    const he = st.hookEnv && typeof st.hookEnv === 'object' ? st.hookEnv : {};
    const got = parsed.value ? ledger.fromMirror(parsed.value, { pid: typeof he.CLAUDE_PID === 'string' ? he.CLAUDE_PID : null }) : null;
    const merged = got && got.ledger.session === sid ? ledger.mergeMirror(st.life.ledger, got) : 0;
    kaPurgeLedger();
    return merged;
  })();
  st.life.restoring = { sid, p };
  p.then(null, () => null);
  try {
    return await settle(p);
  } finally {
    if (st.life.restoring && st.life.restoring.p === p) st.life.restoring = null;
  }
}

// Writes the mirror in the background: at most every MIRROR_EVERY_MS unless forced; one write in flight.
function lifeMirror($, st, force = false) {
  try {
    const m = st.life.mirror;
    // Disabled: fully inert (nothing written); no data folder: memory only.
    if (!st.dataDir || !st.cfg || st.cfg.disabled || st.life.ledger.agents.size === 0) return;
    if (m.writing) {
      m.dirty = true;
      if (force) m.forced = true;
      return;
    }
    if (!force && clock() - m.at < MIRROR_EVERY_MS) {
      m.dirty = true;
      return;
    }
    m.writing = true;
    void (async () => {
      try {
        let again = force;
        do {
          m.dirty = false;
          m.forced = false;
          m.at = clock();
          const sid = lastSessionId || (await bounded($, sessionId($), LOG_MS));
          if (typeof sid !== 'string' || sid === '') break;
          // The session's mirror is read before this load first writes it (a reload, a resumed session in a new
          // process): the history of its agents is never overwritten by a ledger that has not seen it (B9 review
          // F6: nor by one whose read failed).
          if (st.life.restored !== sid && (await bounded($, lifeRestore($, st), LOG_MS)) === TIMED_OUT) break;
          if (st.life.restored !== sid) break;
          const he = st.hookEnv && typeof st.hookEnv === 'object' ? st.hookEnv : {};
          kaPurgeLedger();
          const text = JSON.stringify(ledger.toMirror(st.life.ledger, { session: sid, now: clock(), pid: typeof he.CLAUDE_PID === 'string' ? he.CLAUDE_PID : null, mainKind: st.mainKind }));
          await writeBounded($, joinPath(st.dataDir, 'state', shortId(sid), 'ledger.json'), text);
          // B9 review F5: a forced write asked while this one ran is written now, not dropped.
          again = force || m.forced;
        } while (m.dirty && again);
      } catch (err) {
        // the mirror is a convenience: the commands served by the mod read memory
      } finally {
        m.writing = false;
      }
    })();
  } catch (err) {
    // never fails anything
  }
}

// agent.spawn (after `next`, sync): the record and the handoff its prompt declares.
export function lifeSpawn(st, e, r) {
  const id = r && typeof r.agentId === 'string' ? r.agentId : null;
  const had = id && st.life.ledger.agents.has(id) ? st.life.ledger.agents.get(id).handoff : null;
  const rec = ledger.noteSpawn(st.life.ledger, e, r, spawnKind(e), clock());
  if (rec && rec.handoff && rec.handoff !== had) st.life.events.push(lifeLog(null, rec.id, 'handoff-declared', { source: rec.handoff.source, pathHash: pathHash(rec.handoff.path, st.salt || '') }));
  return rec;
}

// turn.step before `next` (sync): the loop runs now, with the model and effort its request carries.
export function lifeStepStart(st, e) {
  const id = loopId(e);
  const rec = ledger.noteRequestStart(st.life.ledger, id, e, clock());
  if (id === 'main' && !rec.kind && st.mainKind) rec.kind = st.mainKind;
  return rec;
}

// turn.step after `next` (sync): context, TTL, stop, a lapsed wake.
export function lifeStepEnd(st, e, result, startMs) {
  const id = loopId(e);
  const r = result && typeof result === 'object' ? result : null;
  const u = r ? usageOf(r.usage) : null;
  const model = r && r.usage && typeof r.usage.model === 'string' ? r.usage.model : e && typeof e.model === 'string' ? e.model : null;
  const out = ledger.noteRequestEnd(st.life.ledger, id, { u, model, stop: r ? r.stopReason : null, startMs, now: clock() });
  if (out.lapsedWake) {
    const c = ledger.wakeCosts({ ...out.rec, ctx: out.lapsedWake.ctx, ttl: out.lapsedWake.ttl }, st.cfg && st.cfg.stats ? st.cfg.stats.pricesPerMTok : null);
    st.life.events.push(lifeLog(null, id === 'main' ? null : id, 'lapsed-wake', { kind: out.rec.kind, ctx: out.lapsedWake.ctx, idleMs: out.lapsedWake.idleMs, ttl: out.lapsedWake.ttl, rewritten: out.lapsedWake.rewritten, wake: out.lapsedWake.wake, wakeUsd: c.wakeUsd, successorUsd: c.successorUsd, advised: out.rec.advised > 0, handoff: !!out.rec.handoff }));
  }
  return out;
}

// 0.4.4 (report only): a teammate request that wrote 5m cache while ENABLE_PROMPT_CACHING_1H is set (lifecycle
// teammate5mAlarm): one `cache-ttl` / `teammate-5m` event per agent and load, queued with the ledger's events (written by
// lifeAfterStep); /usage-saver:doctor reports it. The variables are read only for such a request (most never are).
export async function noteTeammate5m($, st, e, result) {
  const id = loopId(e);
  if (id === 'main' || !st.cfg || st.cfg.disabled) return null;
  const u = result && typeof result === 'object' ? usageOf(result.usage) : null;
  if (!u || !(u.cw5 > 0)) return null;
  const rec = st.life.ledger.agents.get(id) || null;
  const a = st.agents.get(id) || null;
  const kind = (rec && rec.kind) || (a && a.kind) || null;
  if (kind !== 'teammate') return null;
  if (!(st.life.ttl5m instanceof Set)) st.life.ttl5m = new Set();
  if (st.life.ttl5m.has(id)) return null;
  const related = await readRelatedEnv($);
  const sw = await readSwitchEnv($);
  const ttlVar = typeof sw.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL === 'string' ? sw.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL : undefined;
  const alarm = teammate5mAlarm({ kind, cw5: u.cw5, related, ttlVar });
  if (!alarm) return null;
  if (st.life.ttl5m.size > 500) st.life.ttl5m.clear();
  st.life.ttl5m.add(id);
  const type = (a && a.type) || (rec && rec.type) || null;
  const model = result && result.usage && typeof result.usage.model === 'string' ? result.usage.model : e && typeof e.model === 'string' ? e.model : (rec && rec.model) || null;
  const ev = event(lastSessionId, id, type, 'cache-ttl', 'teammate-5m', {
    type,
    name: (a && a.name) || (rec && rec.name) || null,
    model: reduceModelId(model),
    cacheWrite5m: u.cw5,
    cacheWrite1h: u.cw1,
    ctx: u.in + u.cr + u.cw,
    route: alarm.route,
    subagentTtl: alarm.ttlVar,
  });
  st.life.events.push(ev);
  return ev;
}

// turn.step after-phase (bounded by the caller): the G3 note while the loop runs on, the rotation line at its
// turn end, the events, the mirror.
export async function lifeAfterStep($, st, e, result) {
  if (st.dataDir && st.life.restored !== lastSessionId) await lifeRestore($, st);
  const id = loopId(e);
  const rec = st.life.ledger.agents.get(id);
  const stop = result && typeof result === 'object' ? result.stopReason : null;
  if (rec && (stop === 'tool_use' || stop === 'end_turn')) {
    const now = clock();
    const knobs = await lifeKnobs($, st, rec, null, now);
    if (knobs) {
      // G3 / handoff-now: only while the loop runs on (a row for a loop that is not running is refused).
      const due = stop === 'tool_use' && knobs.noteAt.length ? ledger.dueNote(rec, knobs.noteAt) : null;
      if (due && compOn(st, 'agent-note', st.cfg)) await lifeNote($, st, rec, due, knobs);
      if (id !== 'main') st.life.lead.set(id, { rotateAt: knobs.rotateAt, rotateReq: knobs.rotateReq, rule: knobs.rules.rotate });
      if (stop === 'end_turn' && id !== 'main') {
        const rd = ledger.rotateDue(rec, knobs.rotateAt, knobs.rotateReq);
        if (rd && compOn(st, 'advice', st.cfg)) {
          rec.rotateAdvisedAt = rd.mark;
          st.life.leadLines.push({ kind: 'rotate', target: id, text: ledger.rotateLine(rec, rd), fields: { ctx: ledger.contextOf(rec), requests: rec.requests, byCtx: rd.byCtx, byReq: rd.byReq, rule: knobs.rules.rotate } });
          if (st.life.leadLines.length > 20) st.life.leadLines.splice(0, st.life.leadLines.length - 20);
        }
      }
    }
  }
  try {
    // 0.5.0 WP5: the agent's window (its record has the one agent.list gave) into the card of its model.
    cardAgentWindow($, st, rec);
  } catch (err) {
    // the card only
  }
  await lifeFlushEvents($, st);
  // 0.4.1 item 5: the Bash hook reads an agent's context from the mirror (the tight spill below 100k): a request that
  // moves the agent into another context band is written at once (the throttle would leave the band before it).
  let crossed = false;
  if (rec && id !== 'main') {
    const band = ctxBand(ledger.contextOf(rec) || undefined) || null;
    if (!(st.life.mirrorBands instanceof Map)) st.life.mirrorBands = new Map();
    crossed = band !== null && st.life.mirrorBands.get(id) !== band;
    if (crossed) {
      if (st.life.mirrorBands.size > 500) st.life.mirrorBands.clear();
      st.life.mirrorBands.set(id, band);
    }
  }
  lifeMirror($, st, stop === 'end_turn' || crossed);
}

async function lifeNote($, st, rec, due, knobs) {
  const text = ledger.contextNote(rec, due.at);
  let ok = false;
  try {
    const args = { message: { type: 'user', content: [{ type: 'text', text }] } };
    if (rec.id !== 'main') args.agentId = rec.id;
    const r = await bounded($, Promise.resolve().then(() => $.session.append(args)), LOG_MS);
    ok = r !== TIMED_OUT && !!r && typeof r === 'object' && !r.deny;
    if (r === TIMED_OUT) noteFailure($, st, 'agent-note', { code: 'timeout' });
    else if (!ok) {
      // A refusal (`deny`) for a loop that is not running is no failure of the component; anything else is.
      const reason = r && typeof r === 'object' && typeof r.deny === 'string' ? r.deny : '';
      if (!/not running|no running|names no/i.test(reason)) noteFailure($, st, 'agent-note', { code: 'refused' });
    }
  } catch (err) {
    if (!/not running|no running|names no/i.test(String(err && err.message))) noteFailure($, st, 'agent-note', err);
  }
  if (ok) {
    for (const t of due.also) if (!rec.notes.includes(t)) rec.notes.push(t);
    void canary($, st, 'agent-note', 'pass', 'append-resolved', st.cfg);
  }
  st.life.events.push(lifeLog(null, rec.id === 'main' ? null : rec.id, 'note', { kind: rec.kind, at: due.at, ctx: ledger.contextOf(rec), chars: text.length, delivered: ok ? 'queued' : 'refused', handoff: !!rec.handoff, rule: knobs.rules.note }));
}

async function lifeFlushEvents($, st) {
  if (!st.life.events.length) return;
  const evs = st.life.events.splice(0, st.life.events.length);
  let sid = lastSessionId;
  if (!sid) {
    const s = await bounded($, sessionId($), LOG_MS);
    sid = typeof s === 'string' ? s : null;
  }
  for (const ev of evs) {
    if (!ev.session) ev.session = sid;
    await bounded($, writeLog($, st, ev), LOG_MS);
  }
}

// The lines waiting for the lead (main loop, model calls): rotation advice queued at an agent's turn end, and
// the before-lapse line of each idle big agent whose cache nears its end (once per idle period). Sync.
// B9 review F9: at most 4 lines per result; queued lines that do not fit go back to the queue (before-lapse lines are
// worked out again next time). Nothing is logged or marked here: commitLeadLines does it for the lines that were
// attached, and puts the queued ones back when none was (a refused or failed call).
export function takeLeadLines(st, e) {
  if (loopId(e) !== 'main') return [];
  const out = [];
  if (st.life.leadLines.length) out.push(...st.life.leadLines.splice(0, st.life.leadLines.length));
  if (st.life.lead.size && st.cfg && compOn(st, 'advice', st.cfg)) {
    const now = clock();
    for (const [id, k] of st.life.lead) {
      const rec = st.life.ledger.agents.get(id);
      const cs = rec ? ledger.beforeLapseDue(rec, now, k.rotateAt) : null;
      if (!cs) continue;
      out.push({ kind: 'before-lapse', target: id, mark: rec.lastAt, text: ledger.beforeLapseLine(rec, cs), fields: { ctx: ledger.contextOf(rec), idleMs: cs.idleMs, leftMs: cs.leftMs, ttl: cs.ttl, rule: k.rule } });
    }
  }
  const rest = out.slice(4).filter((x) => x.kind !== 'before-lapse');
  if (rest.length) st.life.leadLines.unshift(...rest);
  return out.slice(0, 4);
}
export function commitLeadLines(st, lines, attached) {
  if (!Array.isArray(lines) || !lines.length) return;
  if (!attached) {
    const back = lines.filter((x) => x.kind !== 'before-lapse');
    if (back.length) st.life.leadLines.unshift(...back);
    if (st.life.leadLines.length > 20) st.life.leadLines.splice(20);
    return;
  }
  for (const x of lines) {
    if (x.kind === 'before-lapse') {
      const rec = st.life.ledger.agents.get(x.target);
      if (rec) rec.beforeLapseFor = x.mark;
    }
    st.life.events.push(lifeLog(null, x.target, x.kind, x.fields));
  }
}

// What the lead did after a refusal: the same target messaged again ('repeated': woken anyway), an Agent spawn
// ('successor'; `handoff` when its prompt names the target's handoff file), the handoff command, or nothing
// decisive within FOLLOW_CALLS calls / FOLLOW_MS ('other'). Sync; events are written with the next flush.
export function noteFollowups(st, e, now) {
  if (!st.life.followups.length || loopId(e) !== 'main') return;
  const keep = [];
  for (const f of st.life.followups) {
    let action = null;
    let extra = {};
    if (e && e.tool === 'SendMessage' && typeof e.to === 'string') {
      const t = ledger.findTarget(st.life.ledger, e.to);
      if (t && t.id === f.target) action = 'repeated';
    } else if (e && e.tool === 'Agent') {
      action = 'successor';
      const rec = st.life.ledger.agents.get(f.target);
      extra = { namesHandoff: !!(rec && rec.handoff && typeof e.prompt === 'string' && e.prompt.includes(rec.handoff.path)) };
    } else if (e && e.tool === 'command' && e.target === f.target) {
      st.life.events.push(lifeLog(null, f.target, 'refuse-followup', { followed: 'handoff-command', afterMs: now - f.at, calls: f.calls, final: false }));
      keep.push(f);
      continue;
    }
    f.calls++;
    if (!action && (f.calls >= FOLLOW_CALLS || now - f.at > FOLLOW_MS)) action = 'other';
    if (action) st.life.events.push(lifeLog(null, f.target, 'refuse-followup', { followed: action, afterMs: now - f.at, calls: f.calls, final: true, ...extra }));
    else keep.push(f);
  }
  st.life.followups = keep;
}

// The once-marker of a refusal: memory, $.state (key `refuseOnce`, declared in types/contract.d.ts) and a
// state file. Seen before = any layer says so, or a layer could not be read (then nothing is refused).
function refusedFile(sid, key) {
  return joinPath(st.dataDir, 'state', shortId(sid), 'lifecycle', `refused-${hashKey(key)}.json`);
}
// Answers 'yes' (a layer holds the marker), 'no' (every layer answered and none holds it) or 'unknown' (a layer
// could not be read: nothing is refused, and nothing counts as a repeat).
async function refusedBefore($, st, sid, key) {
  if (st.life.refusedMem.has(key)) return 'yes';
  let unknown = false;
  try {
    const s = await $.state.get({ plugin: 'usage-saver', key: 'refuseOnce' });
    const v = s && typeof s === 'object' ? s.value : undefined;
    if (v && typeof v === 'object' && Object.prototype.hasOwnProperty.call(v, key)) return 'yes';
    if (!s || typeof s !== 'object' || typeof s.version !== 'number') unknown = true;
  } catch (err) {
    unknown = true;
  }
  // $.fs.exists answers a boolean. Measured live: a missing file's $.fs.read rejection carries no `code`, so a
  // read cannot tell missing from unreadable.
  try {
    const there = await $.fs.exists(refusedFile(sid, key));
    if (there === true) return 'yes';
    if (there !== false) return 'unknown';
  } catch (err) {
    return 'unknown';
  }
  // The file says no; the state store alone could not be read: the file is the durable layer markRefused needs.
  return unknown && !st.dataDir ? 'unknown' : 'no';
}
async function markRefused($, st, sid, key, fields) {
  st.life.refusedMem.add(key);
  let stateOk = false;
  try {
    const s = await $.state.get({ plugin: 'usage-saver', key: 'refuseOnce' });
    const v = s && s.value && typeof s.value === 'object' ? { ...s.value } : {};
    v[key] = clock();
    const keys = Object.keys(v);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_REFUSE_KEYS))) delete v[k];
    const w = await $.state.set({ plugin: 'usage-saver', key: 'refuseOnce' }, v, { ifVersion: s && typeof s.version === 'number' ? s.version : 0 });
    if (w && w.isSet) {
      const back = await $.state.get({ plugin: 'usage-saver', key: 'refuseOnce' });
      stateOk = !!(back && back.value && Object.prototype.hasOwnProperty.call(back.value, key));
    }
  } catch (err) {
    stateOk = false;
  }
  let fileOk = false;
  try {
    const text = JSON.stringify({ v: 1, key: hashKey(key), at: clock(), ctx: fields.ctx, ttl: fields.ttl });
    await $.fs.write(refusedFile(sid, key), text);
    fileOk = (await $.fs.read(refusedFile(sid, key))) === text;
  } catch (err) {
    fileOk = false;
  }
  return { ok: stateOk || fileOk, stateOk, fileOk };
}

// B9 review F16: whether a message starts with one of the exempt prefixes. B9b review F4: the head is stripped of
// blanks (zero-width and no-break ones too), quote marks of every kind, brackets, bullets, list numbers ("1.",
// "2)"), quote, bold, heading and strike markers; both sides are compared with runs of blanks, `_` and `-` as one
// space and case ignored ("SAFETY STOP", "safety_stop", "[SAFETY-STOP]", "**SAFETY-STOP**" all match SAFETY-STOP).
// Exempting more is the safe direction (the message is sent).
const EXEMPT_HEAD = /^(?:[\s\u200B-\u200D\u2060\uFEFF\u00A0>*_`#~"'\u201C\u201D\u2018\u2019\u00AB\u00BB\u201E\u201A\u2039\u203A[(\u2022\u00B7\u2013\u2014-]|\d+[.)])+/u;
const exemptNorm = (t) => t.replace(/[\s_-]+/g, ' ').toUpperCase();
export function exemptPrefix(message, prefixes) {
  if (typeof message !== 'string' || !Array.isArray(prefixes) || !prefixes.length) return false;
  const head = exemptNorm(message.slice(0, 200).replace(EXEMPT_HEAD, ''));
  return prefixes.some((p) => typeof p === 'string' && p.trim() !== '' && head.startsWith(exemptNorm(p.trim())));
}

// The plan for one SendMessage of the model: the handoff its text declares, then advice or the refusal.
// `guard.expired`: the call stopped waiting; a late plan decides nothing (and refuses nothing).
export async function planSend($, st, e, now, guard) {
  const to = typeof e.to === 'string' ? e.to.trim() : '';
  const sender = loopId(e);
  const h = typeof e.message === 'string' ? ledger.parseHandoff(e.message) : null;
  if (!h && (!to || to === 'main' || to === '*')) return null;
  const cfg = await getConfig($, st, now);
  if (!cfg || cfg.disabled) return null;
  const sid = await sessionId($);
  if (st.dataDir) await lifeRestore($, st);
  if (!to || to === 'main' || to === '*') {
    // G2: an agent's own declaration in a message to the lead.
    const own = sender !== 'main' ? st.life.ledger.agents.get(sender) : null;
    if (h && own) {
      own.handoff = { ...h, source: 'message', at: now };
      st.life.events.push(lifeLog(sid, own.id, 'handoff-declared', { source: 'message', pathHash: pathHash(h.path, st.salt || '') }));
    }
    return null;
  }
  let list = null;
  try {
    const l = await $.agent.list();
    if (Array.isArray(l)) {
      list = kaListFilter(l);
      ledger.noteList(st.life.ledger, list, now);
    }
  } catch (err) {
    list = null;
  }
  const rec = ledger.findTarget(st.life.ledger, to);
  // G2: a `Handoff file:` line in a message is the recipient's when the lead sends it, the sender's own when an
  // agent sends it.
  const owner = h ? (sender === 'main' ? rec : st.life.ledger.agents.get(sender) || null) : null;
  if (h && owner) {
    owner.handoff = { ...h, source: 'message', at: now };
    st.life.events.push(lifeLog(sid, owner.id, 'handoff-declared', { source: 'message', pathHash: pathHash(h.path, st.salt || '') }));
  }
  if (!rec || !leversOn(cfg) || !st.dataDir) return { rec, decision: null };
  const listed = list ? list.find((a) => a && a.id === rec.id) : null;
  const ls = listed ? ledger.statusOf(listed) : null;
  // Running: what the engine says now; without a list entry, the ledger's own view (a request in flight, or a
  // last request that went on with a tool call); unknown when neither tells. 0.4.6 item 2: a run seen open for
  // ledger.OPEN_MS with no end is unknown, not running; an agent gone from the list is ended.
  const open = ledger.openState(rec, now);
  const running = ls ? ls === 'running' : open === 'in-use' ? true : open === 'stale' ? null : rec.status === 'idle' || rec.status === 'ended' ? false : null;
  await loadCompat($, st, now);
  const knobs = await lifeKnobs($, st, rec, ledger.targetKind({ ...rec, status: ls || rec.status }), now);
  // B9 review F2: a refusal only for the interactive main loop's own message (never an agent's, never in -p).
  const d = ledger.staleWakeDecision({ rec, now, knobs, running: running === null ? null : running, interactive: st.mainKind === 'main-interactive' && sender === 'main', prices: cfg.stats ? cfg.stats.pricesPerMTok : null });
  const plan = { rec, knobs, decision: d, sid, refuse: null, advice: null, repeat: false };
  if (d.refuse && !compOn(st, 'refuse-once', cfg)) d.refuse = false;
  // B9 review F1: a structured message (shutdown_request, plan_approval_response, ...) is never refused; F16 (lead
  // ruling): nor one whose text starts with an exempt prefix (resume.refuseExemptPrefixes: safety stops, user
  // notes, brief changes, shutdowns). The advice line still rides on its result.
  if (d.refuse && typeof e.message !== 'string') {
    d.refuse = false;
    plan.exempt = 'structured-message';
  } else if (d.refuse && exemptPrefix(e.message, knobs && knobs.refuseExempt)) {
    d.refuse = false;
    plan.exempt = 'exempt-prefix';
  } else if (d.refuse && d.needsHandoffFile) {
    // 0.4.1 item 3 (refuseOnce `with-handoff`): only when the declared handoff file exists (a successor then starts
    // from it); a path that cannot be resolved or read is no handoff.
    const ta = st.agents.get(rec.id);
    if (!(await handoffFileExists($, st, d.needsHandoffFile, { isolated: !!(ta && ta.isolated) }))) {
      d.refuse = false;
      plan.exempt = 'handoff-missing';
    }
  } else if (!d.refuse && d.skip === 'no-handoff') plan.exempt = 'no-handoff';
  if (d.refuse) {
    const key = ledger.lapseKey(rec);
    // B9 review F8: parallel calls to the same lapsed target in one turn: only the first can be refused (the set is
    // taken before the first await; a call that finds it passes as the repeat).
    if (st.life.refusing.has(key)) plan.repeat = true;
    else {
      st.life.refusing.add(key);
      try {
        const seen = await refusedBefore($, st, sid, key);
        if (seen === 'yes') plan.repeat = true;
        else if (seen === 'unknown') plan.markerUnknown = true;
        else if (!(guard && guard.expired)) {
          const m = await markRefused($, st, sid, key, d.facts);
          if (m.ok && !(guard && guard.expired)) plan.refuse = { key, text: ledger.refuseText(rec, d.facts), marker: m };
          else if (!m.ok) plan.markerFailed = true;
        }
      } finally {
        if (!plan.refuse && !plan.repeat) st.life.refusing.delete(key);
      }
      if (guard && guard.expired && !plan.refuse) return null;
    }
  }
  if (!plan.refuse && d.advise && compOn(st, 'advice', cfg)) plan.advice = { text: ledger.staleWakeLine(rec, d.facts) };
  // 0.4.0 item 10a: a big agent the lead messages while its cache is still warm.
  if (!plan.refuse && !plan.advice && compOn(st, 'advice', cfg)) {
    const w = ledger.warmAdviceDecision({ rec, now, knobs, running: running === null ? null : running, structured: typeof e.message !== 'string', sender });
    if (w.advise) plan.advice = { text: ledger.warmAdviceLine(rec, w.facts), warm: w.facts };
  }
  return plan;
}

// 0.4.1 item 3: whether a declared handoff file exists (absolute, `~/`, or relative to the session's folder); a
// file of at most 64 MB. Anything that cannot be told is "no". Review F5: a relative path of an agent spawned with an
// isolation (`isolated`: a worktree or remote agent works in another folder) cannot be told: "no" (the message is
// sent). Limit: after a reload of the mod the spawn's isolation is unknown and such a path resolves from the
// session's folder (a file there of the same relative path then counts).
export async function handoffFileExists($, st, p, { isolated = false, abort = false } = {}) {
  try {
    if (typeof p !== 'string') return false;
    const raw = p.trim().replace(/^["'`]+|["'`.,;:]+$/g, '');
    if (raw === '' || raw.length > 4096) return false;
    const home = st.env && typeof st.env.HOME === 'string' ? st.env.HOME : null;
    let abs = null;
    if (raw.startsWith('~/')) abs = home ? joinPath(home, raw.slice(2)) : null;
    else if (raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw)) abs = raw;
    else if (isolated) return false;
    else {
      let cwd = null;
      try {
        const c = await $.session.cwd();
        cwd = typeof c === 'string' && c !== '' ? c : null;
      } catch (err) {
        if (abort && isBareAbort(err)) throw err;
        cwd = null;
      }
      abs = cwd ? joinPath(cwd, raw) : null;
    }
    if (!abs) return false;
    const s = await $.fs.stat(abs);
    return !!s && s.kind === 'file' && typeof s.size === 'number' && s.size > 0 && s.size <= 64 * 1024 * 1024;
  } catch (err) {
    // (a view's check cut by the interrupt: rethrown, c46-fable N2)
    if (abort && isBareAbort(err)) throw err;
    return false;
  }
}

async function onSendCall($, e, next) {
  let plan = null;
  let failed = null;
  const guard = { expired: false };
  try {
    plan = await bounded($, planSend($, st, e, clock(), guard), PLAN_MS);
    if (plan === TIMED_OUT) {
      plan = null;
      guard.expired = true;
      failed = timedOut(PLAN_MS, 'message sent unchanged');
    }
  } catch (err) {
    plan = null;
    failed = err;
  }
  if (plan && plan.refuse) {
    try {
      const rec = plan.rec;
      rec.refused++;
      st.life.followups.push({ target: rec.id, key: plan.refuse.key, at: clock(), calls: 0 });
      if (st.life.followups.length > 20) st.life.followups.shift();
      const f = plan.decision.facts;
      st.life.events.push(lifeLog(plan.sid, rec.id, 'refused', { kind: rec.kind, ctx: f.ctx, idleMs: f.idleMs, ttl: f.ttl, wakeUsd: f.wakeUsd, successorUsd: f.successorUsd, handoff: !!rec.handoff, state: plan.refuse.marker.stateOk, file: plan.refuse.marker.fileOk, rule: plan.knobs && plan.knobs.rules.refuse }));
      await bounded($, lifeFlushEvents($, st), LOG_MS);
      lifeMirror($, st, true);
    } catch (err) {
      // the refusal stands without its log line
    }
    return { deny: plan.refuse.text };
  }
  const r = await next(e);
  let out = r;
  let lines = [];
  try {
    if (plan && plan.advice) lines.push({ kind: plan.advice.warm ? 'warm-advice' : 'stale-wake', text: plan.advice.text });
    const lead = takeLeadLines(st, e);
    lines.push(...lead);
    const attach = lines.length > 0 && !!r && typeof r === 'object' && !r.deny && !r.isError;
    if (attach) out = { ...r, context: [...(Array.isArray(r.context) ? r.context : []), lines.map((x) => x.text).join('\n')] };
    else lines = [];
    commitLeadLines(st, lead, attach);
  } catch (err) {
    out = r;
    lines = [];
    failed = failed || err;
  }
  try {
    if (failed) await logError($, st, 'tool.call.advice', failed);
    if (plan && plan.rec && plan.decision) {
      const f = plan.decision.facts;
      if (plan.repeat) {
        // The once-marker of this lapse exists: this is the call after a refusal (it passes; refuse-once kept
        // its promise: pass on first use).
        void canary($, st, 'refuse-once', 'pass', 'repeat-passed', st.cfg);
        st.life.events.push(lifeLog(plan.sid, plan.rec.id, 'repeat-passed', { ctx: f.ctx, idleMs: f.idleMs }));
      }
      if (plan.markerFailed) st.life.events.push(lifeLog(plan.sid, plan.rec.id, 'refuse-skipped', { reason: 'marker-not-recorded' }));
      if (plan.exempt) st.life.events.push(lifeLog(plan.sid, plan.rec.id, 'refuse-skipped', { reason: plan.exempt }));
      if (plan.markerUnknown) st.life.events.push(lifeLog(plan.sid, plan.rec.id, 'refuse-skipped', { reason: 'marker-unreadable' }));
      if (plan.advice && plan.advice.warm && out !== r) {
        plan.rec.advised++;
        plan.rec.warmAdvisedFor = plan.rec.lastAt;
        const w = plan.advice.warm;
        st.life.events.push(lifeLog(plan.sid, plan.rec.id, 'warm-advice', { kind: plan.rec.kind, ctx: w.ctx, idleMs: w.idleMs, ttl: w.ttl, handoff: !!plan.rec.handoff, rule: plan.knobs && plan.knobs.rules.warmAdvice }));
      } else if (plan.advice && out !== r) {
        plan.rec.advised++;
        st.life.events.push(lifeLog(plan.sid, plan.rec.id, 'stale-wake', { kind: plan.rec.kind, ctx: f.ctx, idleMs: f.idleMs, ttl: f.ttl, wakeUsd: f.wakeUsd, successorUsd: f.successorUsd, handoff: !!plan.rec.handoff, rule: plan.knobs && plan.knobs.rules.advice }));
      }
    }
    if ((await bounded($, lifeFlushEvents($, st), AFTER_MS)) === TIMED_OUT) await logError($, st, 'tool.call.advice', timedOut(AFTER_MS, 'advice events not written'));
    lifeMirror($, st, false);
  } catch (err) {
    await logError($, st, 'tool.call.advice', err);
  }
  return out;
}

// The spawn-size note (A7): the prompt's existing files, their size; only when the spawning loop's cell sets
// spawn.noteAtFileTokens. Nothing is looked at for a prompt that names no path.
export async function planSpawnSize($, st, e, now) {
  if (!e || typeof e.prompt !== 'string') return null;
  const paths = ledger.promptPaths(e.prompt);
  if (!paths.length) return null;
  const cfg = await getConfig($, st, now);
  if (!leversOn(cfg) || !st.dataDir) return null;
  const caller = st.life.ledger.agents.get(loopId(e)) || ledger.recordOf(st.life.ledger, loopId(e));
  const knobs = await lifeKnobs($, st, caller, null, now);
  if (!knobs || typeof knobs.spawnAt !== 'number') return null;
  await loadCompat($, st, now);
  if (!compOn(st, 'advice', cfg)) return null;
  const home = typeof st.env.HOME === 'string' ? st.env.HOME : null;
  let cwd = null;
  try {
    const c = await $.session.cwd();
    cwd = typeof c === 'string' && c !== '' ? c : null;
  } catch (err) {
    cwd = null;
  }
  let files = 0;
  let tokens = 0;
  let largest = null;
  const seen = new Set();
  for (const p of paths) {
    const abs = p.startsWith('~/') ? (home ? joinPath(home, p.slice(2)) : null) : p.startsWith('/') ? p : cwd ? joinPath(cwd, p) : null;
    if (!abs || seen.has(abs)) continue;
    seen.add(abs);
    let s = null;
    try {
      s = await $.fs.stat(abs);
    } catch (err) {
      s = null;
    }
    if (!s || s.kind !== 'file' || typeof s.size !== 'number' || s.size > 16 * 1024 * 1024) continue;
    const t = Math.round(s.size / ledger.FILE_CHARS_PER_TOKEN);
    files++;
    tokens += t;
    if (!largest || t > largest.tokens) largest = { name: abs.split('/').pop(), tokens: t };
  }
  if (!files || tokens < knobs.spawnAt) return null;
  return { files, tokens, largest, at: knobs.spawnAt, rule: knobs.rules.spawn };
}

async function onAgentCall($, e, next) {
  let plan = null;
  let failed = null;
  try {
    // Nothing is looked at (no `$` call) for a prompt that names no path.
    if (e && !e.resume && typeof e.prompt === 'string' && ledger.promptPaths(e.prompt).length) {
      plan = await bounded($, planSpawnSize($, st, e, clock()), SPAWN_STAT_MS);
      if (plan === TIMED_OUT) {
        plan = null;
        failed = timedOut(SPAWN_STAT_MS, 'spawn sent without the size note');
      }
    }
  } catch (err) {
    plan = null;
    failed = err;
  }
  const r = await next(e);
  let out = r;
  let lines = [];
  try {
    if (plan) lines.push({ kind: 'spawn-size', text: ledger.spawnSizeLine(plan) });
    const lead = takeLeadLines(st, e);
    lines.push(...lead);
    const attach = lines.length > 0 && !!r && typeof r === 'object' && !r.deny && !r.isError;
    if (attach) out = { ...r, context: [...(Array.isArray(r.context) ? r.context : []), lines.map((x) => x.text).join('\n')] };
    else lines = [];
    commitLeadLines(st, lead, attach);
  } catch (err) {
    out = r;
    lines = [];
  }
  try {
    if (failed) await logError($, st, 'tool.call.advice', failed);
    if (plan && out !== r) st.life.events.push(lifeLog(null, e.agentId || null, 'spawn-size', { files: plan.files, tokens: plan.tokens, at: plan.at, rule: plan.rule }));
    if (st.life.events.length) await bounded($, lifeFlushEvents($, st), AFTER_MS);
  } catch (err) {
    await logError($, st, 'tool.call.advice', err);
  }
  return out;
}

// Any other model tool call of the main loop: the lines waiting for the lead ride on its result (sync check;
// no `$` call unless a line is due).
async function onOtherCall($, e, next) {
  let lines = [];
  try {
    lines = takeLeadLines(st, e);
  } catch (err) {
    lines = [];
  }
  const r = await next(e);
  if (!lines.length && !st.life.events.length) return r;
  let out = r;
  try {
    const attach = lines.length > 0 && !!r && typeof r === 'object' && !r.deny && !r.isError;
    if (attach) out = { ...r, context: [...(Array.isArray(r.context) ? r.context : []), lines.map((x) => x.text).join('\n')] };
    commitLeadLines(st, lines, attach);
    await bounded($, lifeFlushEvents($, st), AFTER_MS);
  } catch (err) {
    out = r;
  }
  return out;
}

// ---------------------------------------------------------------- /usage-saver:agents, :handoff, :audit

export const AGENTS_COMMAND = 'usage-saver:agents';
export const HANDOFF_COMMAND = 'usage-saver:handoff';
export const AUDIT_COMMAND = 'usage-saver:audit';
const AUDIT_MS = 60000;

async function lifeRefresh($, st) {
  const now = clock();
  const cfg = await getConfig($, st, now, { abort: true });
  if (!cfg || cfg.disabled) return { cfg, disabled: true };
  if (st.dataDir) await lifeRestore($, st, { abort: true });
  try {
    const l = await $.agent.list();
    if (Array.isArray(l)) ledger.noteList(st.life.ledger, kaListFilter(l), now);
  } catch (err) {
    // 0.4.6 fix 1 (RR F1): the read cut by the turn's interrupt fails the view (the outside loop serves it again);
    // any other failure: the ledger's own view.
    if (isBareAbort(err)) throw err;
  }
  kaPurgeLedger();
  return { cfg, disabled: false };
}

// 0.4.3 item 2 (the probe runs of this project: a spawn prompt names its handoff file before the agent writes it): whether each
// handoff file named in a spawn or resume prompt exists now (handoffFileExists, the refuse-once check). Bounded; on a
// timeout nothing is known and the views print the plain path.
// 0.4.6 fix 2 (c46-fable N2): a check cut by the turn's interrupt rejects (the views only), so the outside loop
// serves the view again.
export async function handoffWrittenMap($, st) {
  const out = new Map();
  const recs = [...st.life.ledger.agents.values()].filter((x) => x.handoff && typeof x.handoff.path === 'string' && (x.handoff.source === 'spawn' || x.handoff.source === 'resume'));
  if (!recs.length) return out;
  const r = await bounded(
    $,
    Promise.all(
      recs.map(async (rec) => {
        const ta = st.agents.get(rec.id);
        out.set(rec.id, await handoffFileExists($, st, rec.handoff.path, { isolated: !!(ta && ta.isolated), abort: true }));
      }),
    ),
    PLAN_MS,
  );
  return r === TIMED_OUT ? new Map() : out;
}

export async function serveAgents($, args) {
  const words = typeof args === 'string' ? args.trim().split(/\s+/).filter(Boolean) : [];
  const r = await bounded($, lifeRefresh($, st), PLAN_MS);
  if (r !== TIMED_OUT && r.disabled) return { text: 'usage-saver is disabled: no agent ledger is kept (/usage-saver:profile enable).', exitCode: 0 };
  const cfg = r !== TIMED_OUT ? r.cfg : st.cfg;
  const written = await handoffWrittenMap($, st);
  const rows = ledger.agentRows(st.life.ledger, clock(), cfg && cfg.stats ? cfg.stats.pricesPerMTok : null, written);
  lifeMirror($, st, true);
  if (words.includes('--json')) return { text: JSON.stringify({ v: ledger.LEDGER_SCHEMA, session: lastSessionId, now: clock(), agents: rows, ttl: ledger.ttlAdvice(rows) }, null, 2), exitCode: 0 };
  return { text: ledger.formatAgents(rows, { session: lastSessionId, now: clock() }), exitCode: 0 };
}

export async function serveHandoff($, args) {
  const words = typeof args === 'string' ? args.trim().split(/\s+/).filter(Boolean) : [];
  const want = words.find((w) => !w.startsWith('--'));
  const r = await bounded($, lifeRefresh($, st), PLAN_MS);
  if (r !== TIMED_OUT && r.disabled) return { text: 'usage-saver is disabled: no agent ledger is kept (/usage-saver:profile enable).', exitCode: 0 };
  const names = [...st.life.ledger.agents.values()].filter((x) => x.id !== 'main').map((x) => ledger.displayName(x));
  if (!want) return { text: `usage: /usage-saver:handoff <agent>   (agents: ${names.slice(0, 30).join(', ') || 'none seen yet'})`, exitCode: 1 };
  const rec = ledger.findTarget(st.life.ledger, want) || [...st.life.ledger.agents.values()].find((x) => x.id !== 'main' && String(x.id).startsWith(want));
  if (!rec) return { text: `usage-saver: no agent "${clip(want, 80)}" in this session's ledger (agents: ${names.slice(0, 30).join(', ') || 'none seen yet'}).`, exitCode: 1 };
  try {
    noteFollowups(st, { tool: 'command', target: rec.id }, clock());
    st.life.events.push(lifeLog(null, rec.id, 'handoff-command', { handoff: !!rec.handoff, ctx: ledger.contextOf(rec) }));
    void bounded($, lifeFlushEvents($, st), AFTER_MS);
  } catch (err) {
    // the prompt is printed whatever the log does
  }
  // 0.4.4: a handoff file named in the spawn prompt that is not written yet: a line for the lead (the agents view's check).
  let written = null;
  if (rec.handoff && typeof rec.handoff.path === 'string' && (rec.handoff.source === 'spawn' || rec.handoff.source === 'resume')) {
    try {
      const m = await handoffWrittenMap($, st);
      written = typeof m.get(rec.id) === 'boolean' ? m.get(rec.id) : null;
    } catch (err) {
      // (cut by the interrupt: the outside loop serves the view again, c46-fable N2)
      if (isBareAbort(err)) throw err;
      written = null;
    }
  }
  return { text: ledger.formatHandoff(rec, clock(), written), exitCode: 0 };
}

async function auditJob($, args) {
  const he = await $.process.hookEnv();
  const env = he && typeof he === 'object' ? he : {};
  const argv = ['node', joinPath($.plugin.root, 'scripts', 'audit.mjs')];
  if (typeof env.CLAUDE_PLUGIN_DATA === 'string' && env.CLAUDE_PLUGIN_DATA !== '') argv.push('--plugin-data', env.CLAUDE_PLUGIN_DATA);
  let sid = null;
  try {
    sid = await $.session.id();
  } catch (err) {
    sid = lastSessionId;
  }
  if (typeof sid === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(sid)) argv.push('--current-session', sid);
  argv.push('--args-stdin');
  lifeMirror($, st, true);
  return processJob(argv, { stdin: typeof args === 'string' ? args : '', env, timeoutMs: AUDIT_MS });
}

export async function runAuditCommand($, args) {
  return runJob($, await auditJob($, args));
}

// Test seam: the lifecycle state of this load.
export function lifeStateForTest() {
  return st.life;
}

// ---------------------------------------------------------------- keep-alive (B9b, PLAN K9b) and cold-time cut (B9c, PLAN K3b)
//
// Keep-alive (lib/keepalive.mjs): when the interactive main loop's turn ends, one timer per idle period; when it
// fires, the gate (pingDecision) is asked again with fresh facts (config, cell, component, ledger, the person,
// usage figures, the session model, cost), and only then ONE `$.model.fork({ prompt })` reads the main loop's
// cache and renews it. The call names nothing but the prompt: the fork carries the main loop's own model, effort
// and thinking (checked after it: the effort the engine reports is the main loop's, else the component is off
// for the session). Subagents (keepalive.enabled for their cell: STANDARD turns it ON for subagents the lead has
// resumed at least once, kind `subagent-resumed`, rule `keepalive-resumed`, from 200k; one-shot and background
// subagents off; teammates never): a `$.agent.spawn` fork with `parentAgentId`, its report consumed, every tool
// call it makes refused (tool.call deny, tool.offer `call`), no hook context at its SubagentStart, never an agent
// of the ledger. The person typing, a prompt, a new turn or the session's end stops it; each ping is claimed
// against the data folder's daily cap and counted before it is sent (a reload never sends it again). Records: one
// `ping` per ping, one `keepalive` per idle period that had pings (bridged / early / lapsed / ended), events
// `keepalive/*`; the session's summary (the net guard's input, per class) after every ping and at the end.
// Cold-time cut (lib/coldcut.mjs): `prompt.submit` of a person back at an interactive session whose cache lapsed
// (STRONG), or `agent.spawn` resuming a subagent whose cache lapsed (opt-in), lowers the window for that loop's
// next check; the compaction hook answers with B7's stub (or `{ skip }`), and the window is restored at once.

const KA_FIRE_MS = 8000;
const KA_ARM_MS = 3000;
const KA_PING_MS = 180000;
// Rule P: how long after the ping's own deadline a still-counted fork may deny a call (a hung fork cannot deny for long).
const KA_FORK_GRACE_MS = 30000;
const KA_MIN_DELAY_MS = 1000;
const KA_NET_TTL_MS = 3600000;
const COLD_ARM_MS = 2500;

export function createKaState() {
  // `respAt`: the end of the latest API response this process saw (any loop, a ping, a session.measure): the age
  // of the rate-limit figures. `spawning`: an agent fork of this plugin being started (its
  // SubagentStart comes before its id is known: B9b review F9). `daySeq`: this load's claims of the daily cap.
  // 0.5.0 WP7 W2 (rule P): `modelForks` the main-loop pings in flight, `modelForkUntil` the end of the window in which they may
  // deny a call, `forkDenied` the calls denied so far, `forkLogged` whether this fork's first denial was logged.
  return { idles: new Map(), timers: new Map(), turnOpen: false, personAt: -Infinity, ended: false, rate: null, respAt: -Infinity, totals: ka.emptyTotals(), restored: null, net: null, netAt: -Infinity, outs: [], outsAgent: [], forks: new Map(), spawning: null, window: null, daySeq: 0, firing: new Set(), stopped: new Set(), modelForks: 0, modelForkUntil: -Infinity, forkDenied: 0, forkLogged: false };
}
export function createColdState() {
  return { pending: null, unrestored: null };
}

const kaLog = (loop, action, fields) => event(lastSessionId, loop === 'main' ? null : loop, null, 'keepalive', action, fields);
const coldLog = (loop, action, fields) => event(lastSessionId, loop === 'main' ? null : loop, null, 'compaction', action, fields);
const kaStatePath = (sid) => joinPath(st.dataDir, 'state', shortId(sid), 'keepalive.json');
const kaSummaryPath = (sid) => joinPath(st.dataDir, 'keepalive', `${shortId(sid)}.json`);
const kaPrices = () => (st.cfg && st.cfg.stats ? st.cfg.stats.pricesPerMTok : null);

function kaCancel(loop) {
  const t = st.ka.timers.get(loop);
  st.ka.timers.delete(loop);
  if (!t) return false;
  try {
    if (typeof t.cancel === 'function') t.cancel();
  } catch (err) {
    // a timer that cannot be cancelled fires into a gate that says no (the idle period is gone)
  }
  return true;
}

// The session's keep-alive state file and the data folder's per-session summary (the net guard reads them).
async function kaPersist($, summary = false) {
  try {
    if (!st.dataDir) return false;
    // What is written is this moment's state (a session end resets it right after this call starts).
    const totals = JSON.parse(JSON.stringify(st.ka.totals));
    const idles = JSON.parse(JSON.stringify([...st.ka.idles.values()]));
    const sid = lastSessionId || (await bounded($, sessionId($), LOG_MS));
    if (typeof sid !== 'string' || sid === '') return false;
    const text = JSON.stringify(ka.toState({ session: sid, totals, idles, now: clock() }));
    const r = await writeBounded($, kaStatePath(sid), text);
    // B9b review F3: the summary after every ping too (its cost counts for the net guard even when the session is
    // killed before the idle period settles); only a session that pinged has one.
    if (summary && totals.pings > 0) await writeBounded($, kaSummaryPath(sid), JSON.stringify(ka.toState({ session: sid, totals, idles: [], now: clock() })));
    return r !== TIMED_OUT;
  } catch (err) {
    return false;
  }
}

// After a reload of the mod (same session): the totals and open idle periods this session recorded.
async function kaRestore($) {
  const sid = lastSessionId || (await sessionId($));
  if (typeof sid !== 'string' || !st.dataDir || st.ka.restored === sid) return 0;
  st.ka.restored = sid;
  const p = ka.parseState(await readOrNull($, kaStatePath(sid)));
  if (!p || (p.session && p.session !== sid)) return 0;
  for (const k of Object.keys(st.ka.totals)) if (typeof st.ka.totals[k] === 'number') st.ka.totals[k] = Math.max(st.ka.totals[k], p.totals[k]);
  for (const c of ka.CLASSES) for (const k of Object.keys(st.ka.totals.byClass[c])) st.ka.totals.byClass[c][k] = Math.max(st.ka.totals.byClass[c][k], p.totals.byClass[c][k]);
  let n = 0;
  for (const i of p.idles) {
    if (st.ka.idles.has(i.loop)) continue;
    st.ka.idles.set(i.loop, i);
    n++;
  }
  return n;
}

// The data folder's measured net (lib/keepalive.mjs netGuard), read at most once an hour per load.
async function kaNet($) {
  if (st.ka.net && clock() - st.ka.netAt < KA_NET_TTL_MS) return st.ka.net;
  st.ka.netAt = clock();
  const dir = joinPath(st.dataDir, 'keepalive');
  const list = ((await listOrNull($, dir)) || []).filter((f) => f && f.kind === 'file' && /\.json$/.test(f.name) && !/^ic-/.test(f.name) && clock() - (Number(f.mtimeMs) || 0) <= ka.NET_WINDOW_MS);
  list.sort((a, b) => (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0));
  const texts = [];
  for (const f of list.slice(0, ka.NET_MAX_FILES)) {
    const t = await readOrNull($, joinPath(dir, f.name));
    if (typeof t === 'string') texts.push(t);
  }
  st.ka.net = ka.netGuard(texts, clock());
  return st.ka.net;
}

// The rate-limit figures now: the engine's last response (`$.session.usage()`), else the last session.measure;
// null when neither can be read (then no ping).
async function kaRate($) {
  try {
    const u = await $.session.usage();
    if (u && typeof u === 'object' && Array.isArray(u.rateLimits)) return u.rateLimits;
  } catch (err) {
    // fall back to the last measurement
  }
  return Array.isArray(st.ka.rate) ? st.ka.rate : null;
}

// B9b review F8: the figures are the last API response's (they carry no time of their own): their age is the time
// since the latest response this process saw: any loop's request end (the ledger: restored after a reload), a
// ping's end, a session.measure. Null when none is known.
function kaRateAge() {
  let t = typeof st.ka.respAt === 'number' ? st.ka.respAt : -Infinity;
  for (const rec of st.life.ledger.agents.values()) if (rec && typeof rec.lastEndAt === 'number' && rec.lastEndAt > t) t = rec.lastEndAt;
  // (the pings of the open idle periods, restored from the state file after a reload: their answers' ends)
  for (const idle of st.ka.idles.values()) for (const p of idle && Array.isArray(idle.pings) ? idle.pings : []) if (p && p.usage && typeof p.at === 'number' && p.at + (Number(p.ms) || 0) > t) t = p.at + (Number(p.ms) || 0);
  return Number.isFinite(t) ? Math.max(0, clock() - t) : null;
}
const kaResponded = () => {
  st.ka.respAt = clock();
};

// The data folder's pings today (keepalive.maxPingsPerDay, every session and process together): one claim file per
// ping in `<data>/keepalive/day-<UTC date>/`. A create of a new name is the only write, so no two processes ever
// overwrite one count; null when the folder cannot be read (then no ping).
const kaDayDir = (now) => joinPath(st.dataDir, 'keepalive', `day-${ka.dayKey(now)}`);
async function kaDayCount($, now) {
  try {
    if (!st.dataDir) return null;
    const dir = kaDayDir(now);
    let l = null;
    try {
      l = await $.fs.list(dir);
    } catch (err) {
      l = null;
    }
    if (Array.isArray(l)) return l.filter((f) => f && ka.isClaim(f.name)).length;
    let there = null;
    try {
      there = await $.fs.exists(dir);
    } catch (err) {
      there = null;
    }
    return there === false ? 0 : null;
  } catch (err) {
    return null;
  }
}
// Claims one ping of today's cap before it is sent: the claim is written, then the day is counted with it; over the
// cap (two processes racing for the last slot both count both claims: neither sends), unwritten or unreadable: no
// ping. A claim that sent nothing still counts (the safe direction).
async function kaDayClaim($, cap) {
  try {
    const now = clock();
    if (!st.dataDir || !(cap > 0)) return { ok: false, count: null };
    const before = await kaDayCount($, now);
    if (before === null) return { ok: false, count: null };
    if (before >= cap) return { ok: false, count: before };
    const he = st.hookEnv && typeof st.hookEnv === 'object' ? st.hookEnv : {};
    const name = ka.claimName({ now, pid: he.CLAUDE_PID, load: st.loadId, seq: ++st.ka.daySeq });
    const w = await writeBounded($, joinPath(kaDayDir(now), name), JSON.stringify({ at: now }));
    if (w === TIMED_OUT) return { ok: false, count: null };
    const after = await kaDayCount($, now);
    if (after === null) return { ok: false, count: null };
    return { ok: after <= cap, count: after };
  } catch (err) {
    return { ok: false, count: null };
  }
}

// The window the keep-alive's upper guard measures against (the gate adds its 124k headroom): an agent's from the engine's
// list (the ledger record), the main loop's from the start observation (WP3 D5; main records carry none); then the smaller of
// that and the model's card `exceededAt`, a size at which Claude Code refused a request. Null: nothing observed (the gate
// assumes 1M).
function kaCeiling(rec, loop, idle) {
  const facts = factsFor(st, idle && idle.model);
  const fin = (n) => (Number.isFinite(n) && n > 0 ? n : null);
  // Fix round 5: the main loop falls back to the card's window when the start observation is missing.
  const seen = fin(rec && rec.contextWindow) ?? (loop === 'main' ? fin(st.sessionPlan && st.sessionPlan.observed && st.sessionPlan.observed.window) ?? fin(facts.window) : null);
  const x = facts.exceededAt;
  return Number.isFinite(x) && x > 0 ? (seen === null ? x : Math.min(seen, x)) : seen;
}

// The gate with this moment's facts. `cheap`: when arming (no usage or model read; asked as at the due time).
async function kaGate($, loop, idle, cheap) {
  const now = clock();
  const cfg = await getConfig($, st, now);
  const on = !!(cfg && leversOn(cfg) && st.dataDir && st.defaults);
  if (on) await loadCompat($, st, now);
  if (!cheap && loop !== 'main') {
    try {
      const l = await $.agent.list();
      if (Array.isArray(l)) ledger.noteList(st.life.ledger, kaListFilter(l), now);
    } catch (err) {
      // the ledger's own view
    }
  }
  const rec = st.life.ledger.agents.get(loop) || null;
  const knobs = on && rec ? await lifeKnobs($, st, rec, idle.kind, now) : null;
  const conf = ka.kaConfig(cfg);
  const net = on && conf.netGuard ? await kaNet($) : null;
  const cls = ka.classOf(loop);
  let rate = [{ kind: 'arming', percentUsed: 0 }];
  let rateAgeMs = 0;
  let dayPings;
  let sessionModel = idle.model;
  if (!cheap) {
    rate = await kaRate($);
    rateAgeMs = kaRateAge();
    dayPings = on ? await kaDayCount($, now) : undefined;
    if (loop === 'main') {
      try {
        sessionModel = sessionModelOf(await $.session.model()).model;
      } catch (err) {
        sessionModel = null;
      }
    } else sessionModel = rec ? rec.model : null;
  }
  const due = ka.dueAt(idle, st.ic);
  return ka.pingDecision({
    ic: st.ic,
    now: cheap && due !== null ? Math.max(now, due) : now,
    on,
    ended: st.ka.ended,
    interactive: st.mainKind === 'main-interactive' ? true : st.mainKind ? false : null,
    idle,
    rec,
    knobs: knobs ? knobs.ka : null,
    componentOn: on && compOn(st, 'keepalive', cfg),
    // B9b review F2: the loop's own class (main / agent) is judged.
    netPaused: !!(net && net[cls] && net[cls].paused),
    // 0.5.0 WP5 fix round 5b (N2): the never-bridged pause fed by unpriced periods; the gate applies it to a model priced by the bound only.
    netPausedUnpriced: !!(net && net[cls] && net[cls].pausedUnpriced),
    turnOpen: loop === 'main' ? st.ka.turnOpen : false,
    personAt: st.ka.personAt,
    conf,
    sessionPings: st.ka.totals.pings,
    dayPings,
    rate,
    rateAgeMs,
    sessionModel,
    // 0.5.0 (WP3 D5): the loop's own model window for the upper guard: an agent's from the engine's list (the
    // ledger record), the main loop's from the start observation (main records carry none); null: the gate assumes 1M.
    // 0.5.0 WP5: lowered to the smallest request of this model Claude Code refused as too big (the card's `exceededAt`).
    modelWindow: kaCeiling(rec, loop, idle),
    // 0.5.0 WP5: Claude Code was seen to price this model (card facts): the cost gate may use the price-page bound where
    // the effective prices (user, learned, table) have none. A share only, never a dollar.
    bound: mc.boundAllowed(factsFor(st, idle.model)),
    prices: cfg && cfg.stats ? cfg.stats.pricesPerMTok : null,
    expectedOut: loop === 'main' ? ka.expectedOut(st.ka.outs, ka.DEFAULT_PING_OUT_MAIN) : ka.expectedOut(st.ka.outsAgent, ka.DEFAULT_PING_OUT),
  });
}

// Why an idle period gets no (more) pings: one event per idle period and reason; a standing reason of an idle
// period without pings (a small context, a 5m cache, the session budget spent, ...) once per session and loop kind.
const KA_QUIET = new Set(['below-floor', 'ttl-5m', 'ttl-unknown', 'budget-session', 'budget-day', 'component-off', 'net-negative', 'gate-cost', 'price-unknown']);
function kaStop(loop, idle, reason, facts) {
  const key = KA_QUIET.has(reason) && !(idle && idle.pings.length) ? `${loop === 'main' ? 'main' : 'agent'}|${reason}` : `${loop}|${idle ? idle.key : 'none'}|${reason}`;
  if (st.ka.stopped.has(key)) return;
  if (st.ka.stopped.size > 500) st.ka.stopped.clear();
  st.ka.stopped.add(key);
  if (idle) idle.stopped = reason;
  st.life.events.push(kaLog(loop, 'stop', { reason, pings: idle ? idle.pings.length : 0, ctx: idle ? idle.ctx : null, ttl: idle ? idle.ttl : null, ...(facts && typeof facts === 'object' ? { peak: facts.peak, share: facts.share, ageMs: facts.ageMs, limit: facts.limit, band: facts.band, day: facts.day } : {}) }));
}

// Arms the timer of a loop's idle period at its next due time (the static part of the gate first).
async function kaArm($, loop, why) {
  kaCancel(loop);
  const idle = st.ka.idles.get(loop);
  if (!idle) return null;
  const pre = await kaGate($, loop, idle, true);
  if (!pre.ok && pre.final) {
    // Nothing to log for a loop whose cell never asks for keep-alive (subagents by default, teammates).
    if (!['knob-off', 'teammate', 'cell-inactive', 'plugin-off', 'not-interactive'].includes(pre.reason) || idle.pings.length) kaStop(loop, idle, pre.reason, pre.facts);
    return null;
  }
  const due = ka.dueAt(idle, st.ic);
  if (due === null) return null;
  const delay = Math.max(KA_MIN_DELAY_MS, due - clock());
  let t = null;
  try {
    // The callback hands back its promise (the engine ignores it; a test awaits it); kaFire never rejects.
    t = $.clock.after(delay, () => kaFire($, loop, idle.key));
  } catch (err) {
    t = null;
  }
  if (!t || typeof t !== 'object' || typeof t.cancel !== 'function') {
    noteFailure($, st, 'keepalive', { code: 'timer' });
    kaStop(loop, idle, 'no-timer');
    return null;
  }
  st.ka.timers.set(loop, t);
  st.life.events.push(kaLog(loop, 'armed', { why, n: idle.pings.length + 1, inMs: Math.round(delay), ctx: idle.ctx, ttl: idle.ttl, ic: ka.icMayAct(idle, st.ic) || undefined }));
  return t;
}

// A loop's turn ended: a new idle period (main: interactive only; subagents: where their cell opts in).
async function kaBeginIdle($, loop) {
  if (st.dataDir && st.life.restored !== lastSessionId) await lifeRestore($, st);
  await kaRestore($);
  const rec = st.life.ledger.agents.get(loop);
  if (!rec || typeof rec.lastAt !== 'number') return null;
  if (loop !== 'main' && (rec.kind === 'teammate' || rec.status === 'running' || rec.inFlight)) return null;
  // A loop whose requests wrote nothing (all read from a cache another loop wrote) has no TTL of its own in the
  // ledger: the engine's list names its last request's (subagents only; measured live in the B9b smoke).
  if (loop !== 'main' && !rec.ttl) {
    try {
      const l = await $.agent.list();
      if (Array.isArray(l)) ledger.noteList(st.life.ledger, kaListFilter(l), clock());
    } catch (err) {
      // no TTL: no ping
    }
  }
  const prev = st.ka.idles.get(loop);
  if (prev && prev.key === rec.lastAt) return kaArm($, loop, 'again');
  if (prev && prev.pings.length) kaSettle($, loop, prev, null, null, 'superseded');
  const idle = ka.newIdle(rec, { now: clock(), kind: loop === 'main' ? st.mainKind : rec.kind });
  if (!idle) {
    st.ka.idles.delete(loop);
    return null;
  }
  st.ka.idles.set(loop, idle);
  if (st.ka.idles.size > 200) for (const k of [...st.ka.idles.keys()].slice(0, 50)) if (k !== loop && !st.ka.timers.has(k)) st.ka.idles.delete(k);
  return kaArm($, loop, 'turn-end');
}

// The timer fired: the gate again with fresh facts, then the ping (or a later due time, or the stop).
// 0.5.0 X2 F6: after `/reload-plugins` a new load of this module writes this process's heartbeat with its own load id,
// and cannot cancel the timers the old load armed. A timer callback asks first: the heartbeat of this process (one
// bounded read) names another load than this one: stand down. A heartbeat that is missing, unreadable or slow says
// nothing: the callback goes on as it always did (fail open).
async function supersededLoad($) {
  try {
    const pid = st.sessionPlan && st.sessionPlan.pid ? st.sessionPlan.pid : null;
    if (!pid || !st.dataDir) return false;
    const text = await bounded($, readOrNull($, processHeartbeatPath(st.dataDir, pid)), LOG_MS);
    if (text === TIMED_OUT || text === null) return false;
    const hb = parseHeartbeat(text);
    if (!hb || String(hb.pid) !== String(pid) || typeof hb.loadId !== 'string' || hb.loadId === '' || hb.loadId === st.loadId) return false;
    // a stale heartbeat of a dead process with the same pid names another process start: where both are known and differ, no stand-down
    const mine = st.sessionPlan.procStart;
    const theirs = hb.procStart;
    if (mine !== null && mine !== undefined && theirs !== null && theirs !== undefined && String(mine) !== String(theirs)) return false;
    return true;
  } catch (err) {
    return false;
  }
}

async function kaFire($, loop, key) {
  if (await supersededLoad($)) return;
  st.ka.timers.delete(loop);
  if (st.ka.firing.has(loop)) return;
  st.ka.firing.add(loop);
  let acted = false;
  try {
    const idle = st.ka.idles.get(loop);
    if (!idle || idle.key !== key) return;
    acted = true;
    cardUnclean(st, 'ping'); // 0.5.0 WP5 (round 4b): the ping's cost is in the figure, in no row
    const g = await bounded($, kaGate($, loop, idle, false), KA_FIRE_MS);
    if (g === TIMED_OUT) {
      noteFailure($, st, 'keepalive', { code: 'timeout' });
      kaStop(loop, idle, 'gate-timeout');
      return;
    }
    if (!g.ok) {
      if (!g.final) {
        if ((await bounded($, kaArm($, loop, 'not-due'), KA_ARM_MS)) === TIMED_OUT) kaStop(loop, idle, 'arm-timeout');
      }
      else kaStop(loop, idle, g.reason, g.facts);
      return;
    }
    await kaPing($, loop, idle, g.facts);
  } catch (err) {
    await logError($, st, 'keepalive', err);
  } finally {
    st.ka.firing.delete(loop);
    if (acted) cardUnclean(st, 'ping');
    try {
      await bounded($, lifeFlushEvents($, st), AFTER_MS);
    } catch (err) {
      // the events are written with the next flush
    }
  }
}

// A subagent's ping: a fork of it (`$.agent.spawn` with parentAgentId: its conversation, prompt, tools and model;
// it takes no turn and nothing is written to its conversation); its requests' usage is summed by turn.step and
// settled at its turn.complete; its report is consumed (agent.report).
async function kaForkAgent($, loop) {
  let r;
  // B9b review F9: the fork's SubagentStart can come before its id is known: it is told by this mark.
  const mark = { at: clock(), parent: loop };
  st.ka.spawning = mark;
  try {
    r = await bounded($, Promise.resolve().then(() => $.agent.spawn({ prompt: ka.PING_PROMPT_AGENT, subagentType: 'fork', parentAgentId: loop, description: ka.FORK_DESCRIPTION })), KA_FIRE_MS);
  } catch (err) {
    return { outcome: 'error' };
  } finally {
    if (st.ka.spawning === mark) st.ka.spawning = null;
  }
  if (r === TIMED_OUT) return { outcome: 'timeout' };
  if (!r || typeof r !== 'object' || typeof r.agentId !== 'string' || r.agentId === '') return { outcome: r && typeof r === 'object' && typeof r.deny === 'string' ? 'deny' : 'unknown' };
  const f = kaForkEntry(r.agentId, loop, $);
  const done = await bounded($, f.done, KA_PING_MS);
  if (done === TIMED_OUT) return { outcome: 'timeout', usage: f.requests ? f.usage : undefined };
  return f.requests ? { isAnswered: f.reason !== 'error', reason: f.reason === 'error' ? 'api-error' : undefined, usage: f.usage, effort: f.effort } : { outcome: 'no-request' };
}

function kaForkEntry(id, target, $) {
  let f = st.ka.forks.get(id);
  if (!f) {
    let resolve = null;
    const done = new Promise((res) => (resolve = res));
    f = { target, at: clock(), usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, requests: 0, effort: null, model: null, reason: null, done, resolve };
    st.ka.forks.set(id, f);
    if (st.ka.forks.size > 200) for (const k of [...st.ka.forks.keys()].slice(0, 50)) st.ka.forks.delete(k);
    // B9b review F10: never an agent of the ledger (a list read before this load knew the id may have added it).
    st.life.ledger.agents.delete(id);
    void kaForkIdsWrite($);
  } else if (target && !f.target) f.target = target;
  return f;
}

// B9b review F9: the ids of this plugin's agent forks, for the SubagentStop command hook (its hidden-fork count
// leaves them out whatever type the engine gives them); in the background, the last 50.
async function kaForkIdsWrite($) {
  try {
    if (!st.dataDir || typeof lastSessionId !== 'string' || lastSessionId === '') return;
    const ids = [...st.ka.forks.keys()].slice(-50);
    const w = st.ka.window && clock() < st.ka.window.until ? st.ka.window : null;
    await writeBounded($, joinPath(st.dataDir, 'state', shortId(lastSessionId), KA_FORKS_FILE), JSON.stringify(w ? { v: 1, ids, window: w } : { v: 1, ids }));
  } catch (err) {
    // the count may then include this fork (a record of the engine's own forks only)
  }
}

// Pre-release round: a ping fork is starting (`kind` 'model' for the main loop's $.model.fork, 'agent' for a
// subagent's fork): the window goes into the ids file before the fork starts, awaited (bounded); it expires after
// KA_WINDOW_MS (later writes of the file leave an expired window out).
const KA_WINDOW_MS = 30000;
async function kaForkWindow($, kind) {
  try {
    const now = clock();
    st.ka.window = { kind, from: now - 1000, until: now + KA_WINDOW_MS };
    await bounded($, kaForkIdsWrite($), LOG_MS);
  } catch (err) {
    // the mod's own SubagentStart observer still drops the fork's context
  }
}

// B9b review F10: this plugin's keep-alive forks are no agents of the ledger, its mirror or /usage-saver:agents:
// out of every $.agent.list() read (by id, or by the fork type and the plugin's own description), and out of a
// ledger restored from a mirror an earlier load wrote.
const isKaForkEntry = (a) => !!(a && typeof a === 'object' && ((typeof a.id === 'string' && st.ka && st.ka.forks.has(a.id)) || ((a.type === 'fork' || a.subagentType === 'fork') && ka.isKaDescription(a.description))));
function kaListFilter(list) {
  return Array.isArray(list) ? list.filter((a) => !isKaForkEntry(a)) : list;
}
function kaPurgeLedger() {
  try {
    for (const [id, rec] of st.life.ledger.agents) if (id !== 'main' && ((st.ka && st.ka.forks.has(id)) || (rec && rec.type === 'fork' && ka.isKaDescription(rec.description)))) st.life.ledger.agents.delete(id);
  } catch (err) {
    // the ledger as it is
  }
}

// 0.4.5 FR4 (fix round 2, N2): a ping that read (almost) nothing. One miss can be the server's: an eviction, an MCP
// reconnect that changed the prefix, and most loops are warm before a ping (97% of main end_turn requests read >= 90%),
// so warmth tells nothing. The first miss turns keep-alive off for THIS SESSION (the session breaker) and is recorded
// (compat/<v>/keepalive.miss.json, VERSION_TRIP_MS long); only a miss while ANOTHER session's miss is on file writes the
// version verdict (14 days off on this Claude Code version). When the canary gives no trip (its one verdict of this
// load already spent, say on a ping that read the cache earlier), the session breaker still trips.
async function kaMiss($, loop, idle) {
  let tripped = false;
  let scope = 'session';
  let recorded = false;
  try {
    const sid = lastSessionId || st.compat.sid || null;
    const version = st.dataDir ? await bounded($, engineVer($, st), LOG_MS) : null;
    const file = version && version !== TIMED_OUT ? compat.missPath(st.dataDir, version, 'keepalive') : null;
    const now = clock();
    if (file && sid) {
      let prev = null;
      try {
        const raw = await readOrNull($, file);
        prev = raw ? JSON.parse(raw) : null;
      } catch (err) {
        prev = null;
      }
      const other = !!prev && typeof prev === 'object' && typeof prev.session === 'string' && prev.session !== shortId(sid) && Number.isFinite(prev.atMs) && now - prev.atMs >= 0 && now - prev.atMs < compat.VERSION_TRIP_MS;
      if (other) {
        scope = 'version';
        tripped = (await canary($, st, 'keepalive', 'fail', 'ping-cache-miss', st.cfg)) === 'tripped';
      } else if (!prev || prev.session !== shortId(sid) || !(now - prev.atMs < compat.VERSION_TRIP_MS)) {
        await writeBounded($, file, JSON.stringify({ v: compat.COMPAT_SCHEMA, component: 'keepalive', session: shortId(sid), atMs: now, loop: loop === 'main' ? 'main' : 'agent' }));
        recorded = true;
      }
    }
  } catch (err) {
    // keep-alive only
  }
  try {
    if (!tripped) noteFailure($, st, 'keepalive', { code: 'ping-cache-miss' }, true);
    st.life.events.push(kaLog(loop, 'miss-session', { scope: tripped ? 'version' : 'session', otherSession: scope === 'version', warmBefore: ka.warmBefore(idle), recorded }));
  } catch (err) {
    // keep-alive only
  }
  return null;
}

// Whether an event belongs to one of this plugin's keep-alive forks (its requests, offers, report).
const isKaFork = (e) => !!(e && typeof e.agentId === 'string' && st.ka.forks.has(e.agentId));
const isKaForkSpawn = (e) => !!(e && e.fork === true && e.subagentType === 'fork' && e.prompt === ka.PING_PROMPT_AGENT && e.description === ka.FORK_DESCRIPTION);

async function kaPing($, loop, idle, facts) {
  const cls = ka.classOf(loop);
  // An idle that already saw a compaction sends nothing: checked before the day claim, so none is spent and no fork window is written.
  if (typeof idle.icSeenAt === 'number') {
    kaStop(loop, idle, 'idle-compaction');
    return;
  }
  // Project decision: the data folder's daily cap (every session and process together) is claimed
  // first; a cap reached or a count that cannot be read sends nothing.
  const day = await kaDayClaim($, ka.kaConfig(st.cfg).maxPingsPerDay);
  if (!day.ok) {
    kaStop(loop, idle, day.count === null ? 'day-count-unknown' : 'budget-day', { day: day.count });
    return;
  }
  const at = clock();
  const slot = { at, outcome: 'sent' };
  idle.pings.push(slot);
  // Counted before it is sent: a reload of the mod, or a second timer, never sends this one again.
  ka.addPing(st.ka.totals, {}, cls);
  await kaPersist($);
  // Pre-release round: the command hooks are told a ping fork is starting (its SubagentStart gets no rules text and
  // is not counted as sent; a `$.model.fork`'s SubagentStop is not counted as one of Claude Code's hidden forks).
  // Written and awaited BEFORE the fork starts (its id is not known yet); it expires by itself (the SubagentStop hook
  // of a `$.model.fork` runs in the background after the fork is done, so it is not cleared at once).
  await kaForkWindow($, loop === 'main' ? 'model' : 'agent');
  // W2 fix round F4: a compaction that landed after the gate said ok sends no ping: the slot is released (nothing was sent;
  // the day's claim stays spent).
  if (typeof idle.icSeenAt === 'number') {
    const i = idle.pings.indexOf(slot);
    if (i >= 0) idle.pings.splice(i, 1);
    for (const t of [st.ka.totals, st.ka.totals.byClass && st.ka.totals.byClass[cls]]) if (t && t.pings > 0) t.pings -= 1;
    kaStop(loop, idle, 'idle-compaction');
    await kaPersist($);
    return;
  }
  let answer;
  const deniedBefore = st.ka.forkDenied;
  if (loop === 'main') {
    // 0.5.0 WP7 W2, rule P: the model fork is counted while the ping call is in flight (released on every exit of it:
    // answer, timeout, error), and the count denies only inside its time window (a stuck count cannot deny for long).
    st.ka.modelForks += 1;
    st.ka.modelForkUntil = clock() + KA_PING_MS + KA_FORK_GRACE_MS;
    st.ka.forkLogged = false;
    try {
      // The prompt alone: the fork carries the main loop's own model, effort and thinking (hard rule).
      const r = await bounded($, Promise.resolve().then(() => $.model.fork({ prompt: ka.PING_PROMPT_MAIN })), KA_PING_MS);
      answer = r === TIMED_OUT ? { outcome: 'timeout' } : r;
    } catch (err) {
      answer = { outcome: 'error' };
    } finally {
      st.ka.modelForks = Math.max(0, st.ka.modelForks - 1);
    }
  } else answer = await kaForkAgent($, loop);
  const p = ka.pingOutcome({ answer, ctx: idle.ctx, ttl: idle.ttl, model: idle.model, prices: kaPrices(), at, ms: clock() - at });
  Object.assign(slot, p);
  ka.addPing(st.ka.totals, { usd: p.usd, costOnly: true }, cls);
  if (p.usage) kaResponded();
  if (p.usage) {
    const outs = loop === 'main' ? st.ka.outs : st.ka.outsAgent;
    outs.push(p.out);
    if (outs.length > 20) outs.shift();
  }
  // Hard rule, checked: the ping ran at the loop's own effort (the engine reports the level it sent).
  const sameEffort = p.effort === null || typeof idle.effort !== 'string' ? null : p.effort === idle.effort;
  if (sameEffort === false) {
    noteFailure($, st, 'keepalive', { code: 'effort-mismatch' }, true);
    st.life.events.push(event(lastSessionId, loop === 'main' ? null : loop, null, 'error', 'keepalive-effort', { loopEffort: idle.effort, sentEffort: p.effort, fix: 'keep-alive is off for this session; nothing of the loop changed' }));
  }
  const verdict = ka.pingVerdict(p);
  if (verdict === 'pass') void canary($, st, 'keepalive', 'pass', 'ping-cache-read', st.cfg);
  // 0.5.0 WP7 W2: a ping that read a conversation Claude Code compacted meanwhile read the new, smaller one: no miss.
  else if (verdict === 'fail' && typeof idle.icSeenAt !== 'number') void kaMiss($, loop, idle);
  if (['api-error', 'timeout', 'error', 'deny', 'unknown', 'no-request'].includes(p.outcome)) noteFailure($, st, 'keepalive', { code: `ping-${p.outcome}` });
  try {
    if (st.cfg && telemetryWanted(st.cfg)) void telEmit($, st, ka.pingRecord({ ts: at, session: lastSessionId, load: st.loadId, loop, kind: idle.kind, idle, p, facts }));
  } catch (err) {
    // telemetry never fails anything
  }
  st.life.events.push(kaLog(loop, 'ping', { n: idle.pings.length, outcome: p.outcome, status: p.status, ms: p.ms, ctx: idle.ctx, ttl: idle.ttl, cr: p.cr, cw: p.cw, in: p.in, out: p.out, usd: p.usd, share: p.share, renewed: p.renewed, sameEffort, estShare: facts ? facts.share : null, priceSource: facts && typeof facts.priceSource === 'string' ? facts.priceSource : null, peak: facts ? facts.peak : null, usageAgeMs: facts ? facts.usageAgeMs : null, day: day.count, deniedCalls: loop === 'main' && st.ka.forkDenied > deniedBefore ? st.ka.forkDenied - deniedBefore : undefined }));
  // B9b review F3: the summary too (this ping's cost counts for the net guard even if the session is killed).
  await kaPersist($, true);
  // Pre-release round: the ledger learns the renewal (its cache state runs from it: no stale-wake line, no refuse-once
  // for a loop this plugin kept warm; /usage-saver:agents shows it warm).
  if (p.renewed && typeof at === 'number') {
    const rec = st.life.ledger.agents.get(loop);
    if (rec && !(typeof rec.renewedAt === 'number' && rec.renewedAt >= at)) {
      rec.renewedAt = at;
      lifeMirror($, st, true);
    }
  }
  if (p.renewed && st.ka.idles.get(loop) === idle) {
    if ((await bounded($, kaArm($, loop, 'after-ping'), KA_ARM_MS)) === TIMED_OUT) kaStop(loop, idle, 'arm-timeout');
  }
  else kaStop(loop, idle, p.usage ? 'partial-hit' : `ping-${p.outcome}`);
}

// An idle period with pings ended: its outcome, records, totals, the summary file for the net guard.
function kaSettle($, loop, idle, returnAt, cr, why) {
  const s = ka.settleIdle({ idle, returnAt, cr, prices: kaPrices() });
  if (!s) return null;
  ka.addSettle(st.ka.totals, s, ka.classOf(loop));
  try {
    if (st.cfg && telemetryWanted(st.cfg)) void telEmit($, st, ka.settleRecord({ ts: clock(), session: lastSessionId, load: st.loadId, loop, kind: idle.kind, s }));
  } catch (err) {
    // telemetry never fails anything
  }
  st.life.events.push(kaLog(loop, 'settled', { outcome: s.outcome, why: why || null, pings: s.pings, answered: s.answered, pingUsd: s.pingUsd, avoidUsd: s.avoidUsd, netUsd: s.netUsd, idleMs: s.idleMs, ctx: s.ctx, ttl: s.ttl }));
  void kaPersist($, true);
  return s;
}

// After each request of a loop (turn.step, after `next`): a request after the idle period settles it.
function kaAfterRequest($, e, result, startMs) {
  const loop = loopId(e);
  if (loop === 'main') {
    kaCancel('main');
    coldLineCancel(); // 0.5.0 WP7 W7: a request of the main loop: the cache is in use
  }
  const idle = st.ka.idles.get(loop);
  if (!idle) return null;
  const rec = st.life.ledger.agents.get(loop);
  if (!rec || rec.lastAt === idle.key) return null;
  kaCancel(loop);
  st.ka.idles.delete(loop);
  if (!idle.pings.length) return null;
  const u = result && typeof result === 'object' ? usageOf(result.usage) : null;
  return kaSettle($, loop, idle, typeof startMs === 'number' ? startMs : clock(), u ? u.cr : 0, 'returned');
}

// The person is back (typing, a recalled entry, a prompt): the main loop's idle period gets no more pings.
function kaPersonBack(why) {
  st.ka.personAt = clock();
  coldLineCancel(); // 0.5.0 WP7 W7: the person is back: no `cold-return` line for this idle period
  const idle = st.ka.idles.get('main');
  const had = kaCancel('main');
  if (idle && (had || idle.pings.length) && !idle.stopped) kaStop('main', idle, `person-${why}`);
}

// The session ended (exit, /clear, a resume, logout): every open idle period with pings is settled `ended`.
function kaEnd($, e) {
  for (const loop of [...st.ka.timers.keys()]) kaCancel(loop);
  for (const [loop, idle] of st.ka.idles) if (idle.pings.length) kaSettle($, loop, idle, null, null, `session-${e && typeof e.reason === 'string' ? clip(e.reason, 20) : 'end'}`);
  st.ka.idles.clear();
  // B9b review F3: the session's summary with everything settled (the caller awaits it within a short bound).
  const written = st.ka.totals.pings > 0 ? kaPersist($, true) : null;
  const sameProcess = !!(e && (e.reason === 'clear' || e.reason === 'resume'));
  if (!sameProcess) st.ka.ended = true;
  else {
    const keep = { rate: st.ka.rate, respAt: st.ka.respAt, outs: st.ka.outs, outsAgent: st.ka.outsAgent, net: st.ka.net, netAt: st.ka.netAt, forks: st.ka.forks, daySeq: st.ka.daySeq };
    st.ka = { ...createKaState(), ...keep };
  }
  return written;
}

// ---- cold-time cut

// The window this plugin set for the session is the one in force (never a user value, no percent override, auto
// compaction not switched off): the only case the plugin lowers it for a moment and puts it back.
// `read` (optional): the switch and related environment a caller already read ({ env, related }, and the plugin's own
// value `own` of its state): one compaction check reads them once and passes them down.
// `lowered` (optional, a string): the plugin's own temporary lower value, which counts as its own window too.
async function windowIsOwn($, read = null, lowered = null) {
  const env = read ? read.env : await readSwitchEnv($);
  const raw = env[WINDOW_SWITCH];
  const own = read && 'own' in read ? read.own : st.sessionPlan ? switchesInForce(st.sessionPlan.decisions)[WINDOW_SWITCH] : undefined;
  const related = read ? read.related : await readRelatedEnv($);
  const off = ['DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT', 'CLAUDE_CODE_DISABLE_1M_CONTEXT'].some((n) => related[n] === UNKNOWN || relatedIsChoice(n, related[n])); // (a variable that cannot be read counts as set: the cut stays off)
  const pct = typeof related.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE === 'string';
  return { own: typeof raw === 'string' && /^\d{6,7}$/.test(raw) && own !== undefined && (String(own) === raw || (lowered !== null && raw === lowered)) && !pct && !off, raw };
}

// Arms a cut for `loop` when its cache is cold (main: at prompt.submit; a resumed subagent: at its agent.spawn).
// The cheap test first (memory only): a warm loop costs no `$` call.
async function coldArm($, loop, x, guard) {
  const now = clock();
  const rec = st.life.ledger.agents.get(loop) || null;
  const touch = kaLastTouch(loop);
  const cs = cold.coldState(rec, now, touch);
  if (!cs.cold) return null;
  const cfg = await getConfig($, st, now);
  const on = !!(cfg && leversOn(cfg) && st.dataDir && st.defaults);
  if (on) await loadCompat($, st, now);
  const kind = loop === 'main' ? st.mainKind : 'subagent-resumed';
  const knobs = on && rec ? await lifeKnobs($, st, rec, kind, now) : null;
  if (!knobs || !cold.CUT_VALUES.includes(knobs.onCold)) return { arm: false, reason: 'knob-off', quiet: true };
  const w = await windowIsOwn($);
  // Fix round 5: the gate first, so a cut refused by a FAILED card verdict says why (`model-failed-here`).
  const gate = rec && rec.model ? await stubGateOf($, st, rec.model, cfg) : { ok: false, reason: 'model-not-probed' };
  const d = cold.coldDecision({ on, onCold: knobs.onCold, componentOn: compOn(st, 'cold-cut', cfg), loop, kind, interactive: st.mainKind === 'main-interactive', rec, now, touch, midTurn: !!x.midTurn, command: !!x.command, floorIsOwn: w.own, modelOk: gate.ok, pending: !!st.cold.pending });
  if (!d.arm && d.reason === 'model-not-probed' && gate.reason === 'model-failed-here') return { ...d, reason: gate.reason, rule: knobs.rules.cold };
  if (!d.arm) return { ...d, rule: knobs.rules.cold };
  if (guard && guard.expired) return { arm: false, reason: 'deadline' };
  // B9b review F7: the marker first (a reload of the mod while the window is low puts the plugin's window back);
  // no marker, no cut.
  const pid = st.sessionPlan && st.sessionPlan.pid ? st.sessionPlan.pid : null;
  if (!pid) return { arm: false, reason: 'no-pid' };
  const mw = await writeBounded($, coldMarkerPath(st.dataDir, pid), JSON.stringify({ v: 1, pid, armed: true, window: String(cold.COLD_WINDOW), prev: w.raw, at: clock(), loop: loop === 'main' ? 'main' : 'agent' }));
  if (mw === TIMED_OUT) return { arm: false, reason: 'marker-not-written' };
  if (guard && guard.expired) return { arm: false, reason: 'deadline' };
  const r = await setSwitch($, WINDOW_SWITCH, String(cold.COLD_WINDOW));
  if (!r || typeof r !== 'object' || typeof r.deny === 'string' || typeof r.refused === 'string') {
    noteFailure($, st, 'cold-cut', { code: 'window-set' });
    void coldMarkerDone($, pid, 'not-set');
    return { arm: false, reason: 'window-not-set' };
  }
  const pending = { loop, at: clock(), prev: w.raw, via: x.via, onCold: knobs.onCold, ctx: d.facts.ctx, idleMs: d.facts.idleMs, ttl: d.facts.ttl, timer: null };
  st.cold.pending = pending;
  try {
    pending.timer = $.clock.after(cold.RESTORE_MS, () => coldRestore($, 'timer'));
  } catch (err) {
    pending.timer = null;
  }
  return { ...d, rule: knobs.rules.cold };
}

// 0.4.0 item 5 (review R-F1): a re-stub armed for a loop (a headless resume's main loop, a subagent resumed by
// SendMessage) is answered at that loop's next automatic check, and that check must come: under the plugin's own
// window (433k / 333k) a resumed loop below it would carry the originals in every request. The window is lowered for
// a moment by the cold cut's route (the marker first, COLD_WINDOW, put back when the loop's check is answered, at
// its next request, or by the timer); the check fires when the loop's size is above COLD_FIRING. Only with the
// plugin's own window in force and no other cut pending. { arm } or { arm: false, reason }.
async function restubLowerWindow($, loop, rr, via, guard) {
  if (st.cold.pending) return { arm: false, reason: 'pending' };
  const w = await windowIsOwn($);
  if (!w.own) return { arm: false, reason: 'floor-not-own' };
  if (guard && guard.expired) return { arm: false, reason: 'deadline' };
  const pid = st.sessionPlan && st.sessionPlan.pid ? st.sessionPlan.pid : null;
  if (!pid) return { arm: false, reason: 'no-pid' };
  const mw = await writeBounded($, coldMarkerPath(st.dataDir, pid), JSON.stringify({ v: 1, pid, armed: true, window: String(cold.COLD_WINDOW), prev: w.raw, at: clock(), loop: loop === 'main' ? 'main' : 'agent' }));
  if (mw === TIMED_OUT) return { arm: false, reason: 'marker-not-written' };
  if (guard && guard.expired) return { arm: false, reason: 'deadline' };
  // (another cut armed while the marker was written: that one holds the window)
  if (st.cold.pending) return { arm: false, reason: 'pending' };
  const r = await setSwitch($, WINDOW_SWITCH, String(cold.COLD_WINDOW));
  if (!r || typeof r !== 'object' || typeof r.deny === 'string' || typeof r.refused === 'string') {
    noteFailure($, st, 'compaction-stub', { code: 'window-set' });
    void coldMarkerDone($, pid, 'not-set');
    return { arm: false, reason: 'window-not-set' };
  }
  const rec = loop === 'main' ? null : st.life.ledger.agents.get(loop) || null;
  // (final fix 1: the lowering counts toward RESTUB_LOWER_MAX when it is put back at the loop's check or request,
  // never when the timer put it back first: coldRestore)
  const pending = { loop, at: clock(), prev: w.raw, via, onCold: 'results', ctx: rec && rec.ctx ? rec.ctx : null, idleMs: null, ttl: rec && rec.ttl ? rec.ttl : null, timer: null, restub: { ids: rr.ids, dir: rr.dir, sid: rr.sid, legacy: !!rr.legacy }, rr };
  st.cold.pending = pending;
  try {
    pending.timer = $.clock.after(cold.RESTORE_MS, () => coldRestore($, 'timer'));
  } catch (err) {
    pending.timer = null;
  }
  return { arm: true };
}
// The re-stub of a loop, armed for its next automatic check (one answer). The window is lowered for it at the arming
// and at the end of up to RESTUB_ROUNDS_MAX tool rounds; at most RESTUB_LOWER_MAX lowerings count (those put back at the
// loop's check or next request; one the 30 s timer put back first does not).
const RESTUB_LOWER_MAX = 3;
const RESTUB_ROUNDS_MAX = 3;
function restubArm(loop, ids, dir, sid, legacy = false) {
  if (st.compact.restubAuto.size > 200) st.compact.restubAuto.clear();
  const rr = { ids: new Set(ids), dir, sid, loop, legacy: !!legacy, at: clock(), lowered: 0, rounds: 0, awaitRound: false, roundLogged: false };
  st.compact.restubAuto.set(loop, rr);
  return rr;
}
// Final fix 2: no window of the plugin's own to lower (a user window, the percent override, auto compaction off) or no
// process id for the marker: the re-stub waits for the check at the window in force; no further lowering is tried.
function restubLowerDone(rr, lw) {
  if (lw && !lw.arm && (lw.reason === 'floor-not-own' || lw.reason === 'no-pid')) rr.lowered = RESTUB_LOWER_MAX;
}
// After a response of a loop whose re-stub is still armed, that ends in a tool call: the check before the loop's next
// request is the one to answer (the resumed loop's first request went out whole: the engine's check before it
// counted the stubbed size the transcript recorded; a build probe: the whole record after a stubbed one).
// Final fix 1 (delta reviews): the window is lowered when the round's tool calls return (restubAfterToolResult), not
// here: a round may run past the 30 s restore timer (a build, tests, a foreground fan-out).
// 0.4.5 FR3: with streaming tool execution a call of the round may return while the response still streams, before
// this runs: no later result would lower the window, and the round's next request went out whole. When a call of this
// loop returned since this request started and none is open now, the window is lowered here at once (a call the
// engine starts after the response finds it low; one the 30 s timer outlived lowers it again).
async function restubAfterResponse($, e, result, startMs = null) {
  const loop = loopId(e);
  const rr = st.compact.restubAuto.get(loop);
  if (!rr || !result || result.stopReason !== 'tool_use' || (rr.lowered || 0) >= RESTUB_LOWER_MAX || (rr.rounds || 0) >= RESTUB_ROUNDS_MAX) return;
  const lr = st.compact.loops.get(loop);
  if (!lr || !Number.isFinite(lr.ctx) || lr.ctx < cold.COLD_MIN_CTX) return;
  rr.awaitRound = true;
  rr.roundLogged = false;
  rr.rounds = (rr.rounds || 0) + 1;
  rr.roundCtx = lr.ctx;
  const fl = st.compact.flight instanceof Map ? st.compact.flight.get(loop) : null;
  if (fl && fl.open === 0 && Number.isFinite(startMs) && Number.isFinite(fl.returnedAt) && fl.returnedAt >= startMs) await bounded($, restubAfterToolResult($, e, 'response-end'), LOG_MS);
}
function flightOpen(loop) {
  if (!(st.compact.flight instanceof Map)) st.compact.flight = new Map();
  if (st.compact.flight.size > 200 && !st.compact.flight.has(loop)) st.compact.flight.clear();
  const f = st.compact.flight.get(loop) || { open: 0, returnedAt: null };
  f.open++;
  st.compact.flight.set(loop, f);
}
function flightClose(loop) {
  const f = st.compact.flight instanceof Map ? st.compact.flight.get(loop) : null;
  if (!f) return;
  f.open = Math.max(0, f.open - 1);
  f.returnedAt = clock();
}
// A tool call of that round returned: the window is lowered now (again, when the timer put it back while another call
// of the round ran), so it is low at the check that follows the round.
async function restubAfterToolResult($, e, via = 'tool-result') {
  const loop = loopId(e);
  const rr = st.compact.restubAuto.get(loop);
  if (!rr || !rr.awaitRound || st.cold.pending || (rr.lowered || 0) >= RESTUB_LOWER_MAX) return;
  const lw = await restubLowerWindow($, loop, rr, via, null);
  restubLowerDone(rr, lw);
  if (rr.lowered >= RESTUB_LOWER_MAX) rr.awaitRound = false;
  if (rr.roundLogged) return;
  rr.roundLogged = true;
  st.life.events.push(coldLog(loop, lw.arm ? 'restub-window' : 'restub-window-not-set', { via, ctx: rr.roundCtx ?? null, ids: rr.ids.size, round: rr.rounds, window: lw.arm ? cold.COLD_WINDOW : null, reason: lw.arm ? null : lw.reason }));
}
// tool.call: every call as onToolCall answers it (its `next` untouched: fromModel reads next.origin); after it
// returns, a model call of a loop whose re-stub waits for its round's end lowers the window (final fix 1).
async function onToolCallRound($, e, next) {
  let track = null;
  try {
    track = st.compact.restubAuto.size && fromModel(next) && !isKaFork(e) ? loopId(e) : null;
    if (track) flightOpen(track);
  } catch (err) {
    track = null;
  }
  let r;
  try {
    r = await onToolCall($, e, next);
  } finally {
    if (track) flightClose(track);
  }
  try {
    if (st.compact.restubAuto.size && fromModel(next) && !isKaFork(e)) {
      await bounded($, restubAfterToolResult($, e), LOG_MS);
      if (st.life.events.length) void bounded($, lifeFlushEvents($, st), LOG_MS);
    }
  } catch (err) {
    // the result stands; the timer or the next request puts a lowered window back
  }
  return r;
}

// 0.4.0 item 5: a resumed subagent whose record says the plugin stubbed it. Only where the stub answer is on for the
// agent's one-shot cell (a later opt-out holds), on a probed model. The re-stub is armed for the agent's next
// automatic check, which answers with exactly the recorded results stubbed again (planCompaction); the window is
// lowered for its first check (restubLowerWindow) when its recorded size reaches the lowered window (the engine's
// check before the first request counts the size the transcript recorded: below the reach it would not fire, and
// the window is lowered after its first response instead). Null: nothing recorded.
async function restubArmAgent($, loop, guard) {
  if (!st.dataDir) return null;
  const now = clock();
  const sid = lastSessionId || (await sessionId($));
  if (typeof sid !== 'string' || sid === '') return null;
  const recFile = (await readStubRecord($, st, sid, loop)).text;
  const sr = compact.parseStubRecord(recFile);
  if (!sr || sr.ids.length === 0) return null;
  const cfg = await getConfig($, st, now);
  if (!cfg || !leversOn(cfg) || !st.defaults) return { arm: false, reason: 'plugin-off' };
  await loadCompat($, st, now);
  if (!compOn(st, 'compaction-stub', cfg)) return { arm: false, reason: `component-${compState(st, 'compaction-stub', cfg).status}` };
  const rec = st.life.ledger.agents.get(loop) || null;
  const gate = rec && rec.model ? await stubGateOf($, st, rec.model, cfg) : { ok: false, reason: 'model-not-probed' };
  if (!gate.ok) return { arm: false, reason: gate.reason };
  const knobs = await lifeKnobs($, st, rec, 'subagent-oneshot', now);
  if (!knobs || knobs.onAuto !== 'stub') return { arm: false, reason: 'opted-out' };
  const rr = restubArm(loop, sr.ids, sr.dir, sid, sr.legacy);
  if (!(Number.isFinite(rec.ctx) && rec.ctx >= cold.COLD_MIN_CTX)) return { arm: false, reason: 'below-reach', firstCheck: true, ids: sr.ids.length };
  const lw = await restubLowerWindow($, loop, rr, 'agent.spawn', guard);
  restubLowerDone(rr, lw);
  if (!lw.arm) return { arm: false, reason: lw.reason, firstCheck: true, ids: sr.ids.length };
  return { arm: true, ids: sr.ids.length };
}

// Puts the plugin's window back (once); a failure is kept and retried at the next request of any loop.
async function coldRestore($, why) {
  if (why === 'timer' && (await supersededLoad($))) return null;
  const p = st.cold.pending;
  const prev = p ? p.prev : st.cold.unrestored;
  if (prev === null || prev === undefined) return null;
  st.cold.pending = null;
  try {
    if (p && p.timer && typeof p.timer.cancel === 'function') p.timer.cancel();
  } catch (err) {
    // the timer then finds nothing to restore
  }
  let ok = false;
  try {
    const r = await bounded($, Promise.resolve().then(() => setSwitch($, WINDOW_SWITCH, prev)), LOG_MS);
    ok = r !== TIMED_OUT && !!r && typeof r === 'object' && typeof r.deny !== 'string' && typeof r.refused !== 'string';
  } catch (err) {
    ok = false;
  }
  st.cold.unrestored = ok ? null : prev;
  // Final fix 1: a re-stub's lowering counts once it was put back at the loop's check or request (not by the timer
  // or as stale); the loop's round is over either way.
  if (p && p.rr) {
    if (why !== 'timer' && why !== 'stale') p.rr.lowered = (p.rr.lowered || 0) + 1;
    if (why !== 'timer') p.rr.awaitRound = false;
  }
  if (!ok) noteFailure($, st, 'cold-cut', { code: 'window-restore' });
  else void coldMarkerDone($, st.sessionPlan && st.sessionPlan.pid ? st.sessionPlan.pid : null, why);
  st.life.events.push(coldLog(p ? p.loop : 'main', 'cold-restored', { why, ok, window: Number(prev), ms: p ? clock() - p.at : null }));
  return ok;
}

// turn.step (before `next`): the cut's loop has passed its check; any loop retries a failed restore; a pending cut
// older than PENDING_MS is restored at any loop's request.
async function coldStepStart($, e) {
  const p = st.cold.pending;
  const stale = !!(p && clock() - p.at >= cold.PENDING_MS);
  if ((p && (p.loop === loopId(e) || stale)) || (!p && st.cold.unrestored)) await coldRestore($, p ? (stale && p.loop !== loopId(e) ? 'stale' : 'request') : 'retry');
}

// The cold marker says the window is back (or was never lowered).
async function coldMarkerDone($, pid, why) {
  try {
    if (!pid || !st.dataDir) return;
    await writeBounded($, coldMarkerPath(st.dataDir, pid), JSON.stringify({ v: 1, pid, armed: false, window: String(cold.COLD_WINDOW), prev: null, at: clock(), why: clip(String(why || ''), 20) }));
  } catch (err) {
    // a reload then re-sets the plugin's own window (the same value)
  }
}

// B9b review F6: the latest time a loop's cache was touched since its last request: a keep-alive ping that got an
// answer (renewed or partly read), or a request of this plugin's fork of it.
function kaLastTouch(loop) {
  let t = null;
  const idle = st.ka.idles.get(loop);
  if (idle) {
    const r = ka.touchAt(idle);
    if (typeof r === 'number') t = r;
    for (const p of idle.pings) if (p && p.usage && typeof p.at === 'number' && (t === null || p.at > t)) t = p.at;
  }
  for (const f of st.ka.forks.values()) if (f && f.target === loop && f.requests > 0 && typeof f.at === 'number' && (t === null || f.at > t)) t = f.at;
  return t;
}

async function onTurnStart($, e, next) {
  const agent = e && typeof e.agentId === 'string' && e.agentId !== '' ? e.agentId : null;
  try {
    if (e && !agent) {
      st.ka.turnOpen = true;
      kaCancel('main');
    }
  } catch (err) {
    // observe only
  }
  if (!agent || st.ka.forks.has(agent)) return next(e);
  const r = await next(e);
  // Pre-release M1: the resumed subagent's add-on rides this run's first request (awaited; the engine waits 3 s
  // at most for these hooks).
  try {
    await bounded($, addOnTurnStart($, st, agent), ADDON_MS + LOG_MS);
  } catch (err) {
    // the turn goes on
  }
  return r;
}

async function onTurnComplete($, e, next) {
  const r = await next(e);
  try {
    const loop = loopId(e);
    if (loop === 'main') st.ka.turnOpen = false;
    const f = loop !== 'main' ? st.ka.forks.get(loop) : null;
    if (f) {
      if (e && e.reason === 'error') f.reason = 'error';
      f.resolve(true);
    } else if (loop === 'main' ? st.mainKind === 'main-interactive' : st.mainKind === 'main-interactive' && st.life.ledger.agents.has(loop)) {
      void bounded($, kaBeginIdle($, loop), KA_ARM_MS).then(
        async (x) => {
          if (loop === 'main') coldLineArm($); // 0.5.0 WP7 W7: the line's own timer, beside the keep-alive's
          if (x === TIMED_OUT) await logError($, st, 'keepalive', timedOut(KA_ARM_MS, 'no keep-alive for this idle period'));
          await bounded($, lifeFlushEvents($, st), AFTER_MS);
        },
        (err) => logError($, st, 'keepalive', err),
      );
    }
  } catch (err) {
    // the answer stands whatever happens here
  }
  return r;
}

async function onPromptSubmit($, e, next) {
  try {
    kaPersonBack('prompt');
  } catch (err) {
    // keep-alive only
  }
  try {
    // 0.5.0 WP7 W5: the person typed: a hint line on the status line goes (in the background, bounded on its own: it never
    // holds the prompt; nothing when none is shown). A hint still waiting for its outcome now counts as seen by the person:
    // only the requests after this prompt can be ignores (review F1).
    for (const p of st.hints.pending.values()) p.prompted = true;
    if (st.hints.statusId) void hintClear($);
  } catch (err) {
    // the hint only
  }
  const guard = { expired: false };
  let d = null;
  let failed = null;
  try {
    const midTurn = !!(e && typeof e.turnId === 'string' && e.turnId !== '') || st.ka.turnOpen;
    d = await bounded($, coldArm($, 'main', { via: 'prompt.submit', midTurn, command: !!(e && e.command) || (e && typeof e.text === 'string' && /^\s*\//.test(e.text)) }, guard), COLD_ARM_MS);
    if (d === TIMED_OUT) {
      guard.expired = true;
      d = null;
      failed = timedOut(COLD_ARM_MS, 'prompt submitted with the window as it was');
    }
  } catch (err) {
    failed = err;
  }
  try {
    if (failed) {
      noteFailure($, st, 'cold-cut', failed);
      void logError($, st, 'cold-cut', failed);
    }
    if (d && d.arm) st.life.events.push(coldLog('main', 'cold-armed', { via: 'prompt.submit', ctx: d.facts.ctx, idleMs: d.facts.idleMs, ttl: d.facts.ttl, window: cold.COLD_WINDOW, rule: d.rule || null }));
    else if (d && !d.quiet) st.life.events.push(coldLog('main', 'cold-not-armed', { reason: d.reason, rule: d.rule || null }));
    if (st.life.events.length) void bounded($, lifeFlushEvents($, st), AFTER_MS);
  } catch (err) {
    // the prompt goes on as typed
  }
  return next(e);
}

function onPromptEdit($, e, next) {
  try {
    kaPersonBack('typing');
  } catch (err) {
    // keep-alive only
  }
  return next(e);
}

function onPromptChange($, e, next) {
  try {
    if (e && e.origin && e.origin.kind !== 'plugin') kaPersonBack('typing');
  } catch (err) {
    // keep-alive only
  }
  return next(e);
}

// The report of one of this plugin's keep-alive forks is consumed (the parent gets no notice); every other
// report passes by identity.
async function onAgentReport($, e, next) {
  if (isKaFork(e)) {
    try {
      st.ka.forks.get(e.agentId).resolve(true);
    } catch (err) {
      // its turn.complete settles it too
    }
    return { consumed: 'usage-saver keep-alive ping' };
  }
  return next(e);
}

// A keep-alive fork's request: by identity; its usage summed for its ping record, its `req` record kept.
async function* kaForkStep($, e, next) {
  const startMs = clock();
  // 0.5.0 WP5 (round 4b): the fork's cost is in the figure but is no row: the interval it lands in is unclean.
  cardUnclean(st, 'ping');
  // a request in flight for the learner too: a close between its start and its end holds its cost
  const counted = cardStepStart(st);
  let result;
  try {
    result = yield* next(e);
  } finally {
    cardStepEnd(st, counted, true);
    cardUnclean(st, 'ping');
  }
  try {
    const f = st.ka.forks.get(e.agentId);
    const u = result && result.usage && typeof result.usage === 'object' ? result.usage : null;
    if (u) kaResponded();
    if (f) {
      f.requests++;
      if (typeof e.effort === 'string') f.effort = e.effort;
      if (typeof e.model === 'string') f.model = e.model;
      if (u) for (const k of Object.keys(f.usage)) f.usage[k] += typeof u[k] === 'number' && Number.isFinite(u[k]) && u[k] >= 0 ? u[k] : 0;
    }
    telemetryStep($, st, e, result, startMs, clock(), e && e.effort);
  } catch (err) {
    // the request is back as it was
  }
  return result;
}

// 0.5.0 WP7 W2: a main-loop compaction by Claude Code itself (auto or precompute) while the main loop is idle is its idle
// compaction (or an auto one): the cache the armed pings would renew is the old conversation's. The idle's pings end:
// the timer is cancelled, the idle is stopped `idle-compaction` (a re-arm finds the gate saying so) and settles
// `compacted`, never a cache miss. Nothing of the compaction itself is changed.
function kaIdleCompaction(e) {
  try {
    if (!e || e.agentId || (e.trigger !== 'auto' && e.trigger !== 'precompute') || st.ka.turnOpen) return null;
    // A precompute installs nothing (the conversation and its cache stay as they were): it ends the pings only where idle
    // compaction may act (W2 fix round F1); with the setting off the pings go out as before.
    if (e.trigger === 'precompute' && !(st.ic && st.ic.known !== 'off')) return null;
    const idle = st.ka.idles.get('main');
    // An idle that already saw a compaction is marked once: a later skipped one cannot undo the first.
    if (!idle || typeof idle.icSeenAt === 'number') return null;
    const at = clock();
    idle.icSeenAt = at;
    // The stop this idle had before (null when none): a skipped compaction gives it back (kaIdleCompactionSkipped).
    idle.icPrev = idle.stopped || null;
    kaCancel('main');
    coldLineCancel(); // 0.5.0 WP7 W7: the cache is the summary's: no `cold-return` line
    kaStop('main', idle, 'idle-compaction');
    st.life.events.push(kaLog('main', 'ic-seen', { ctx: idle.ctx, idleMs: at - idle.endAt, trigger: e.trigger }));
    return idle;
  } catch (err) {
    return null; // the compaction goes on as it was
  }
}

// The record of idle compactions seen: `<data>/keepalive/ic-<engine version>.json` = { v: 1, fired, lastAt } (a count and a time,
// nothing else; the doctor reads it). One read-merge-write per compaction seen, in the background, every step bounded; any failure
// leaves the record as it was and decides nothing (the keep-alive does not read it).
async function icRecord($) {
  try {
    if (!st.dataDir) return;
    const version = await bounded($, engineVer($, st), LOG_MS);
    if (typeof version !== 'string' || !/^[0-9A-Za-z._+-]{1,70}$/.test(version)) return;
    const file = joinPath(st.dataDir, 'keepalive', `ic-${version}.json`);
    let fired = 0;
    try {
      const j = JSON.parse(await bounded($, readOrNull($, file), LOG_MS));
      if (j && j.v === 1 && Number.isInteger(j.fired) && j.fired >= 0 && j.fired < 1e9) fired = j.fired;
    } catch (err) {
      // no record yet, or a damaged one: counting starts again
    }
    await writeBounded($, file, JSON.stringify({ v: 1, fired: fired + 1, lastAt: clock() }));
  } catch (err) {
    // the record only
  }
}

// F3: the plugin's own compaction handler answered with a skip: nothing was compacted, so the idle this event marked is
// unmarked and its pings are armed again (the gate asks again at the due time).
async function kaIdleCompactionSkipped($, idle) {
  try {
    if (st.ka.idles.get('main') !== idle || st.ka.turnOpen || typeof idle.icSeenAt !== 'number') return;
    const prev = idle.icPrev || null;
    delete idle.icSeenAt;
    delete idle.icPrev;
    idle.stopped = prev;
    st.ka.stopped.delete(`main|${idle.key}|idle-compaction`);
    // An idle stopped for another reason before the compaction stays stopped for it: the gate may not work that reason out again.
    if (prev) return;
    if ((await bounded($, kaArm($, 'main', 'compaction-skipped'), KA_ARM_MS)) === TIMED_OUT) kaStop('main', idle, 'arm-timeout');
  } catch (err) {
    // the idle stays ended: fewer pings, never more
  }
}

// session.compact: the summary request's cost is in the figure and in no row (any trigger), before and after `next`.
async function onCompactionCards($, e, next) {
  try {
    // 0.5.0 WP7 W5: a compaction the person asked for follows a shown price-step hint (the outcome is saved in the background).
    if (e && e.trigger === 'manual' && !e.agentId && st.hints.pending.size) void hintFollowed($);
  } catch (err) {
    // the hint only
  }
  const marked = kaIdleCompaction(e);
  // 0.5.0 WP7 W7: a compaction of the main loop (any trigger) ends the line's idle period: the cache will be the summary's
  const mainCompaction = !(e && e.agentId);
  const coldIdle = mainCompaction ? st.ka.idles.get('main') : null;
  if (mainCompaction) {
    coldLineCancel();
    st.coldLine.compacting += 1;
    // a precompute installs nothing (the cache stays the old conversation's); every other trigger is taken to compact until the
    // plugin's own answer says it did not
    if (coldIdle && e && e.trigger !== 'precompute') st.coldLine.compactedKey = coldIdle.key;
  }
  cardUnclean(st, 'compaction');
  const counted = cardStepStart(st); // in flight for the learner too
  try {
    const result = await onCompaction($, e, next);
    const skipped = !!(result && typeof result === 'object' && typeof result.skip === 'string');
    if (marked && skipped) await kaIdleCompactionSkipped($, marked);
    // the doctor's record of idle compactions seen on this Claude Code version (background, fails open): only a compaction
    // the plugin's own handler let through counts
    if (marked && !skipped) void icRecord($);
    // 0.5.0 WP7 W7 fix round: a precompute, or a compaction the plugin answered with a skip, left the cache as it was: the line is armed
    // again where the person has not come back since the idle began (a manual compaction is the person's own act: no line)
    if (coldIdle && (skipped || (e && e.trigger === 'precompute'))) {
      if (skipped && st.coldLine.compactedKey === coldIdle.key) st.coldLine.compactedKey = null;
      // a precompute is armed again only where idle compaction cannot act (the condition kaIdleCompaction uses): where it may, its
      // compaction can still come after the line, and the line would have said the whole context is written again
      const icMayAct = !!(st.ic && st.ic.known !== 'off');
      if (e && e.trigger !== 'manual' && !(e.trigger === 'precompute' && icMayAct) && !st.ka.turnOpen && st.ka.idles.get('main') === coldIdle && st.ka.personAt < coldIdle.endAt) coldLineArm($);
    }
    return result;
  } finally {
    if (mainCompaction) st.coldLine.compacting = Math.max(0, st.coldLine.compacting - 1);
    cardStepEnd(st, counted, true);
    cardUnclean(st, 'compaction');
  }
}

// ---------------------------------------------------------------- hints (0.5.0 WP7 W5)
// A hint is one text on the status line (`$.ui.status`), never a message to a model: no `additionalContext`, no tool-result
// context, no `systemMessage`, no prompt, no request, no token. Shown at most once per session, only in an interactive session
// whose profile is not `safe` or `off`, and only when the figure of the hint is at least the budget (lib/hints.mjs). `price-step`:
// the first main request above the model's price step starts a figure (what the requests above the step cost over the price
// below it, from this session's own usage and the effective price table: the learned card first, the seed second); when it
// reaches the budget the line goes up. Its outcome: `followed` (a compaction the person asked for before the third main request
// after the line) or `ignored` (the third main request goes out above the step); a prompt clears the line. The state file
// <data>/hints/state.json holds ids, counts and times only. Everything fails open: a state that cannot be read means no hint, a
// `$.ui` that is missing or fails is logged once and the request goes on untouched. `$` is a parameter, never stored.
export function createHintState() {
  return {
    sid: null, // the session the per-session fields below belong to (a new id starts them over)
    state: null, // lib/hints.mjs state (plain data) once read; null = not read yet
    stateFailed: false, // the read said "cannot tell": no hint this load
    pending: new Map(), // hint id -> { id, requests, lo, prompted }: shown hints waiting for their outcomes (each id has its resolver)
    sumUsd: 0, // the plugin's own sum of this session's request costs (when Claude Code gives no session figure)
    figure: 0, // the price-step figure so far (estimate, USD)
    seen: null, // { key, step }: the last above-step request's model key and step (for the text)
    statusId: null, // the hint whose line is on the status line now
    firstCtx: null, // the prompt size of this session's first main request (what a fresh start would write; `cold-return`)
    resumed: false, // the session began as a resume or `--continue` (the classic SessionStart source): no start prefix is taken
    skipped: new Set(), // `id|reason` already logged this session
    settled: new Set(), // ids with nothing more to decide this session (shown, asleep, off, ui failed, ...)
    saving: false,
    dirty: false,
  };
}

const hintLog = (action, fields) => event(lastSessionId, null, null, 'hint', action, fields);

function hintPush($, action, fields) {
  st.life.events.push(hintLog(action, fields));
  void bounded($, lifeFlushEvents($, st), AFTER_MS);
}

function hintSkip($, id, reason) {
  const key = `${id}|${reason}`;
  if (st.hints.skipped.has(key) || st.hints.skipped.size > 50) return;
  st.hints.skipped.add(key);
  hintPush($, 'skipped', { id, reason });
}

// Do hints act at all now: levers on, not `safe`, an interactive main session, `hints.enabled`.
function hintsActive(cfg) {
  return !!cfg && leversOn(cfg) && !safeMode(cfg) && st.mainKind === 'main-interactive' && hints.hintConfig(cfg).enabled;
}

const hintFile = () => joinPath(st.dataDir, 'hints', 'state.json');

// The saved state, read once per load (bounded). A file that is not there or does not parse is the empty state; one that exists
// and cannot be read (or a read that does not return in time) is "cannot tell": null, and no hint.
async function hintState($) {
  const H = st.hints;
  if (H.state) return H.state;
  if (H.stateFailed || !st.dataDir) return null;
  try {
    const t = await bounded($, Promise.resolve().then(() => $.fs.read(hintFile(), { offset: 0, length: 65536 })), LOG_MS);
    if (t === TIMED_OUT) {
      H.stateFailed = true;
      return null;
    }
    H.state = hints.parseHintState(typeof t === 'string' ? t : '');
    return H.state;
  } catch (err) {
    if (/ENOENT|ENOTDIR/.test(String((err && (err.code || err.message)) || ''))) {
      H.state = hints.emptyHintState();
      return H.state;
    }
    H.stateFailed = true;
    return null;
  }
}

// Read-merge-write of the state file (another process may have written meanwhile); one write at a time, bounded, failures
// ignored. A file that cannot be read is not overwritten.
async function hintSave($) {
  const H = st.hints;
  if (!st.dataDir || !H.state) return;
  if (H.saving) {
    H.dirty = true;
    return;
  }
  H.saving = true;
  try {
    let rounds = 0;
    do {
      H.dirty = false;
      let disk = null;
      try {
        const t = await bounded($, Promise.resolve().then(() => $.fs.read(hintFile(), { offset: 0, length: 65536 })), LOG_MS);
        if (t === TIMED_OUT) return;
        disk = typeof t === 'string' ? hints.parseHintState(t) : null;
      } catch (err) {
        if (!/ENOENT|ENOTDIR/.test(String((err && (err.code || err.message)) || ''))) return;
      }
      H.state = hints.mergeHintStates(disk, H.state);
      await writeBounded($, hintFile(), hints.serializeHintState(H.state));
    } while (H.dirty && ++rounds < 3);
  } catch (err) {
    // the state is a convenience: the next outcome writes it again
  } finally {
    H.saving = false;
  }
}

// `$.ui.status(text)`: true when it was called and returned in time; a missing `$.ui`, a throw, a rejection or a hang is false.
async function hintUi($, text) {
  try {
    // an older Claude Code has no `$.ui`: the call throws and is false (the call site is spelled `$.ui.status(...)`, as the engine's checks need)
    return (await bounded($, Promise.resolve().then(() => $.ui.status(text)), LOG_MS)) !== TIMED_OUT;
  } catch (err) {
    return false;
  }
}

async function hintClear($) {
  const H = st.hints;
  const id = H.statusId;
  if (!id) return;
  H.statusId = null;
  try {
    if (!(await hintUi($, undefined))) hintSkip($, id, 'ui');
  } catch (err) {
    // the line stays until Claude Code redraws it
  }
}

async function hintOutcome($, id, outcome) {
  try {
    const H = st.hints;
    // a settled hint (followed or ignored) leaves the status line at once
    if (H.statusId === id) await hintClear($);
    if (!H.state) return;
    const conf = hints.hintConfig(st.cfg);
    const before = H.state.hints[id];
    const r = hints.noteOutcome(H.state, id, outcome, clock(), conf);
    H.state = r.state;
    if (outcome === 'followed') hintPush($, 'followed', { id });
    else hintPush($, 'ignored', { id, streak: before ? before.streak + 1 : 1 });
    if (r.slept) hintPush($, 'sleep', { id, days: conf.sleepDays });
    hintSaveLater($);
  } catch (err) {
    // the hint only
  }
}

// The outcome rule of each hint that can be pending: `resolve(p, r)` (r: { prompt, step } of a main request) answers `keep`, `drop`
// (neither outcome) or `ignored`; `followedByCompaction`: a compaction the person asked for follows it. One entry per hint id, so
// a second hint's pending notice keeps its own outcome beside this one's.
const hintResolvers = {
  'price-step': {
    followedByCompaction: true,
    // Requests count toward "ignored" only after the person's next prompt (`prompted`); a request that falls under the step
    // with no compaction of the person's asking is nobody's doing (neither).
    resolve(p, r) {
      if (p.prompted) p.requests += 1;
      if (!(r.step && r.prompt > p.lo)) return 'drop';
      return p.requests >= 3 ? 'ignored' : 'keep';
    },
  },
  // The line of a lapsed cache: ignored when the person's next main request goes out after their prompt with no compaction and
  // no /clear of theirs in between (a request before any prompt is nobody's choice: kept). A compaction they ask for follows it.
  'cold-return': {
    followedByCompaction: true,
    resolve: (p) => (p.prompted ? 'ignored' : 'keep'),
  },
};

async function hintFollowed($) {
  for (const id of [...st.hints.pending.keys()]) {
    const res = hintResolvers[id];
    if (!res || !res.followedByCompaction) continue;
    st.hints.pending.delete(id);
    await hintOutcome($, id, 'followed');
  }
}

// The state is saved in the background (as the events are, `lifeFlushEvents`): the step's result never waits for a file.
// `hintSave` catches everything itself.
const hintSaveLater = ($) => void bounded($, hintSave($), AFTER_MS);

const hintSessionUsd = () => (st.cardAcc && typeof st.cardAcc.lastUsd === 'number' && Number.isFinite(st.cardAcc.lastUsd) ? st.cardAcc.lastUsd : st.hints.sumUsd);

// Tries to show hint `id` with its `figureUsd` and `text`. Not settled while the figure is below the budget (a later request may
// reach it); every other refusal settles the id for this session.
async function hintTryShow($, id, figureUsd, text, facts) {
  const H = st.hints;
  const conf = hints.hintConfig(st.cfg);
  const ctx = { interactive: st.mainKind === 'main-interactive', safe: safeMode(st.cfg) };
  const sessionUsd = hintSessionUsd();
  const sid = shortId(lastSessionId);
  const args = { id, figureUsd, sessionUsd, sessionId: sid, now: clock(), conf, ctx };
  // first without the saved state: the refusals that need no file (and a figure still under the budget) cost no read
  const pre = hints.mayShow({ ...args, state: hints.emptyHintState() });
  if (!pre.ok) {
    hintSkip($, id, pre.reason);
    if (pre.reason !== 'below-budget') H.settled.add(id);
    return;
  }
  const saved = await hintState($);
  // a line that waited for the file is only for the moment it was due for: not any more, nothing is shown or settled
  if (facts && typeof facts.stillDue === 'function' && !facts.stillDue()) return;
  if (!saved) {
    hintSkip($, id, 'state');
    H.settled.add(id);
    return;
  }
  const r = hints.mayShow({ ...args, state: saved });
  if (!r.ok) {
    hintSkip($, id, r.reason);
    H.settled.add(id);
    return;
  }
  if (typeof text !== 'string' || text === '') {
    hintSkip($, id, 'no-figure');
    return;
  }
  H.settled.add(id);
  if (!(await hintUi($, text))) {
    hintSkip($, id, 'ui');
    return;
  }
  H.statusId = id;
  H.state = hints.noteShown(H.state || saved, id, sid, clock());
  H.pending.set(id, { id, requests: 0, lo: facts.lo, prompted: false });
  hintPush($, 'shown', { id, figureUsd: Number(figureUsd.toFixed(2)), budgetUsd: Number(r.budget.toFixed(2)), modelId: facts.key, ...facts.fields });
  hintSaveLater($);
}

// 0.5.0 WP7 W6 (advice, pull only): what the start prefix of a session lists, as token COUNTS, for the doctor, audit and stats rows
// (event `prefix/listing`). Once per session, after its first main request with usage: ONE `$.session.usage({ breakdown: 'summary' })`
// (never `full`), bounded, failing open. Counts and allow-listed attachment type words only: no name, no path, no text of any
// listed skill, agent, command, tool or memory file (I7); a type word not on the list is summed into `other`.
const LISTING_TYPES = new Set(['skill_listing', 'agent_listing_delta', 'deferred_tools_delta', 'mcp_instructions_delta', 'prompt_snapshot', 'session_context', 'environment', 'model', 'date', 'total_tokens_reminder', 'budget_usd', 'credential_org', 'remote_session_change']);
const LISTING_SECTIONS = ['skills', 'agents', 'slashCommands', 'mcpTools', 'memoryFiles'];
const listingNum = (x) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? Math.round(x) : null);
const listingRows = (rows) => (Array.isArray(rows) ? rows.slice(0, 5000) : []);
const listingSum = (rows) => listingRows(rows).reduce((n, r) => n + (r && typeof r === 'object' ? listingNum(r.tokens) || 0 : 0), 0);
function listingSection(v) {
  if (Array.isArray(v)) return { n: v.length, tokens: listingSum(v) };
  if (!v || typeof v !== 'object') return null;
  // The count is what the summary carries for it: `total` (agents and memory files), `totalSkills` (skills), `totalCommands`
  // (slash commands), else the length of the row list (`rows`, or the skills' `skillFrontmatter`). A section with no count
  // gives tokens only: a count the plugin does not have is never printed as 0.
  const list = Array.isArray(v.rows) ? v.rows : Array.isArray(v.skillFrontmatter) ? v.skillFrontmatter : null;
  let n = listingNum(v.total);
  if (n === null) n = listingNum(v.totalSkills);
  if (n === null) n = listingNum(v.totalCommands);
  if (n === null && list) n = listingRows(list).length;
  let tokens = listingNum(v.tokens);
  if (tokens === null && list) tokens = listingSum(list);
  if (tokens === null && n === null) return null;
  return n === null ? { tokens } : { n, tokens: tokens === null ? 0 : tokens };
}

// The listing in the background: nothing waits for it and nothing it does reaches the step (it catches everything itself).
async function prefixListingLater($, e, result) {
  try {
    await bounded($, prefixListing($, e, result), LOG_MS * 3);
  } catch (err) {
    // the listing only
  }
}

async function prefixListing($, e, result) {
  if (!e || (typeof e.agentId === 'string' && e.agentId !== '')) return;
  const cfg = st.cfg;
  if (!cfg || !leversOn(cfg)) return;
  const u = result && result.usage && typeof result.usage === 'object' ? usageOf(result.usage) : null;
  if (!u || !(ctxOf(u) > 0)) return;
  if (!lastSessionId) await bounded($, sessionId($), LOG_MS);
  const sid = shortId(lastSessionId);
  if (!sid || st.listing.sid === sid) return;
  st.listing.sid = sid; // once per session, whatever the read does
  let r;
  try {
    r = await bounded($, $.session.usage({ breakdown: 'summary' }), LOG_MS);
  } catch (err) {
    return;
  }
  const b = r && r !== TIMED_OUT && typeof r === 'object' && r.context && typeof r.context === 'object' && r.context.breakdown && typeof r.context.breakdown === 'object' ? r.context.breakdown : null;
  if (!b) return;
  const fields = {};
  for (const k of LISTING_SECTIONS) {
    const s = listingSection(b[k]);
    if (s) fields[k] = s;
  }
  const by = b.messageBreakdown && typeof b.messageBreakdown === 'object' && b.messageBreakdown.attachmentsByType && typeof b.messageBreakdown.attachmentsByType === 'object' ? b.messageBreakdown.attachmentsByType : null;
  if (by) {
    const att = {};
    let other = 0;
    for (const [type, v] of Object.entries(by).slice(0, 200)) {
      const t = listingNum(v);
      if (t === null) continue;
      if (LISTING_TYPES.has(type)) att[type] = (att[type] || 0) + t;
      else other += t;
    }
    if (other > 0) att.other = other;
    fields.attachments = att;
  }
  const total = listingNum(b.totalTokens);
  if (total !== null) fields.total = total;
  fields.ctx = ctxOf(u);
  if (!Object.keys(fields).length) return;
  st.life.events.push(event(lastSessionId, null, null, 'prefix', 'listing', fields));
  void bounded($, lifeFlushEvents($, st), AFTER_MS);
}

// turn.step after-phase (bounded by the caller): the request's cost into the session sum; for a main request, the resolution of a
// shown price-step hint, then the price-step figure and its line. Main loop only; an agent's cost counts in the sum, never in
// the figure.
async function hintAfterStep($, e, result) {
  const H = st.hints;
  const cfg = st.cfg;
  if (!e || !hintsActive(cfg)) return;
  const u = result && result.usage && typeof result.usage === 'object' ? usageOf(result.usage) : null;
  if (!u) return;
  if (!lastSessionId) await bounded($, sessionId($), LOG_MS);
  const sid = shortId(lastSessionId);
  if (H.sid !== sid) {
    // a new session (after /clear or a resume the process goes on): the per-session memory starts over, the saved state stays
    H.sid = sid;
    H.pending.clear();
    H.sumUsd = 0;
    H.figure = 0;
    H.seen = null;
    H.statusId = null;
    H.firstCtx = null;
    H.skipped.clear();
    H.settled.clear();
  }
  const model = typeof e.model === 'string' ? e.model : null;
  const prices = cfg.stats ? cfg.stats.pricesPerMTok : null;
  // a request above the model's step is priced at the long prices of the step's own source (review F2), else as the table says
  const pricing = model ? hints.stepPricing(cfg, model) : null;
  const usd = pricing ? hints.requestUsd(u, pricing) : model && prices ? costAt(u, model, prices) : null;
  if (typeof usd === 'number' && Number.isFinite(usd)) H.sumUsd += usd;
  if (typeof e.agentId === 'string' && e.agentId !== '') return;
  const prompt = ctxOf(u);
  if (H.firstCtx === null && prompt > 0 && !H.resumed) H.firstCtx = prompt;
  const step = pricing ? pricing.step : null;
  const above = !!step && prompt > step.lo;
  // each pending hint resolves by its own rule (review F6)
  for (const [id, p] of [...H.pending]) {
    const res = hintResolvers[id];
    if (!res) continue;
    let verdict = 'keep';
    try {
      verdict = res.resolve(p, { prompt, step });
    } catch (err) {
      verdict = 'keep';
    }
    if (verdict === 'drop' || verdict === 'ignored') H.pending.delete(id);
    if (verdict === 'ignored') await hintOutcome($, id, 'ignored');
  }
  if (H.settled.has('price-step') || !above || !(typeof usd === 'number' && Number.isFinite(usd))) return;
  // the id the plugin names a model by; a model with no such key gets no line (its raw id could carry an account number: I7)
  const key = mc.cardKey(model);
  if (!key) return;
  H.figure += hints.requestExtra(u, pricing);
  H.seen = { key, step };
  // the ratio named is the INPUT price's (the long input price over the card's base input price), the one the text says
  const ratio = hints.inputRatio(pricing);
  const text = hints.priceStepText({ modelId: key, step, figureUsd: H.figure, inputRatio: ratio });
  await hintTryShow($, 'price-step', H.figure, text, { key: clip(key, 60), lo: step.lo, fields: { aboveTokens: step.lo, factor: Number((ratio || step.factor).toFixed(1)), source: step.source } });
}

// ---- 0.5.0 WP7 W7: the `cold-return` line. When a main turn ends, a timer (beside the keep-alive timers, never one of them) is set
// for the cache's last touch + its lifetime + the lapse slack (a ping that renewed or re-wrote the cache moves it). If it fires with the
// person not back, no compaction seen or under way, and the budget reached by (continuing - compacting first), ONE status line says
// what the next message is estimated to cost (writing the context again) and what compacting first or a new task would cost. A status line only: no request, no token,
// no message to a model, no ping of its own. Cancelled by a prompt or typing, a request, a compaction, `session.end`. Once per
// session; the framework's rules (interactive only, not `safe`, `hints.off`, sleep, ignore) are the ones of `price-step`.
// The line waits the plugin's own lapse slack (its other lapse tests say a cache is gone when idle > lifetime + slack) and 1 ms past
// the cache's end, so "has expired" is true when it is shown (the keep-alive's own timing is not touched).
const COLD_LINE_LATE_MS = ka.TTL_SLACK_MS + 1;

// When the line counts the cache as last touched: keep-alive's own touch (the last request, or a ping that read it) or a ping that
// was answered and wrote the cache again (a miss still re-wrote it). For the line only: what keep-alive decides is not changed.
function coldTouchAt(idle) {
  let t = ka.touchAt(idle);
  for (const p of Array.isArray(idle && idle.pings) ? idle.pings : []) {
    if (p && p.usage === true && typeof p.cw === 'number' && p.cw > 0 && typeof p.at === 'number' && (t === null || p.at > t)) t = p.at;
  }
  return t;
}

// A real compaction of the main loop was seen for this idle period (the cache is the summary's).
const coldCompacted = (idle) => !!idle && st.coldLine.compactedKey === idle.key;
function coldLineCancel() {
  const C = st.coldLine;
  const t = C.timer;
  C.timer = null;
  C.key = null;
  C.gen += 1; // a show already under way (waiting for the state file) is for the period that was cancelled
  try {
    if (t && typeof t.cancel === 'function') t.cancel();
  } catch (err) {
    // a timer that cannot be cancelled fires into a check that says no (the idle period is gone)
  }
}

// The prices and the text of the line for an idle period: `{ key, cost, text }`, or null with no card key, no price table, or no
// usable price for the model (never a $0 figure).
function coldFacts(idle) {
  const cfg = st.cfg;
  const prices = cfg && cfg.stats ? cfg.stats.pricesPerMTok : null;
  const key = mc.cardKey(idle.model);
  if (!key || !prices) return null;
  const cost = hints.coldReturnCost({ model: idle.model, ctx: idle.ctx, ttl: idle.ttl, prices, startCtx: st.hints.firstCtx });
  if (!cost) return null;
  return { key, cost, text: hints.coldReturnText({ modelId: key, ctx: idle.ctx, ...cost }) };
}

// Sets the timer for the idle period at its cache's end (+ 5 s); false when no line can come of this period.
function coldLineSchedule($, idle) {
  const life = hints.cacheLifeMs(idle.ttl);
  const touch = coldTouchAt(idle);
  if (life === null || touch === null) return false;
  const C = st.coldLine;
  C.timer = null;
  const delay = Math.max(KA_MIN_DELAY_MS, touch + life + COLD_LINE_LATE_MS - clock());
  let t = null;
  try {
    t = $.clock.after(delay, () => coldLineFire($, idle.key));
  } catch (err) {
    t = null;
  }
  if (!t || typeof t !== 'object' || typeof t.cancel !== 'function') return false;
  C.timer = t;
  C.key = idle.key;
  return true;
}

// A main turn ended (its idle period is in `st.ka.idles`): arm the line's timer where a line could still come of it.
function coldLineArm($) {
  try {
    coldLineCancel();
    const H = st.hints;
    const cfg = st.cfg;
    if (!hintsActive(cfg) || H.settled.has('cold-return')) return;
    const conf = hints.hintConfig(cfg);
    if (conf.off.includes('cold-return')) {
      hintSkip($, 'cold-return', 'off-for-id');
      return;
    }
    const idle = st.ka.idles.get('main');
    if (!idle || coldCompacted(idle) || hints.cacheLifeMs(idle.ttl) === null) return;
    const f = coldFacts(idle);
    if (!f) return;
    // a line that cannot reach the budget (no compact-first estimate below continuing, a small figure) arms nothing and logs nothing:
    // most sessions never lapse their cache, and an event per turn end would say nothing about the person
    const pre = hints.mayShow({ id: 'cold-return', figureUsd: f.cost.figureUsd, sessionUsd: hintSessionUsd(), state: hints.emptyHintState(), sessionId: shortId(lastSessionId), now: clock(), conf, ctx: { interactive: true, safe: false } });
    if (!pre.ok) return;
    coldLineSchedule($, idle);
  } catch (err) {
    // the line only
  }
}

async function coldLineFire($, key) {
  if (await supersededLoad($)) return;
  try {
    const C = st.coldLine;
    if (C.key !== key) return;
    C.timer = null;
    C.key = null;
    const idle = st.ka.idles.get('main');
    if (!idle || idle.key !== key || st.ka.turnOpen || C.compacting > 0 || coldCompacted(idle)) return;
    if (!hintsActive(st.cfg) || st.hints.settled.has('cold-return')) return;
    const life = hints.cacheLifeMs(idle.ttl);
    const touch = coldTouchAt(idle);
    if (life === null || touch === null) return;
    const due = touch + life + COLD_LINE_LATE_MS;
    if (clock() < due) {
      // a ping renewed the cache since the timer was set: the cache has not lapsed; the timer moves
      coldLineSchedule($, idle);
      return;
    }
    const f = coldFacts(idle);
    // the show awaits (the state file, then the UI): the person's return or a turn that began meanwhile ends it before the UI call
    // (the person-back marker is kept and checked; a cancel of the line, as a compaction's start makes, also ends the show: `gen`)
    const personAt = st.ka.personAt;
    const gen = C.gen;
    const stillIdle = () => st.ka.personAt === personAt && C.gen === gen && !st.ka.turnOpen && st.ka.idles.get('main') === idle;
    await hintTryShow($, 'cold-return', f ? f.cost.figureUsd : null, f ? f.text : null, { key: f ? clip(f.key, 60) : null, lo: null, fields: { ctx: idle.ctx, ttl: idle.ttl }, stillDue: stillIdle });
  } catch (err) {
    // the line only: nothing is shown
  }
}

// Test seams.
export function hintResolversForTest() {
  return hintResolvers;
}
export function kaStateForTest() {
  return st.ka;
}
export function coldStateForTest() {
  return st.cold;
}
export function kaFireForTest($, loop) {
  const idle = st.ka.idles.get(loop || 'main');
  return idle ? kaFire($, loop || 'main', idle.key) : Promise.resolve();
}

export const register = (on) => {
  on('session.start', onSessionStart);
  on('agent.spawn', onSpawn);
  on('turn.step', onStep);
  on('command.run', onCommand);
  on('session.measure', onMeasure);
  on('session.end', onSessionEnd);
  on('tool.call', onToolCallRound);
  on('tool.describe', onDescribe);
  on('tool.offer', onOffer);
  on('prompt.attachment', onAttachment);
  on('classic.SessionStart', onClassicSessionStart);
  on('classic.SubagentStart', onClassicSubagentStart);
  on('classic.PostToolUse', onClassicPostToolUse);
  on('session.compact', onCompactionCards);
  on('classic.PostCompact', onClassicPostCompact);
  // B9b keep-alive and B9c cold-time cut.
  on('turn.start', onTurnStart);
  on('turn.complete', onTurnComplete);
  on('prompt.submit', onPromptSubmit);
  on('prompt.edit', onPromptEdit);
  on('prompt.change', onPromptChange);
  on('agent.report', onAgentReport);
};

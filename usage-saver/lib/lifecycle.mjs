// usage-saver lifecycle (PLAN §2 M0, K1, K4, K8, K11; build step B4): the session switches the mod sets at
// `session.start`, and the heartbeat that tells the command hooks the mod is alive. Pure functions only:
// the mod (hooks/mod.mjs) does the `$` calls, the hooks (lib/handlers.mjs) the file reads.
//
// A switch is one environment variable of the Claude Code process. The mod sets it with `$.env.set` at
// `session.start`, never in a settings file, so it reaches this process and what it starts (every loop:
// main, subagents, in-process teammates) and nothing else. Rules:
//   - only the names in SWITCHES, each with a closed set of values (none can carry a model, an effort level
//     or a thinking setting);
//   - only what the policy for the session cell asks for (`window.tokens`, `background.*`, `ttl.session`);
//   - never a name the user already set: in the environment (shell or settings `env`), through the
//     equivalent settings key, or (window) by /autocompact or --autocompact;
//   - decided once per session: a reload of the mod re-asserts the decisions it finds in this process's
//     heartbeat and makes no new one (PLAN A4: running agents keep what they started with).
import { parseJsonText, shortId, joinPath, jsonErrorWithoutText } from './core.mjs';
import { makeCell } from './policy.mjs';

export const HEARTBEAT_VERSION = 1;
// What the mod registers, in order (the heartbeat lists it; the manifest test checks it against register).
export const MOD_EVENTS = ['session.start', 'agent.spawn', 'turn.step', 'command.run', 'session.measure', 'session.end', 'tool.call', 'tool.describe', 'tool.offer', 'prompt.attachment', 'classic.SessionStart', 'classic.SubagentStart', 'classic.PostToolUse', 'session.compact', 'classic.PostCompact', 'turn.start', 'turn.complete', 'prompt.submit', 'prompt.edit', 'prompt.change', 'agent.report'];

// The only environment variables the plugin may set. Names verified on Claude Code 2.1.330: each occurs
// in the binary, and each was set by a probe mod with `$.env.set` at `session.start` with the effect shown
// (each set by a probe run on Claude Code 2.1.330).
//   knob      the policy knob that asks for it (lib/policy.mjs KNOBS)
//   env(v)    the variable's value for a knob value, or null (the knob does not ask for the switch)
//   values    the closed set of values the plugin may ever write
//   settings  settings keys that set the same thing (the variable wins over them, so the user's key means
//             the user chose: the plugin then leaves the variable alone)
//   fixed     changing it inside a live conversation changes what the requests carry (countdown: the system
//             prompt line and attachments; TTL: the cache_control of every agent request = a full miss)
export const SWITCHES = Object.freeze([
  {
    name: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
    knob: 'window.tokens',
    env: (v) => (Number.isInteger(v) && v >= 100000 && v <= 1000000 ? String(v) : null),
    values: (s) => /^[1-9]\d{5,6}$/.test(s) && Number(s) >= 100000 && Number(s) <= 1000000,
    // 0.5.0 (your values win): `autoCompactEnabled: false` is the user turning auto-compaction off (`true` is the default
    // and no choice); an object entry is { key, when?, noValue? } (`noValue`: the log names the key, never its value)
    settings: ['autoCompactWindow', 'modelSettings.*.autoCompactWindow', { key: 'autoCompactEnabled', when: (v) => v === false, noValue: true }],
    fixed: false,
    effect: 'auto-compaction fires at the window minus about 33k, for main, subagents and teammates (R2-1); read at every check',
  },
  {
    name: 'CLAUDE_CODE_TOTAL_TOKENS_REMINDER',
    knob: 'background.countdown',
    env: (v) => (v === 'off' ? 'off' : null),
    values: (s) => s === 'off',
    settings: ['totalTokensReminder'],
    fixed: true,
    effect: 'no <total_tokens> countdown line or attachment in main, subagents and teammates (R2-5, R2-7)',
  },
  {
    name: 'CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION',
    knob: 'background.suggestions',
    env: (v) => (v === 'off' ? 'false' : null),
    values: (s) => s === 'false',
    settings: ['promptSuggestionEnabled'],
    fixed: false,
    effect: 'no prompt-suggestion fork after a main turn (R2-9)',
  },
  {
    name: 'CLAUDE_CODE_ENABLE_AWAY_SUMMARY',
    knob: 'background.awayRecap',
    env: (v) => (v === 'off' ? '0' : null),
    values: (s) => s === '0',
    settings: ['awaySummaryEnabled'],
    fixed: false,
    effect: 'no away-recap fork when the terminal is left (R2-7; BIN §6)',
  },
  {
    name: 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL',
    knob: 'ttl.session',
    env: (v) => (v === '1h' || v === '5m' ? v : null),
    values: (s) => s === '1h' || s === '5m',
    settings: ['subagentPromptCacheTtl', { key: 'promptCacheTtl', noValue: true }],
    fixed: true,
    effect: 'the cache TTL of every subagent and teammate request of the process (R2-7; read per request)',
  },
  // 0.4.0 item 1 (verify P3, 2.1.331 + 2.1.332): interactive sessions send no agent progress-summary request
  // (10-11 per 9.5 min of one running agent -> 0); headless sessions and teammates send none either way.
  {
    name: 'CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES',
    knob: 'background.progressSummaries',
    env: (v) => (v === 'off' ? '1' : null),
    values: (s) => s === '1',
    settings: [],
    fixed: false,
    effect: 'no agent progress-summary requests (verify P3: 10-11 -> 0 in 9.5 min of a running agent, interactive)',
  },
  // 0.4.0 item 2: THE ONE EXCEPTION of the hard rule. The name matches the forbidden pattern (it holds MODEL) and stays
  // forbidden for every value but the exact string `-mid_conv_system`, which only drops the mid-conversation system
  // rows capability (request rows move into user blocks; the three betas mid-conversation-tool-changes, inline-tools,
  // mid-conversation-system-clear-at drop; the advisor tool disappears). Verified byte-identical thinking,
  // output_config, per-row effort, context_management and max_tokens between arms (Haiku + Fable 5.2 max, 2.1.331 +
  // 2.1.332; the probe runs of this project). Written only when the variable is unset (decideSwitches: any value the user
  // or another source set, an empty one included, is respected).
  {
    name: 'CLAUDE_CODE_MODEL_CAPABILITIES',
    knob: 'cache.midConvSystem',
    env: (v) => (v === 'off' ? '-mid_conv_system' : null),
    values: (s) => s === '-mid_conv_system',
    settings: [],
    fixed: true,
    exception: true,
    effect: 'no mid-conversation system rows (verify P2: turn-2 miss in every run -> in none on Fable max; -p --resume read 56% -> 99.9%); the advisor tool is not offered',
  },
]);
// The hard rule's one exception (SPEC 0.4.0): a forbidden-pattern name the plugin may write, and the only value it may
// write to it. Every other forbidden name, and every other value of this one, stays impossible.
export const HARD_RULE_EXCEPTION = Object.freeze({ name: 'CLAUDE_CODE_MODEL_CAPABILITIES', value: '-mid_conv_system' });
export const SWITCH_NAMES = Object.freeze(SWITCHES.map((s) => s.name));

// Variables of Claude Code that decide the same thing another way (B4 review F6; each verified in the
// 2.1.330 binary): set by the user, they count as the user's choice for that switch, which is then left
// alone (source `env (related): NAME`). The window: a percentage override or auto-compaction off. The
// subagent TTL: the prompt-cache TTL switches (the TTL variable beats an agent's `experimental.cacheTtl`).
// 0.5.0 (your values win): the window also by the two "compaction off" variables (`DISABLE_COMPACT`,
// `CLAUDE_CODE_DISABLE_1M_CONTEXT`), the TTL also by `CLAUDE_CODE_PROMPT_CACHE_TTL` (the user decided the TTL of the
// process; the plugin's subagent TTL would re-price the user's own compactions and titles too).
export const RELATED = Object.freeze({
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: Object.freeze(['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT', 'CLAUDE_CODE_DISABLE_1M_CONTEXT']),
  CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: Object.freeze(['ENABLE_PROMPT_CACHING_1H', 'ENABLE_PROMPT_CACHING_1H_BEDROCK', 'FORCE_PROMPT_CACHING_5M', 'CLAUDE_CODE_PROMPT_CACHE_TTL']),
});
export const RELATED_NAMES = Object.freeze([...new Set(Object.values(RELATED).flat())]);
// Still respected, but Claude Code deprecated it: the log line says so.
export const DEPRECATED_RELATED = Object.freeze(['ENABLE_PROMPT_CACHING_1H_BEDROCK']);
// The names whose value the log never carries (the name and the source are the whole message): the ones added in 0.5.0.
const NAME_ONLY_RELATED = new Set(['DISABLE_COMPACT', 'CLAUDE_CODE_DISABLE_1M_CONTEXT', 'CLAUDE_CODE_PROMPT_CACHE_TTL']);
// The variables that mean "off" when set: any value but empty or 0 / false / no / off (the same reading for all three).
const OFF_VARIABLES = new Set(['DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT', 'CLAUDE_CODE_DISABLE_1M_CONTEXT']);
const OFF_WORD = /^(0|false|no|off)$/i;
// Whether `value` of a RELATED variable is the user's choice: an "off" variable by the reading above, every other name
// as soon as it is set to anything.
export function relatedIsChoice(name, value) {
  if (typeof value !== 'string' || value === '') return false;
  if (!OFF_VARIABLES.has(name)) return true;
  const t = value.trim();
  return t !== '' && !OFF_WORD.test(t);
}

// 0.4.4, report only: the cache-TTL split (the probe runs of this project: CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL unset,
// ENABLE_PROMPT_CACHING_1H=1, `experimental.cacheTtl: 5m` in one-shot definitions) relies on teammates IGNORING a
// definition's cacheTtl (2.1.332: an in-process teammate wrote 1h from a 5m definition). A teammate request that
// writes 5m cache while ENABLE_PROMPT_CACHING_1H (or _BEDROCK) is set, and nothing asks for 5m (FORCE_PROMPT_CACHING_5M,
// the subagent TTL variable at 5m), says this Claude Code honours it: hunter-finder teammates would then pay 5m
// re-writes after every long pause. Returns the alarm's facts, or null.
const ENV_TRUTHY = (v) => typeof v === 'string' && /^(1|true|yes|on)$/i.test(v.trim());
export function teammate5mAlarm({ kind, cw5, related = {}, ttlVar } = {}) {
  if (kind !== 'teammate' || !(typeof cw5 === 'number' && cw5 > 0)) return null;
  const route = ENV_TRUTHY(related.ENABLE_PROMPT_CACHING_1H) ? 'ENABLE_PROMPT_CACHING_1H' : ENV_TRUTHY(related.ENABLE_PROMPT_CACHING_1H_BEDROCK) ? 'ENABLE_PROMPT_CACHING_1H_BEDROCK' : null;
  if (!route) return null;
  if (ENV_TRUTHY(related.FORCE_PROMPT_CACHING_5M)) return null;
  if (typeof ttlVar === 'string' && ttlVar.trim().toLowerCase() === '5m') return null;
  return { route, ttlVar: typeof ttlVar === 'string' && ttlVar.trim() !== '' ? envValue('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', ttlVar) : null };
}
const BY_NAME = Object.fromEntries(SWITCHES.map((s) => [s.name, s]));

// Whether `value` is one the plugin may write to `name`: the last check before every `$.env.set`.
export function allowedSwitchValue(name, value) {
  const sw = BY_NAME[name];
  return !!sw && typeof value === 'string' && sw.values(value);
}

// The switches the resolved knobs of the session cell ask for: [{ name, knob, value }], in SWITCHES order.
export function desiredSwitches(knobs) {
  const out = [];
  for (const sw of SWITCHES) {
    const k = knobs && knobs[sw.knob];
    const value = k ? sw.env(k.value) : null;
    if (value !== null && allowedSwitchValue(sw.name, value)) out.push({ name: sw.name, knob: sw.knob, value, rule: k.source });
  }
  return out;
}

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => isObj(o) && Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined && o[k] !== null;

// A value as the log may carry it: short plain words and numbers only (never a secret by accident).
export function safeValue(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string' && /^[A-Za-z0-9._:-]{0,24}$/.test(v)) return v;
  return '<set>';
}

// 0.4.6 fix 3 (CB N1, privacy): an environment (or settings) value as a log, the state files and the heartbeat may
// carry it: only what it parses to for its variable, never its text. The percent override: the number Claude Code
// reads (parseFloat) in (0, 100]; otherwise a value this plugin itself sets, a number (a window, a token count), a
// flag word (0/1/true/false/yes/no/on/off) or a TTL (5m, 1h); anything else '<set>' (safeValue let short plain text
// through: "ZZMARK-tok-1234").
const FLAG_WORD = /^(0|1|true|false|yes|no|on|off)$/i;
export function envValue(name, v) {
  if (typeof v === 'number' || typeof v === 'boolean') return safeValue(v);
  if (typeof v !== 'string') return '<set>';
  const t = v.trim();
  if (name === 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE') {
    const p = parseFloat(t);
    return Number.isFinite(p) && p > 0 && p <= 100 ? p : '<set>';
  }
  if (t === '') return '';
  if (allowedSwitchValue(name, t) || /^\d{1,9}$/.test(t)) return t;
  if (FLAG_WORD.test(t) || /^\d{1,3}[smh]$/i.test(t)) return t.toLowerCase();
  return '<set>';
}

// Where the user set this switch in the settings (merged over every source, `--settings` and managed
// policy included), or null. `settings` is what `$.settings.read()` resolved.
export function settingsSource(sw, settings) {
  if (!isObj(settings)) return null;
  if (isObj(settings.env) && Object.prototype.hasOwnProperty.call(settings.env, sw.name)) return { source: 'settings env', value: envValue(sw.name, settings.env[sw.name]) };
  for (const entry of sw.settings) {
    // a string is a key whose presence is the choice; an object adds a predicate on the value and may keep the value out
    const key = typeof entry === 'string' ? entry : entry.key;
    if (typeof entry !== 'string') {
      if (has(settings, key) && (typeof entry.when !== 'function' || entry.when(settings[key]) === true)) return { source: `settings ${key}`, ...(entry.noValue ? {} : { value: envValue(sw.name, settings[key]) }) };
      continue;
    }
    if (!key.includes('*')) {
      if (has(settings, key)) return { source: `settings ${key}`, value: envValue(sw.name, settings[key]) };
      continue;
    }
    const [top, , leaf] = key.split('.');
    if (!isObj(settings[top])) continue;
    for (const [id, entry] of Object.entries(settings[top])) if (has(entry, leaf)) return { source: `settings ${top}.${id}.${leaf}`, value: envValue(sw.name, entry[leaf]) };
  }
  return null;
}

// What `$.env.get` cannot tell (the read failed): such a switch is never set.
export const UNKNOWN = 'unknown';
const OURS = new Set(['set', 're-set', 'kept']);

// One decision per switch, in SWITCHES order: { name, knob, action, value?, source?, note? }.
//   set      the plugin sets `value` (policy asks, nobody else set it)
//   re-set   a reload finds the plugin's own value gone from the environment and sets it again
//   kept     the plugin's own value from earlier in this process is in force; nothing to do
//   respect  the user set it (`source` says where): left alone   -> logged as respected-user-value
//   inherited  the value equals what this plugin set in another live Claude Code process, which this one
//            inherited from it (a nested `claude`): left alone   -> logged as inherited
//   unknown  the user's choice could not be read (env, settings or window source): left alone
//   carried  a reload keeps what the session start decided (respect / none / denied): nothing to do
//   none     the policy does not ask for it
// Inputs:
//   desired       desiredSwitches(...) for the session cell
//   env           { NAME: string | undefined | UNKNOWN } as `$.env.get` answered
//   settings      `$.settings.read()` (an object), or null when it could not be read
//   windowSource  the context breakdown's `autocompactSource` before any set: a string, null (not read:
//                 no window asked for), or UNKNOWN when it could not be read
//   prior         this process's heartbeat (pid already matched), or null
//   sessionId     the current session id
//   related       { NAME: string | undefined | UNKNOWN } for RELATED_NAMES, as `$.env.get` answered
//   inherited     { SWITCH: pid } for switches whose value in `env` equals what this plugin set in another
//                 live process (otherProcessValues)
//   lowered       { SWITCH: value } a value this plugin itself put in force for a moment in this process and had
//                 not put back when the mod reloaded (B9b review F7: the cold cut's window; its marker file says
//                 so): on a reload that value is the plugin's, and its own session value is set again
//   cliWindow     whether `--autocompact` is on the process's command line: true, false (read, not there; the
//                 default: nothing asked), or UNKNOWN (could not be read: the window in force decides)
export function decideSwitches({ desired = [], env = {}, settings = null, windowSource = null, prior = null, sessionId = null, related = {}, inherited = {}, lowered = {}, cliWindow = false }) {
  const want = Object.fromEntries(desired.map((d) => [d.name, d]));
  const reload = !!prior && prior.session === sessionId;
  const out = [];
  for (const sw of SWITCHES) {
    const p = prior && isObj(prior.switches) ? prior.switches[sw.name] : null;
    const ours = isObj(p) && OURS.has(p.action) && allowedSwitchValue(sw.name, p.value);
    const now = env[sw.name];
    const base = { name: sw.name, knob: sw.knob };
    if (ours && now === p.value) {
      // The result of the set that put it in force travels with it, so a later reload still knows it.
      out.push({ ...base, action: 'kept', value: p.value, note: 'set by this plugin earlier in this process', ...(typeof p.result === 'string' ? { result: p.result } : {}) });
      continue;
    }
    if (reload && ours && isObj(lowered) && typeof lowered[sw.name] === 'string' && now === lowered[sw.name] && now !== p.value) {
      out.push({ ...base, action: 're-set', value: p.value, note: "this plugin's own lowered value (a cold cut) was still in force after a reload" });
      continue;
    }
    if (reload) {
      // Only a value that was in force at session start comes back: its set succeeded (or could not be
      // confirmed), or it was kept from earlier. A switch that changes what requests carry (`fixed`)
      // comes back only after a confirmed set.
      const wasInForce = isObj(p) && (p.result === 'set' || p.result === 'unconfirmed' || p.action === 'kept');
      const mayReSet = wasInForce && (!sw.fixed || p.result === 'set');
      if (ours && now === undefined && !mayReSet) out.push({ ...base, action: 'carried', note: 'not in force at session start', ...(p.result ? { source: `session start: ${p.result}` } : {}) });
      else if (ours && now === undefined) out.push({ ...base, action: 're-set', value: p.value, note: 'the value set at session start was gone after a reload' });
      else if (ours && now === UNKNOWN) out.push({ ...base, action: UNKNOWN, note: 'the environment could not be read' });
      else if (ours) out.push({ ...base, action: 'respect', source: 'changed after this plugin set it', value: envValue(sw.name, now) });
      else out.push({ ...base, action: 'carried', note: `decided at session start: ${isObj(p) && typeof p.action === 'string' ? p.action : 'none'}`, ...(isObj(p) && p.source ? { source: p.source } : {}) });
      continue;
    }
    const d = want[sw.name];
    if (!d) {
      out.push({ ...base, action: 'none' });
      continue;
    }
    if (now === UNKNOWN) {
      out.push({ ...base, action: UNKNOWN, note: 'the environment could not be read' });
      continue;
    }
    if (now !== undefined) {
      if (inherited[sw.name]) out.push({ ...base, action: 'inherited', source: `process ${inherited[sw.name]}`, value: envValue(sw.name, now) });
      else out.push({ ...base, action: 'respect', source: 'env', value: envValue(sw.name, now) });
      continue;
    }
    const rel = (RELATED[sw.name] || []).filter((n) => related[n] === UNKNOWN || (related[n] !== undefined && relatedIsChoice(n, related[n])));
    if (rel.some((n) => related[n] === UNKNOWN)) {
      out.push({ ...base, action: UNKNOWN, note: `the environment could not be read (${rel.find((n) => related[n] === UNKNOWN)})` });
      continue;
    }
    if (rel.length) {
      out.push({ ...base, action: 'respect', source: `env (related): ${rel[0]}`, ...(NAME_ONLY_RELATED.has(rel[0]) ? {} : { value: envValue(rel[0], related[rel[0]]) }), ...(DEPRECATED_RELATED.includes(rel[0]) ? { deprecated: true } : {}) });
      continue;
    }
    if (!isObj(settings)) {
      out.push({ ...base, action: UNKNOWN, note: 'the settings could not be read' });
      continue;
    }
    const s = settingsSource(sw, settings);
    if (s) {
      out.push({ ...base, action: 'respect', source: s.source, value: s.value });
      continue;
    }
    if (sw.name === 'CLAUDE_CODE_AUTO_COMPACT_WINDOW') {
      // `--autocompact` on the command line of the process (the mod read it): the user's window. A command line that
      // could not be read may hold one: the window is left alone (never set on a guess).
      if (cliWindow === true) {
        out.push({ ...base, action: 'respect', source: 'cli --autocompact' });
        continue;
      }
      // An unreadable command line falls through to the window in force; only when that cannot be read either is the
      // window left alone.
      if (cliWindow === UNKNOWN && (windowSource === UNKNOWN || typeof windowSource !== 'string')) {
        out.push({ ...base, action: UNKNOWN, note: 'neither the command line of this process nor the window in force could be read: a --autocompact value may exist' });
        continue;
      }
      if (windowSource === UNKNOWN || (windowSource !== null && typeof windowSource !== 'string')) {
        out.push({ ...base, action: UNKNOWN, note: 'the window in force could not be read' });
        continue;
      }
      // `settings` with no settings key: a session override (/autocompact, --autocompact).
      if (windowSource === 'settings' || windowSource === 'env') {
        out.push({ ...base, action: 'respect', source: windowSource === 'env' ? 'env' : 'session override (/autocompact or --autocompact)' });
        continue;
      }
    }
    out.push({ ...base, action: 'set', value: d.value, rule: d.rule, ...(sw.name === 'CLAUDE_CODE_AUTO_COMPACT_WINDOW' && cliWindow === UNKNOWN ? { note: 'the command line of this process could not be read; the window in force showed no session value (a --autocompact auto would not be seen here)' } : {}) });
  }
  return out;
}

// The compaction window of the process (one value for every loop in it, PLAN K1):
//   - agent teams on and the main model's class known: the teammate value of the long-agent classes (a teammate cell
//     of class r025), because long teammates carry the cost (project decision, until B7's per-agent windows);
//   - else the main cell's value, for every model (WP5 D3; the old "none for an unknown model" guess is gone).
// 0.5.0 (WP3 D6): STANDARD and safe set no window, so the usual answer is "the policy asks for none" and that is
// `quiet` (nothing to log: the window is Claude Code's own).
// `mainKnobs` / `teammateKnobs`: resolveCell().knobs (teammateKnobs null when that cell is inactive).
// Returns { value: integer | null, rule, reason, quiet? }.
export function windowChoice({ mainCell, mainKnobs, teams, teammateKnobs }) {
  const valid = (v) => Number.isInteger(v) && v >= 100000 && v <= 1000000;
  const tk = teammateKnobs && teammateKnobs['window.tokens'];
  const mk = mainKnobs && mainKnobs['window.tokens'];
  // 0.5.0 WP5 D3: no model is refused for its name (I4): the main cell's value applies to every model, Claude Code caps it
  // at the model's window. Agent teams: the teammate value only when the main model's class is known (a table entry, the
  // user's, a learned one); else the main cell's own value, never the teammate window (m8).
  const cs = mainCell ? mainCell.classSource : null;
  const classKnown = cs !== 'unknown-model' && cs !== 'no-model';
  if (teams === true && tk && valid(tk.value)) {
    if (classKnown) return { value: tk.value, rule: tk.source, reason: 'agent teams on: the teammate window of the long-agent classes (r025)' };
    if (mk && valid(mk.value)) return { value: mk.value, rule: mk.source, reason: "agent teams on, but the main model's class is not learned yet: its own cell's value, not the teammate window" };
  }
  if (!(mk && valid(mk.value))) return { value: null, rule: null, reason: 'the policy sets no window for the main session cell', quiet: true };
  return { value: mk.value, rule: mk.source, reason: 'the main session cell' };
}

// The teammate cell the process window is chosen from when agent teams are on (WP5 D3): a teammate cell of class r025
// (long teammates carry the cost, project decision) built from a class hint, with no model and no family, so no table is
// searched and no model name is read. A rule keyed on `family` or `model` does not match it (it never matched a real
// teammate). One helper for the mod, `profile` and the seat check.
export function teammateWindowCell(cfg) {
  return makeCell({ model: null, kind: 'teammate', teams: true, classHint: 'r025' }, cfg);
}

// ---------------------------------------------------------------- what blocks every switch

// Why the user's config cannot be trusted (it might say off or disabled), or null.
//   listed        names in the data folder (null: the folder could not be listed)
//   fileText      config.json as read (null: unreadable or absent)
//   envRaw        USAGE_SAVER_CONFIG as set; envText the JSON it names (inline or read from the file)
export function configProblem({ listed, fileText, envRaw, envText }) {
  if (!Array.isArray(listed)) return 'the data folder could not be listed (config.json and policy.json unknown)';
  if (listed.includes('config.json')) {
    if (typeof fileText !== 'string') return 'config.json is present but could not be read';
    if (fileText.trim() !== '') {
      const p = parseJsonText(fileText);
      if (p.error) return `config.json: ${jsonErrorWithoutText(p.error)}`;
    }
  }
  const raw = typeof envRaw === 'string' ? envRaw.trim() : '';
  if (raw !== '') {
    if (typeof envText !== 'string') return 'USAGE_SAVER_CONFIG names a file that could not be read';
    const p = parseJsonText(envText);
    if (p.error) return `USAGE_SAVER_CONFIG: ${jsonErrorWithoutText(p.error)}`;
  }
  return null;
}

// The policy problems that block every switch: a shipped file the profile needs is not available, or the
// user's overlay (<data>/policy.json) is present but unreadable, not JSON, rejected, or has any error.
// A partly applied overlay could have meant to change exactly these switches, so nothing is applied.
export function policyProblems({ resErrors = [], overlayListed = false, overlay = null }) {
  const out = [...resErrors];
  if (overlayListed && !overlay) out.push('policy.json: present but unreadable or not JSON');
  if (overlay && overlay.rejected) out.push(...(overlay.errors && overlay.errors.length ? overlay.errors : ['policy.json: rejected']));
  else if (overlay && Array.isArray(overlay.errors) && overlay.errors.length) out.push(...overlay.errors);
  return out;
}

// ---------------------------------------------------------------- heartbeat (PLAN M0.2, K11)

// <data>/state/<session>/mod.json: the mod of this session is alive (PLAN M0.2).
export function heartbeatPath(dataDir, sessionId) {
  return joinPath(dataDir, 'state', shortId(sessionId), 'mod.json');
}

// B9b review F9: the ids of the plugin's own keep-alive agent forks of a session (<data>/state/<session>/), which the
// SubagentStop command hook leaves out of its hidden-fork count.
export const KA_FORKS_FILE = 'ka-forks.json';

// B9b review F7: <data>/state/cold-pid-<pid>.json: a cold cut of this process lowered the window (written before it
// is lowered, `armed: false` once it is back), so a reload of the mod finds the plugin's own lowered value and
// puts the plugin's window back instead of taking it for a user's.
export function coldMarkerPath(dataDir, pid) {
  return joinPath(dataDir, 'state', `cold-pid-${shortId(pid)}.json`);
}
export function parseColdMarker(text) {
  let v = null;
  try {
    v = typeof text === 'string' ? JSON.parse(text) : null;
  } catch (e) {
    return null;
  }
  return isObj(v) && v.v === 1 && typeof v.window === 'string' && typeof v.armed === 'boolean' ? { pid: typeof v.pid === 'string' ? v.pid : null, armed: v.armed, window: v.window, prev: typeof v.prev === 'string' ? v.prev : null, at: typeof v.at === 'number' ? v.at : null } : null;
}

// <data>/state/mod-pid-<pid>.json: the same record keyed by the Claude Code process (CLAUDE_PID). The
// switches belong to the process, which outlives a session id (/clear, an in-process /resume), and a
// reload of the mod finds its earlier decisions here.
export function processHeartbeatPath(dataDir, pid) {
  return joinPath(dataDir, 'state', `mod-pid-${shortId(pid)}.json`);
}

// The heartbeat record. `decisions` from decideSwitches plus the outcome of each set.
// 0.4.1 item 7: `modVersion` is the version the running mod was built as (a constant of hooks/mod.mjs); `pluginVersion`
// what plugin.json said when the heartbeat was written (after an install it names the new files, not the code in memory).
// 0.5.0 WP5: `card` is what the heartbeat says of the session model's learned card: { key, class, classSource,
// priceSource }, words and a clipped id only (a field outside its set is dropped, the whole object when it has no key).
const CARD_KEY_RE = /^[A-Za-z0-9._:+-]{1,80}$/;
const CARD_WORDS = {
  class: ['r025', 'r05', 'r10', 'unknown'],
  classSource: ['user', 'learned', 'table', 'unknown-model', 'no-model', 'hint'],
  priceSource: ['user', 'learned', 'seed', 'none'],
};
export function heartbeatCard(card) {
  if (!isObj(card) || typeof card.key !== 'string' || !CARD_KEY_RE.test(card.key)) return null;
  const out = { key: card.key };
  for (const [k, words] of Object.entries(CARD_WORDS)) out[k] = words.includes(card[k]) ? card[k] : null;
  return out;
}

export function makeHeartbeat({ plan, pluginVersion = null, modVersion = null, engine = null, nowMs, window = null, windowSeen = null, card = null }) {
  const cardField = heartbeatCard(card);
  const switches = {};
  for (const d of plan.decisions || []) {
    const rec = { action: d.action };
    for (const k of ['value', 'source', 'note', 'result', 'rule']) if (d[k] !== undefined) rec[k] = d[k];
    switches[d.name] = rec;
  }
  return {
    heartbeat: HEARTBEAT_VERSION,
    plugin: 'usage-saver',
    pluginVersion,
    ...(modVersion ? { modVersion } : {}),
    engine,
    session: plan.sessionId || null,
    pid: plan.pid || null,
    procStart: plan.procStart || null,
    loadId: plan.loadId || null,
    at: new Date(nowMs).toISOString(),
    atMs: nowMs,
    events: MOD_EVENTS,
    reload: !!plan.reload,
    isInteractive: !!plan.isInteractive,
    profile: plan.profile || null,
    outcome: plan.outcome,
    skipReason: plan.skipReason || null,
    cell: plan.cell || null,
    model: plan.model || null,
    // 0.5.0 WP5 (D7a): the `[1m]` flag the session's model choice carried, only when set.
    ...(plan.modelOneM ? { oneM: true } : {}),
    // 0.5.0 WP5: the learned card of the session model (key, class and where it came from, price source), when it has one.
    ...(cardField ? { card: cardField } : {}),
    switches,
    window,
    // 0.5.0: the window Claude Code used at the start when the plugin set none: { tokens, source } or null.
    windowSeen,
    // 0.5.0: why the start observation failed ('timeout' | 'error' | 'shape'; the word only); absent when it did not.
    ...(plan.observeFailed ? { observeFailed: plan.observeFailed } : {}),
  };
}

// The switches in force by this plugin: { NAME: value } (set, re-set or kept, and not refused, failed or
// still pending). Takes the decisions (a list) or a heartbeat's `switches` ({ NAME: record }).
export function switchesInForce(decisions) {
  const list = Array.isArray(decisions) ? decisions : isObj(decisions) ? Object.entries(decisions).map(([name, d]) => ({ ...d, name })) : [];
  const out = {};
  for (const d of list) if (isObj(d) && OURS.has(d.action) && allowedSwitchValue(d.name, d.value) && !['denied', 'failed', 'not-set', 'pending'].includes(d.result)) out[d.name] = d.value;
  return out;
}

// The switches this plugin holds in force in OTHER processes, from their heartbeats ({ NAME: pid } for each
// value equal to `env`'s): a child Claude Code inherits its parent's environment, so such a value is the
// parent's decision, not the user's. `heartbeats`: [{ pid, hb, alive }] (alive false: the
// process is gone; null: unknown, counted as live).
export function otherProcessValues({ heartbeats = [], ownPid = null, env = {} }) {
  const out = {};
  for (const { pid, hb, alive } of heartbeats) {
    if (!isObj(hb) || alive === false || (ownPid && String(pid) === String(ownPid))) continue;
    const held = switchesInForce(hb.switches);
    for (const [name, value] of Object.entries(held)) if (env[name] === value && !out[name]) out[name] = String(pid);
  }
  return out;
}

// The order the session-start sets are made in (0.5.0 WP6): the compaction window where the profile sets one, then the
// TTL switch (both change what requests carry, so the earliest), then the rest in SWITCHES order. The decisions keep
// SWITCHES order (logs, heartbeat); only the set loop follows this list.
export const SET_ORDER = Object.freeze([
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL',
  ...SWITCHES.map((s) => s.name).filter((n) => n !== 'CLAUDE_CODE_AUTO_COMPACT_WINDOW' && n !== 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL'),
]);

// The label `decideSwitches` gives a switch whose variable was already set, applied after the fact (the heartbeat scan
// that finds the other process runs after the sets): a `respect` decision with source `env` whose name is in
// `inherited` ({ NAME: pid }, otherProcessValues) becomes `inherited`. Pure; every other decision is returned as it is.
export function tagInherited(decisions, inherited = {}, env = {}) {
  return (decisions || []).map((d) => (d && d.action === 'respect' && d.source === 'env' && inherited[d.name] ? { ...d, action: 'inherited', source: `process ${inherited[d.name]}`, value: envValue(d.name, env[d.name]) } : d));
}

// Field 22 of /proc/<pid>/stat (the process start time in clock ticks since boot), or null: with the pid it
// names one process, so a reused pid is told apart. The command name (field 2) may hold
// spaces and parentheses, so fields are counted after its last `)`.
export function procStartOf(statText) {
  if (typeof statText !== 'string') return null;
  const close = statText.lastIndexOf(')');
  if (close < 0) return null;
  const f = statText.slice(close + 1).trim().split(/\s+/);
  const v = f[19];
  return typeof v === 'string' && /^\d+$/.test(v) ? v : null;
}

// A heartbeat that shows the mod of THIS process is alive (for the SessionStart check):
//   pid        CLAUDE_PID of the hook (the same process as the mod); null when the hook has none
//   procStart  that process's start time (procStartOf), or null where /proc cannot tell
//   sinceMs    when the hook started: at `startup` and `resume` the record must be newer (a pid can be
//              reused), unless both start times are known and equal: then it is this very process
export function heartbeatAlive(hb, { pid = null, procStart = null, sessionId = null, source = null, sinceMs = null, slackMs = 2000 } = {}) {
  if (!isObj(hb) || hb.heartbeat !== HEARTBEAT_VERSION || typeof hb.atMs !== 'number') return false;
  const fresh = typeof sinceMs === 'number' && Number.isFinite(sinceMs) ? hb.atMs >= sinceMs - slackMs : true;
  if (pid) {
    if (String(hb.pid) !== String(pid)) return false;
    if (procStart !== null && hb.procStart !== null && hb.procStart !== undefined) return String(hb.procStart) === String(procStart);
    return source === 'startup' || source === 'resume' ? fresh : true;
  }
  return hb.session === sessionId && fresh;
}

export function parseHeartbeat(text) {
  const p = parseJsonText(text);
  return isObj(p.value) && p.value.heartbeat === HEARTBEAT_VERSION ? p.value : null;
}

// usage-saver policy engine (PLAN §3): one table of knobs, looked up per cell of model × agent kind ×
// effort × live context. Pure functions only: no imports, no I/O, no clock. The hooks, the mod and the
// CLI read the files and pass their parsed JSON in.
//
// A knob's value for a cell, later wins:
//   1. built-in constant: config/defaults.json at the knob's path (the conservative branch)
//   2. the profile's shipped rules: standard = policy.standard.json; strong = standard + policy.strong.json
//   3. the user's config: an explicit key in config.json / USAGE_SAVER_CONFIG (all cells), then
//      rules.byModel (one family or model id)
//   4. the user's overlay rules, <data>/policy.json (per cell, appended in file order)
//   5. constraints that no rule can lift (stub-scope)
// Effort, thinking settings and the model are read-only dimensions of a cell, never knobs: a policy
// that names one in `set` is rejected whole. 0.5.0 never changes effort: the plugin has no effort governor.

export const PROFILES = ['off', 'standard', 'strong', 'safe'];
export const DEFAULT_PROFILE = 'standard';
// The shipped policy files each profile stacks, in order. `off`: no rules, and nothing acts. `safe` (B8,
// PLAN §9 R1/R2): STANDARD's values for the class A components (inert on failure: rules text, Bash spill and
// noise folding, Read shaping, the background switches, telemetry; since 0.5.0 STANDARD and safe set no
// compaction window: STRONG or a rule the user writes does), with every class B knob held at its off value by
// SAFE_CONSTRAINTS, which no explicit key or overlay rule can lift.
export const PROFILE_LAYERS = { off: [], standard: ['standard'], strong: ['standard', 'strong'], safe: ['standard'] };
export const POLICY_FILES = { standard: 'policy.standard.json', strong: 'policy.strong.json' };

export const KINDS = ['main-interactive', 'main-headless', 'subagent-oneshot', 'subagent-resumed', 'subagent-background', 'teammate'];
// The coarse group config `kinds` switches on or off.
export const KIND_GROUP = {
  'main-interactive': 'main',
  'main-headless': 'main',
  'subagent-oneshot': 'subagent',
  'subagent-resumed': 'subagent',
  'subagent-background': 'subagent',
  teammate: 'teammate',
};
export const KIND_GROUPS = ['main', 'subagent', 'teammate'];
export const FAMILIES = ['fable', 'mythos', 'opus', 'sonnet', 'haiku'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Price classes, named by the cache-read price as a share of the input price (0.025, 0.05, 0.1).
export const PRICE_CLASSES = ['r025', 'r05', 'r10'];
// 0.5.0 WP5 D2: the class of a model nothing is known about yet (no seed entry, no user entry, no validated card): not a
// price class and no guess. Class rules wait; every class-free rule acts. A key leaves it as soon as a table entry, a
// user entry or a learned card gives a class. `when.class` accepts it (CELL_CLASSES); a `models` entry may not (PRICE_CLASSES).
export const SAFEST_CLASS = 'unknown';
export const CELL_CLASSES = [...PRICE_CLASSES, SAFEST_CLASS];

// Live context and length bands (PLAN T2). The ids are safe to type in a shell (no <, >, =): a band typed
// as `>700k` in a slash command would be eaten as a redirection. The earlier spellings
// (`<50k`, `>700k`, `<=10`, `>300`) and the PLAN's en dash and ≤ stay accepted on input, as aliases.
export const CTX_BANDS = [
  { id: '0-50k', below: 50000, aliases: ['<50k'] },
  { id: '50-100k', below: 100000 },
  { id: '100-200k', below: 200000 },
  { id: '200-400k', below: 400000 },
  { id: '400-700k', below: 700000 },
  { id: '700k+', below: Infinity, aliases: ['>700k'] },
];
export const REQ_BANDS = [
  { id: '0-10', upTo: 10, aliases: ['<=10'] },
  { id: '11-30', upTo: 30 },
  { id: '31-100', upTo: 100 },
  { id: '101-300', upTo: 300 },
  { id: '300+', upTo: Infinity, aliases: ['>300'] },
];

// The closed list of knobs (PLAN T4, §4, project decision). Each: type and allowed values, scope,
// when it is evaluated, and the build step whose mechanism consumes it (none acts before that step).
// int knobs with `nullOff` take null for "off / not set" or a value in [min, max]; `prefixes` knobs take literal
// line prefixes; before that review, `regex` knobs took a
// pattern that compiles, stays under `maxLength`, cannot match an empty line and has no construct that
// can backtrack without bound (a quantified group holding a quantifier, a back-reference).
// (B1 review F9: the two minChars knobs take any positive count, so every 0.2.x spill/outline value
// migrates as it was.)
export const KNOBS = {
  'rules.level': { type: 'enum', values: ['lite', 'full', 'strong'], scope: 'agent and main session', evaluated: 'agent start, again once after its compaction', step: 'B2' },
  'rules.strongLines': { type: 'list', values: ['tools', 'tools-middle', 'scope'], scope: 'agent and main session', evaluated: 'agent start', step: 'B2' },
  'rules.longAgentLines': {
    type: 'list',
    values: ['patch-data-files', 'save-rerun-scripts', 'no-bash-description', 'lean-one-off-scripts', 'notes-once-cite-path', 'no-code-repeated-in-prose'],
    scope: 'agent and main session',
    evaluated: 'agent start',
    step: 'B2',
  },
  'rules.pack': { type: 'enum', values: ['none', 'hunter-v2'], scope: 'agent and main session', evaluated: 'agent start', step: 'B2' },
  // 0.4.0 item 9: role lines (config/rules/roles.txt): the lead's shared-brief line (0.4.1 item 8: no shipped profile
  // sends it; kept valid for user overlays), the teammate's one-message line.
  'rules.roleLines': { type: 'list', values: ['lead-shared-brief', 'teammate-one-message'], scope: 'agent and main session', evaluated: 'agent start', step: '0.4.0' },
  // 0.5.0 WP7 W4: the code lines (config/rules/code-min.txt): three notes that ask for no unrequested code and for what
  // exists before new code; never sent to a pack cell. `safe` keeps it off.
  'rules.code': { type: 'enum', values: ['off', 'min'], scope: 'agent and main session', evaluated: 'agent start, again once after its compaction', step: '0.5.0' },
  // (0.5.0: not set by STANDARD or safe; STRONG and the user's own rules may set it. null = left to Claude Code.)
  'window.tokens': { type: 'int', min: 100000, max: 1000000, nullOff: true, scope: 'session floor; agent', evaluated: 'session.start (floor = lowest any cell wants); each auto-compaction trigger', step: 'B4' },
  'compaction.instructions': { type: 'bool', scope: 'agent', evaluated: 'each compaction (PreCompact hook)', step: 'B7' },
  'compaction.onAuto': { type: 'enum', values: ['native', 'stub', 'cliff'], scope: 'agent', evaluated: 'each compaction', step: 'B7' },
  'compaction.onCold': { type: 'enum', values: ['off', 'results', 'results+bodies+thinking'], scope: 'agent', evaluated: 'a continued session whose cache lapsed', step: 'B9c' },
  'compaction.keepRecentRequests': { type: 'int', min: 1, max: 100, scope: 'agent', evaluated: 'each compaction', step: 'B7' },
  'compaction.minFreedShare': { type: 'number', min: 0.35, max: 0.95, scope: 'agent', evaluated: 'each compaction', step: 'B7' },
  // 0.4.0 item 6: after a native compaction the keep-file and the user's constraint sentences are re-attached.
  'compaction.reattach': { type: 'bool', scope: 'agent', evaluated: 'after each native compaction (SessionStart compact)', step: '0.4.0' },
  // 0.4.0 item 8: the plugin's own cuts (stub, cold cut) wait for the reply to a tool round when there is room.
  'compaction.cutAfterReply': { type: 'bool', scope: 'agent', evaluated: 'each automatic compaction', step: '0.4.0' },
  // 0.4.0 item 8 (probed): a native automatic compaction right after a tool round is skipped once when there is room.
  'compaction.skipAfterToolRound': { type: 'bool', scope: 'agent', evaluated: 'each automatic compaction', step: '0.4.0' },
  // 0.5.0 STRONG step guard: with a price step known for the session model, the window the plugin asks for is the step plus 25000
  // (lib/lifecycle.mjs stepGuardWindow); the user's own window still wins
  'window.stepGuard': { type: 'enum', values: ['off', 'on'], scope: 'session (main)', evaluated: 'session.start', step: '0.5.0' },
  // 0.5.0 a cap on the size of the skill listing in the first prompt (`SLASH_COMMAND_TOOL_CHAR_BUDGET`, the second named exception of
  // the hard rule): null = off (every shipped profile); skills past the cap are listed by name only or left out, as Claude Code does
  'prefix.skillChars': { type: 'int', min: 8000, max: 200000, nullOff: true, scope: 'session (main)', evaluated: 'session.start', step: '0.5.0' },
  'prefix.toolDiet': { type: 'enum', values: ['off', 'defer', 'keep-list'], scope: 'agent', evaluated: "before the agent's first request", step: 'B6' },
  'prefix.skillListing': { type: 'enum', values: ['keep', 'names-only', 'drop'], scope: 'agent', evaluated: "before the agent's first request", step: 'B6' },
  // 0.4.1 item 1: claude.ai connector servers an agent does not keep leave its tools, its deferred listing and its
  // instruction block (agents only, never the main session). Opt-in since 0.5.0 (no shipped profile sets it); kept
  // when the spawn text names the server or its tool token, a loop called it, prefix.keepTools covers it or the
  // agent's definition names it; spawn not seen: kept.
  'prefix.agentConnectors': { type: 'enum', values: ['keep', 'drop-unmentioned'], scope: 'agent', evaluated: "before the agent's first request", step: '0.4.1' },
  'shape.bash.minChars': { type: 'int', min: 1, max: 100000000, scope: 'request', evaluated: 'when a result arrives', step: 'B3' },
  'shape.bash.tight': { type: 'bool', scope: 'request', evaluated: 'when a result arrives', step: 'B3' },
  // Lines a spill summary keeps under their own cap (G5): literal line prefixes, after leading blanks (B3 review
  // F6: no user pattern runs through RegExp); the default is 0.2.x's `POC:` / `CONTROL:`.
  'shape.bash.markers': { type: 'prefixes', scope: 'request', evaluated: 'when a result arrives', step: 'B3' },
  'shape.noise': { type: 'bool', scope: 'request', evaluated: 'when a result arrives', step: 'B3' },
  'shape.read.minChars': { type: 'int', min: 1, max: 100000000, scope: 'request', evaluated: 'when a Read is asked', step: 'B3' },
  'shape.read.code': { type: 'bool', scope: 'request', evaluated: 'when a Read is asked', step: 'B3' },
  'background.suggestions': { type: 'enum', values: ['keep', 'off'], scope: 'session', evaluated: 'session.start', step: 'B4' },
  'background.awayRecap': { type: 'enum', values: ['keep', 'off'], scope: 'session', evaluated: 'session.start', step: 'B4' },
  'background.countdown': { type: 'enum', values: ['keep', 'off'], scope: 'session', evaluated: 'session.start', step: 'B4' },
  'ttl.session': { type: 'enum', values: ['keep', '1h', '5m'], scope: 'session', evaluated: 'session.start', step: 'B4' },
  // 0.5.0: the cache lifetime of the MAIN conversation (and, with it, the helpers'). Off everywhere by default: a 5-minute
  // cache is cheaper to write but is paid again whenever a run starts or pauses more than 5 minutes after the last request.
  // `auto` takes 5m only for a headless run that continues a batch of recent runs of the same folder and model.
  'ttl.main': { type: 'enum', values: ['keep', '5m', '1h', 'auto'], scope: 'session', evaluated: "session.start (auto: from this data folder's records of earlier headless runs)", step: '0.5.0' },
  // 0.4.0 item 1: no agent progress-summary requests (CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES=1).
  'background.progressSummaries': { type: 'enum', values: ['keep', 'off'], scope: 'session', evaluated: 'session.start', step: '0.4.0' },
  // 0.4.0 item 2: the request carries no mid-conversation system rows (CLAUDE_CODE_MODEL_CAPABILITIES=-mid_conv_system,
  // the one value the hard rule's exception allows, written only when the variable is unset).
  'cache.midConvSystem': { type: 'enum', values: ['keep', 'off'], scope: 'session', evaluated: 'session.start', step: '0.4.0' },
  // 0.4.0 item 3: two or more subagents started in one message run in the foreground (run_in_background absent -> false).
  'foreground.fanOut': { type: 'bool', scope: 'request', evaluated: 'when a loop starts two or more unnamed subagents in one message', step: '0.4.0' },
  // 0.4.0 item 4: a subagent's own background Bash runs in the foreground when its cache TTL is 1h.
  'foreground.agentBash': { type: 'bool', scope: 'agent', evaluated: 'when a subagent asks for a background Bash command (run in the foreground for at most 600 s, the Bash tool\'s foreground maximum: past it Claude Code moves the command to the background)', step: '0.4.0' },
  // D9: the per-agent TTL flip is left out of the build; the knob states it in the table.
  'ttl.perAgent': { type: 'enum', values: ['off'], scope: 'agent', evaluated: '-', step: 'not built (D9)' },
  'resume.adviceMinContext': { type: 'int', min: 10000, max: 2000000, nullOff: true, scope: 'request', evaluated: 'when the lead messages or resumes the agent', step: 'B9' },
  // 0.4.1 item 3: `with-handoff` refuses only when the agent declared `Handoff file: <path>` and that file exists;
  // `true` refuses without one too (STRONG).
  'resume.refuseOnce': { type: 'enum', values: [false, true, 'with-handoff'], scope: 'request', evaluated: 'when the lead messages or resumes the agent', step: 'B9' },
  // 0.4.0 item 10a: a WARM idle agent at or above this context gets one advice line when the lead messages it.
  'resume.warmAdviceMinContext': { type: 'int', min: 10000, max: 2000000, nullOff: true, scope: 'request', evaluated: 'when the lead messages an idle agent', step: '0.4.0' },
  'resume.refuseMinContext': { type: 'int', min: 50000, max: 2000000, scope: 'request', evaluated: 'when the lead messages or resumes the agent', step: 'B9' },
  // B9 review F16: a message whose text starts with one of these literal prefixes is never refused (the
  // advice line still rides on it); an empty list exempts none.
  'resume.refuseExemptPrefixes': { type: 'prefixes', allowEmpty: true, scope: 'request', evaluated: 'when the lead messages or resumes the agent', step: 'B9' },
  'rotate.adviceAtContext': { type: 'int', min: 10000, max: 2000000, nullOff: true, scope: 'request', evaluated: 'at turn end', step: 'B9' },
  'rotate.adviceAtRequests': { type: 'int', min: 1, max: 100000, nullOff: true, scope: 'request', evaluated: 'at turn end', step: 'B9' },
  // G3: one neutral note to the running agent when its context passes this size (once per agent and size).
  // B9: null (off), a size, or an ascending list of up to 4 sizes (STRONG: 250k and 400k, PLAN K9).
  'rotate.noteAtContext': { type: 'ints', min: 10000, max: 2000000, maxItems: 4, nullOff: true, scope: 'agent', evaluated: 'after each request of the agent', step: 'B9' },
  // B9 (LIFECYCLE A7): one advice line on an Agent call whose prompt names existing files of this many tokens.
  'spawn.noteAtFileTokens': { type: 'int', min: 10000, max: 2000000, nullOff: true, scope: 'request', evaluated: 'when a loop spawns an agent (its own cell)', step: 'B9' },
  'keepalive.enabled': { type: 'bool', scope: 'agent', evaluated: 'each idle period', step: 'B9b' },
  'keepalive.maxPings': { type: 'int', min: 0, max: 8, scope: 'agent', evaluated: 'each idle period', step: 'B9b' },
  'keepalive.minContext': { type: 'int', min: 0, max: 2000000, scope: 'agent', evaluated: 'each idle period', step: 'B9b' },
};
export const KNOB_PATHS = Object.keys(KNOBS);

// Names that select a model, effort or thinking: never a knob, never assignable by any policy.
const FORBIDDEN_SEGMENT = /effort|model|thinking|budget|reasoning/i;
export function isForbiddenName(path) {
  return typeof path === 'string' && path.split('.').some((seg) => FORBIDDEN_SEGMENT.test(seg));
}

// Constraints applied after every rule (PLAN §4 S5a): a stub does not survive a subagent's in-process
// resume (a probe run), so resumed and background subagents always keep the native summary.
export const CONSTRAINTS = [
  { id: 'stub-scope', knob: 'compaction.onAuto', kinds: ['subagent-resumed', 'subagent-background'], value: 'native' },
];

// Safe mode (B8; PLAN §9 R1 class B = can change what the model can do or see): under profile `safe` these
// knobs keep their off value whatever a rule, an explicit key or the overlay says. Class B outside the
// knobs (spawn guard, the hooks-only Read refusal) is switched off in code
// (core.safeMode). Compaction instructions are class B in R1 (they change what a summary keeps), so off
// here although PLAN A2's SAFE column lists them on (R1 is the definition the B8 brief names).
export const SAFE_CONSTRAINTS = Object.freeze([
  { knob: 'rules.code', value: 'off' },
  { knob: 'prefix.toolDiet', value: 'off' },
  { knob: 'prefix.skillListing', value: 'keep' },
  { knob: 'prefix.agentConnectors', value: 'keep' },
  { knob: 'compaction.instructions', value: false },
  { knob: 'compaction.onAuto', value: 'native' },
  { knob: 'compaction.onCold', value: 'off' },
  { knob: 'keepalive.enabled', value: false },
  { knob: 'resume.refuseOnce', value: false },
  { knob: 'resume.adviceMinContext', value: null },
  { knob: 'rotate.adviceAtContext', value: null },
  { knob: 'rotate.adviceAtRequests', value: null },
  { knob: 'rotate.noteAtContext', value: null },
  { knob: 'spawn.noteAtFileTokens', value: null },
  { knob: 'ttl.session', value: 'keep' },
  { knob: 'ttl.main', value: 'keep' },
  // 0.4.0: the switch that drops the advisor tool, the tool-call rewrites, the re-attach, the compaction timing and the
  // warm-agent advice are class B (they change what the model sees or what a call does).
  { knob: 'cache.midConvSystem', value: 'keep' },
  { knob: 'foreground.fanOut', value: false },
  { knob: 'foreground.agentBash', value: false },
  { knob: 'compaction.reattach', value: false },
  { knob: 'compaction.cutAfterReply', value: false },
  { knob: 'compaction.skipAfterToolRound', value: false },
  { knob: 'resume.warmAdviceMinContext', value: null },
  // 0.5.0: the step guard moves the compaction window (earlier compaction), so it is class B too
  { knob: 'window.stepGuard', value: 'off' },
  // 0.5.0: the skill listing cap changes what the model is told about skills (class B)
  { knob: 'prefix.skillChars', value: null },
]);

// Conditions a rule may use (PLAN T3; `teams` for rule 5, `pack` for a pack's targeting, `model` for one id,
// `name` for an agent's name, G6). `agentType` is a regex on the agent's type (subagent type),
// `name` a regex on its name (a teammate's name, a named subagent's name). 0.4.1 item 4: `packEnabled` holds when
// the pack is switched on in the config (rules.packs.<pack>.enabled), whatever its targeting says. 0.4.1 review
// (Opus F7): `hunterEvidence` (true / false) holds when the agent shows it belongs to the hunter workflow beyond its
// name: a `hunter-*` type, or a spawn text that names a hunter agent, the hunter skill or a bug bounty
// (hunterTextEvidence); an agent whose spawn text is unknown matches neither value.
export const WHEN_KEYS = ['class', 'family', 'model', 'kind', 'effort', 'ctx', 'requests', 'agentType', 'name', 'teams', 'pack', 'packEnabled', 'hunterEvidence'];
export const PACKS = ['hunter'];

// Whether a spawn text names the hunter workflow: a hunter agent type, the hunter skill, a bug bounty (the hunter
// skill's prompts say "a hunter-finder on an authorized <program> bug bounty hunt"). The first 200,000 chars.
export const HUNTER_TEXT_RE = /\bhunter-(?:finder|verifier|critic|preparer|reporter|re|prompt-engineer)\b|\bhunter skill\b|\bbug[\s_-]?bount(?:y|ies)\b/i;
export function hunterTextEvidence(text) {
  return typeof text === 'string' && HUNTER_TEXT_RE.test(text.slice(0, 200000));
}

// ---------------------------------------------------------------- small helpers

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

export function getPath(obj, path) {
  let cur = obj;
  for (const seg of path.split('.')) {
    if (!isObj(cur) || !has(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

export function setPath(obj, path, value) {
  const segs = path.split('.');
  let cur = obj;
  for (const seg of segs.slice(0, -1)) {
    if (!isObj(cur[seg])) cur[seg] = {};
    cur = cur[seg];
  }
  cur[segs[segs.length - 1]] = value;
  return obj;
}

export function deletePath(obj, path) {
  const segs = path.split('.');
  const stack = [];
  let cur = obj;
  for (const seg of segs.slice(0, -1)) {
    if (!isObj(cur) || !has(cur, seg)) return false;
    stack.push([cur, seg]);
    cur = cur[seg];
  }
  if (!isObj(cur) || !has(cur, segs[segs.length - 1])) return false;
  delete cur[segs[segs.length - 1]];
  // Drop the objects the deletion left empty.
  for (let i = stack.length - 1; i >= 0; i--) {
    const [parent, seg] = stack[i];
    if (isObj(parent[seg]) && Object.keys(parent[seg]).length === 0) delete parent[seg];
    else break;
  }
  return true;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------- user patterns
//
// No pattern the user writes is ever run through JS RegExp. Rule conditions (`agentType`, `name`), the
// packs' and the exclusions' patterns use this matcher over a safe subset:
//   anchors `^` (at an alternative's start) and `$` (at its end); literal characters; escaped literals (`\`
//   before a character that is not a letter or digit: `\.`, `\-`, `\|`, `\\` ...); character classes `[...]`
//   (characters, ranges `a-z`, a leading `^` negates, escaped `\]`, `\\`, `\-`); `.`; `.*`, `.+`; and
//   top-level alternation `a|b|c`.
// Anything else (groups, `?`, `{n,m}`, a quantifier after anything but `.`, letter escapes such as `\d`,
// look-arounds, back-references) is refused with the reason; a refused pattern matches nothing. A match is a
// simulation of the pattern's states over the subject (a set of positions, advanced one character at a time):
// no backtracking, O(subject x pattern) whatever the pattern. Subjects are cut to SUBJECT_MAX characters; an
// alternative may hold at most MAX_UNBOUNDED `.*` / `.+` (the earlier slow shapes stay refused).
export const MAX_UNBOUNDED = 2;
export const SUBJECT_MAX = 64;
export const PATTERN_MAX = 200;
export function clipSubject(s) {
  return typeof s === 'string' && s.length > SUBJECT_MAX ? s.slice(0, SUBJECT_MAX) : s;
}

const isAlnum = (c) => /[A-Za-z0-9]/.test(c);

// The compiled pattern { alts: [{ start, end, tokens }] } or { error }. A token is { t: 'c', c } (a
// character), { t: 'set', neg, items: [[lo, hi]] } (a class), { t: 'any' }, { t: 'star' } (.*), { t: 'plus' } (.+).
export function compilePattern(src) {
  if (typeof src !== 'string' || src === '') return { error: 'expected a non-empty pattern' };
  if (src.length > PATTERN_MAX) return { error: `longer than ${PATTERN_MAX} characters` };
  const alts = [];
  let cur = { start: false, end: false, tokens: [] };
  let unbounded = 0;
  const fail = (msg, at) => ({ error: `${msg} at position ${at + 1} (allowed: literals, \\-escaped punctuation, [classes], ., .*, .+, ^ and $ at the ends, top-level a|b)` });
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '|') {
      alts.push(cur);
      cur = { start: false, end: false, tokens: [] };
      unbounded = 0;
      continue;
    }
    if (cur.end) return fail('`$` only at the end of an alternative', i - 1);
    if (ch === '^') {
      if (cur.tokens.length || cur.start) return fail('`^` only at the start of an alternative', i);
      cur.start = true;
      continue;
    }
    if (ch === '$') {
      if (i + 1 < src.length && src[i + 1] !== '|') return fail('`$` only at the end of an alternative', i);
      cur.end = true;
      continue;
    }
    if (ch === '\\') {
      const n = src[i + 1];
      if (n === undefined) return fail('a trailing backslash', i);
      if (isAlnum(n)) return fail(`the escape \\${n} (letter and digit escapes are not in the subset)`, i);
      cur.tokens.push({ t: 'c', c: n });
      i++;
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      const neg = src[j] === '^';
      if (neg) j++;
      const items = [];
      let closed = false;
      let first = true;
      while (j < src.length) {
        let c = src[j];
        if (c === ']' && !first) {
          closed = true;
          break;
        }
        if (c === '\\') {
          const n = src[j + 1];
          if (n === undefined || isAlnum(n)) return fail('a letter or digit escape in a class', j);
          c = n;
          j++;
        } else if (c === '[') return fail('`[` inside a class', j);
        let hi = c;
        if (src[j + 1] === '-' && src[j + 2] !== undefined && src[j + 2] !== ']') {
          hi = src[j + 2];
          if (hi === '\\') {
            const n = src[j + 3];
            if (n === undefined || isAlnum(n)) return fail('a letter or digit escape in a class', j + 2);
            hi = n;
            j++;
          }
          if (hi < c) return fail('a range out of order', j);
          j += 2;
        }
        items.push([c, hi]);
        first = false;
        j++;
      }
      if (!closed || items.length === 0) return fail('an unclosed or empty class', i);
      cur.tokens.push({ t: 'set', neg, items });
      i = j;
      continue;
    }
    if (ch === '.') {
      const q = src[i + 1];
      if (q === '*' || q === '+') {
        if (++unbounded > MAX_UNBOUNDED) return fail(`more than ${MAX_UNBOUNDED} .* / .+ in one alternative`, i);
        cur.tokens.push({ t: q === '*' ? 'star' : 'plus' });
        i++;
      } else cur.tokens.push({ t: 'any' });
      continue;
    }
    if ('*+?{}()'.includes(ch)) return fail(`\`${ch}\` (only .* and .+ repeat; no groups, ? or {n,m})`, i);
    cur.tokens.push({ t: 'c', c: ch });
  }
  alts.push(cur);
  if (alts.some((a) => !a.start && !a.end && a.tokens.length === 0)) return { error: 'an empty alternative (a stray `|`)' };
  return { alts };
}

const charOk = (tok, c) => {
  if (tok.t === 'any' || tok.t === 'star' || tok.t === 'plus') return true;
  if (tok.t === 'c') return tok.c === c;
  const inSet = tok.items.some(([lo, hi]) => c >= lo && c <= hi);
  return tok.neg ? !inSet : inSet;
};

// Whether one alternative matches `s` (search: anywhere, unless anchored; `full`: the whole subject).
function altMatch(alt, s, full) {
  const toks = alt.tokens;
  const m = toks.length;
  const anchoredStart = alt.start || full;
  const anchoredEnd = alt.end || full;
  // State k = "the next token to match is k"; a `star` may be skipped (closure); state m = matched all.
  // Two buffers swapped per character: no allocation in the loop.
  let states = new Uint8Array(m + 1);
  let next = new Uint8Array(m + 1);
  const close = (set) => {
    for (let k = 0; k < m; k++) if (set[k] && toks[k].t === 'star') set[k + 1] = 1;
  };
  states[0] = 1;
  close(states);
  if (states[m] && (!anchoredEnd || s.length === 0)) return true;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    next.fill(0);
    for (let k = 0; k < m; k++) {
      if (!states[k]) continue;
      const tok = toks[k];
      if (tok.t === 'star') next[k] = 1;
      else if (tok.t === 'plus') {
        next[k] = 1;
        next[k + 1] = 1;
        // after one character, `.+` behaves as `.*`: stay (k) or move on (k + 1)
      } else if (charOk(tok, c)) next[k + 1] = 1;
    }
    // `.+` that consumed a character may also be left (handled by next[k + 1]); stars close.
    if (!anchoredStart) next[0] = 1;
    close(next);
    const t = states;
    states = next;
    next = t;
    if (states[m] && (!anchoredEnd || i === s.length - 1)) return true;
  }
  return false;
}

// Whether the compiled pattern matches `subject` (cut to SUBJECT_MAX). `full`: the pattern must cover the
// whole subject (every alternative anchored at both ends).
export function patternMatch(compiled, subject, { full = false, uncut = false } = {}) {
  if (!compiled || !compiled.alts || typeof subject !== 'string') return false;
  // `uncut` (test seam): the whole subject, to show the bound does not rest on the cut.
  const s = uncut ? subject : clipSubject(subject);
  return compiled.alts.some((a) => altMatch(a, s, full));
}

// null when `src` is a pattern the plugin runs, else the reason. `allowEmptyMatch` for conditions and filters,
// which may match anything; without it a pattern that matches an empty line is refused (a marker could not).
// B6 review F3/F11: a pattern that is one alternation group (`^(a|b)$`, `^(?:a|b)$`, `(a|b)`; 0.2.x configs
// spelled the hunter roles this way), with at most a plain prefix and suffix around it (`^(scratch|tmp)-.*$`),
// is read as the alternation it means: the prefix and suffix go to each alternative (`^a$|^b$`,
// `^scratch-.*$|^tmp-.*$`), which is exactly the same set of matches. Only one group, holding no other group;
// prefix and suffix without `(`, `)`, `|` or a class, no quantifier on the group; anything else is returned as written (and then accepted
// or refused by the subset as before).
export function rewriteAlternationGroup(src) {
  if (typeof src !== 'string') return src;
  const m = /^([^()|[\]\\]*)\((?:\?:)?([\s\S]*)\)([^()|[\]\\]*)$/.exec(src);
  if (!m) return src;
  // A quantifier right after the group repeats the group: distributing it would change the matches.
  if (/^[*+?{]/.test(m[3])) return src;
  const inner = m[2];
  const alts = [];
  let cur = '';
  let inClass = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '\\') {
      cur += ch + (inner[i + 1] || '');
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      cur += ch;
      continue;
    }
    if (ch === '[') inClass = true;
    else if (ch === '(' || ch === ')') return src;
    else if (ch === '|') {
      alts.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (inClass) return src;
  alts.push(cur);
  if (alts.length < 2 || alts.some((a) => a === '')) return src;
  return alts.map((a) => `${m[1]}${a}${m[3]}`).join('|');
}

export function checkSafeRegex(src, maxLength = PATTERN_MAX, { allowEmptyMatch = false } = {}) {
  if (typeof src !== 'string' || src === '') return 'expected a non-empty pattern';
  if (src.length > maxLength) return `longer than ${maxLength} characters`;
  const c = compilePattern(src);
  if (c.error) return c.error;
  if (!allowEmptyMatch && patternMatch(c, '')) return 'matches an empty line';
  return null;
}
export const checkPattern = checkSafeRegex;

// `src` tested against `subject` (cut to SUBJECT_MAX), the compiled pattern and the answer cached per
// process. A pattern outside the subset matches nothing.
const RE_CACHE = new Map();
const TEST_CACHE = new Map();
const CACHE_MAX = 4096;
export function regexTest(src, subject, opts) {
  if (typeof src !== 'string' || src === '' || typeof subject !== 'string') return false;
  const full = !!(opts && opts.full);
  const subj = clipSubject(subject);
  const k = `${full ? 'F' : 'S'}${src}\u0000${subj}`;
  const hit = TEST_CACHE.get(k);
  if (hit !== undefined) return hit;
  let c = RE_CACHE.get(src);
  if (c === undefined) {
    c = compilePattern(src);
    if (c.error) c = null;
    if (RE_CACHE.size >= CACHE_MAX) RE_CACHE.clear();
    RE_CACHE.set(src, c);
  }
  const ok = c ? patternMatch(c, subj, { full }) : false;
  if (TEST_CACHE.size >= CACHE_MAX) TEST_CACHE.clear();
  TEST_CACHE.set(k, ok);
  return ok;
}
// Test seam: how many (pattern, subject) answers are cached.
export function regexCacheSize() {
  return TEST_CACHE.size;
}

// Literal line prefixes (knob shape.bash.markers, B3 review F6): 1-20 entries of 1-40 printable characters.
export function checkPrefixes(value, allowEmpty = false) {
  if (!Array.isArray(value) || (value.length === 0 && !allowEmpty) || value.length > 20) return `expected a list of ${allowEmpty ? '0' : '1'}-20 line prefixes`;
  for (const v of value) if (typeof v !== 'string' || v.length < 1 || v.length > 40 || /[\u0000-\u001f\u007f]/.test(v)) return `"${String(v).slice(0, 40)}" is not a prefix of 1-40 printable characters`;
  return null;
}

// ---------------------------------------------------------------- models and price classes

// A model id as Claude Code, a gateway, Bedrock or Vertex spell it, reduced to the first-party id:
// `us.anthropic.claude-opus-4-8-v1:0` / `claude-opus-4-8@20260101` / `claude-opus-5-5[1m]` / a gateway's
// `vendor/claude-opus-4-8` / an inference-profile ARN that carries the id (the last path segment is the id;
// an application inference profile carries none, so it reduces to its own profile id). Syntactic only: this is
// the KEY normaliser (cell.model, price and card keys); `resolveModelId` is the table lookup (WP5 D7).
export function normalizeModelId(model) {
  if (typeof model !== 'string') return null;
  let m = model.trim().toLowerCase();
  if (m === '') return null;
  m = m.replace(/\[[^\]]*\]$/, '');
  const clean = (s) => s.replace(/^(?:[a-z]{2,8}(?:-[a-z]{2,8})?\.)?anthropic\./, '').replace(/@.*$/, '').replace(/-v\d+(?::\d+)?$/, '').replace(/-\d{8}$/, '');
  const segs = m.split('/');
  const last = clean(segs[segs.length - 1]);
  // `claude-opus-5-5/latest`: a last segment that names no model while an earlier one is a Claude id is the id
  // (review F10; two unknown models with the same last segment still share a key)
  if (last !== '' && !/(fable|mythos|opus|sonnet|haiku)/.test(last)) {
    for (let i = segs.length - 2; i >= 0; i--) {
      const s = clean(segs[i]);
      if (/^claude-(?:fable|mythos|opus|sonnet|haiku)-\d/.test(s)) return s;
    }
  }
  return last || null;
}

// True when the raw model string carries Claude Code's 1M suffix (`[1m]`; it strips `[2m]` the same way).
export const hasOneM = (model) => typeof model === 'string' && /\[[12]m\]\s*$/i.test(model.trim());

// The table key a model id stands for, for SEED lookups only (class, price, window, stub gate): the normalised id
// when the table has it; else the LONGEST table key contained in it as a whole word whose next characters do not
// continue a version (`-<digit>` other than a date, or a digit), so `my-claude-opus-5-5-deploy` is Opus 5.5 but
// `claude-opus-5-6`, `claude-sonnet-6` and `claude-fable-5-3` never map onto an older model; else the normalised id.
// Never a key of anything the plugin stores (cards, records): those keep the normalised id (WP5 T5).
export function resolveModelId(model, table) {
  const id = normalizeModelId(model);
  if (!id || !isObj(table) || has(table, id)) return id;
  let best = null;
  for (const key of Object.keys(table)) {
    if (key.length >= id.length || (best && key.length <= best.length)) continue;
    for (let at = id.indexOf(key); at >= 0; at = id.indexOf(key, at + 1)) {
      const before = at === 0 ? '' : id[at - 1];
      const after = id.slice(at + key.length);
      if (/[a-z0-9]/.test(before) || (after !== '' && !/^[^a-z0-9]/.test(after))) continue;
      if (/^[-._]\d/.test(after) && !/^-\d{8}(?!\d)/.test(after)) continue;
      best = key;
      break;
    }
  }
  return best || id;
}

export function familyOf(model) {
  const m = normalizeModelId(model);
  if (!m) return null;
  const f = /(fable|mythos|opus|sonnet|haiku)/.exec(m);
  return f ? f[1] : null;
}

// Aliases (B2 review F4; 0.5.0 WP5 D1). On the first-party route Claude Code 2.1.330 and 2.1.332 resolve the four
// family aliases to the newest model of the family (`opus` -> Opus 5.5, `sonnet` -> Sonnet 5.5, `haiku` -> Haiku 5.5,
// `fable` -> Fable 5.2: measured on both versions); `best` is `opus`, `default` is the
// plan's default model (Opus 5.5 on the plans that have it), `opusplan` runs Opus in plan mode and Sonnet otherwise,
// and `<alias>[1m]` asks for the 1M window. There is no `mythos` alias. Other providers (Bedrock, Vertex, Foundry,
// a gateway) map aliases to their own ids, and the user's `ANTHROPIC_DEFAULT_<FAMILY>_MODEL` maps them too (the
// model-config documentation), so off the first-party route an alias is not resolved here. Resolution is for the
// command hooks and `profile cell` (they read their own process environment); the mod never resolves one.
export const ALIAS_WORDS = ['opus', 'sonnet', 'haiku', 'fable', 'best', 'default', 'opusplan'];
export const ALIASES_TO_NEWEST = ['fable', 'opus', 'sonnet', 'haiku'];
// Aliases that stand for another family's newest model (`opusplan`: the model that runs the work outside plan mode).
export const ALIAS_AS = { best: 'opus', default: 'opus', opusplan: 'sonnet' };
// Environment names that mean "a provider other than the first-party API" (truthy: 1 / true / yes / on).
export const ALIAS_UNKNOWN_ENV = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CODE_USE_GATEWAY'];

const versionOf = (id, family) => {
  const m = new RegExp(`^claude-${family}-(\\d+)(?:-(\\d+))?$`).exec(id);
  return m ? [Number(m[1]), Number(m[2] || 0)] : null;
};

// The alias word a raw model string is (`opus`, `Sonnet[1m]`, `opusplan`), or null. Exact words only: `mythos` and
// `opus-4` are not aliases. No environment, no table: the mod uses this to tell "not yet known" from an id.
export function aliasWordOf(model) {
  if (typeof model !== 'string') return null;
  const w = model.trim().toLowerCase().replace(/\[[12]m\]$/, '');
  return ALIAS_WORDS.includes(w) ? w : null;
}

// The model id an alias stands for, or null (not an alias, or not resolvable here). B5 review F11: the user's own
// mapping first (`ANTHROPIC_DEFAULT_<FAMILY>_MODEL`; `best` and `default` follow OPUS, `opusplan` SONNET); then, only
// on the first-party route (no provider switch of ALIAS_UNKNOWN_ENV, no base URL but the first-party one), the newest
// id of the family in `table`. `env` is the caller's own process environment (a plain object); null means empty.
export const ALIAS_ENV = { fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL', opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL', sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL', haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL' };
const truthy = (v) => typeof v === 'string' && /^(1|true|yes|on)$/i.test(v.trim());
const FIRST_PARTY_URL = 'https://api.anthropic.com';
// A custom base URL: any non-empty value other than the first-party one (after trim, lower case, trailing slash).
const customBaseUrl = (v) => typeof v === 'string' && v.trim() !== '' && v.trim().toLowerCase().replace(/\/+$/, '') !== FIRST_PARTY_URL;
export function aliasRouteVar(env) {
  const e = isObj(env) ? env : {};
  const set = ALIAS_UNKNOWN_ENV.find((n) => truthy(e[n]));
  if (set) return set;
  return customBaseUrl(e.ANTHROPIC_BASE_URL) ? 'ANTHROPIC_BASE_URL' : null;
}
export function aliasModel(model, table, env = null) {
  const word = aliasWordOf(model);
  if (!word) return null;
  const family = ALIAS_AS[word] || word;
  const e = isObj(env) ? env : {};
  const mapped = typeof e[ALIAS_ENV[family]] === 'string' ? normalizeModelId(e[ALIAS_ENV[family]]) : null;
  if (mapped && !ALIAS_WORDS.includes(mapped)) return mapped;
  if (aliasRouteVar(e) || !isObj(table)) return null;
  let best = null;
  for (const [k, v] of Object.entries(table)) {
    const ver = isObj(v) && versionOf(k, family) ? versionOf(k, family) : null;
    if (ver && (!best || ver[0] > best.ver[0] || (ver[0] === best.ver[0] && ver[1] > best.ver[1]))) best = { k, ver };
  }
  return best ? best.k : null;
}

// What the user's choice names: { id, oneM }. An alias gives the id it stands for (null-safe: an alias that is not
// resolvable here stays the word, which is a model the table does not know); any other string its normalised id.
// `oneM` is the `[1m]` suffix (for an id or an alias): it travels beside the id, never inside it (WP5 D7a).
export function modelRef(model, table, env = null) {
  const oneM = hasOneM(model);
  const alias = aliasModel(model, table, env);
  return { id: alias || normalizeModelId(model), oneM };
}

// Family, price class, where the class came from, and whether the table knows the model. `table` is config `models`
// ({ "<id>": { family, class, source? } }), as the card library's `withCards` leaves it. Unknown or unreadable model
// -> SAFEST_CLASS ('unknown'). `id` is the normalised id (the key rules and records use); the class comes from the
// table entry the id resolves to (resolveModelId). `classSource`: `user` (the user's own `models` entry), `learned` (a
// validated card), `table` (the shipped seed), else `unknown-model` / `no-model` (and `hint`, which only makeCell
// gives). `oneM`: the raw string carried `[1m]`; class and family ignore it.
export function modelInfo(model, table) {
  const id = normalizeModelId(model);
  const t = isObj(table) ? table : {};
  const oneM = hasOneM(model);
  const seed = id ? resolveModelId(id, t) : null;
  let entry = seed && has(t, seed) && isObj(t[seed]) ? t[seed] : null;
  // a learned entry applies to its exact key only: another id that merely contains the key gets the seed entry the
  // learned one replaced (`withCards` keeps it beside it), else none (review F1)
  if (entry && entry.source === 'learned' && seed !== id) entry = isObj(entry.seed) ? entry.seed : null;
  if (entry && PRICE_CLASSES.includes(entry.class)) {
    const classSource = entry.source === 'user' || entry.source === 'learned' ? entry.source : 'table';
    // `stale`: a learned class whose card is older than the staleness limit (only when true; `withCards` marks the entry)
    return { id, family: FAMILIES.includes(entry.family) ? entry.family : familyOf(seed), class: entry.class, classSource, oneM, ...(classSource === 'learned' && entry.status === 'stale' ? { stale: true } : {}) };
  }
  return { id, family: familyOf(id), class: SAFEST_CLASS, classSource: id ? 'unknown-model' : 'no-model', oneM };
}

// A window size in tokens (a seed or a user's entry): an integer 100000..10000000.
const validWindow = (v) => Number.isInteger(v) && v >= 100000 && v <= 10000000;

// The context window the models table states for a model (WP5 D6), or null: `window`, raised to `maxWindow` by the
// `[1m]` flag, held to 200000 by CLAUDE_CODE_DISABLE_1M_CONTEXT. `ref` is a raw model string (an alias is resolved
// with `env`) or a `modelRef` result. It is a SEED: offline code (counterfactual, `profile cell`, doctor) uses it as
// the last fallback after anything observed; the mod never reads it (a window observed from Claude Code comes first).
// `shipped` (optional): the shipped `models` table; a user entry `{ family, class }` replaces the seed entry whole and
// would lose its window, so the shipped entry's window stands in when the effective entry has none (review F8).
export function seedWindow(ref, table, env = null, shipped = null) {
  const r = isObj(ref) ? ref : modelRef(ref, table, env);
  const t = isObj(table) ? table : {};
  const seed = typeof r.id === 'string' ? resolveModelId(r.id, t) : null;
  const entry = seed && has(t, seed) && isObj(t[seed]) ? t[seed] : null;
  const sh = seed && isObj(shipped) && has(shipped, seed) && isObj(shipped[seed]) ? shipped[seed] : null;
  const src = entry && validWindow(entry.window) ? entry : entry && sh && validWindow(sh.window) ? sh : null;
  if (!src) return null;
  let w = src.window;
  if (r.oneM === true && validWindow(src.maxWindow) && src.maxWindow > w) w = src.maxWindow;
  if (truthy(isObj(env) ? env.CLAUDE_CODE_DISABLE_1M_CONTEXT : undefined)) w = Math.min(w, 200000);
  return w;
}

// Validates config `models`: an entry needs a price class; `family` is optional (a word of FAMILIES, else the one the
// id names, else none); `window` / `maxWindow` are kept when valid (a bad one is dropped with an error, the entry
// stays). An entry with no usable class is dropped with an error.
export function validateModelTable(table, errors, label = 'models') {
  const out = {};
  if (!isObj(table)) {
    errors.push(`${label}: expected an object; the shipped table is used`);
    return null;
  }
  for (const [id, v] of Object.entries(table)) {
    const norm = normalizeModelId(id);
    if (!norm || norm !== id) {
      errors.push(`${label}.${id}: not a plain model id (use ${norm || 'a model id'}); entry ignored`);
      continue;
    }
    if (!isObj(v) || !PRICE_CLASSES.includes(v.class)) {
      errors.push(`${label}.${id}: needs { "class": one of ${PRICE_CLASSES.join('/')} } ("family": one of ${FAMILIES.join('/')} is optional); entry ignored`);
      continue;
    }
    const entry = {};
    if (v.family !== undefined && !FAMILIES.includes(v.family)) errors.push(`${label}.${id}.family: ${JSON.stringify(String(v.family).slice(0, 40))} is not one of ${FAMILIES.join('/')}; taken from the id`);
    const family = FAMILIES.includes(v.family) ? v.family : familyOf(id);
    if (family) entry.family = family;
    entry.class = v.class;
    for (const k of ['window', 'maxWindow']) {
      if (v[k] === undefined) continue;
      if (validWindow(v[k])) entry[k] = v[k];
      else errors.push(`${label}.${id}.${k}: must be an integer 100000..10000000 tokens; dropped`);
    }
    out[id] = entry;
  }
  return out;
}

// ---------------------------------------------------------------- bands

const BAND_NORM = (s) => String(s).trim().replace(/[–—]/g, '-').replace(/≤/g, '<=').replace(/\s+/g, '').toLowerCase();

export function ctxBand(tokens) {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) return null;
  return CTX_BANDS.find((b) => tokens < b.below).id;
}

export function reqBand(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null;
  return REQ_BANDS.find((b) => n <= b.upTo).id;
}

// A band name in any spelling ('50–100k', '0-10', '<=10', '≤10', '>700k') -> its id, or null.
export function bandId(text, list) {
  if (typeof text !== 'string') return null;
  const want = BAND_NORM(text);
  const hit = list.find((b) => [b.id, ...(b.aliases || [])].some((x) => BAND_NORM(x) === want));
  return hit ? hit.id : null;
}

// '300k', '1.2m', '300000' -> tokens, or null.
export function parseTokens(text) {
  if (typeof text === 'number') return Number.isFinite(text) && text >= 0 ? Math.round(text) : null;
  if (typeof text !== 'string') return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*([km]?)\s*$/i.exec(text);
  if (!m) return null;
  const mult = { '': 1, k: 1000, m: 1000000 }[m[2].toLowerCase()];
  return Math.round(Number(m[1]) * mult);
}

// ---------------------------------------------------------------- knob values

// null when `value` is a valid value of knob `path`, else the reason.
export function checkKnobValue(path, value) {
  const k = KNOBS[path];
  if (!k) return isForbiddenName(path) ? 'effort, thinking settings and the model are not knobs' : 'not a knob';
  if (k.type === 'bool') return typeof value === 'boolean' ? null : 'expected true or false';
  if (k.type === 'prefixes') return checkPrefixes(value, k.allowEmpty === true);
  if (k.type === 'enum') return k.values.includes(value) ? null : `expected one of ${k.values.join(', ')}`;
  if (k.type === 'list') {
    if (!Array.isArray(value)) return `expected a list of ${k.values.join(', ')}`;
    const bad = value.filter((x) => !k.values.includes(x));
    if (bad.length) return `unknown entries ${bad.map((x) => JSON.stringify(x)).join(', ')} (allowed: ${k.values.join(', ')})`;
    if (new Set(value).size !== value.length) return 'an entry is listed twice';
    return null;
  }
  if (k.type === 'ints') {
    if (k.nullOff && value === null) return null;
    const list = Array.isArray(value) ? value : [value];
    const shape = `expected a number${k.nullOff ? ' or null (off)' : ''}, or a list of 1-${k.maxItems} ascending numbers`;
    if (list.length === 0 || list.length > k.maxItems) return shape;
    for (const x of list) {
      if (typeof x !== 'number' || !Number.isFinite(x)) return shape;
      if (!Number.isInteger(x)) return 'expected whole numbers';
      if (x < k.min || x > k.max) return `out of range: ${k.nullOff ? 'null (off) or ' : ''}${k.min}..${k.max}`;
    }
    for (let i = 1; i < list.length; i++) if (!(list[i] > list[i - 1])) return 'a list of sizes must be ascending, each once';
    return null;
  }
  if (k.type === 'int' || k.type === 'number') {
    if (k.nullOff && value === null) return null;
    if (typeof value !== 'number' || !Number.isFinite(value)) return `expected a number${k.nullOff ? ' or null (off)' : ''}`;
    if (k.type === 'int' && !Number.isInteger(value)) return 'expected a whole number';
    if (value < k.min || value > k.max) return `out of range: ${k.nullOff ? 'null (off) or ' : ''}${k.min}..${k.max}`;
    return null;
  }
  return 'unknown knob type';
}

// ---------------------------------------------------------------- policy files

const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const POLICY_KEYS = ['version', 'profile', 'description', 'rules'];
const RULE_KEYS = ['id', 'when', 'set', 'basis', 'grade', 'note'];

function checkWhen(when, label, errors) {
  if (!isObj(when)) {
    errors.push(`${label}: "when" must be an object; rule dropped`);
    return null;
  }
  const out = {};
  const list = (key, allowed, norm = (x) => x) => {
    const v = when[key];
    if (!Array.isArray(v) || v.length === 0) return `"${key}" must be a non-empty list`;
    const vals = v.map((x) => (typeof x === 'string' ? norm(x) : null));
    const bad = v.filter((x, i) => vals[i] === null || !allowed.includes(vals[i]));
    if (bad.length) return `"${key}": unknown ${bad.map((x) => JSON.stringify(x)).join(', ')} (allowed: ${allowed.join(', ')})`;
    out[key] = [...new Set(vals)];
    return null;
  };
  for (const key of Object.keys(when)) {
    let problem = null;
    if (!WHEN_KEYS.includes(key)) problem = `unknown condition "${key}" (allowed: ${WHEN_KEYS.join(', ')})`;
    else if (key === 'class') problem = list('class', CELL_CLASSES);
    else if (key === 'family') problem = list('family', FAMILIES);
    else if (key === 'kind') problem = list('kind', KINDS);
    else if (key === 'effort') problem = list('effort', EFFORTS);
    else if (key === 'ctx') problem = list('ctx', CTX_BANDS.map((b) => b.id), (x) => bandId(x, CTX_BANDS) || x);
    else if (key === 'requests') problem = list('requests', REQ_BANDS.map((b) => b.id), (x) => bandId(x, REQ_BANDS) || x);
    else if (key === 'pack') problem = list('pack', PACKS);
    else if (key === 'packEnabled') problem = list('packEnabled', PACKS);
    else if (key === 'model') {
      const v = when.model;
      if (!Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== 'string' || !normalizeModelId(x))) problem = '"model" must be a non-empty list of model ids';
      else out.model = [...new Set(v.map(normalizeModelId))];
    } else if (key === 'agentType' || key === 'name') {
      // B6 review F3: a whole-pattern alternation group is read as its alternation first.
      const src = typeof when[key] === 'string' ? rewriteAlternationGroup(when[key]) : when[key];
      const why = typeof src === 'string' ? checkSafeRegex(src, 200, { allowEmptyMatch: true }) : 'expected a regular expression';
      if (why) problem = `"${key}": ${JSON.stringify(when[key])} is not a pattern the plugin runs (${why})`;
      else out[key] = src;
    } else if (key === 'teams') {
      if (typeof when.teams !== 'boolean') problem = '"teams" must be true or false';
      else out.teams = when.teams;
    } else if (key === 'hunterEvidence') {
      if (typeof when.hunterEvidence !== 'boolean') problem = '"hunterEvidence" must be true or false';
      else out.hunterEvidence = when.hunterEvidence;
    }
    // A condition the engine cannot read would make the rule apply wider or narrower than written:
    // the whole rule goes.
    if (problem) {
      errors.push(`${label}: ${problem}; rule dropped`);
      return null;
    }
  }
  return out;
}

// Validates one parsed policy file. Returns { rules, errors, rejected }:
//   - a `set` that names effort, thinking or the model rejects the WHOLE policy (rejected: true, no rules);
//   - a rule with a bad id, a duplicate id or a condition that cannot be read is dropped;
//   - an unknown knob or a bad value drops that one assignment (never the whole file).
// `source` names the file in errors and in every value's source ("standard:base").
export function validatePolicy(obj, source) {
  const errors = [];
  const fail = (msg) => ({ rules: [], errors: [...errors, `${source}: ${msg}`], rejected: true });
  if (!isObj(obj)) return fail('not a JSON object; ignored');
  if (!Array.isArray(obj.rules)) return fail('"rules" must be a list; ignored');
  if (has(obj, 'version') && obj.version !== 1) return fail(`version ${JSON.stringify(obj.version)} is not 1; ignored`);
  for (const k of Object.keys(obj)) if (!POLICY_KEYS.includes(k)) errors.push(`${source}: unknown key "${k}" ignored`);
  // The hard rule first: any rule anywhere in the file that tries to set effort, thinking or the model.
  const forbidden = [];
  obj.rules.forEach((r, i) => {
    if (isObj(r) && isObj(r.set)) for (const k of Object.keys(r.set)) if (isForbiddenName(k)) forbidden.push(`rule ${JSON.stringify(r.id ?? i)} sets "${k}"`);
  });
  if (forbidden.length) return fail(`${forbidden.join('; ')}: effort, thinking settings and the model are not knobs; the whole policy is rejected`);
  const rules = [];
  const ids = new Set();
  obj.rules.forEach((r, i) => {
    const label = `${source} rule ${isObj(r) && typeof r.id === 'string' ? JSON.stringify(r.id) : `#${i + 1}`}`;
    if (!isObj(r)) return errors.push(`${label}: not an object; rule dropped`);
    if (typeof r.id !== 'string' || !RULE_ID.test(r.id)) return errors.push(`${label}: "id" must be 1-64 letters, digits, . _ -; rule dropped`);
    if (ids.has(r.id)) return errors.push(`${label}: duplicate id; rule dropped`);
    for (const k of Object.keys(r)) if (!RULE_KEYS.includes(k)) errors.push(`${label}: unknown key "${k}" ignored`);
    const when = checkWhen(has(r, 'when') ? r.when : {}, label, errors);
    if (!when) return undefined;
    if (!isObj(r.set) || Object.keys(r.set).length === 0) return errors.push(`${label}: "set" must name at least one knob; rule dropped`);
    const set = {};
    for (const [knob, value] of Object.entries(r.set)) {
      const why = checkKnobValue(knob, value);
      if (why) errors.push(`${label}: ${knob}: ${why}; assignment dropped`);
      else set[knob] = Array.isArray(value) ? [...value] : value;
    }
    if (Object.keys(set).length === 0) return errors.push(`${label}: no valid assignment left; rule dropped`);
    ids.add(r.id);
    rules.push({ id: r.id, when, set, source: `${source}:${r.id}`, basis: typeof r.basis === 'string' ? r.basis : '' });
    return undefined;
  });
  return { rules, errors, rejected: false };
}

// The rule layers of a profile from the validated shipped files ({ standard: {rules}, strong: {rules} }).
// A shipped file that is missing or rejected contributes no rules (its knobs stay at the built-in,
// conservative constants) and says so.
export function profileLayers(profile, shipped) {
  const names = PROFILE_LAYERS[profile] || [];
  const errors = [];
  const layers = [];
  for (const name of names) {
    const p = shipped && shipped[name];
    if (!p || p.rejected || !Array.isArray(p.rules)) errors.push(`${POLICY_FILES[name]}: not available; its rules are not applied`);
    else layers.push({ name, rules: p.rules });
  }
  return { layers, errors };
}

// ---------------------------------------------------------------- cells

// The cell an agent is in, from read-only facts. Every fact may be missing; a missing fact matches only
// rules that do not constrain it. facts: { model, kind | kindGroup, effort, ctxTokens | ctx,
// requests (count) | reqBand, agentType, name, typeOrName, teams, hunterText }.
//   agentType   the agent's type (spawn subagentType; a subagent's hook agent_type)
//   name        the agent's name (spawn name; a teammate's hook agent_type, which is its name)
//   typeOrName  a hook agent_type whose role is unknown (no agent record): it is tested by both the
//               `agentType` and the `name` conditions, so a rule never misses an agent for want of
//               its record
//   hunterText  whether the agent's spawn text names the hunter workflow (true / false; unknown: missing)
//   classHint   a price class assumed when the model gives none (WP5 D3), classSource 'hint'
export function makeCell(facts, cfg) {
  const f = facts || {};
  const info = modelInfo(f.model, cfg && cfg.models);
  const kind = KINDS.includes(f.kind) ? f.kind : null;
  const kindGroup = kind ? KIND_GROUP[kind] : KIND_GROUPS.includes(f.kindGroup) ? f.kindGroup : null;
  const effort = EFFORTS.includes(f.effort) ? f.effort : null;
  const ctx = typeof f.ctxTokens === 'number' ? ctxBand(f.ctxTokens) : bandId(f.ctx, CTX_BANDS);
  const requests = typeof f.requests === 'number' ? reqBand(f.requests) : bandId(f.reqBand, REQ_BANDS);
  const str = (v) => (typeof v === 'string' && v !== '' ? v : null);
  const agentType = str(f.agentType);
  const name = str(f.name);
  const typeOrName = str(f.typeOrName);
  const types = [agentType, typeOrName].filter(Boolean);
  const namesOnly = [name, typeOrName].filter(Boolean);
  const names = [...new Set([...types, ...namesOnly])];
  const teams = typeof f.teams === 'boolean' ? f.teams : null;
  // 0.4.1 review (Opus F7): a hunter-* type is evidence by itself; else the spawn text's verdict, when known.
  // 0.5.0 WP4: evidence is gathered only while the hunter pack is on; off, it is null and `when.hunterEvidence` (a valid key) matches nothing.
  const packsEnabled = packsEnabledOf(cfg);
  const hunterEvidence = !packsEnabled.includes('hunter') ? null : types.some((t) => /^hunter-/.test(t)) ? true : f.hunterText === true ? true : f.hunterText === false ? false : null;
  // `oneM`: the 1M suffix the user's model choice carried (facts.oneM when it was read elsewhere): not a when-key,
  // not in cellTag; only the seed window reads it (WP5 D7a).
  const oneM = typeof f.oneM === 'boolean' ? f.oneM : info.oneM;
  // `classHint` (WP5 D3): a price class assumed for a cell no model gives a class to (the teammate window cell of agent
  // teams); used only where the table, the user and the cards give none, then `classSource` is 'hint'.
  const hinted = (info.classSource === 'unknown-model' || info.classSource === 'no-model') && PRICE_CLASSES.includes(f.classHint);
  const cell = { model: info.id, family: info.family, class: hinted ? f.classHint : info.class, classSource: hinted ? 'hint' : info.classSource, ...(info.stale && !hinted ? { classStale: true } : {}), oneM, kind, kindGroup, effort, ctx, requests, agentType, name, typeOrName, types, namesOnly, names, teams, hunterEvidence, packs: [], packsEnabled: [] };
  cell.packs = packsOf(cell, cfg);
  cell.packsEnabled = packsEnabled;
  return cell;
}

// 0.4.1 item 4: the packs the config switches on (rules.packs.<pack>.enabled not false), targeting aside.
export function packsEnabledOf(cfg) {
  const packs = cfg && cfg.rules && isObj(cfg.rules.packs) ? cfg.rules.packs : {};
  return PACKS.filter((p) => has(packs, p) && isObj(packs[p]) && packs[p].enabled !== false);
}

// The packs whose targeting matches the cell: config rules.packs.<pack> { enabled, agentRegex, nameRegex,
// modelRegex }; any one route is enough. agentRegex keeps its 0.2.x meaning (the agent's type OR name:
// 0.2.x tested it on the hook's agent_type, which is a teammate's name); nameRegex tests the name only
// (G6); modelRegex the model. An empty pattern is no route.
export function packsOf(cell, cfg) {
  const packs = cfg && cfg.rules && isObj(cfg.rules.packs) ? cfg.rules.packs : {};
  const out = [];
  for (const [pack, p] of Object.entries(packs)) {
    if (!isObj(p) || p.enabled === false) continue;
    if (cell.names.some((n) => regexTest(p.agentRegex, n)) || cell.namesOnly.some((n) => regexTest(p.nameRegex, n)) || (cell.model && regexTest(p.modelRegex, cell.model))) out.push(pack);
  }
  return out;
}

export function matchRule(when, cell) {
  for (const [key, want] of Object.entries(when || {})) {
    if (key === 'agentType' || key === 'name') {
      const list = key === 'agentType' ? cell.types : cell.namesOnly;
      if (!list.some((n) => regexTest(want, n))) return false;
    } else if (key === 'teams') {
      if (cell.teams !== want) return false;
    } else if (key === 'hunterEvidence') {
      if (cell.hunterEvidence !== want) return false;
    } else if (key === 'pack') {
      if (!want.some((p) => cell.packs.includes(p))) return false;
    } else if (key === 'packEnabled') {
      if (!want.some((p) => Array.isArray(cell.packsEnabled) && cell.packsEnabled.includes(p))) return false;
    } else {
      const have = cell[key];
      if (have === null || have === undefined || !want.includes(have)) return false;
    }
  }
  return true;
}

// Whether the plugin acts on this cell at all, and why not.
export function cellActive(cell, cfg) {
  if (!cfg || cfg.disabled) return { active: false, reason: 'disabled' };
  if (cfg.profile === 'off') return { active: false, reason: 'profile off' };
  if (cell.kindGroup && cfg.kinds && cfg.kinds[cell.kindGroup] === false) return { active: false, reason: `kinds.${cell.kindGroup} is off` };
  const ex = cfg.exclude || {};
  // B6 review F3: an exclusion the plugin cannot run excludes everything (the user meant to keep the
  // plugin away from something it cannot tell): nothing acts until it is fixed.
  if (ex.all === true) return { active: false, reason: 'an exclude pattern cannot be run (see the config errors): every agent and model is excluded' };
  if (cell.names.some((n) => regexTest(ex.agentRegex, n))) return { active: false, reason: `excluded by exclude.agentRegex /${ex.agentRegex}/ (type or name)` };
  if (cell.model && regexTest(ex.modelRegex, cell.model)) return { active: false, reason: `excluded by exclude.modelRegex /${ex.modelRegex}/` };
  return { active: true, reason: null };
}

// rules.byModel as rules: { "<family or model id>": "<level>" } -> one rule each, family keys first so
// that a model id wins over its family.
function byModelRules(cfg) {
  const map = cfg && cfg.rules && isObj(cfg.rules.byModel) ? cfg.rules.byModel : {};
  const fam = [];
  const ids = [];
  for (const [key, level] of Object.entries(map)) {
    if (checkKnobValue('rules.level', level)) continue;
    const when = FAMILIES.includes(key) ? { family: [key] } : { model: [normalizeModelId(key)] };
    (FAMILIES.includes(key) ? fam : ids).push({ id: `byModel.${key}`, when, set: { 'rules.level': level }, source: `config:rules.byModel.${key}` });
  }
  return [...fam, ...ids];
}

// Every knob's value for one cell, with the source that set it and the full trace.
//   cfg       the effective config (config v2; profile, disabled, kinds, exclude, models, rules.packs, byModel)
//   defaults  config/defaults.json (built-in constants)
//   explicit  { path: source } of the keys the user set (resolveConfig().explicit)
//   shipped   { standard, strong }: validatePolicy() results of the shipped files
//   overlay   validatePolicy() result of <data>/policy.json, or null
export function resolveCell({ cell, cfg, defaults, explicit = {}, shipped = {}, overlay = null }) {
  const profile = cfg && PROFILES.includes(cfg.profile) ? cfg.profile : DEFAULT_PROFILE;
  const { active, reason } = cellActive(cell, cfg);
  const { layers, errors } = profileLayers(profile, shipped);
  const knobs = {};
  for (const path of KNOB_PATHS) {
    const v = getPath(defaults, path);
    knobs[path] = { value: v, source: 'default', trace: [{ source: 'default', value: v }] };
  }
  const assign = (path, value, source) => {
    const k = knobs[path];
    k.value = Array.isArray(value) ? [...value] : value;
    k.source = source;
    k.trace.push({ source, value: k.value });
  };
  for (const layer of layers) for (const r of layer.rules) if (matchRule(r.when, cell)) for (const [p, v] of Object.entries(r.set)) assign(p, v, `${layer.name}:${r.id}`);
  for (const path of KNOB_PATHS) if (explicit[path]) assign(path, getPath(cfg, path), explicit[path]);
  for (const r of byModelRules(cfg)) if (matchRule(r.when, cell)) assign('rules.level', r.set['rules.level'], r.source);
  if (overlay && !overlay.rejected) for (const r of overlay.rules) if (matchRule(r.when, cell)) for (const [p, v] of Object.entries(r.set)) assign(p, v, r.source);
  for (const c of CONSTRAINTS) if (cell.kind && c.kinds.includes(cell.kind) && !same(knobs[c.knob].value, c.value)) assign(c.knob, c.value, `constraint:${c.id}`);
  if (profile === 'safe') for (const c of SAFE_CONSTRAINTS) if (!same(knobs[c.knob].value, c.value)) assign(c.knob, c.value, 'constraint:safe');
  return { profile, active, inactiveReason: reason, cell, knobs, errors };
}

// ---------------------------------------------------------------- telemetry hooks (PLAN T6)

// The cell fields every telemetry record carries, so stats can report per cell.
export function cellTag(cell) {
  return { family: cell.family, class: cell.class, kind: cell.kind || cell.kindGroup || null, effort: cell.effort, ctxBand: cell.ctx, reqBand: cell.requests };
}

// { knob: source } for the knobs whose value was set by something other than the built-in constant.
export function knobSources(res) {
  const out = {};
  for (const [p, k] of Object.entries(res.knobs)) if (k.source !== 'default') out[p] = k.source;
  return out;
}

// ---------------------------------------------------------------- user view

export function formatValue(v) {
  if (Array.isArray(v)) return v.length ? v.join(',') : '[]';
  return String(v);
}

// Where the class came from, in words (WP5 round 3): the table says nothing; the others say which source gave it.
function classSourceNote(cell) {
  switch (cell.classSource) {
    case 'table': return '';
    case 'learned': return `: learned from Claude Code's cost figure${cell.classStale ? ', stale' : ''}`;
    case 'user': return ': your models entry';
    case 'hint': return cell.model ? `: assumed ${cell.class} (a hint, not learned)` : `: assumed for a teammate window (no model)`;
    case 'no-model': return ': model unknown: class rules wait for its first priced requests';
    default: return ': not learned yet: class rules wait for its first priced requests';
  }
}

function describeCell(cell) {
  const parts = [
    `model ${cell.model || 'unknown'} (${cell.family || 'family unknown'}, class ${cell.class}${classSourceNote(cell)})`,
    `kind ${cell.kind || (cell.kindGroup ? `${cell.kindGroup} (variant unknown)` : 'unknown')}`,
    `effort ${cell.effort || 'unknown'}`,
    `ctx ${cell.ctx || 'unknown'}`,
    `requests ${cell.requests || 'unknown'}`,
  ];
  if (cell.agentType) parts.push(`type ${cell.agentType}`);
  if (cell.name) parts.push(`name ${cell.name}`);
  if (cell.typeOrName) parts.push(`agent_type ${cell.typeOrName} (type or name)`);
  if (cell.teams !== null) parts.push(`teams ${cell.teams ? 'on' : 'off'}`);
  // 0.4.1 review (Opus F7): the spawn text's hunter evidence when it was given (a hunter-* type is evidence anyway).
  if (typeof cell.hunterEvidence === 'boolean' && !cell.types.some((t) => /^hunter-/.test(t))) parts.push(`hunter evidence ${cell.hunterEvidence ? 'yes' : 'no'}`);
  if (cell.packs.length) parts.push(`packs ${cell.packs.join(',')}`);
  return parts.join(' · ');
}

// The explain view of one cell (PLAN T5): every knob, its value, the rule that set it, its scope, when it
// is evaluated and the step whose mechanism uses it.
export function formatCell(res, { steps = {} } = {}) {
  const L = [];
  L.push(`cell: ${describeCell(res.cell)}`);
  L.push(`profile ${res.profile}: ${res.active ? 'active' : `inactive (${res.inactiveReason}): nothing below acts`}`);
  const w = Math.max(...KNOB_PATHS.map((p) => p.length));
  const vw = Math.max(...KNOB_PATHS.map((p) => formatValue(res.knobs[p].value).length));
  for (const p of KNOB_PATHS) {
    const k = res.knobs[p];
    const step = KNOBS[p].step;
    // one meaning: the knob acts, or it has no effect in this version (a version number or a build code never reaches the reader as a status)
    const live = step === 'not built (D9)' ? 'no effect in this version' : steps[step] || /^\d/.test(step) ? 'acting' : /^B\d/.test(step) ? `acts from ${step}` : step;
    L.push(`  ${p.padEnd(w)}  ${formatValue(k.value).padEnd(vw)}  ${k.source.padEnd(28)}  ${KNOBS[p].scope}; ${live}`);
  }
  for (const e of res.errors) L.push(`problem: ${e}`);
  return L.join('\n');
}

// Representative cells for the whole table: one model per family and class, every kind, every effort
// (and unknown), and the context bands where a shipped rule looks at them.
export const GRID_MODELS = ['claude-mythos-5-2', 'claude-fable-5-2', 'claude-fable-5', 'claude-opus-5-5', 'claude-opus-4-8', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-haiku-5-5', 'unknown-model'];

export function gridCells(cfg) {
  const out = [];
  for (const model of GRID_MODELS) {
    for (const kind of KINDS) {
      for (const effort of [...EFFORTS, null]) {
        const ctxs = kind === 'main-interactive' ? ['50-100k', '100-200k'] : [null];
        for (const ctx of ctxs) {
          const teamsVals = kind === 'main-interactive' ? [false, true] : [null];
          for (const teams of teamsVals) {
            const agentType = kind === 'main-interactive' || kind === 'main-headless' ? null : kind === 'teammate' ? 'teammate' : 'general-purpose';
            out.push(makeCell({ model: model === 'unknown-model' ? null : model, kind, effort, ctx, agentType, teams }, cfg));
          }
        }
      }
    }
  }
  // The hunter pack and the review role (STRONG S1b/S1c): cells of the hunter pack, only while it is on (0.5.0 WP4).
  for (const model of packsEnabledOf(cfg).includes('hunter') ? ['claude-mythos-5-2', 'claude-fable-5-2', 'claude-opus-5-5'] : []) {
    for (const effort of ['high', 'max']) {
      out.push(makeCell({ model, kind: 'subagent-oneshot', effort, agentType: 'hunter-finder' }, cfg));
      out.push(makeCell({ model, kind: 'subagent-oneshot', effort, agentType: 'hunter-verifier' }, cfg));
    }
  }
  return out;
}

// One line per cell: the knobs whose value differs from the profile's value for the base cell (an
// unconstrained cell), with the rule that set each.
export function formatGrid({ cfg, defaults, explicit, shipped, overlay }) {
  const base = resolveCell({ cell: makeCell({}, cfg), cfg, defaults, explicit, shipped, overlay });
  const L = [];
  L.push(`profile ${base.profile}${base.active ? '' : ` (inactive: ${base.inactiveReason})`}; base cell (nothing known): ${KNOB_PATHS.map((p) => `${p}=${formatValue(base.knobs[p].value)}`).join(' ')}`);
  for (const cell of gridCells(cfg)) {
    const r = resolveCell({ cell, cfg, defaults, explicit, shipped, overlay });
    const diff = KNOB_PATHS.filter((p) => !same(r.knobs[p].value, base.knobs[p].value)).map((p) => `${p}=${formatValue(r.knobs[p].value)}(${r.knobs[p].source})`);
    const who = [cell.model || 'unknown', cell.kind, cell.effort || 'effort?', cell.ctx ? `ctx ${cell.ctx}` : '', cell.teams === true ? 'teams' : '', cell.agentType && !['general-purpose', 'teammate'].includes(cell.agentType) ? cell.agentType : '']
      .filter(Boolean)
      .join(' ');
    L.push(`${who}: ${diff.length ? diff.join(' ') : '(base)'}${r.active ? '' : ` [inactive: ${r.inactiveReason}]`}`);
  }
  return L.join('\n');
}

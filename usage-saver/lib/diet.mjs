// Tool-pool diet (B6, PLAN K5): pure decisions for the mod's `tool.describe`, `tool.offer` and
// `prompt.attachment` hooks, and the telemetry fields of one `prefix/diet` event. Imports nothing.
//
// Engine facts this rests on (Claude Code 2.1.330, probes in the build notes):
// - `tool.describe` has no loop: it fires once per tool when the session first renders the tool's
//   schema, and its placement (`isDeferred`) holds for every loop of the process (main, subagents,
//   teammates). So deferral is a SESSION decision, taken from the main session's cell (rule 4: a
//   headless main keeps its tools; D6: an interactive main defers). A deferred tool stays reachable:
//   its name is listed for ToolSearch, which loads its schema on demand.
// - `tool.offer` is per loop (`agentId`) and removes a tool from that loop for its life; ToolSearch
//   cannot find a removed tool. Removal is STRONG only (S5d), agents only, never the main session.
// - `prompt.attachment` `skill_listing` carries `agentId`; the listing is rewritten per loop. It does not
//   run under the managed-settings guard (the listing then stays as it is).

// Engine tools the plugin moves behind ToolSearch when the session's placement is `defer`: large schemas
// the engine keeps in front and that most turns never call (measured: Artifact 21.8k chars of description
// alone; interactive main 47.0k -> 26.9k tokens with these deferred, the project notes).
// B6 review F9: AskUserQuestion is NOT deferred (a small schema; a question to the user
// matters); Artifact stays deferred (its name stays in the deferred list, ToolSearch loads it); stats counts
// the uses of both per session so the effect can be watched against a control.
export const DEFER_TOOLS = Object.freeze(['Artifact', 'Workflow', 'SendFeedback', 'ScheduleWakeup', 'ListAgents']);
export const WATCHED_TOOLS = Object.freeze(['AskUserQuestion', 'Artifact']);

// Never deferred and never removed by this plugin, whatever a cell says: ToolSearch (it loads every
// deferred tool), the core loop tools, the team and task tools an agent reports with, the web tools.
export const ALWAYS_KEEP = Object.freeze([
  'ToolSearch',
  'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'NotebookRead',
  'Bash', 'BashOutput', 'KillShell', 'KillBash', 'Grep', 'Glob', 'LS', 'Monitor', 'LSP',
  'TodoWrite', 'TodoRead', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskOutput', 'TaskStop',
  'SendMessage', 'WebFetch', 'WebSearch', 'StructuredOutput', 'EndConversation',
]);

// Engine tools STRONG's keep-list may remove from an agent that has the full default pool. Any tool NOT
// named here (a new engine tool, an MCP server's tool, a plugin's registered tool, the engine's hand-back
// tool) is always kept: the plugin only removes what it knows to be optional for an agent.
export const REMOVABLE = Object.freeze([
  'Agent', 'Skill', 'Artifact', 'ArtifactComments', 'ArtifactData', 'Workflow', 'SendFeedback', 'ScheduleWakeup',
  'ListAgents', 'CronCreate', 'CronDelete', 'CronList', 'RemoteTrigger', 'PushNotification',
  'DesignSync', 'SendToProject', 'SendToProjectContext', 'EnterWorktree', 'ExitWorktree',
]);
// B6 review F2: never EnterPlanMode / ExitPlanMode (a plan-mode teammate without ExitPlanMode is stuck);
// F6: never ReportFindings (workflow agents report with it).
// B8 review F13: never AskUserQuestion, in any profile (an agent's way to ask the user).

// Agent types with the full default pool (their definition lists no tools): the built-in generic types and
// a teammate spawned with no type. A custom type counts when its definition file has no `tools:` line.
export const FULL_POOL_TYPES = Object.freeze(['general-purpose', 'claude', 'teammate']);

export const AGENT_KINDS = Object.freeze(['subagent-oneshot', 'subagent-resumed', 'subagent-background', 'teammate']);

// Spawn text scanned for tool mentions (the prompt and the description), at most this many chars.
export const MENTION_SCAN_CHARS = 200000;

// What a tool's name in the spawn text, or one of these words, says about the agent's need for it. A
// mentioned tool is kept (STRONG keep-list). All patterns are the plugin's own (no user input).
const ARTIFACT = [/\bartifacts?\b/i];
const PLAN_MODE = [/\bplan[ -]mode\b/i];
const WORKTREE = [/\bworktrees?\b/i];
const CRON = [/\bcron\b/i, /\bschedul/i];
export const MENTIONS = Object.freeze({
  Agent: [/\bsub-?agents?\b/i, /\bspawn/i, /\bdelegat/i],
  Skill: [/\bskills?\b/i, /(?:^|[\s(`'"])\/[a-z][\w:-]*(?=$|[\s)`'".,;:!?])/m],
  Artifact: ARTIFACT,
  ArtifactComments: ARTIFACT,
  ArtifactData: ARTIFACT,
  Workflow: [/\bworkflows?\b/i],
  EnterPlanMode: PLAN_MODE,
  ExitPlanMode: PLAN_MODE,
  EnterWorktree: WORKTREE,
  ExitWorktree: WORKTREE,
  CronCreate: CRON,
  CronDelete: CRON,
  CronList: CRON,
  ScheduleWakeup: [/\bwake[ -]?ups?\b/i, /\bschedul/i],
  PushNotification: [/\bnotif/i],
  SendFeedback: [/\bfeedback\b/i],
});

// The note a names-only skill listing carries after its header.
export const NAMES_NOTE = "(Names only: a skill's description and instructions load when it is invoked by name with the Skill tool.)";

// Accounting constants (lib/accounting.mjs, lever `diet`), measured on Claude Code 2.1.330 (the build notes):
// the global shared prefix a main session reads from the cache on its first request when its tool block is
// the engine's own (headless 12,067 measured again in B6; interactive 28,420 from the project notes, 24,800 in
// the B6 control); description chars of a deferred or removed tool per prefix token saved (its schema rides
// along: Artifact 21.8k chars ~ 14.4k tokens in a teammate, Agent 3.2k ~ 2.0k, the six main tools 52.3k ~
// 17.7k; 2.3 over all three, so one loop's estimate can be off by half); chars of a skill listing per token
// (19.7k -> 0.9k chars saved 4.5k tokens).
export const SHARED_PREFIX_TOKENS = Object.freeze({ 'main-interactive': 28420, 'main-headless': 12067 });
export const TOOL_DESC_CHARS_PER_TOKEN = 2.3;
export const LISTING_CHARS_PER_TOKEN = 4.2;
// One ToolSearch round trip: the request's context read again plus its own output (planning figure).
export const TOOLSEARCH_OUTPUT_TOKENS = 80;

const str = (v) => (typeof v === 'string' && v !== '' ? v : null);

export function isEngineTool(provider) {
  return !!provider && typeof provider === 'object' && provider.plugin === 'engine';
}

// A tool the session placement may move behind ToolSearch.
export function deferable(tool, provider) {
  return typeof tool === 'string' && DEFER_TOOLS.includes(tool) && !ALWAYS_KEEP.includes(tool) && isEngineTool(provider);
}

// A tool STRONG's keep-list may take from an agent's pool.
export function removable(tool, provider) {
  return typeof tool === 'string' && REMOVABLE.includes(tool) && !ALWAYS_KEEP.includes(tool) && isEngineTool(provider);
}

// The session placement a main cell's `prefix.toolDiet` value gives: `defer` for defer and keep-list (the
// main session is never dieted by removal), `off` otherwise.
export function placementFor(value) {
  return value === 'defer' || value === 'keep-list' ? 'defer' : 'off';
}

// The REMOVABLE tools the spawn text mentions (by name as a word, or by one of its words above).
export function mentionedTools(text) {
  const t = typeof text === 'string' ? text.slice(0, MENTION_SCAN_CHARS) : '';
  if (t === '') return [];
  const out = [];
  for (const name of REMOVABLE) {
    const byName = new RegExp(`(?:^|[^A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(t);
    if (byName || (MENTIONS[name] || []).some((re) => re.test(t))) out.push(name);
  }
  return out;
}

// Whether an agent definition file's frontmatter lists the agent's tools (`tools:` with a value or a list).
export function frontmatterListsTools(text) {
  if (typeof text !== 'string') return null;
  const fm = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!fm) return false;
  const m = /^tools:[ \t]*(.*)$/m.exec(fm[1]);
  if (!m) return false;
  const v = m[1].replace(/#.*$/, '').trim();
  if (v !== '' && v !== '[]' && v !== '""' && v !== "''") return true;
  // A YAML list on the following lines.
  const after = fm[1].slice(m.index + m[0].length);
  return /^\r?\n[ \t]+- \S/.test(after);
}

// Final fix 5 (Fable Q1): whether an agent definition file's frontmatter sets `background: true` (the type always runs
// in the background: its calls are never fan-out candidates). null: no text.
export function frontmatterBackground(text) {
  if (typeof text !== 'string') return null;
  const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!fm) return false;
  const m = /^background:[ \t]*["']?([A-Za-z]+)["']?[ \t]*(?:#.*)?$/m.exec(fm[1]);
  return !!m && m[1].toLowerCase() === 'true';
}

// Names a user keeps always (config `prefix.keepTools`): exact tool names, or a prefix ending in `*`.
export function keepByConfig(tool, keepTools) {
  if (!Array.isArray(keepTools)) return false;
  for (const k of keepTools) {
    if (typeof k !== 'string' || k === '') continue;
    if (k.endsWith('*') ? tool.startsWith(k.slice(0, -1)) : tool === k) return true;
  }
  return false;
}

// The keep rule of the STRONG keep-list for one agent: every tool outside REMOVABLE, every ALWAYS_KEEP
// tool, and among REMOVABLE the ones (1) the spawn text mentions, (2) any loop of the session has already
// called, (3) the user lists in `prefix.keepTools`. (An agent whose definition lists its tools is not
// dieted at all: its pool is its list.) Returns { keep: [names], why: { name: reason } }.
export function keepsFor({ mentioned = [], used = [], keepTools = [] } = {}) {
  const why = {};
  for (const name of REMOVABLE) {
    if (ALWAYS_KEEP.includes(name)) why[name] = 'always';
    else if (mentioned.includes(name)) why[name] = 'mentioned';
    else if (used.includes(name)) why[name] = 'used-in-session';
    else if (keepByConfig(name, keepTools)) why[name] = 'config';
  }
  return { keep: Object.keys(why).sort(), why };
}

// One agent's diet, decided once before its first request. `mode` and `skillListing` are the cell's
// values; removal needs: STRONG's `keep-list`, an agent kind (never the main session), the spawn seen by
// this load of the mod (its text gives the mentions), and the full default pool. Anything unknown -> no
// removal (PLAN A1: unknown facts choose the conservative branch).
export function decideAgent({ main = false, mode = 'off', skillListing = 'keep', kind = null, factsKnown = false, fullPool = null, mentioned = [], used = [], keepTools = [], front = [] } = {}) {
  const d = { mode, skillListing: ['keep', 'names-only', 'drop'].includes(skillListing) ? skillListing : 'keep', removal: false, keeps: [], front: [], why: {}, reason: null };
  if (mode !== 'keep-list') d.reason = `prefix.toolDiet is ${mode}: nothing removed`;
  else if (main) d.reason = 'the main session is never dieted by removal';
  else if (!AGENT_KINDS.includes(kind)) d.reason = 'agent kind unknown';
  else if (!factsKnown) d.reason = 'spawn not seen by this load of the mod (its text and type are unknown)';
  else if (fullPool !== true) d.reason = fullPool === false ? 'its definition lists its tools' : 'its definition could not be read (not a generic type)';
  else {
    const k = keepsFor({ mentioned, used, keepTools });
    d.removal = true;
    d.keeps = k.keep;
    d.front = Array.isArray(front) ? front.filter((x) => typeof x === 'string' && REMOVABLE.includes(x)) : [];
    d.why = k.why;
    d.reason = 'keep-list';
  }
  return d;
}

// Whether `tool.offer` takes `tool` from the agent: only a REMOVABLE engine tool the decision does not keep.
// B6 review F2: only a tool the engine keeps in FRONT: its tool.describe entry said `engineDeferred: false`
// when the loop's decision was made (`decision.front`, kept with the decision so a reload answers the same).
// Removing an engine-deferred tool saves next to nothing (a name line); a tool with no describe entry is
// unknown: both stay.
export function offerRemoves(decision, tool, provider) {
  return !!(decision && decision.removal === true && Array.isArray(decision.keeps) && Array.isArray(decision.front) && removable(tool, provider) && !decision.keeps.includes(tool) && decision.front.includes(tool));
}

// The REMOVABLE tools the engine keeps in front, from what tool.describe showed (`tools`: name -> { engineDeferred }).
export function frontRemovable(tools) {
  const out = [];
  if (tools && typeof tools.forEach === 'function') tools.forEach((t, name) => t && t.engineDeferred === false && REMOVABLE.includes(name) && out.push(name));
  return out.sort();
}

// A persisted decision (state/<session>/<agent>/diet.json) as read back, or null when it is not one.
export function parseDecision(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  let v;
  try {
    v = JSON.parse(text);
  } catch (e) {
    return null;
  }
  if (!v || typeof v !== 'object' || v.v !== 1) return null;
  if (!['off', 'defer', 'keep-list'].includes(v.mode) || !['keep', 'names-only', 'drop'].includes(v.skillListing) || typeof v.removal !== 'boolean') return null;
  const keeps = Array.isArray(v.keeps) ? v.keeps.filter((x) => typeof x === 'string' && x.length <= 128) : [];
  // (B6 review F2: a record without `front` removes nothing: a decision made before this fix is read as
  // keeping every tool, the conservative side.)
  const front = Array.isArray(v.front) ? v.front.filter((x) => typeof x === 'string' && REMOVABLE.includes(x)) : [];
  return { mode: v.mode, skillListing: v.skillListing, removal: v.removal, keeps, front, why: v.why && typeof v.why === 'object' ? v.why : {}, reason: typeof v.reason === 'string' ? v.reason.slice(0, 300) : null, cell: v.cell || null, rules: v.rules || null, conn: parseConnectors(v.conn) };
}

export function decisionRecord(d, at) {
  return { v: 1, mode: d.mode, skillListing: d.skillListing, removal: d.removal, keeps: d.keeps, front: d.front || [], why: d.why, reason: d.reason, cell: d.cell || null, rules: d.rules || null, ...(d.conn ? { conn: d.conn } : {}), at };
}

// ---------------------------------------------------------------- skill listing

// One item line of the engine's skill listing: `- <name>: <description>`, `- <name>:` or `- <name>`; a
// name is a skill id (letters, digits, `_ . / : -`, optionally ` (<alias>)`). A description's own lines
// (continuations) never match: they hold spaces before any colon.
// B6 review F4: any name without whitespace, `:` or parentheses (non-ASCII names, `my_cmd+x`, `team@v2`),
// namespaced with `:`, with an optional ` (alias)`.
const ITEM = /^- ([^\s:()]+(?::[^\s:()]+)*(?: \([^\s()]+\))?)(?:: |:$|$)/;

// The listing with every skill's name and none of its description, after the header and NAMES_NOTE. null
// when the text holds no item line or the result would not be shorter (the listing is then left as is).
export function skillNamesOnly(text) {
  if (typeof text !== 'string' || text === '') return null;
  const lines = text.split('\n');
  const head = [];
  const names = [];
  let seen = false;
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '');
    const m = ITEM.exec(line);
    if (m) {
      seen = true;
      names.push(m[1]);
    } else if (!seen) head.push(line);
    // B6 review F4: a column-0 `- ` line after the first item that is no item line cannot be told from a
    // skill whose name the parser cannot read: the listing stays as it is.
    else if (line.startsWith('- ')) return null;
  }
  if (!names.length) return null;
  while (head.length && head[head.length - 1].trim() === '') head.pop();
  const out = (head.length ? head.join('\n') + '\n\n' : '') + NAMES_NOTE + '\n' + names.map((n) => `- ${n}`).join('\n');
  if (out.length >= text.length) return null;
  return { text: out, items: names.length, beforeChars: text.length, afterChars: out.length };
}

// B8 invariant of the names-only rewrite, checked independently of its parser: every column-0 `- <name>`
// item of the listing (the name up to the first `: ` or the line end, one word) has its own `- <name>` line
// in the rewritten text. A name the parser could not read fails it, and the listing then stays as it is.
export function listingKeepsNames(before, after) {
  if (typeof before !== 'string' || typeof after !== 'string') return false;
  const kept = new Set(after.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2).replace(/\r$/, '')));
  for (const raw of before.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.startsWith('- ')) continue;
    const rest = line.slice(2);
    const cut = rest.indexOf(': ');
    const name = (cut >= 0 ? rest.slice(0, cut) : rest.endsWith(':') ? rest.slice(0, -1) : rest).trim();
    if (name === '' || /\s/.test(name.replace(/ \([^()]*\)$/, ''))) continue;
    if (!kept.has(name)) return false;
  }
  return true;
}

// ---------------------------------------------------------------- claude.ai connectors (0.4.1 item 1)
//
// Opt-in (`prefix.agentConnectors: drop-unmentioned`); off in every shipped profile since 0.5.0.
// Engine facts (Claude Code 2.1.331, the probe runs of this project): `tool.offer` answering
// `isOffered: false` for an agent loop's `mcp__claude_ai_*` tools makes the engine drop their definitions, their
// deferred-listing lines AND that server's section of the agent's MCP instruction block (the provider reads
// `plugin: "mcp:claude.ai <Server>"`). An agent whose definition lists its tools (no claude.ai tool in its pool) still
// gets the instruction block: `prompt.attachment` strips its `## claude.ai <Server>` sections (patch B). Only claude.ai
// connectors, never another MCP server (another user's agents may depend on theirs).

export const CONNECTOR_PREFIX = 'mcp__claude_ai_';
const CONNECTOR_PLUGIN = 'mcp:claude.ai ';
export const MCP_INSTRUCTIONS_HEAD = '# MCP Server Instructions';
const CONNECTOR_HEADING = '## claude.ai ';
export const MAX_CONNECTOR_SERVERS = 200;

// A server name as compared everywhere: lower case, every run of other characters one space ("Acme_Notes",
// "Acme Notes", "acme-notes" -> "acme notes").
export function connectorNorm(name) {
  return typeof name === 'string' ? name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 120) : '';
}

// The claude.ai server a tool belongs to (its normalised name), or null: the tool name `mcp__claude_ai_<S>__<tool>`
// or the provider `mcp:claude.ai <Server>`.
export function connectorOf(tool, provider) {
  if (typeof tool === 'string' && tool.startsWith(CONNECTOR_PREFIX)) {
    const rest = tool.slice(CONNECTOR_PREFIX.length);
    const i = rest.indexOf('__');
    const n = connectorNorm(i > 0 ? rest.slice(0, i) : rest);
    if (n) return n;
  }
  const pl = provider && typeof provider === 'object' && typeof provider.plugin === 'string' ? provider.plugin : '';
  if (pl.startsWith(CONNECTOR_PLUGIN)) {
    const n = connectorNorm(pl.slice(CONNECTOR_PLUGIN.length));
    if (n) return n;
  }
  return null;
}

// The display name a provider gives (for the instruction-block heading), or null.
export function connectorDisplay(provider) {
  const pl = provider && typeof provider === 'object' && typeof provider.plugin === 'string' ? provider.plugin : '';
  return pl.startsWith(CONNECTOR_PLUGIN) ? pl.slice(CONNECTOR_PLUGIN.length).slice(0, 120) : null;
}

const escapeWord = (w) => w.replace(/[^a-z0-9]/g, '');

// What the spawn text says about connectors, kept instead of the text (names only):
//   scanned  the servers known when the spawn was seen (their names were looked for)
//   hits     those of them the text names (as words, any case, spaces / `_` / `-` / `.` between the words)
//   tokens   servers named as `mcp__claude_ai_<S>` (known or not)
export function connectorMentions(text, known = []) {
  const t = typeof text === 'string' ? text.slice(0, MENTION_SCAN_CHARS) : '';
  const scanned = [...new Set((Array.isArray(known) ? known : []).map(connectorNorm).filter(Boolean))].slice(0, MAX_CONNECTOR_SERVERS);
  const out = { scanned, hits: [], tokens: [] };
  if (t === '') return out;
  const low = t.toLowerCase();
  for (const n of scanned) {
    const words = n.split(' ').map(escapeWord).filter(Boolean);
    if (!words.length) continue;
    if (new RegExp(`(?:^|[^a-z0-9])${words.join('[\\s_.\\-]*')}(?![a-z0-9])`).test(low)) out.hits.push(n);
  }
  const re = /mcp__claude_ai_([A-Za-z0-9_.-]{1,120}?)(?:__|(?![A-Za-z0-9_.-]))/g;
  let m;
  let guard = 0;
  while ((m = re.exec(t)) && guard++ < 200) {
    const n = connectorNorm(m[1]);
    if (n && !out.tokens.includes(n)) out.tokens.push(n);
  }
  return out;
}

// The tools an agent definition's `tools:` line (or YAML list) names, or null when it names none / has none.
export function frontmatterToolNames(text) {
  if (typeof text !== 'string') return null;
  const fm = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!fm) return null;
  const m = /^tools:[ \t]*(.*)$/m.exec(fm[1]);
  if (!m) return null;
  let v = m[1].replace(/#.*$/, '').trim();
  const out = [];
  if (v !== '' && v !== '[]' && v !== '""' && v !== "''") {
    v = v.replace(/^\[|\]$/g, '');
    for (const x of v.split(',')) {
      const name = x.trim().replace(/^["']|["']$/g, '');
      if (name) out.push(name);
    }
  } else {
    const after = fm[1].slice(m.index + m[0].length).split(/\r?\n/);
    for (const line of after.slice(1)) {
      const li = /^[ \t]+-[ \t]+(.+?)[ \t]*$/.exec(line);
      if (!li) break;
      out.push(li[1].replace(/^["']|["']$/g, ''));
    }
  }
  return out.length ? out.slice(0, 500) : null;
}

// The servers a definition's tool list names (`mcp__claude_ai_<S>` with or without a tool part).
export function connectorsListed(toolNames) {
  const out = [];
  for (const t of Array.isArray(toolNames) ? toolNames : []) {
    if (typeof t !== 'string' || !t.startsWith(CONNECTOR_PREFIX)) continue;
    const n = connectorOf(t.replace(/\*+$/, ''), null);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

// 0.4.1 review F1: the claude.ai servers prefix.keepTools keeps (a kept tool keeps its server's instruction section
// too). `all`: a pattern that keeps every connector (`*`, `mcp__*`, `mcp__claude_ai_*`: any `*` pattern whose stem is
// a prefix of `mcp__claude_ai_`); `servers`: servers a pattern names whole (`mcp__claude_ai_<S>__<tool>`,
// `mcp__claude_ai_<S>__*`, `mcp__claude_ai_<S>`); `prefixes`: a server name cut short by `*` (`mcp__claude_ai_Goo*`):
// every server whose normalised name starts so is kept (more kept, never less).
export function connectorKeeps(keepTools) {
  const out = { all: false, servers: [], prefixes: [] };
  for (const k of Array.isArray(keepTools) ? keepTools : []) {
    if (typeof k !== 'string' || k === '') continue;
    const star = k.endsWith('*');
    const stem = star ? k.slice(0, -1) : k;
    if (star && CONNECTOR_PREFIX.startsWith(stem)) {
      out.all = true;
      continue;
    }
    if (!stem.startsWith(CONNECTOR_PREFIX)) continue;
    const rest = stem.slice(CONNECTOR_PREFIX.length);
    const i = rest.indexOf('__');
    const n = connectorNorm(i > 0 ? rest.slice(0, i) : rest);
    if (!n) continue;
    const list = star && i < 0 ? out.prefixes : out.servers;
    if (!list.includes(n) && list.length < MAX_CONNECTOR_SERVERS) list.push(n);
  }
  return out;
}

// The scanned servers one mention record names: by name or `mcp__claude_ai_<S>` token.
function mentionedServers(mention, scanned) {
  const out = {};
  if (!mention || typeof mention !== 'object') return out;
  for (const n of scanned) {
    if ((mention.hits || []).includes(n) || (mention.tokens || []).includes(n)) out[n] = 'mentioned';
  }
  for (const n of mention.tokens || []) if (!out[n]) out[n] = 'mentioned';
  return out;
}

// One agent's connector decision, before its first request. `mode` is the cell's prefix.agentConnectors; dropping
// needs: an agent kind (never main), the spawn seen by this load (its text was scanned), and its definition known
// (a built-in or generic type, or a definition file read: `defTools` its tool list, null without one; `defMention`
// the connector mentions of its file, scanned like the spawn text: review F4). `used`: tool names any loop of the
// session called. `keepServers`: connectorKeeps(prefix.keepTools) (review F1: a kept tool keeps its server, so its
// instruction section stays). Returns { drop, keep: [servers], why: { server: reason }, scanned, reason }. A server is
// dropped only when it was scanned (known at the spawn) and nothing keeps it; prefix.keepTools is also checked per
// tool at the offer (connectorDrops).
export function decideConnectors({ main = false, mode = 'keep', kind = null, factsKnown = false, definitionKnown = false, defTools = null, defMention = null, mention = null, used = [], keepServers = null } = {}) {
  const d = { mode: mode === 'drop-unmentioned' ? mode : 'keep', drop: false, keep: [], why: {}, scanned: [], reason: null };
  const ks = keepServers && typeof keepServers === 'object' ? keepServers : { all: false, servers: [], prefixes: [] };
  if (d.mode !== 'drop-unmentioned') d.reason = 'prefix.agentConnectors is keep';
  else if (main) d.reason = 'the main session keeps its connectors';
  else if (!AGENT_KINDS.includes(kind)) d.reason = 'agent kind unknown';
  else if (ks.all === true) d.reason = 'prefix.keepTools keeps every connector';
  else if (!factsKnown || !mention) d.reason = 'spawn not seen by this load of the mod (its text is unknown)';
  else if (!definitionKnown) d.reason = 'its definition could not be read (it may list a connector)';
  else {
    const scanned = Array.isArray(mention.scanned) ? mention.scanned : [];
    const why = mentionedServers(mention, scanned);
    for (const t of Array.isArray(used) ? used : []) {
      const n = connectorOf(t, null);
      if (n && !why[n]) why[n] = 'used-in-session';
    }
    for (const n of connectorsListed(defTools)) if (!why[n]) why[n] = 'definition';
    for (const n of Object.keys(mentionedServers(defMention, scanned))) if (!why[n]) why[n] = 'definition';
    const servers = Array.isArray(ks.servers) ? ks.servers : [];
    const prefixes = Array.isArray(ks.prefixes) ? ks.prefixes : [];
    for (const n of scanned) if (!why[n] && (servers.includes(n) || prefixes.some((p) => n.startsWith(p)))) why[n] = 'keepTools';
    for (const n of servers) if (!why[n]) why[n] = 'keepTools';
    d.drop = true;
    d.keep = Object.keys(why).sort();
    d.why = why;
    d.scanned = scanned.slice();
    d.reason = 'drop-unmentioned';
  }
  return d;
}

// Whether `tool.offer` takes this tool from the agent: a claude.ai connector tool of a server the decision drops
// (scanned, not kept) that prefix.keepTools does not keep.
export function connectorDrops(conn, tool, provider, keepTools = []) {
  if (!conn || conn.drop !== true) return false;
  const n = connectorOf(tool, provider);
  if (!n) return false;
  if (keepByConfig(tool, keepTools)) return false;
  return serverDropped(conn, n);
}

// Whether the decision drops one server (normalised name).
export function serverDropped(conn, n) {
  return !!(conn && conn.drop === true && typeof n === 'string' && n !== '' && Array.isArray(conn.scanned) && conn.scanned.includes(n) && !(Array.isArray(conn.keep) && conn.keep.includes(n)));
}

// The MCP instruction block without the `## claude.ai <Server>` sections `dropServer(norm)` says go. Sections are
// split at every line that starts with `## `; the header (before the first section) and every other section stay
// byte-identical. Returns { text (null: nothing left but the header), dropped: [norm], keptSections } or null (not an
// instruction block, or nothing to drop), or { aborted: why, dropped: [] } (review F3: the block is left whole, no
// breaker) when a cut could take what is not that server's: a piece right after a dropped section whose heading is
// neither `## claude.ai ...` nor a known MCP server (`knownServers`, normalised names: the server's own `## ` heading
// inside its text, or anything the engine appends), or the engine's "The following MCP servers have disconnected"
// trailer anywhere in the text (it would ride on the last section).
export const DISCONNECTED_RE = /^The following MCP servers have disconnected\b/m;
export function stripConnectorSections(text, dropServer, knownServers = null) {
  if (typeof text !== 'string' || typeof dropServer !== 'function') return null;
  const lead = text.length - text.trimStart().length;
  if (!text.startsWith(MCP_INSTRUCTIONS_HEAD, lead)) return null;
  const known = knownServers instanceof Set ? knownServers : new Set(Array.isArray(knownServers) ? knownServers : []);
  const parts = text.split(/\n(?=## )/);
  const dropped = [];
  const kept = [parts[0]];
  let afterDrop = false;
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i];
    const head = p.slice(0, p.indexOf('\n') < 0 ? p.length : p.indexOf('\n'));
    if (afterDrop && !head.startsWith(CONNECTOR_HEADING) && !known.has(connectorNorm(head.slice(3)))) return { aborted: 'unknown heading after a dropped section', dropped: [] };
    afterDrop = false;
    if (head.startsWith(CONNECTOR_HEADING)) {
      const n = connectorNorm(head.slice(CONNECTOR_HEADING.length));
      if (n && dropServer(n)) {
        dropped.push(n);
        afterDrop = true;
        continue;
      }
    }
    kept.push(p);
  }
  if (!dropped.length) return null;
  if (DISCONNECTED_RE.test(text)) return { aborted: 'disconnected-servers trailer', dropped: [] };
  return { text: kept.length > 1 ? kept.join('\n') : null, dropped, keptSections: kept.length - 1 };
}

// Invariant before answering (B8 style): the header and every section that stays are byte-identical and in order, no
// dropped section is a non-claude.ai one, and every dropped one is gone.
export function sectionsIntact(before, after, dropped) {
  if (typeof before !== 'string') return false;
  const b = before.split(/\n(?=## )/);
  if (after === null) return b.length > 1 && b.slice(1).every((p) => p.startsWith(CONNECTOR_HEADING) && dropped.includes(connectorNorm(p.slice(CONNECTOR_HEADING.length, p.indexOf('\n') < 0 ? p.length : p.indexOf('\n')))));
  if (typeof after !== 'string') return false;
  const a = after.split(/\n(?=## )/);
  if (a[0] !== b[0]) return false;
  let j = 1;
  for (let i = 1; i < b.length; i++) {
    const p = b[i];
    const head = p.slice(0, p.indexOf('\n') < 0 ? p.length : p.indexOf('\n'));
    const isDropped = head.startsWith(CONNECTOR_HEADING) && dropped.includes(connectorNorm(head.slice(CONNECTOR_HEADING.length)));
    if (isDropped) continue;
    if (a[j] !== p) return false;
    j++;
  }
  if (j !== a.length) return false;
  return !a.slice(1).some((p) => p.startsWith(CONNECTOR_HEADING) && dropped.includes(connectorNorm(p.slice(CONNECTOR_HEADING.length, p.indexOf('\n') < 0 ? p.length : p.indexOf('\n')))));
}

// The dropped tools an engine listing text still offers (a deferred-tool listing lists one name per line). Lines
// under a heading that says tools went away ("... no longer available ...") name no offer and are not counted.
export function listedDropped(text, droppedTools) {
  if (typeof text !== 'string' || !droppedTools || typeof droppedTools.has !== 'function' || droppedTools.size === 0) return [];
  const out = [];
  let gone = false;
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t.startsWith(CONNECTOR_PREFIX)) {
      if (/\b(no longer|not|un)\s*available\b|\bremoved\b/i.test(t)) gone = true;
      else if (/\bavailable\b/i.test(t)) gone = false;
      continue;
    }
    if (!gone && droppedTools.has(t) && !out.includes(t)) out.push(t);
  }
  return out;
}

// A persisted connector decision as read back, or null (a record without one: keep everything).
export function parseConnectors(v) {
  if (!v || typeof v !== 'object' || typeof v.drop !== 'boolean') return null;
  const names = (x) => (Array.isArray(x) ? x.filter((n) => typeof n === 'string' && n.length <= 120).slice(0, MAX_CONNECTOR_SERVERS) : []);
  return { mode: v.mode === 'drop-unmentioned' ? v.mode : 'keep', drop: v.drop, keep: names(v.keep), scanned: names(v.scanned), why: v.why && typeof v.why === 'object' ? v.why : {}, reason: typeof v.reason === 'string' ? v.reason.slice(0, 300) : null };
}

// ---------------------------------------------------------------- telemetry

// The fields of one loop's `prefix/diet` event (after its first request): counts and chars only, tool
// names only for the engine tools the plugin deferred, removed or kept (never a description, never an MCP
// tool's name). `tools` maps a tool name to what `tool.describe` showed: { chars, engineDeferred,
// pluginDeferred }; `pool` the names offered to the loop; `removed` the names `tool.offer` took.
export function dietFields({ loop, kind, pool = [], removed = [], tools = new Map(), listing = null, decision = null, placement = null, usage = null, connDropped = 0, connBlock = null }) {
  const info = (n) => (tools && typeof tools.get === 'function' ? tools.get(n) : null) || null;
  const removedSet = new Set(removed);
  let front = 0;
  let frontChars = 0;
  let unknown = 0;
  let mcp = 0;
  let engineDeferred = 0;
  const deferred = [];
  let deferredChars = 0;
  let removedChars = 0;
  for (const name of pool) {
    if (name.startsWith('mcp__')) mcp++;
    const t = info(name);
    if (!t) {
      unknown++;
      continue;
    }
    if (t.engineDeferred) {
      engineDeferred++;
      continue;
    }
    front++;
    frontChars += t.chars || 0;
    if (removedSet.has(name)) removedChars += t.chars || 0;
    else if (t.pluginDeferred) {
      deferred.push(name);
      deferredChars += t.chars || 0;
    }
  }
  const removedFront = removed.filter((n) => {
    const t = info(n);
    return !t || !t.engineDeferred;
  });
  const listBefore = listing ? listing.beforeChars || 0 : 0;
  const listAfter = listing ? listing.afterChars || 0 : 0;
  const savedChars = deferredChars + removedChars;
  const estSavedTokens = Math.round(savedChars / TOOL_DESC_CHARS_PER_TOKEN + Math.max(0, listBefore - listAfter) / LISTING_CHARS_PER_TOKEN);
  const u = usage && typeof usage === 'object' ? usage : null;
  const n = (k) => (u && Number.isFinite(Number(u[k])) ? Number(u[k]) : null);
  const first = u ? { in: n('input_tokens'), cr: n('cache_read_input_tokens'), cw: n('cache_creation_input_tokens'), prompt: (n('input_tokens') || 0) + (n('cache_read_input_tokens') || 0) + (n('cache_creation_input_tokens') || 0) } : null;
  return {
    loop,
    kind: kind || null,
    mode: decision ? decision.mode : null,
    placement: placement ? (placement.defer ? 'defer' : 'off') : null,
    placementRule: placement && placement.rule ? placement.rule : null,
    removal: !!(decision && decision.removal),
    reason: decision ? decision.reason : null,
    rules: decision && decision.rules ? decision.rules : null,
    keeps: decision && decision.removal ? decision.keeps : undefined,
    keepWhy: decision && decision.removal ? decision.why : undefined,
    pool: {
      tools: pool.length,
      mcp,
      engineDeferred,
      unknown,
      frontBefore: front,
      frontCharsBefore: frontChars,
      deferred,
      deferredChars,
      removed: removed.filter((x) => REMOVABLE.includes(x)),
      removedFront: removedFront.length,
      removedChars,
      frontAfter: front - deferred.length - removedFront.length,
      frontCharsAfter: frontChars - deferredChars - removedChars,
    },
    listing: listing ? { action: listing.action, items: listing.items ?? null, beforeChars: listBefore, afterChars: listAfter } : null,
    savedChars,
    estSavedTokens,
    sharedPrefixBase: loop === 'main' ? SHARED_PREFIX_TOKENS[kind] ?? null : null,
    firstRequest: first,
    // 0.4.1 item 1: counts only (never a connector's or a tool's name). The instruction block arrives from the agent's
    // second request on, so `blockSections` is often 0 here even when it is stripped later.
    connectors: decision && decision.conn ? { mode: decision.conn.mode, drop: !!decision.conn.drop, scanned: (decision.conn.scanned || []).length, kept: (decision.conn.keep || []).length, droppedTools: connDropped, blockSections: connBlock ? connBlock.sections || 0 : 0, blockChars: connBlock ? connBlock.strippedChars || 0 : 0, reason: decision.conn.reason || null } : null,
  };
}

export function loopIdOf(e) {
  return str(e && e.agentId) || 'main';
}

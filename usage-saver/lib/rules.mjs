// usage-saver rule texts (PLAN §5, K7; B2): the built-in text an agent or the main session gets, composed
// from the text files in config/rules/ and the policy values of its cell (rules.level, rules.strongLines,
// rules.longAgentLines, rules.pack). Pure functions only: no imports, no I/O, no clock. The hooks read the
// files and pass their contents in; the hunter pack's text (the exact v0.2.1 block, core.buildRuleBlock)
// is passed in as well.
//
// Every text is a list of factual statements, not commands; it never names effort, thinking or a model
// and never asks to skip a step or a check (tests/rules-text.test.mjs). The composed text of a cell is a
// pure function of the files, the cell's knob values and the two shaping switches, so it is byte-stable
// across requests and sessions (no dates, ids or counters): it can sit in a cached prefix.

// The text files (config/rules/<file>), one statement per line, each file ending with one newline.
export const RULE_FILES = {
  lite: 'lite.txt', // level `lite`: header + 2 lines
  full: 'full.txt', // level `full`: header + 9 lines, the outline and saved-output lines included
  savedOutput: 'saved-output.txt', // 1 line: every level when Bash shaping is on (G1); also a line of full.txt
  outline: 'outline.txt', // 1 line: a line of full.txt, sent only when Read shaping is on
  strong: 'strong.txt', // 2 lines: `tools`, `scope`
  codeMin: 'code-min.txt', // 3 lines (rules.code `min`): build only what the task asks, what exists first, the floor
  toolsMiddle: 'strong-tools-middle.txt', // 1 line: the middle sentence of `tools` (pack and review roles)
  longAgent: 'long-agent.txt', // 6 lines, in LONG_AGENT_IDS order
  addOnHeader: 'add-on-header.txt', // 1 line: heads the lines a resumed agent gets on top of its first text, and the lines after a pack
  roles: 'roles.txt', // 2 lines, in ROLE_IDS order (0.4.0 item 9): the lead's shared-brief line (opt-in since 0.4.1 item 8), the teammate's one-message line
};

// SHA-256 of each file's bytes as shipped. A file that differs is still used (the user may edit it);
// telemetry then says `pinned: false`. tests/rules-text.test.mjs pins the same values independently.
export const PINNED_SHA256 = {
  lite: '76fe089b1d1a850b6ffc1186a300e43317cbf955891250d81c0b253dcb82d487',
  full: '8ed416e32c29ac2bc2dd5bbc4ddfbfb851457b85912bcc2b57ac14de0f1d43bf',
  savedOutput: '50e438bb140c69fc48f1c4b71294b50566a750fa401b171b381949f63ea6f3d7',
  outline: '515ec8899e0362affa7de0d35c2a1888c137c69f256266e9dd74525cc8bff9b1',
  strong: 'dea43829180e137c5b7bd921985193e046a0df2699dc5b61ef52de1fc4ea0a61',
  codeMin: '8e7f0a4f8c4d039055323a8afed4f15a2e4acc8c58b8e28c400d8a744c33a67b',
  toolsMiddle: '1c744120868642af54f96166dc6e361b47a7e05a2e2bcdbcdb8deae9a2e3be70',
  longAgent: '8e2eb33af71302159703f1d1977ce5858c95e45579224bc4a38b2c5dd2dd3a71',
  addOnHeader: '2bd16fedebf8b0a6d0e796bb59b6b6bfc1e0d139cd26348f338058db3fed9894',
  roles: '421f6937a511f91619334ff433a99fd6f65a41705b7679e4aa5ed586a604346d',
};

// Lines each file must hold.
const LINE_COUNTS = { lite: 3, full: 10, savedOutput: 1, outline: 1, strong: 2, codeMin: 3, toolsMiddle: 1, longAgent: 6, addOnHeader: 1, roles: 2 };

export const LEVELS = ['lite', 'full', 'strong'];
// policy.mjs KNOBS['rules.code'].values: `min` adds the three lines of code-min.txt after the level (and strong) lines.
export const CODE_LEVELS = ['off', 'min'];
// What the profile and the doctor say about the shipped file (tests/v050-wp7-rules.test.mjs checks them against it).
export const CODE_FACTS = Object.freeze({ min: Object.freeze({ lines: 3, chars: 485, tokens: 162 }) });
export const STRONG_IDS = ['tools', 'tools-middle', 'scope'];
// policy.mjs KNOBS['rules.longAgentLines'].values, in the order of long-agent.txt (PLAN §5: the three
// STANDARD lines, then the three STRONG adds).
export const LONG_AGENT_IDS = ['patch-data-files', 'save-rerun-scripts', 'no-bash-description', 'lean-one-off-scripts', 'notes-once-cite-path', 'no-code-repeated-in-prose'];
// policy.mjs KNOBS['rules.roleLines'].values, in the order of roles.txt (0.4.0 item 9; P1: most of the wasted lead
// wakes were teammate messages). STANDARD and STRONG send the teammate's line to teammates. 0.4.1 item 8: no shipped
// profile sends the lead's "shared brief first, per-agent part last" line any more: a spawn prompt is one content
// block and cache hits land only on block boundaries, so the order inside it gains nothing (verify P4 arm b read 79%
// = the agent's system + tools prefix; only a byte-identical prompt reached 100%: the probe runs of this project). The id
// and its text stay, so a user overlay that names it still validates and still gets the 0.4.0 line.
export const ROLE_IDS = ['lead-shared-brief', 'teammate-one-message'];
// A level `strong` cell with no strongLines selected gets PLAN §5's whole `strong` text.
export const DEFAULT_STRONG_LINES = ['tools', 'scope'];
export const PACKS = ['none', 'hunter-v2'];

// Token budgets (PLAN §5), estimated as chars / CHARS_PER_TOKEN: PLAN's conservative ratio (C1 v2 measured
// 3.13 chars per token on Haiku, so a real count is about 4% lower). Levels are budgeted with every
// optional line they can carry except the add-ons below, which have their own budgets.
export const CHARS_PER_TOKEN = 3.0;
export const BUDGETS = {
  lite: 150, // lite.txt
  savedOutput: 40, // the G1 line (≈35 tokens)
  liteWithSavedOutput: 190,
  full: 450, // full.txt (outline and saved-output lines on)
  strong: 600, // full.txt + both strong lines
  longAgentStandard: 150, // the three STANDARD lines (PLAN: "about 90"; measured 141 at 3.0)
  longAgentAll: 275, // all six
  addOnHeader: 45,
  codeMin: 165, // code-min.txt (485 chars, about 162 tokens at 3.0)
  // 0.4.0 item 9: one role line, on top of its block's own budget (the spec: +200 chars at most per block).
  roleLine: 66,
};
// Claude Code moves additionalContext over this many characters to a file with a short preview.
export const CONTEXT_LIMIT_CHARS = 10000;

export function tokenEstimate(text) {
  return typeof text === 'string' ? Math.ceil(text.length / CHARS_PER_TOKEN) : 0;
}

// The file contents as lines (CRLF accepted; one trailing newline expected). Returns { pieces, errors }:
// pieces.<name> is an array of lines, or null when the file is missing or has the wrong shape (a cell
// that needs it then gets no text).
export function parsePieces(texts) {
  const pieces = {};
  const errors = [];
  for (const [name, file] of Object.entries(RULE_FILES)) {
    const t = texts ? texts[name] : null;
    if (typeof t !== 'string') {
      pieces[name] = null;
      errors.push(`config/rules/${file}: missing`);
      continue;
    }
    const lines = t.replace(/^﻿/, '').replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
    if (lines.length !== LINE_COUNTS[name] || lines.some((l) => l.trim() === '')) {
      pieces[name] = null;
      errors.push(`config/rules/${file}: expected ${LINE_COUNTS[name]} non-empty lines, found ${lines.filter((l) => l.trim() !== '').length} of ${lines.length}`);
      continue;
    }
    pieces[name] = lines;
  }
  // full.txt holds the outline and saved-output lines exactly once each, so they can be left out.
  if (pieces.full) {
    for (const opt of ['outline', 'savedOutput']) {
      if (pieces[opt] && pieces.full.filter((l) => l === pieces[opt][0]).length !== 1) {
        errors.push(`config/rules/${RULE_FILES.full}: must hold the line of ${RULE_FILES[opt]} exactly once`);
        pieces.full = null;
        break;
      }
    }
  }
  return { pieces, errors };
}

const need = (pieces, name) => {
  const p = pieces && pieces[name];
  if (!p) throw new Error(`rule text config/rules/${RULE_FILES[name]} is not available`);
  return p;
};

const listOf = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

// The strong lines a cell gets, in canonical order. Only level `strong` carries them. A pack never gets
// `tools` (only its middle sentence) nor `scope` (PLAN §5: "never 'the first reading is tried', never the
// scope limiter"); `tools` already holds `tools-middle`.
export function strongLinesFor({ level, strongLines, pack }) {
  if (level !== 'strong') return [];
  let sel = listOf(strongLines).filter((x) => STRONG_IDS.includes(x));
  if (!sel.length) sel = [...DEFAULT_STRONG_LINES];
  if (pack && pack !== 'none') sel = sel.filter((x) => x !== 'scope').map((x) => (x === 'tools' ? 'tools-middle' : x));
  const out = [];
  if (sel.includes('tools')) out.push('tools');
  else if (sel.includes('tools-middle')) out.push('tools-middle');
  if (sel.includes('scope')) out.push('scope');
  return out;
}

export function longAgentLinesFor(longAgentLines) {
  const sel = listOf(longAgentLines);
  return LONG_AGENT_IDS.filter((id) => sel.includes(id));
}

export function roleLinesFor(roleLines) {
  const sel = listOf(roleLines);
  return ROLE_IDS.filter((id) => sel.includes(id));
}

// The text for one cell.
//   knobs     { level, strongLines, longAgentLines, pack }: the cell's policy values
//   pieces    parsePieces().pieces
//   shaping   { bash, read }: Bash output shaping and Read shaping switched on (config shape.*.enabled)
//   packText  the pack's own text, required when knobs.pack is a pack
// Returns { text, level, pack, lines: { savedOutput, outline, strong, longAgent } }. Throws when a piece
// the cell needs is missing (the caller sends nothing and logs it).
export function composeRules({ knobs, pieces, shaping, packText }) {
  const k = knobs || {};
  const level = LEVELS.includes(k.level) ? k.level : 'lite';
  const pack = PACKS.includes(k.pack) ? k.pack : 'none';
  const bash = !!(shaping && shaping.bash);
  const read = !!(shaping && shaping.read);
  // The code lines go to cells without a pack. Where they are on, level `strong` drops its `scope` line: the code
  // lines already say what the task covers and no more, so the two would state it twice.
  const code = pack === 'none' && CODE_LEVELS.includes(k.code) && k.code !== 'off' ? k.code : 'off';
  // A user's own `rules.strongLines` (knobs.keepScope) keeps it: their list is sent as they wrote it.
  const strong = strongLinesFor({ level, strongLines: k.strongLines, pack }).filter((id) => code === 'off' || k.keepScope === true || id !== 'scope');
  const longAgent = longAgentLinesFor(k.longAgentLines);
  const roles = roleLinesFor(k.roleLines);
  const L = [];
  const lines = { savedOutput: false, outline: false, strong, code: code === 'off' ? null : code, longAgent, roles };
  if (pack !== 'none') {
    if (typeof packText !== 'string' || packText === '') throw new Error(`the text of pack ${pack} is not available`);
    L.push(packText);
    // The pack block stays byte-identical and first; lines that follow it come under the add-on header,
    // so they read as the plugin's further notes, not as part of the measured block.
    if (strong.length || longAgent.length || roles.length) L.push(need(pieces, 'addOnHeader')[0]);
  } else if (level === 'lite') {
    L.push(...need(pieces, 'lite'));
    if (bash) {
      L.push(need(pieces, 'savedOutput')[0]);
      lines.savedOutput = true;
    }
  } else {
    const so = need(pieces, 'savedOutput')[0];
    const ol = need(pieces, 'outline')[0];
    for (const l of need(pieces, 'full')) {
      if (l === so && !bash) continue;
      if (l === ol && !read) continue;
      L.push(l);
    }
    lines.savedOutput = bash;
    lines.outline = read;
  }
  for (const id of strong) {
    if (id === 'tools') L.push(need(pieces, 'strong')[0]);
    else if (id === 'tools-middle') L.push(need(pieces, 'toolsMiddle')[0]);
    else if (id === 'scope') L.push(need(pieces, 'strong')[1]);
  }
  if (code !== 'off') L.push(...need(pieces, 'codeMin'));
  const la = longAgent.length ? need(pieces, 'longAgent') : null;
  for (const id of longAgent) L.push(la[LONG_AGENT_IDS.indexOf(id)]);
  const rl = roles.length ? need(pieces, 'roles') : null;
  for (const id of roles) L.push(rl[ROLE_IDS.indexOf(id)]);
  return { text: L.join('\n'), level, pack, lines };
}

// The lines a resumed agent gets on top of the text it got at its start: the long-agent lines its cell
// now has that the first text did not carry, under the add-on header. Rules level, strong lines and pack
// stay as decided at the start (PLAN M0.4). Returns { text, lines } or null when nothing is new.
export function composeAddOn({ pieces, longAgentLines, sentLongAgent }) {
  const sent = new Set(listOf(sentLongAgent));
  const fresh = longAgentLinesFor(longAgentLines).filter((id) => !sent.has(id));
  if (!fresh.length) return null;
  const la = need(pieces, 'longAgent');
  return { text: [need(pieces, 'addOnHeader')[0], ...fresh.map((id) => la[LONG_AGENT_IDS.indexOf(id)])].join('\n'), lines: fresh };
}

// The knob values the texts read, from a policy resolution (policy.resolveCell().knobs). `keepScope`: the user set
// `rules.strongLines` themselves (its source is neither the default nor a shipped rule), so the `scope` line stays.
export function rulesKnobs(knobs) {
  const v = (p) => (knobs && knobs[p] ? knobs[p].value : undefined);
  const src = knobs && knobs['rules.strongLines'] ? String(knobs['rules.strongLines'].source) : 'default';
  const keepScope = src !== 'default' && !src.startsWith('standard:') && !src.startsWith('strong:') && !src.startsWith('constraint:');
  return { level: v('rules.level'), strongLines: v('rules.strongLines'), longAgentLines: v('rules.longAgentLines'), pack: v('rules.pack'), roleLines: v('rules.roleLines'), code: v('rules.code'), keepScope };
}

// The rule that set each of those knobs, for telemetry ({ knob: source }).
export function rulesSources(knobs) {
  const out = {};
  for (const p of ['rules.level', 'rules.strongLines', 'rules.longAgentLines', 'rules.pack', 'rules.roleLines', 'rules.code']) if (knobs && knobs[p]) out[p] = knobs[p].source;
  return out;
}

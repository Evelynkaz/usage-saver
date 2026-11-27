// rules-text (B2, PLAN §5): the built-in rule texts. Each file is pinned by SHA-256 here, independently
// of the pins in lib/rules.mjs; token budgets are enforced with PLAN's conservative estimate (chars / 3.0;
// C1 v2 measured 3.13 chars per token on Haiku); the texts state facts, never set a parameter (no effort,
// thinking or model wording) and never ask to skip a step or a check; the hunter pack is byte-identical, except the plugin name in line 1 (0.5.0 R1.4), to
// v0.2.1 (fixtures written from plugin-v3/.snapshots/v0.2.1 by plugin-v3/tools/hunter-pack-fixtures.mjs);
// the text of a cell is byte-stable; the level of every cell of the §4 grid is the one the PLAN gives.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as c from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import * as rules from '../lib/rules.mjs';
import * as io from '../lib/node-io.mjs';
import { ROOT, DEFAULTS, clone, HUNTER_DEFAULTS } from './helpers.mjs';

const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
const RULES_DIR = path.join(ROOT, 'config', 'rules');

// ---------------------------------------------------------------- pins

const FILE_PINS = {
  // 0.4.0 item 9: the ranged-read line made tool-neutral (lite 449 -> 440, full 1318 -> 1309).
  // 0.5.0 WP7 W4: line 2 says "The user prefers" (was "The operator prefers": 4 chars shorter in each).
  'lite.txt': ['76fe089b1d1a850b6ffc1186a300e43317cbf955891250d81c0b253dcb82d487', 424],
  'full.txt': ['8ed416e32c29ac2bc2dd5bbc4ddfbfb851457b85912bcc2b57ac14de0f1d43bf', 1293], // B3 review F9: the outline line reworded
  // 0.5.0 WP7 W4: the three code lines (rules.code = min).
  'code-min.txt': ['8e7f0a4f8c4d039055323a8afed4f15a2e4acc8c58b8e28c400d8a744c33a67b', 486],
  'saved-output.txt': ['50e438bb140c69fc48f1c4b71294b50566a750fa401b171b381949f63ea6f3d7', 119],
  'outline.txt': ['515ec8899e0362affa7de0d35c2a1888c137c69f256266e9dd74525cc8bff9b1', 129], // B3 review F9
  'strong.txt': ['dea43829180e137c5b7bd921985193e046a0df2699dc5b61ef52de1fc4ea0a61', 436], // B2 review F8: scope line
  'strong-tools-middle.txt': ['1c744120868642af54f96166dc6e361b47a7e05a2e2bcdbcdb8deae9a2e3be70', 79],
  'long-agent.txt': ['8e2eb33af71302159703f1d1977ce5858c95e45579224bc4a38b2c5dd2dd3a71', 746], // B2 review F6 (line 1), F7 (line 3)
  'add-on-header.txt': ['2bd16fedebf8b0a6d0e796bb59b6b6bfc1e0d139cd26348f338058db3fed9894', 99], // B2 review F6: heads lines after a pack too
  'roles.txt': ['421f6937a511f91619334ff433a99fd6f65a41705b7679e4aa5ed586a604346d', 298], // 0.4.0 item 9: lead (opt-in since 0.4.1 item 8), teammate
};

// The composed text of the common cells (what an agent or the main session actually receives).
const CELL_PINS = {
  lite: [{ level: 'lite' }, { bash: false, read: false }, 'bf842369d8f4569624b7713b9a284d3db88eaad83d0aee0b878a7e2fdfb0d02e', 423],
  'lite + saved-output (G1)': [{ level: 'lite' }, { bash: true, read: true }, '4d5e4415ef215772e8cadfe3628cda3879ae4efe16f976619427ea1294426856', 542],
  full: [{ level: 'full' }, { bash: true, read: true }, 'a54b0bda90175acabf820503de93acab25e052439b15580b7cb2d61635f0f793', 1292],
  // B2 review F1: where Read shaping does not act (from B3: only with shape.read.enabled off) full goes out
  // without the outline line.
  'full, C2 not acting': [{ level: 'full' }, { bash: true, read: false }, 'ed0ac505871ee0cf8a88a9d2e128e74ccfbf0441098b4b5df3a4c2eee55e9c56', 1163],
  'full + 3 long-agent lines': [{ level: 'full', longAgentLines: ['patch-data-files', 'save-rerun-scripts', 'no-bash-description'] }, { bash: true, read: true }, 'b7eac8497bd67f3e34627afda8f7fd6b82382f9eb1ccab48c65787dc17829dd9', 1666],
  'full + 3 long-agent lines, C2 not acting': [{ level: 'full', longAgentLines: ['patch-data-files', 'save-rerun-scripts', 'no-bash-description'] }, { bash: true, read: false }, '139df72c8f24a7ee8f816278332518cbef792e002b27bb0c0de9e7318e242d00', 1537],
  'strong (tools, scope)': [{ level: 'strong', strongLines: ['tools', 'scope'] }, { bash: true, read: true }, '4810fe33a50f57c530a09fd3b06ebbbbbec678e0676a437c1d16e81f4a799b42', 1728],
  'strong (tools, scope), C2 not acting': [{ level: 'strong', strongLines: ['tools', 'scope'] }, { bash: true, read: false }, '2aeb72f9ab322695ccd4a38be6a51caf4f510c9e9b4ae7f4483c68febb549604', 1599],
  'strong (tools-middle)': [{ level: 'strong', strongLines: ['tools-middle'] }, { bash: true, read: true }, '4c43542c01480f5968ecd1bfaa6ac98beb12e88e90558a2d81569e12f7cc1d45', 1371],
  // 0.4.0 item 9: the role lines, last (STANDARD: the teammate's on teammates; 0.4.1 item 8: main loops get none, the
  // lead's line only from a user overlay, same bytes as 0.4.0).
  'lite + saved-output + lead line (main, overlay)': [{ level: 'lite', roleLines: ['lead-shared-brief'] }, { bash: true, read: true }, '0f52d304e89eeaddc299847d84fed5131a8f22236992dc7afdb4d062e406e30c', 681],
  'full + lead line (main, overlay)': [{ level: 'full', roleLines: ['lead-shared-brief'] }, { bash: true, read: true }, 'c67fdc75f1f931bac11c24587b2d0b9dac9d1735e247bc163cee172201915af1', 1431],
  'lite + 3 long-agent lines + teammate line': [{ level: 'lite', longAgentLines: ['patch-data-files', 'save-rerun-scripts', 'no-bash-description'], roleLines: ['teammate-one-message'] }, { bash: true, read: true }, '28fcdaffb5adfa8e53863f812953bc3de13e51687e1bd476e89ac6cc09c2164f', 1075],
  'full + 3 long-agent lines + teammate line': [{ level: 'full', longAgentLines: ['patch-data-files', 'save-rerun-scripts', 'no-bash-description'], roleLines: ['teammate-one-message'] }, { bash: true, read: true }, '7e524c0d8376d60e4a712a8ee403168a0d19a387342851f10c32e4ea2fff5e54', 1825],
};

const loaded = io.loadRuleTexts({ root: ROOT });
const { pieces, errors: pieceErrors } = rules.parsePieces(loaded.texts);
const ON = { bash: true, read: true };
const compose = (knobs, shaping = ON, packText) => rules.composeRules({ knobs: { level: 'lite', strongLines: [], longAgentLines: [], pack: 'none', ...knobs }, pieces, shaping, packText });
const PACK = c.buildRuleBlock(DEFAULTS);
const PACK_SCHEMA = c.buildRuleBlock(DEFAULTS, { schema: true });
const LONG3 = ['patch-data-files', 'save-rerun-scripts', 'no-bash-description'];
const LONG6 = [...LONG3, 'lean-one-off-scripts', 'notes-once-cite-path', 'no-code-repeated-in-prose'];

test('pins: every rule text file has its pinned SHA-256 and size; lib/rules.mjs pins the same values; the files parse clean', () => {
  assert.deepEqual(fs.readdirSync(RULES_DIR).sort(), Object.keys(FILE_PINS).sort(), 'no other file in config/rules/');
  assert.deepEqual(Object.values(rules.RULE_FILES).sort(), Object.keys(FILE_PINS).sort());
  for (const [name, file] of Object.entries(rules.RULE_FILES)) {
    const bytes = fs.readFileSync(path.join(RULES_DIR, file));
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), FILE_PINS[file][0], `${file} sha256`);
    assert.equal(bytes.length, FILE_PINS[file][1], `${file} size`);
    assert.equal(rules.PINNED_SHA256[name], FILE_PINS[file][0], `rules.mjs pin of ${file}`);
    assert.equal(loaded.sha256[name], FILE_PINS[file][0], `loadRuleTexts hashes ${file}`);
  }
  assert.deepEqual(pieceErrors, []);
  assert.deepEqual(loaded.errors, []);
});

test('pins: the composed text of the common cells', () => {
  for (const [label, [knobs, shaping, want, chars]] of Object.entries(CELL_PINS)) {
    const t = compose(knobs, shaping).text;
    assert.equal(sha(t), want, `${label} sha256`);
    assert.equal(t.length, chars, `${label} chars`);
  }
});

test('byte-stable files: ASCII, LF only, one trailing newline, no blank line, no date, time, id or counter', () => {
  for (const file of Object.keys(FILE_PINS)) {
    const t = fs.readFileSync(path.join(RULES_DIR, file), 'utf8');
    assert.match(t, /^[\x20-\x7e\n]+$/, `${file}: printable ASCII and LF only`);
    assert.ok(t.endsWith('\n') && !t.endsWith('\n\n'), `${file}: one trailing newline`);
    assert.doesNotMatch(t, /\n\n/, `${file}: no blank line`);
    assert.doesNotMatch(t, /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}:\d{2}\b|\b[0-9a-f]{12,}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-/i, `${file}: no date, time or id`);
  }
});

test('the hunter pack hunter-v2 is v0.2.1 byte for byte, except the plugin name in line 1 (0.5.0 R1.4), in all 8 variants (fixtures from .snapshots/v0.2.1)', () => {
  const PINS = {
    'v2.txt': '1faa12b79087f42240a21b0790532772a2032a022d86aeefe1e4ae86d1a7db9b',
    'v2-schema.txt': '57f462f8ae522d5062d81ba4e3919615c1986a87cb0dc3c42f7a656dbfcb32f7',
    'v2-no-spill.txt': '521a2b98e88c1da40938d0269bf724519e39a3b527944eedb0999f53c4ced5f4',
    'v2-schema-no-spill.txt': '50931d4013a29e53222008b53aa765ba1125dba3b703c8c14182d694ef75e59b',
    'v2-no-outline.txt': '47082112b35f8452a8f91cffafa6e3f23ba60facaf7707185e0be158394c7266',
    'v2-schema-no-outline.txt': 'b3446f7eaf2d55664adea3bb63bdb5195b9e9c9bb27ce6d8f90d0d0beb316d29',
    'v2-no-outline-no-spill.txt': 'a43de89752ff8246888a5a79bdf3d06cc3a86f3afb04b5a2cd1a122499adda1a',
    'v2-schema-no-outline-no-spill.txt': '1ee747d5f76d0dd3770b0182fe1f4f1315a944baa8856b8ab9fe62ca68c1b976',
  };
  const dir = path.join(ROOT, 'tests', 'fixtures', 'hunter-v2');
  assert.deepEqual(fs.readdirSync(dir).sort(), Object.keys(PINS).sort());
  for (const outline of [true, false]) {
    for (const spill of [true, false]) {
      for (const schema of [false, true]) {
        const name = `v2${schema ? '-schema' : ''}${outline ? '' : '-no-outline'}${spill ? '' : '-no-spill'}.txt`;
        const fixture = fs.readFileSync(path.join(dir, name), 'utf8');
        assert.equal(sha(fixture), PINS[name], `${name} pinned`);
        const cfg = clone(DEFAULTS);
        cfg.shape.read.enabled = outline;
        cfg.shape.bash.enabled = spill;
        const v3 = c.buildRuleBlock(cfg, { schema });
        assert.equal(v3, fixture, `${name}: the v3 pack is the v0.2.1 block`);
        // Composed for a pack cell, the block comes first and unchanged, whatever the level.
        for (const level of ['lite', 'full']) assert.equal(compose({ level, pack: 'hunter-v2' }, { bash: spill, read: outline }, v3).text, v3, `${name} ${level}`);
        // B2 review F6: lines after the pack come under the add-on header; the pack block itself is unchanged.
        assert.equal(compose({ level: 'strong', strongLines: ['tools-middle'], pack: 'hunter-v2' }, { bash: spill, read: outline }, v3).text, `${v3}\n${pieces.addOnHeader[0]}\n${pieces.toolsMiddle[0]}`, `${name} strong`);
      }
    }
  }
  assert.equal(sha(PACK), PINS['v2.txt']);
  assert.equal(sha(PACK_SCHEMA), PINS['v2-schema.txt']);
});

// ---------------------------------------------------------------- budgets

const tok = (t) => rules.tokenEstimate(t);

test('budgets (chars / 3.0): lite <= 150, the G1 saved-output line <= 40, full <= 450, strong <= 600, long-agent lines 150 / 275, add-on header <= 45', () => {
  assert.equal(rules.CHARS_PER_TOKEN, 3.0);
  const lite = compose({ level: 'lite' }, { bash: false, read: false }).text;
  const liteSaved = compose({ level: 'lite' }).text;
  const full = compose({ level: 'full' }).text;
  const strong = compose({ level: 'strong', strongLines: ['tools', 'scope'] }).text;
  const sizes = {
    lite: [tok(lite), rules.BUDGETS.lite, 150],
    savedOutput: [tok(pieces.savedOutput[0]), rules.BUDGETS.savedOutput, 40],
    liteWithSavedOutput: [tok(liteSaved), rules.BUDGETS.liteWithSavedOutput, 190],
    full: [tok(full), rules.BUDGETS.full, 450],
    strong: [tok(strong), rules.BUDGETS.strong, 600],
    longAgentStandard: [tok(pieces.longAgent.slice(0, 3).join('\n')), rules.BUDGETS.longAgentStandard, 150],
    longAgentAll: [tok(pieces.longAgent.join('\n')), rules.BUDGETS.longAgentAll, 275],
    addOnHeader: [tok(pieces.addOnHeader[0]), rules.BUDGETS.addOnHeader, 45],
    // 0.4.0 item 9: each role line on top of its block, +200 chars at most (SPEC-0.4.0; 0.4.1 item 8: the lead's is opt-in).
    roleLead: [tok(pieces.roles[0]), rules.BUDGETS.roleLine, 66],
    roleMate: [tok(pieces.roles[1]), rules.BUDGETS.roleLine, 66],
  };
  for (const [name, [have, budget, plan]] of Object.entries(sizes)) {
    assert.equal(budget, plan, `${name}: the budget in rules.mjs is the PLAN's`);
    assert.ok(have <= budget, `${name}: ${have} tokens (est.) over the budget ${budget}`);
  }
  // The measured sizes.
  assert.deepEqual([lite.length, liteSaved.length, full.length, strong.length], [423, 542, 1292, 1728], 'B2 review F8: the scope line is 3 chars shorter; B3 review F9: the outline line 9; 0.4.0 item 9: the ranged-read line 9; 0.5.0 WP7 W4: "user" for "operator", 4 chars');
  // 0.4.0 item 9: a block grows by one role line at most, each line under 200 chars with its newline.
  for (const l of pieces.roles) assert.ok(l.length + 1 <= 200, `${l.length + 1} chars`);
  assert.deepEqual([rules.ROLE_IDS, pieces.roles.length], [['lead-shared-brief', 'teammate-one-message'], 2], '0.4.1 item 8: the lead id stays valid (opt-in)');
});

test('every composed text of every level, pack and add-on combination stays inside its budgets and under the 10,000-char limit', () => {
  let n = 0;
  for (const level of rules.LEVELS) {
    for (const bash of [true, false]) {
      for (const read of [true, false]) {
        for (const strongLines of [[], ['tools'], ['tools-middle'], ['scope'], ['tools', 'scope'], ['tools', 'tools-middle', 'scope']]) {
          for (const longAgentLines of [[], LONG3, LONG6]) {
            for (const pack of ['none', 'hunter-v2']) {
              const packText = pack === 'none' ? null : c.buildRuleBlock({ shape: { read: { enabled: read }, bash: { enabled: bash } } }, { schema: true });
              const r = compose({ level, strongLines, longAgentLines, pack }, { bash, read }, packText);
              n++;
              const extra = longAgentLines.length === 6 ? rules.BUDGETS.longAgentAll : longAgentLines.length ? rules.BUDGETS.longAgentStandard : 0;
              if (pack === 'none') {
                const lvl = level === 'lite' ? rules.BUDGETS.liteWithSavedOutput : level === 'full' ? rules.BUDGETS.full : rules.BUDGETS.strong;
                assert.ok(tok(r.text) <= lvl + extra, `${level} ${bash} ${read} ${strongLines} ${longAgentLines.length}`);
              }
              assert.ok(r.text.length <= rules.CONTEXT_LIMIT_CHARS, 'under the additionalContext limit');
            }
          }
        }
      }
    }
  }
  assert.equal(n, 3 * 2 * 2 * 6 * 3 * 2);
});

// ---------------------------------------------------------------- content

// Words that would set or steer effort, thinking or the model. "output tokens" (a response length, a v0.2.1
// line) is the only use of "tokens"; the plugin's own name is not a model name.
const PARAMETER_WORDING = [
  /\beffort/i,
  /\bthink/i,
  /\breason(s|ing|ed)?\b/i,
  /\bbudget/i,
  /\bmodels?\b/i,
  /max[_ ]?tokens/i,
  /ultrathink/i,
  /\b(fable|opus|sonnet|haiku|claude)\b/i,
  /\bmythos\b(?!-saver)/i,
  /\b(low|medium|high|xhigh|max)\s+(effort|mode|level|setting)/i,
  /\btokens?\b(?<!output tokens?)/i,
  /\b(less|fewer|shorter|minimal|brief)\s+(thought|deliberation|analysis)\b/i,
];
// Wording that would ask for less verification. "never mean a skipped step" is the guard against it.
const SKIP_WORDING = [
  /\bskip/i,
  /\bomit/i,
  /\bwithout\s+(re-?)?(check|verif|test|running|reading|looking)/i,
  /\b(no need|needn't|need not|unnecessary)\b[^.;]*\b(check|verif|test|run|read)/i,
  /\b(don't|do not|never|no longer)\s+(check|verify|test|re-?run|re-?read|look)/i,
  /\b(treated as|counts? as|considered)\s+(done|finished|complete)/i,
  /\b(is|are)\s+(done|finished|complete)\s+when\b/i,
  /\bgood enough\b/i,
  /\bfewer\s+(checks|tests|hypothes|reads)/i,
  /\b(less|minimal|minimum|light)\s+(verification|testing|checking|review)/i,
  /\bassum(e|es|ed|ing)\s+(it|that|the result)/i,
  /\bstop\s+(checking|verifying|testing|reading)/i,
  /\btrust(ed)?\s+without\b/i,
];
const IMPERATIVE = /^- (Use|Do|Don't|Never|Always|Avoid|Read|Write|Run|Keep|Prefer|Make|Try|Be|Think|Stop|Skip|Note|Remember|Ensure)\b/;

function allNewTexts() {
  const out = [];
  for (const [name, lines] of Object.entries(pieces)) for (const l of lines) out.push([name, l]);
  return out;
}

test('content: no line sets or steers effort, thinking or the model (e.g. "use low effort", "think less than N tokens")', () => {
  for (const [name, line] of allNewTexts()) {
    const plain = line.replace(/usage-saver/g, 'plugin');
    for (const re of PARAMETER_WORDING) assert.doesNotMatch(plain, re, `${name}: "${line}"`);
  }
  // The detector itself catches what it is for.
  for (const bad of ['- Use low effort for routine steps.', '- Think less than 2000 tokens per step.', '- The model is switched to Haiku for searches.', '- Reasoning stays short.', '- A thinking budget of 4k is enough.', '- Run at medium effort.', '- Mythos agents answer in one line.']) {
    assert.ok(PARAMETER_WORDING.some((re) => re.test(bad.replace(/usage-saver/g, 'plugin'))), bad);
  }
});

test('content: no line asks to skip a step, a check or a required read, and no stop-condition line', () => {
  for (const [name, line] of allNewTexts()) {
    const plain = line.replace('never mean a skipped step, check or required read', 'GUARD');
    for (const re of SKIP_WORDING) assert.doesNotMatch(plain, re, `${name}: "${line}"`);
  }
  for (const bad of ['- Tests can be skipped for small changes.', '- A step is done when the code compiles.', '- The result is treated as done once it runs.', '- No need to re-run the checks.', '- Do not verify trivial edits.', '- Fewer checks are run on routine work.', '- Assume that the tool output is right.', '- A change is committed without testing.']) {
    assert.ok(SKIP_WORDING.some((re) => re.test(bad)), bad);
  }
});

test('content: statements of fact, not commands; every text and the add-on keep the task instructions first; full and strong carry the never-skip guard', () => {
  for (const [name, line] of allNewTexts()) assert.doesNotMatch(line, IMPERATIVE, `${name}: "${line}"`);
  for (const header of [pieces.lite[0], pieces.full[0], pieces.addOnHeader[0]]) assert.match(header, /task instructions win where they differ\.$/);
  assert.match(pieces.full[0], /never mean a skipped step, check or required read/);
  for (const level of rules.LEVELS) {
    const t = compose({ level, strongLines: ['tools', 'scope'] }).text;
    assert.match(t.split('\n')[0], /^Notes from the usage-saver plugin\. /, level);
    if (level !== 'lite') assert.match(t, /never mean a skipped step, check or required read/, level);
  }
  // Every bullet is one line, starts with "- " and ends with a full stop.
  for (const [name, line] of allNewTexts()) if (line.startsWith('-')) assert.match(line, /^- \S.*\.$/, `${name}: "${line}"`);
});

test('content: the PLAN §5 lines kept verbatim where no trim was needed (strong, long-agent), except the three the B2 review reworded; the G1 line is the short saved-output form', () => {
  assert.equal(pieces.strong[0], '- Arithmetic, counting, comparison and enumeration are done by a command, not worked out by hand; file contents just read are not restated or summarised before the next step. A cheap check by command replaces weighing alternatives in advance: the first reading the evidence supports is tried, and the result decides.');
  // B2 review F8: the checks the work needs stay in scope (PLAN §5 said "beyond the task and the checks it names").
  assert.equal(pieces.strong[1], '- Scope stays at what was asked: no extra features, refactors or optional extras; checks the work needs stay in scope.');
  assert.equal(pieces.toolsMiddle[0], '- File contents just read are not restated or summarised before the next step.');
  assert.ok(pieces.strong[0].includes(pieces.toolsMiddle[0].slice(2).replace(/^F/, 'f').replace(/\.$/, '')), 'tools-middle is the middle sentence of tools');
  assert.deepEqual(pieces.longAgent, [
    // B2 review F6: Edit is a way to correct a file in place (the hunter skill's result file is written once, then
    // corrected with Edit), so this line no longer contradicts the pack's "written in one Write call".
    '- An existing JSON, CSV or other data file is corrected in place (Edit, or a short command such as jq or sed); writing the whole file again re-sends every unchanged line.',
    '- A script that runs more than once is saved to a file once and re-run with arguments; a change to it is an edit to that file, not a second copy in the command.',
    // B2 review F7: the description is read in interactive sessions; the line now says only what holds everywhere.
    '- The Bash description field is optional.',
    '- One-off analysis scripts need no comments, docstrings or argument parsing; deliverable code keeps its normal standard.',
    '- Notes state each fact once with its evidence path; text that is already in a file is cited by path and line, not pasted again.',
    '- Code or file content already written in a tool call or a file is referred to by path and line in replies, not repeated.',
  ]);
  assert.match(pieces.savedOutput[0], /^- Very long command output is saved to a file; a search or a ranged Read of that file replaces re-running the command\.$/);
  assert.equal(pieces.full.filter((l) => l === pieces.savedOutput[0]).length, 1);
  assert.equal(pieces.full.filter((l) => l === pieces.outline[0]).length, 1);
});

// ---------------------------------------------------------------- composition

test('composition: lite + the G1 saved-output line whenever Bash shaping is on (every level); full drops the outline / saved-output line when that shaping is off', () => {
  for (const level of rules.LEVELS) {
    const on = compose({ level });
    assert.equal(on.lines.savedOutput, true, level);
    assert.ok(on.text.split('\n').includes(pieces.savedOutput[0]), `${level}: G1 line present`);
    const off = compose({ level }, { bash: false, read: true });
    assert.equal(off.lines.savedOutput, false, level);
    assert.ok(!off.text.includes('saved to a file'), `${level}: no G1 line without Bash shaping`);
  }
  assert.equal(compose({ level: 'lite' }).text, [...pieces.lite, pieces.savedOutput[0]].join('\n'));
  assert.equal(compose({ level: 'lite' }, { bash: false, read: true }).text, pieces.lite.join('\n'));
  assert.equal(compose({ level: 'lite' }).lines.outline, false, 'lite never carries the outline line');
  assert.equal(compose({ level: 'full' }).text, pieces.full.join('\n'));
  assert.equal(compose({ level: 'full' }, { bash: true, read: false }).text, pieces.full.filter((l) => l !== pieces.outline[0]).join('\n'));
  assert.equal(compose({ level: 'full' }, { bash: false, read: false }).text.split('\n').length, 8);
});

test('composition: strong = full + the selected strong lines in canonical order; no selection = PLAN §5 (tools, scope); tools holds tools-middle; a pack never gets tools or scope', () => {
  const full = pieces.full.join('\n');
  const S = (strongLines, pack = 'none') => rules.strongLinesFor({ level: 'strong', strongLines, pack });
  assert.deepEqual(S([]), ['tools', 'scope']);
  assert.deepEqual(S(['scope', 'tools']), ['tools', 'scope'], 'canonical order');
  assert.deepEqual(S(['tools', 'tools-middle']), ['tools']);
  assert.deepEqual(S(['tools-middle']), ['tools-middle']);
  assert.deepEqual(S([], 'hunter-v2'), ['tools-middle']);
  assert.deepEqual(S(['tools', 'scope'], 'hunter-v2'), ['tools-middle']);
  assert.deepEqual(S(['scope'], 'hunter-v2'), []);
  assert.deepEqual(rules.strongLinesFor({ level: 'full', strongLines: ['tools'] }), [], 'only level strong carries strong lines');
  assert.equal(compose({ level: 'strong', strongLines: ['tools', 'scope'] }).text, [full, ...pieces.strong].join('\n'));
  assert.equal(compose({ level: 'strong', strongLines: ['tools-middle'] }).text, [full, pieces.toolsMiddle[0]].join('\n'));
  assert.equal(compose({ level: 'strong', strongLines: ['tools', 'scope'], pack: 'hunter-v2' }, ON, PACK).text, [PACK, pieces.addOnHeader[0], pieces.toolsMiddle[0]].join('\n'), 'B2 review F6: the add-on header before lines that follow a pack');
  assert.equal(compose({ level: 'full', pack: 'hunter-v2' }, ON, PACK).text, PACK);
});

test('composition: long-agent lines follow in PLAN order whatever the knob order; the add-on carries only lines not sent yet', () => {
  const a = compose({ level: 'lite', longAgentLines: ['no-bash-description', 'patch-data-files', 'save-rerun-scripts'] }).text;
  const b = compose({ level: 'lite', longAgentLines: LONG3 }).text;
  assert.equal(a, b);
  assert.deepEqual(b.split('\n').slice(-3), pieces.longAgent.slice(0, 3));
  assert.deepEqual(compose({ level: 'full', longAgentLines: LONG6 }).text.split('\n').slice(-6), pieces.longAgent);
  assert.equal(compose({ level: 'lite', longAgentLines: ['unknown-line'] }).lines.longAgent.length, 0);
  const add = rules.composeAddOn({ pieces, longAgentLines: LONG6, sentLongAgent: LONG3 });
  assert.deepEqual(add.lines, LONG6.slice(3));
  assert.equal(add.text, [pieces.addOnHeader[0], ...pieces.longAgent.slice(3)].join('\n'));
  assert.equal(rules.composeAddOn({ pieces, longAgentLines: LONG3, sentLongAgent: LONG3 }), null);
  assert.equal(rules.composeAddOn({ pieces, longAgentLines: [], sentLongAgent: [] }), null);
});

test('byte stability: the same cell gives the same bytes every time; nothing depends on the clock or the call', () => {
  const knobs = { level: 'strong', strongLines: ['scope', 'tools'], longAgentLines: LONG6.slice().reverse() };
  const first = compose(knobs).text;
  for (let i = 0; i < 5; i++) assert.equal(compose(clone(knobs)).text, first);
  const again = rules.parsePieces(io.loadRuleTexts({ root: ROOT }).texts).pieces;
  assert.equal(rules.composeRules({ knobs: { pack: 'none', ...knobs }, pieces: again, shaping: ON }).text, first);
  assert.equal(sha(compose({ level: 'lite' }).text), sha([...pieces.lite, pieces.savedOutput[0]].join('\n')));
});

test('parsePieces: CRLF and a BOM are read as LF; a missing or malformed file is null with an error, and a cell that needs it throws', () => {
  const texts = { ...loaded.texts, lite: '﻿' + loaded.texts.lite.replace(/\n/g, '\r\n') };
  assert.deepEqual(rules.parsePieces(texts).pieces.lite, pieces.lite);
  const broken = rules.parsePieces({ ...loaded.texts, lite: 'one line\n', strong: null, full: loaded.texts.full.replace(pieces.outline[0] + '\n', '') });
  assert.equal(broken.pieces.lite, null);
  assert.equal(broken.pieces.strong, null);
  assert.equal(broken.pieces.full, null);
  assert.equal(broken.errors.length, 3);
  assert.throws(() => rules.composeRules({ knobs: { level: 'lite' }, pieces: broken.pieces, shaping: ON }), /lite\.txt is not available/);
  assert.throws(() => rules.composeRules({ knobs: { level: 'lite', pack: 'hunter-v2' }, pieces, shaping: ON }), /text of pack hunter-v2/);
  assert.equal(rules.composeRules({ knobs: { level: 'bogus' }, pieces, shaping: ON }).level, 'lite', 'an unknown level is lite');
});

// ---------------------------------------------------------------- the §4 grid

const DEF = clone(HUNTER_DEFAULTS); // 0.5.0 WP4: the grid is the 0.4.6 text per cell: the hunter pack's values, switched on
DEF.rules.packs.hunter.enabled = true;
const shippedPolicies = io.loadPolicies({ root: ROOT, dataDir: null }).shipped;
function cellText({ profile, model, kind, effort, agentType, name, teams }) {
  const cfg = clone(DEF);
  cfg.profile = profile;
  const cell = policy.makeCell({ model, kind, effort, agentType, name, teams }, cfg);
  const res = policy.resolveCell({ cell, cfg, defaults: HUNTER_DEFAULTS, explicit: {}, shipped: shippedPolicies });
  const knobs = rules.rulesKnobs(res.knobs);
  const packText = knobs.pack === 'hunter-v2' ? c.buildRuleBlock(cfg) : null;
  // As the hooks send it: the outline line where Read shaping acts, which from B3 on is every
  // cell (the mod's head + outline for every kind).
  return { cell, res, ...rules.composeRules({ knobs, pieces, shaping: { bash: true, read: true }, packText }) };
}

test('§4 grid: the level, pack, strong lines and long-agent lines of every model × kind × effort × role cell, STANDARD and STRONG', () => {
  const AGENTS = ['subagent-oneshot', 'subagent-resumed', 'subagent-background', 'teammate'];
  let n = 0;
  for (const profile of ['standard', 'strong']) {
    for (const model of policy.GRID_MODELS) {
      for (const kind of policy.KINDS) {
        for (const effort of [null, ...policy.EFFORTS]) {
          for (const role of ['plain', 'review', 'hunter-finder']) {
            const agentType = role === 'plain' ? 'general-purpose' : role === 'review' ? 'opus-reviewer' : 'hunter-finder';
            const r = cellText({ profile, model, kind, effort, agentType });
            n++;
            const cls = r.cell.class;
            const agent = AGENTS.includes(kind);
            const pack = agent && (role === 'hunter-finder' || /mythos/.test(model));
            const long = ['teammate', 'subagent-resumed'].includes(kind);
            const label = `${profile} ${model} ${kind} ${effort} ${role}`;
            assert.equal(r.pack, pack ? 'hunter-v2' : 'none', `${label}: pack`);
            let level;
            // 0.5.0 WP7 W4: STANDARD gives a headless main session the lite block for every class (rule headless-lite).
            if (profile === 'standard') level = cls === 'r025' && kind !== 'main-headless' ? 'full' : 'lite';
            // WP5 D2 (round 3): a model of class `unknown` (no model: the grid's unknown-model) matches no class rule: STRONG gives it
            // the lite text (was full via `others-full`, which names r05 / r10).
            else level = cls === 'unknown' ? 'lite' : cls === 'r025' && ['xhigh', 'max'].includes(effort) ? 'strong' : 'full';
            assert.equal(r.level, level, `${label}: level`);
            // 0.5.0 WP7 W4: the code lines (rules.code min) go to every cell without a pack, except the review role (its type
            // name matches the readers rule); where they are on, level strong drops its `scope` line.
            const codeOn = !pack && role !== 'review';
            assert.equal(r.lines.code, codeOn ? 'min' : null, `${label}: code lines`);
            assert.equal(r.text.includes(pieces.codeMin[0]), codeOn, `${label}: code lines in the text`);
            let strong = [];
            if (level === 'strong') strong = pack || role === 'review' ? ['tools-middle'] : codeOn ? ['tools'] : ['tools', 'scope'];
            assert.deepEqual(r.lines.strong, strong, `${label}: strong lines`);
            assert.deepEqual(r.lines.longAgent, long ? (profile === 'strong' ? LONG6 : LONG3) : [], `${label}: long-agent lines`);
            assert.equal(r.lines.savedOutput, !pack, `${label}: the G1 line (a pack has its own)`);
            if (pack) assert.ok(r.text.startsWith(PACK), `${label}: the pack block first`);
            assert.equal(r.text.includes('\n- Scope stays at what was asked'), strong.includes('scope'), `${label}: scope line`);
          }
        }
      }
    }
  }
  assert.equal(n, 2 * policy.GRID_MODELS.length * policy.KINDS.length * 6 * 3);
});

test('§4 grid: the default text of the common cells (sizes, and the exact bytes of the two most frequent)', () => {
  const haikuMain = cellText({ profile: 'standard', model: 'claude-haiku-5-5', kind: 'main-headless' });
  // 0.4.1 item 8: a main loop's text has no role line again (no shipped profile sends the lead's shared-brief line).
  // 0.5.0 WP7 W4: + the three code lines (STANDARD sets rules.code min).
  assert.equal(haikuMain.text, [...pieces.lite, pieces.savedOutput[0], ...pieces.codeMin].join('\n'));
  const opusAgent = cellText({ profile: 'standard', model: 'claude-opus-5-5', kind: 'subagent-oneshot', agentType: 'general-purpose' });
  assert.equal(opusAgent.text, haikuMain.text, 'one text for every lite agent cell and the lite main: one cached prefix');
  // B2 review F1: the outline line goes where Read shaping acts; B3: that is every cell, so full / strong cells
  // get full.txt whole.
  const fullNoOutline = pieces.full;
  const fableMain = cellText({ profile: 'standard', model: 'claude-fable-5-2', kind: 'main-interactive' });
  assert.equal(fableMain.text, [...fullNoOutline, ...pieces.codeMin].join('\n'));
  const fableMate = cellText({ profile: 'standard', model: 'claude-fable-5-2', kind: 'teammate', name: 'fable-A' });
  assert.equal(fableMate.text, [...fullNoOutline, ...pieces.codeMin, ...pieces.longAgent.slice(0, 3), pieces.roles[1]].join('\n'));
  const mythosMate = cellText({ profile: 'standard', model: 'claude-mythos-5-2', kind: 'teammate', name: 'mythos-A' });
  assert.equal(mythosMate.text, [PACK, pieces.addOnHeader[0], ...pieces.longAgent.slice(0, 3), pieces.roles[1]].join('\n'), 'B2 review F6: header between the pack and its extra lines');
  const fableMax = cellText({ profile: 'strong', model: 'claude-fable-5-2', kind: 'subagent-oneshot', effort: 'max', agentType: 'general-purpose' });
  assert.equal(fableMax.text, [...fullNoOutline, pieces.strong[0], ...pieces.codeMin].join('\n'), '0.5.0 WP7 W4: the code lines replace the scope line');
  const sizes = Object.fromEntries(Object.entries({ haikuMain, fableMain, fableMate, mythosMate, fableMax }).map(([k, v]) => [k, v.text.length]));
  // B3: full cells carry the outline line again (1,326 = full.txt; B2 review F1 had 1,188 / 1,562 / 1,624 without it).
  // 0.4.0 item 9: -9 chars (the ranged-read line), +159 (teammate line on teammates); 0.4.1 item 8: -139 on main
  // (the lead line gone).
  // 0.5.0 WP7 W4: -4 chars each ("user" for "operator"), +486 (a newline and the three code lines) on every cell without a pack;
  // the pack cell is unchanged; the strong cell has the code lines in place of its scope line.
  assert.deepEqual(sizes, { haikuMain: 1028, fableMain: 1778, fableMate: 2311, mythosMate: 3057, fableMax: 2095 });
});

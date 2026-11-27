// b2-review: one test (or more) per finding of the B2 review (B2 review fixes), on the live tree.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as c from '../lib/core.mjs';
import * as h from '../lib/handlers.mjs';
import * as rules from '../lib/rules.mjs';
import * as policy from '../lib/policy.mjs';
import * as io from '../lib/node-io.mjs';
import * as mod from '../hooks/mod.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, readEvents, bigMarkdown, timed, withHunter, HUNTER_DEFAULTS } from './helpers.mjs';
import { fake, capture, runStart, modLines } from './mod-fake.mjs';

const { pieces } = rules.parsePieces(io.loadRuleTexts({ root: ROOT }).texts);
// 0.5.0 WP7 W4: the three code lines (rules.code min) follow the level lines of every cell without a pack (STANDARD and
// STRONG): LITE / FULL carry them, FULL0 is the full block alone (a cell with strong lines, whose scope line they replace).
const CODE = pieces.codeMin;
const LITE = [...pieces.lite, pieces.savedOutput[0], ...CODE].join('\n');
const FULL0 = pieces.full.join('\n');
const FULL_ALL = [FULL0, ...CODE].join('\n');
// B3: Read shaping acts for every kind, so a full cell gets the outline line (FULL = FULL_ALL); without Read
// shaping the line is left out (FULL_NO_OUTLINE).
const FULL = FULL_ALL;
const FULL_NO_OUTLINE = [...pieces.full.filter((l) => l !== pieces.outline[0]), ...CODE].join('\n');
const PACK = c.buildRuleBlock(DEFAULTS);
// 0.4.0 item 9: a main session's text ends with the lead's role line.
// 0.4.1 item 8: no lead role line on main any more.
const M = (t) => t;
const INTERACTIVE = { CLAUDE_CODE_ENTRYPOINT: 'cli' };

let base;
let data;
let now;
// 0.5.0 WP4: the hunter pack is off unless a case sets packOn (the cases of src-latest and of the pack patterns).
let packOn = false;
beforeEach(() => {
  packOn = false;
  base = tmpDir('ms-b2r-');
  data = path.join(base, 'data');
  now = 1_000_000;
});
afterEach(() => rm(base));

const ctxWith = (env = {}, config, extra = {}) => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...(packOn ? { USAGE_SAVER_CONFIG: JSON.stringify(withHunter(config)) } : config ? { USAGE_SAVER_CONFIG: JSON.stringify(config) } : {}), ...env }, cfgDir: path.join(base, 'cfg'), home: base, now: () => now, ...extra });
const sessionStart = (fields = {}, env = {}, config, extra) => h.runHook('session-start', { session_id: 'sess-1', cwd: base, hook_event_name: 'SessionStart', source: 'startup', ...fields }, ctxWith(env, config, extra));
const subagentStart = (fields = {}, env = {}, config) => h.runHook('subagent-start', { session_id: 'sess-1', cwd: base, hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'general-purpose', ...fields }, ctxWith(env, config));
const preRead = (fields, config) => h.runHook('pre-read', { session_id: 'sess-1', cwd: base, hook_event_name: 'PreToolUse', tool_name: 'Read', ...fields }, ctxWith({}, config));
const own = (agentId, fields) => write(c.agentRecordPath(data, 'sess-1', agentId), JSON.stringify(c.agentRecord({ sessionId: 'sess-1', agentId, ...fields })));
const textOf = (out) => (out && out.hookSpecificOutput ? out.hookSpecificOutput.additionalContext : null);
const ruleEvents = () => readEvents(data).filter((e) => e.component === 'rules');
const last = () => ruleEvents().filter((e) => e.action === 'injected').at(-1);
const procIo = (argv) => ({ ...io.nodeIo(), readText: (f) => (f === '/proc/4242/cmdline' ? argv.join('\0') + '\0' : io.nodeIo().readText(f)) });
const CLAUDE = ['/hm/u/.local/share/claude/versions/2.1.330'];

// ---------------------------------------------------------------- F1

test('F1: the outline line goes exactly where Read shaping acts (one predicate): every kind with Read shaping on; none with it off; the hook refusal is only the hooks-only fallback', () => {
  packOn = true;
  const doc = path.join(base, 'docs', 'BIG.md');
  write(doc, bigMarkdown(14, 40));
  // A Fable main session and a Fable general-purpose subagent: full with the outline line (the mod answers their Reads).
  assert.equal(textOf(sessionStart({ model: 'claude-fable-5-2' }, INTERACTIVE)), M(FULL_ALL));
  assert.equal(last().lines.outline, true);
  assert.equal(h.outlineActsFor(ctxWith(), { session_id: 'sess-1' }, io.loadConfig({ dataDir: data, env: {} }).config), true);
  own('g1', { subagentType: 'general-purpose', model: 'claude-fable-5-2', kind: 'subagent-oneshot' });
  assert.equal(textOf(subagentStart({ agent_id: 'g1' })), FULL_ALL);
  assert.equal(last().lines.outline, true);
  // The command hook does not refuse the Read: Read shaping is the mod's (head + outline in one round trip);
  // the v0.2.1 refusal is the hooks-only fallback, off by default.
  assert.deepEqual(preRead({ agent_id: 'g1', agent_type: 'general-purpose', tool_input: { file_path: doc } }), {});
  // A hunter-finder: the pack (its own outline line, v0.2.1, unchanged).
  assert.equal(textOf(subagentStart({ agent_id: 'h1', agent_type: 'hunter-finder' })), PACK);
  // Read shaping off: the line goes nowhere, and the predicate says so.
  own('h3', { subagentType: 'hunter-finder', model: 'claude-fable-5-2' });
  write(path.join(data, 'policy.json'), JSON.stringify({ version: 1, rules: [{ id: 'hf-full', when: { agentType: '^hunter-finder$' }, set: { 'rules.pack': 'none', 'rules.level': 'full' } }] }));
  assert.equal(textOf(subagentStart({ agent_id: 'h3', agent_type: 'hunter-finder' }, {}, { version: 2, shape: { read: { enabled: false } } })), FULL_NO_OUTLINE);
  assert.equal(last().lines.outline, false);
  // The predicate is the one the hook fallback and the rules text use (static).
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'handlers.mjs'), 'utf8');
  assert.match(src, /if \(!outlineActsFor\(ctx, input, cfg\)\) return PASS;/);
  assert.match(src, /read: outlineActsFor\(ctx, input, cfg, res\)/); // B3 review F9: the cell is passed too
  assert.match(src, /bash: spillActsFor\(ctx, input, cfg\)/);
});

// ---------------------------------------------------------------- F2

// B5 review F2 tightened this: at most 2 repeating quantifiers ({n,m} with m - n > 3 counts), subjects
// of 64 chars; the B5 review test (b5-review.test.mjs F2) holds the new cases and the fuzz timing.
test('F2: more than 2 repeating quantifiers are refused; subjects are cut to 64 chars before a pattern runs; accepted patterns stay fast', () => {
  packOn = true;
  // (B3 review F6 project decision: user patterns use the safe-subset matcher; groups, ?, {n,m}, letter escapes and quantifiers on anything but . are refused)
  for (const p of ['a*a*a*a*a*a*b$', '.*.*.*.*.*.*=$', '\\w*\\w*\\w*\\w*\\w*\\w*x$', '\\w+\\w+\\w+\\w+\\w+\\w+\\w+!', 'a{2,}b{3,}c*d+']) {
    assert.ok(policy.checkSafeRegex(p, 200, { allowEmptyMatch: true }), p);
    assert.ok(policy.checkKnobValue('shape.bash.markers', p), `${p}: no prefix list`);
  }
  for (const ok of ['^hunter-finder$', 'review|verif|critic', '^m[1-5]-', 'hunter-[a-z].*', '[*+]x', 'a.*b.+c', 'x|yz']) assert.equal(policy.checkSafeRegex(ok, 200, { allowEmptyMatch: true }), null, ok);
  // Config patterns failing the check match nothing (config validation, B1 review F2's path).
  const cfg = c.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 2, exclude: { agentRegex: '.*.*.*.*.*.*=$' } }), env: {} });
  assert.equal(cfg.config.exclude.agentRegex, '');
  assert.ok(cfg.errors.some((e) => /exclude\.agentRegex/.test(e) && /more than 2/.test(e)));
  // The subject cut: a 10,000-char name is tested on its first 64 chars only.
  assert.equal(policy.clipSubject('x'.repeat(10000)).length, policy.SUBJECT_MAX);
  assert.equal(policy.SUBJECT_MAX, 64);
  assert.equal(c.agentMatches('a'.repeat(63) + 'Z' + 'hunter-finder', 'hunter-finder'), false, 'beyond 64 chars is not looked at');
  // The four review patterns are refused in < 50 ms (the check never runs them on a subject), so they cannot
  // reach the request path. Every shipped pattern (defaults, both policies, the example overlay) is accepted
  // and runs < 50 ms on 10,000-char adversarial subjects, cut to 64 chars.
  for (const p of ['a*a*a*a*a*a*b$', '.*.*.*.*.*.*=$', '\\w*\\w*\\w*\\w*\\w*\\w*x$', '\\w+\\w+\\w+\\w+\\w+\\w+\\w+!']) {
    // 0.4.5 fix round 2 (FS12): the idle bound; over it the loaded bound and one re-run (tests/helpers.mjs timed)
    assert.ok(timed(50, `${p}: refused quickly`, () => policy.checkSafeRegex(p, 200, { allowEmptyMatch: true })));
  }
  const shipped = [HUNTER_DEFAULTS.rules.packs.hunter.agentRegex, HUNTER_DEFAULTS.rules.packs.hunter.modelRegex, HUNTER_DEFAULTS.spawnGuard.agentNameRegex];
  for (const f of ['policy.standard.json', 'policy.strong.json', 'examples/team-workflow.overlay.json', 'examples/max-measured.overlay.json']) {
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', f), 'utf8'));
    for (const r of j.rules) for (const k of ['agentType', 'name']) if (r.when && typeof r.when[k] === 'string') shipped.push(r.when[k]);
  }
  assert.ok(shipped.length >= 6);
  const subjects = ['a'.repeat(10000), '='.repeat(10000) + 'x', 'w'.repeat(5000) + '!?', 'hunter-'.repeat(2000), 'm1-'.repeat(3000)];
  const cfg0 = c.resolveConfig({ defaults: DEFAULTS, env: {} }).config;
  for (const p of shipped) {
    assert.equal(policy.checkSafeRegex(p, 200, { allowEmptyMatch: true }), null, p);
    for (const s of subjects) {
      const t0 = Date.now();
      const cell = policy.makeCell({ model: s, agentType: s, name: s, kind: 'teammate' }, { ...cfg0, rules: { ...DEFAULTS.rules, packs: { hunter: { enabled: true, agentRegex: p, nameRegex: p, modelRegex: p } } } });
      policy.matchRule({ agentType: p, name: p }, cell);
      c.targetMatch({ agentType: [s], name: [s], model: s }, { rules: { packs: { hunter: { enabled: true, agentRegex: p, nameRegex: p, modelRegex: p } } } });
      assert.ok(Date.now() - t0 < 50, `${p} on a ${s.length}-char subject: ${Date.now() - t0} ms`);
    }
  }
});

// ---------------------------------------------------------------- F3

test('F3: the main session effort is read only: --effort from the process command line, then effortLevel (per model first) in managed, --settings, project and user settings; CLAUDE_CODE_EFFORT_LEVEL makes it unknown', () => {
  const ctxFor = (env, argv, extra = {}) => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...env }, cfgDir: path.join(base, 'cfg'), home: base, now: () => now, ...(argv ? { io: procIo(argv) } : {}), ...extra });
  const E = (env, argv, extra, model = 'claude-fable-5-2', input = {}) => h.mainEffortOf(ctxFor(env, argv, extra), { cwd: base, ...input }, model);
  assert.deepEqual(E({ CLAUDE_PID: '4242' }, [...CLAUDE, '--effort', 'xhigh']), { effort: 'xhigh', source: 'cli --effort' });
  assert.deepEqual(E({ CLAUDE_PID: '4242' }, [...CLAUDE, '--effort=max']), { effort: 'max', source: 'cli --effort' });
  assert.deepEqual(E({ CLAUDE_PID: '4242' }, [...CLAUDE, '--effort', 'turbo']).effort, null, 'not a level');
  assert.deepEqual(E({}, null, {}, 'm', { effort: { level: 'high' } }), { effort: 'high', source: 'hook-input' }, 'the hook input first');
  assert.deepEqual(E({}), { effort: null, source: null });
  write(path.join(base, 'cfg', 'settings.json'), JSON.stringify({ effortLevel: 'medium' }));
  assert.deepEqual(E({}), { effort: 'medium', source: 'user settings.json effortLevel' });
  write(path.join(base, '.claude', 'settings.json'), JSON.stringify({ effortLevel: 'high', modelSettings: { 'claude-fable-5-2[1m]': { effortLevel: 'xhigh' } } }));
  assert.deepEqual(E({}), { effort: 'xhigh', source: 'project settings.json effortLevel' }, 'per model (any spelling of the id) before the plain key');
  assert.deepEqual(E({}, null, {}, 'claude-opus-5-5'), { effort: 'high', source: 'project settings.json effortLevel' });
  write(path.join(base, 'inline-settings.json'), JSON.stringify({ effortLevel: 'low' }));
  assert.deepEqual(E({ CLAUDE_PID: '4242' }, [...CLAUDE, '--settings', 'inline-settings.json']), { effort: 'low', source: 'cli --settings file effortLevel' }, 'a --settings file path, relative to the cwd');
  write(path.join(base, 'managed.json'), JSON.stringify({ effortLevel: 'xhigh' }));
  assert.deepEqual(E({}, null, { managedSettings: path.join(base, 'managed.json') }, 'claude-opus-5-5'), { effort: 'xhigh', source: 'managed settings effortLevel' });
  assert.deepEqual(E({ CLAUDE_CODE_EFFORT_LEVEL: 'max' }), { effort: null, source: 'unknown: CLAUDE_CODE_EFFORT_LEVEL in the environment' });
  assert.deepEqual(E({ CLAUDE_PID: '4242', CLAUDE_CODE_EFFORT_LEVEL: 'low' }, [...CLAUDE, '--effort', 'xhigh']).effort, 'xhigh', 'the process flag is this process\'s own');
});

test('F3: through the hook, STRONG reaches a Fable main session started with --effort xhigh (strong lines), and nothing in that path writes anything but its own state and log', () => {
  const strongCfg = { version: 2, profile: 'strong' };
  const out = h.runHook('session-start', { session_id: 'sess-1', cwd: base, hook_event_name: 'SessionStart', source: 'startup' }, h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, USAGE_SAVER_CONFIG: JSON.stringify(strongCfg), CLAUDE_PID: '4242', ...INTERACTIVE }, cfgDir: path.join(base, 'cfg'), home: base, now: () => now, io: procIo([...CLAUDE, '--model', 'claude-fable-5-2', '--effort', 'xhigh']) }));
  assert.equal(textOf(out), [FULL0, pieces.strong[0], ...CODE].join('\n'), '0.5.0 WP7 W4: the code lines replace the scope line');
  assert.deepEqual([last().level, last().cell.effort, last().effortSource, last().modelSource], ['strong', 'xhigh', 'cli --effort', 'cli --model']);
  const BAD = /^(model|effort|effortLevel|thinking|budget_tokens|maxThinkingTokens|updatedInput|env)$/;
  const walk = (o) => (o && typeof o === 'object' ? Object.entries(o).flatMap(([k, v]) => [k, ...walk(v)]) : []);
  assert.deepEqual(walk(out).filter((k) => BAD.test(k)), [], 'the output carries no effort/model field');
  // Static: the readers only read (no write, no env assignment, no process access).
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'handlers.mjs'), 'utf8');
  for (const fn of ['processArgv', 'flagOf', 'managedSettingsFile', 'settingsSources', 'mainModelOf', 'mainModelRaw', 'mainEffortOf', 'mainFacts']) {
    const start = src.search(new RegExp(`^(?:export )?function ${fn}\\(`, 'm'));
    assert.ok(start >= 0, fn);
    const end = src.indexOf('\n}\n', start);
    const body = src.slice(start, end);
    assert.doesNotMatch(body, /writeText|appendText|mkdirp|rename\(|remove\(|setTimes|writeJson|writeOnce|markOnce|appendEvent|\blog\(|env\.[A-Za-z_]+\s*=[^=]|env\[[^\]]+\]\s*=[^=]|process\./, `${fn} only reads`);
  }
});

// ---------------------------------------------------------------- F4

test('F4: a bare family alias is the newest model of its family in the class table (what 2.1.330 resolves; 0.5.0 WP5: sonnet and haiku too); mythos stays unknown', () => {
  assert.equal(policy.aliasModel('fable', DEFAULTS.models), 'claude-fable-5-2');
  assert.equal(policy.aliasModel('fable[1m]', DEFAULTS.models), 'claude-fable-5-2');
  assert.equal(policy.aliasModel('opus', DEFAULTS.models), 'claude-opus-5-5');
  // 0.5.0 WP5 D1: sonnet, haiku, best, default and opusplan resolve too (as on 2.1.330 / 2.1.332: R3 section 1e); mythos is none.
  for (const a of ['mythos', 'claude-fable-5-2', '']) assert.equal(policy.aliasModel(a, DEFAULTS.models), null, a);
  for (const [a, id] of [['sonnet', 'claude-sonnet-5-5'], ['haiku', 'claude-haiku-5-5'], ['best', 'claude-opus-5-5'], ['opusplan', 'claude-sonnet-5-5']]) assert.equal(policy.aliasModel(a, DEFAULTS.models), id, a);
  const older = Object.fromEntries(Object.entries(DEFAULTS.models).filter(([k]) => k !== 'claude-fable-5-2'));
  assert.equal(policy.aliasModel('fable', older), 'claude-fable-5-1', 'the newest the table holds');
  assert.equal(policy.modelInfo(policy.aliasModel('fable', DEFAULTS.models), DEFAULTS.models).class, 'r025');
  assert.equal(policy.modelInfo(policy.aliasModel('opus', DEFAULTS.models), DEFAULTS.models).class, 'r05');
  // Through the hook: --model opus is Opus 5.5 (r05: lite), fable is r025 (full); haiku is Haiku 5.5 (lite, r10).
  const start = (sid, argv) => h.runHook('session-start', { session_id: sid, cwd: base, hook_event_name: 'SessionStart', source: 'startup' }, h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, CLAUDE_PID: '4242', ...INTERACTIVE }, cfgDir: path.join(base, 'cfg'), home: base, now: () => now, io: procIo([...CLAUDE, ...argv]) }));
  assert.equal(textOf(start('s-f', ['--model', 'fable'])), M(FULL));
  assert.deepEqual([last().model, last().modelSource, last().cell.class], ['claude-fable-5-2', 'cli --model (alias fable)', 'r025']);
  assert.equal(textOf(start('s-o', ['--model', 'opus'])), M(LITE));
  assert.deepEqual([last().model, last().cell.class], ['claude-opus-5-5', 'r05']);
  assert.equal(textOf(start('s-h', ['--model', 'haiku'])), M(LITE));
  assert.deepEqual([last().model, last().cell.class], ['claude-haiku-5-5', 'r10']); // 0.5.0 WP5: the alias resolves (class r10 either way)
});

test('F4: the level chosen at the start is kept when the text is sent again after a compaction (one session never switches level)', () => {
  // Started with no model known (lite); the compaction's SessionStart names Fable 5.2 (would be full).
  assert.equal(textOf(sessionStart({}, INTERACTIVE)), M(LITE));
  const once = JSON.parse(fs.readFileSync(path.join(data, 'state', 'sess-1', 'main', 'inject-once.json'), 'utf8'));
  assert.equal(once.level, 'lite', 'the marker stores the level');
  now += 1000;
  assert.equal(textOf(sessionStart({ source: 'compact', model: 'claude-fable-5-2' }, INTERACTIVE)), M(LITE), 'kept');
  assert.deepEqual([last().reinject, last().keptFromStart, last().level], ['after-compaction', true, 'lite']);
  // A new session (/clear) decides afresh.
  assert.equal(textOf(sessionStart({ session_id: 'sess-2', source: 'clear', model: 'claude-fable-5-2' }, INTERACTIVE)), M(FULL));
});

// ---------------------------------------------------------------- F5

test('F5: the fallbacks keep allowed-tools Bash(node:*) (a probe showed 2.1.330 does not gate a plugin command\'s own ! line by it); the README names the remaining risk', () => {
  for (const f of ['profile.md', 'stats.md']) {
    const md = fs.readFileSync(path.join(ROOT, 'commands', f), 'utf8');
    assert.match(md, /^allowed-tools: Bash\(node:\*\)$/m, f);
    assert.doesNotMatch(md, /\$ARGUMENTS|\$\d/, `${f}: no argument reaches the ! line`);
  }
  // public copy: a pin of the old README (removed)
});

// ---------------------------------------------------------------- F6, F7, F8

test('F6: lines after a pack come under the add-on header (pack prefix byte-identical); the data-file line keeps "result written once, corrected in place with Edit" true; F7, F8 wording', () => {
  const t = rules.composeRules({ knobs: { level: 'full', pack: 'hunter-v2', longAgentLines: ['patch-data-files'], strongLines: [] }, pieces, shaping: { bash: true, read: true }, packText: PACK }).text;
  assert.ok(t.startsWith(PACK + '\n'), 'the pack first, unchanged');
  assert.deepEqual(t.slice(PACK.length + 1).split('\n'), [pieces.addOnHeader[0], pieces.longAgent[0]]);
  assert.equal(rules.composeRules({ knobs: { level: 'full', pack: 'hunter-v2', longAgentLines: [], strongLines: [] }, pieces, shaping: { bash: true, read: true }, packText: PACK }).text, PACK, 'no extra lines: no header');
  assert.equal(pieces.addOnHeader[0], "Further notes from the usage-saver plugin for this agent; task instructions win where they differ.");
  assert.match(PACK, /A JSON result file is written in one Write call\./, 'the pack line it must not contradict');
  assert.match(pieces.longAgent[0], /^- An existing JSON, CSV or other data file is corrected in place \(Edit, or a short command such as jq or sed\)/);
  assert.equal(pieces.longAgent[2], '- The Bash description field is optional.');
  assert.equal(pieces.strong[1], '- Scope stays at what was asked: no extra features, refactors or optional extras; checks the work needs stay in scope.');
  assert.equal(rules.PINNED_SHA256.longAgent, '8e2eb33af71302159703f1d1977ce5858c95e45579224bc4a38b2c5dd2dd3a71');
  assert.equal(rules.PINNED_SHA256.strong, 'dea43829180e137c5b7bd921985193e046a0df2699dc5b61ef52de1fc4ea0a61');
  assert.equal(rules.PINNED_SHA256.addOnHeader, '2bd16fedebf8b0a6d0e796bb59b6b6bfc1e0d139cd26348f338058db3fed9894');
});

// ---------------------------------------------------------------- F9

test('F9: a forked session, or a resume whose state was pruned, gets no second text when its transcript already holds one; otherwise it does; the transcript is peeked, not read whole', () => {
  const row = (content, hookEvent = 'SessionStart') => JSON.stringify({ type: 'attachment', attachment: { type: 'hook_additional_context', content: [content], hookName: hookEvent, toolUseID: hookEvent, hookEvent } });
  const big = 'x'.repeat(2000);
  const filler = Array.from({ length: 1500 }, (_, i) => JSON.stringify({ type: 'user', message: { role: 'user', content: `${i} ${big}` } })).join('\n');
  const withText = path.join(base, 't-with.jsonl');
  write(withText, [row(LITE), filler].join('\n') + '\n');
  const tailOnly = path.join(base, 't-tail.jsonl');
  write(tailOnly, [filler, row(PACK)].join('\n') + '\n');
  const without = path.join(base, 't-without.jsonl');
  write(without, [row('some other plugin text'), row(LITE, 'SubagentStart'), filler].join('\n') + '\n');
  const reads = [];
  const peekIo = { ...io.nodeIo(), readBytes: (f, o, l) => (reads.push(l), io.nodeIo().readBytes(f, o, l)), readText: (f) => { if (String(f).endsWith('.jsonl')) throw new Error('whole transcript read'); return io.nodeIo().readText(f); } };
  const start = (sid, source, transcript) => h.runHook('session-start', { session_id: sid, cwd: base, hook_event_name: 'SessionStart', source, transcript_path: transcript }, h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...INTERACTIVE }, cfgDir: path.join(base, 'cfg'), home: base, now: () => now, io: peekIo }));
  assert.deepEqual(start('fork-1', 'fork', withText), {}, 'a fork: the parent\'s text is in the copy');
  assert.equal(ruleEvents().at(-1).action, 'skip-in-transcript');
  assert.ok(fs.existsSync(path.join(data, 'state', 'fork-1', 'main', 'inject-once.json')), 'a marker, so a later start is a repeat');
  assert.deepEqual(start('fork-1', 'resume', withText), {}, 'then a repeat');
  assert.deepEqual(start('res-1', 'resume', tailOnly), {}, 'a resume after the prune: found in the tail');
  assert.equal(textOf(start('fork-2', 'fork', without)), M(LITE), 'not in the transcript (another plugin, a SubagentStart text): sent');
  assert.equal(textOf(start('fork-3', 'fork', path.join(base, 'missing.jsonl'))), M(LITE), 'unreadable: sent');
  assert.equal(textOf(start('fork-4', 'fork', undefined)), M(LITE), 'no transcript path: sent');
  // B7 review F15: read backwards from the end in chunks of at most 1 MiB, 8 MiB in all per look.
  assert.ok(reads.length > 0 && reads.every((l) => l <= 1024 * 1024), `bounded reads: ${reads.join(',')}`);
  assert.ok(fs.statSync(withText).size > 2 * 512 * 1024, 'the transcript is larger than one chunk');
  assert.equal(textOf(start('st-1', 'startup', withText)), M(LITE), 'startup does not look');
  // A fork whose own transcript is not written yet (live 2.1.330): the parent named by --resume on the
  // process command line holds the text.
  const parentId = 'parent-0000-1111';
  fs.copyFileSync(withText, path.join(base, `${parentId}.jsonl`));
  const forkIo = { ...peekIo, readText: (f) => (f === '/proc/4242/cmdline' ? [...CLAUDE, '-p', 'x', '--resume', parentId, '--fork-session'].join('\0') : peekIo.readText(f)) };
  const fork = (sid, ioObj) => h.runHook('session-start', { session_id: sid, cwd: base, hook_event_name: 'SessionStart', source: 'fork', transcript_path: path.join(base, `${sid}.jsonl`) }, h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, CLAUDE_PID: '4242', ...INTERACTIVE }, cfgDir: path.join(base, 'cfg'), home: base, now: () => now, io: ioObj }));
  assert.deepEqual(fork('fork-5', forkIo), {}, 'found in the parent transcript');
  assert.equal(ruleEvents().at(-1).action, 'skip-in-transcript');
  assert.equal(textOf(fork('fork-6', peekIo)), M(LITE), 'no --resume to name the parent: sent');
});

// ---------------------------------------------------------------- F10

test('F10: other processes\' heartbeats: dead pids dropped before the cap of 50, newest first, so a live process behind 60 dead files still counts', async () => {
  const other = { heartbeat: 1, pid: '777', procStart: '55555', session: 'parent', atMs: 1, switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: { action: 'set', value: '333000', result: 'set' } } };
  const files = { '/data/config.json': JSON.stringify({ version: 2, window: { tokens: 333000 } }), /* 0.5.0: STANDARD sets no window; the config key asks for it */ '/proc/4242/stat': '4242 (claude) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 99999 0 0', '/proc/777/stat': '777 (claude) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 55555 0 0', '/data/state/mod-pid-777.json': JSON.stringify(other) };
  const list = [];
  for (let i = 0; i < 60; i++) {
    const pid = String(1000 + i);
    files[`/data/state/mod-pid-${pid}.json`] = JSON.stringify({ ...other, pid, procStart: '1' });
    list.push({ name: `mod-pid-${pid}.json`, kind: 'file', mtimeMs: 2000 + i });
  }
  list.push({ name: 'mod-pid-777.json', kind: 'file', mtimeMs: 1000 });
  const f = fake({ env: { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '333000' }, files, dirs: { '/data/state': list } });
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  await runStart(hooks, f.$);
  const life = modLines(st, f.written).filter((x) => x.component === 'lifecycle');
  assert.deepEqual(life.filter((x) => x.action === 'inherited').map((x) => `${x.name}:${x.source}`), ['CLAUDE_CODE_AUTO_COMPACT_WINDOW:process 777']);
  assert.equal(life.filter((x) => x.action === 'respected-user-value').length, 0);
});

// ---------------------------------------------------------------- F11, F12

test('F11: the cell view marks B2 and B4 as acting and the rules knobs as reaching the main session too', () => {
  for (const k of ['rules.level', 'rules.strongLines', 'rules.longAgentLines', 'rules.pack']) assert.equal(policy.KNOBS[k].scope, 'agent and main session', k);
  const cfg = c.resolveConfig({ defaults: DEFAULTS, env: {} }).config;
  const res = policy.resolveCell({ cell: policy.makeCell({ model: 'claude-fable-5-2', kind: 'main-interactive' }, cfg), cfg, defaults: DEFAULTS, shipped: io.loadPolicies({ root: ROOT, dataDir: null }).shipped });
  const view = policy.formatCell(res, { steps: { B2: true, B4: true } });
  assert.match(view, /rules\.level +full .*agent and main session; acting$/m);
  assert.match(view, /window\.tokens .*; acting$/m);
  assert.match(view, /prefix\.toolDiet .*; acts from B6$/m);
  // B3 marks the shaping knobs acting too.
  // B6 joins the acting steps.
  assert.match(fs.readFileSync(path.join(ROOT, "scripts", "profile.mjs"), "utf8"), /const STEP_DONE = \{ B2: true, B3: true, B4: true, B6: true, B7: true, B9: true, B9b: true, B9c: true \};/);
});

test('F12: the main model from a --settings FILE (relative or absolute) and from managed settings (above --settings and the project); the managed path per OS', () => {
  const ctxFor = (env, argv, extra = {}) => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...env }, cfgDir: path.join(base, 'cfg'), home: base, now: () => now, ...(argv ? { io: procIo(argv) } : {}), ...extra });
  const M = (env, argv, extra) => h.mainModelOf(ctxFor(env, argv, extra), { cwd: base });
  write(path.join(base, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-haiku-5-5' }));
  write(path.join(base, 'my-settings.json'), JSON.stringify({ model: 'claude-fable-5-2' }));
  assert.deepEqual(M({ CLAUDE_PID: '4242' }, [...CLAUDE, '--settings', 'my-settings.json']), { model: 'claude-fable-5-2', source: 'cli --settings file', oneM: false });
  assert.deepEqual(M({ CLAUDE_PID: '4242' }, [...CLAUDE, '--settings', path.join(base, 'my-settings.json')]), { model: 'claude-fable-5-2', source: 'cli --settings file', oneM: false });
  assert.deepEqual(M({ CLAUDE_PID: '4242' }, [...CLAUDE, '--settings', 'nope.json']), { model: 'claude-haiku-5-5', source: 'project settings.json', oneM: false }, 'a file that is not there: the next source');
  write(path.join(base, 'managed.json'), JSON.stringify({ model: 'claude-opus-5-5' }));
  assert.deepEqual(M({ CLAUDE_PID: '4242' }, [...CLAUDE, '--settings', 'my-settings.json'], { managedSettings: path.join(base, 'managed.json') }), { model: 'claude-opus-5-5', source: 'managed settings', oneM: false });
  assert.deepEqual(M({ CLAUDE_PID: '4242', ANTHROPIC_MODEL: 'claude-sonnet-5-5' }, CLAUDE, { managedSettings: path.join(base, 'managed.json') }).source, 'ANTHROPIC_MODEL', 'the variable and the flag come before any settings file');
  // Without /proc (another OS), the flags are not read: the settings decide.
  assert.deepEqual(h.mainModelOf(h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, CLAUDE_PID: '4242' }, cfgDir: path.join(base, 'cfg'), home: base, platform: 'win32', io: procIo([...CLAUDE, '--model', 'claude-mythos-5-2']) }), { cwd: base }).source, 'project settings.json');
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'handlers.mjs'), 'utf8');
  assert.match(src, /'\/etc\/claude-code\/managed-settings\.json'/);
  assert.match(src, /'C:\/Program Files\/ClaudeCode\/managed-settings\.json'/);
});

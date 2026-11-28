// rules-channels (B2, PLAN K7): the rules text reaches every kind through its channel. SessionStart for
// the main session (interactive and headless; again after a compaction, not on a resume that already has
// it), SubagentStart for one-shot, background and resumed subagents and for teammates (once per agent;
// again after its compaction; a resumed subagent gets its long-agent lines as an add-on), SessionStart
// with an agent_id after that agent's own compaction. The level comes from the policy cell (kind × price
// class × effort × profile), with the per-model switch, exclude lists and kinds respected, the pack's
// targeting as 0.2.1 plus G6 name patterns, and one `rules/injected` event per text sent (never the text).
// The mod's records carry each agent's kind and its parent's effort at the spawn.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as c from '../lib/core.mjs';
import * as h from '../lib/handlers.mjs';
import * as rules from '../lib/rules.mjs';
import * as io from '../lib/node-io.mjs';
import * as mod from '../hooks/mod.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, readEvents, withHunter } from './helpers.mjs';

const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
const { pieces } = rules.parsePieces(io.loadRuleTexts({ root: ROOT }).texts);
// 0.5.0 WP7 W4: STANDARD and STRONG send the three code lines (rules.code min) after the level lines to every cell without a
// pack, except agents that only read (rule code-lines-readers: the Explore type here), which get LITE0 / FULL0.
const CODE = pieces.codeMin;
const LITE0 = [...pieces.lite, pieces.savedOutput[0]].join('\n');
const LITE = [LITE0, ...CODE].join('\n');
// B2 review F1: the outline line goes only where Read shaping acts. B3: Read shaping acts for every kind (the
// mod's head + outline), so every full cell gets full.txt whole, the outline line included.
const FULL0 = pieces.full.join('\n');
const FULL = [FULL0, ...CODE].join('\n');
const HEADER = pieces.addOnHeader[0];
const L3 = pieces.longAgent.slice(0, 3);
const PACK = c.buildRuleBlock(DEFAULTS);
const LONG3 = ['patch-data-files', 'save-rerun-scripts', 'no-bash-description'];
const LONG6 = [...LONG3, 'lean-one-off-scripts', 'notes-once-cite-path', 'no-code-repeated-in-prose'];
// 0.4.0 item 9: the teammate's role line (config/rules/roles.txt) ends a teammate's text (after its long-agent lines).
// 0.4.1 item 8: no shipped profile sends the lead's line (roles[0], overlay only): a main session's text is its block alone.
const MATE = pieces.roles[1];
const LITE_M = LITE;
const FULL_M = FULL;

let base;
let data;
let now;
// 0.5.0 WP4: the hunter pack is off unless a case sets packOn (the cases of the pack text, the seats and the pack targeting).
let packOn = false;
beforeEach(() => {
  packOn = false;
  base = tmpDir('ms-rules-');
  data = path.join(base, 'data');
  now = 1_000_000;
});
afterEach(() => rm(base));

// A fresh context per hook call (each hook is its own process).
const ctxWith = (env = {}, config) =>
  h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...(packOn ? { USAGE_SAVER_CONFIG: JSON.stringify(withHunter(config)) } : config ? { USAGE_SAVER_CONFIG: JSON.stringify(config) } : {}), ...env }, cfgDir: path.join(base, 'cfg'), home: base, now: () => now });
const sessionStart = (fields = {}, env = {}, config) => h.runHook('session-start', { session_id: 'sess-1', cwd: base, hook_event_name: 'SessionStart', source: 'startup', ...fields }, ctxWith(env, config));
const subagentStart = (fields = {}, env = {}, config) => h.runHook('subagent-start', { session_id: 'sess-1', cwd: base, hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'general-purpose', ...fields }, ctxWith(env, config));
const preCompact = (agentId) => h.runHook('compact', { session_id: 'sess-1', cwd: base, hook_event_name: 'PreCompact', agent_id: agentId, trigger: 'auto' }, ctxWith());
const own = (agentId, fields) => write(c.agentRecordPath(data, 'sess-1', agentId), JSON.stringify(c.agentRecord({ sessionId: 'sess-1', agentId, ...fields })));
const pending = (key, fields, n = 1) => write(c.pendingRecordPath(data, 'sess-1', key, `toolu_${key}_${n}`), JSON.stringify(c.agentRecord({ sessionId: 'sess-1', agentId: null, at: new Date(now).toISOString(), ...fields })));
const textOf = (out) => (out && out.hookSpecificOutput ? out.hookSpecificOutput.additionalContext : null);
const ruleEvents = () => readEvents(data).filter((e) => e.component === 'rules');
const injected = () => ruleEvents().filter((e) => e.action === 'injected');
const last = () => injected().at(-1);
const HEADLESS = { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' };
const INTERACTIVE = { CLAUDE_CODE_ENTRYPOINT: 'cli' };

// ---------------------------------------------------------------- main session (SessionStart)

test('main, headless: SessionStart sends the cell text by the model it carries (Haiku lite, Fable full), and the event says so', () => {
  const haiku = sessionStart({ model: 'claude-haiku-5-5' }, HEADLESS);
  assert.equal(haiku.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.equal(textOf(haiku), LITE_M);
  const e = last();
  assert.deepEqual([e.channel, e.part, e.level, e.pack, e.source, e.textSha256, e.chars, e.cell.kind, e.cell.class, e.model, e.modelSource], ['SessionStart', 'text', 'lite', 'none', 'builtin-lite', sha(LITE_M), LITE_M.length, 'main-headless', 'r10', 'claude-haiku-5-5', 'hook-input']);
  assert.equal(e.pinned, true);
  assert.equal(e.lines.savedOutput, true, 'G1: the saved-output line at level lite');
  assert.deepEqual(e.sources, { 'rules.level': 'standard:headless-lite', 'rules.strongLines': 'default', 'rules.longAgentLines': 'default', 'rules.pack': 'default', 'rules.roleLines': 'default', 'rules.code': 'standard:base' });
  // 0.5.0 WP7 W4: a headless main session gets the lite block for every class (Fable too; it was the full block).
  assert.equal(textOf(sessionStart({ session_id: 'sess-2', model: 'claude-fable-5-2' }, HEADLESS)), LITE_M);
  assert.deepEqual([last().level, last().cell.class, last().cell.family], ['lite', 'r025', 'fable']);
});

test('main, interactive: the entry point names the kind; a model SessionStart does not carry is unknown (the conservative lite); a [1m] spelling is the same model', () => {
  assert.equal(textOf(sessionStart({}, INTERACTIVE)), LITE_M);
  assert.deepEqual([last().cell.kind, last().model, last().cell.class], ['main-interactive', null, 'unknown']); // WP5 D2: was 'r10'
  assert.equal(textOf(sessionStart({ session_id: 's3', model: 'claude-fable-5-2[1m]' }, INTERACTIVE)), FULL_M);
  assert.equal(textOf(sessionStart({ session_id: 's4', model: 'claude-opus-5-5' })), LITE);
  assert.equal(last().cell.kind, 'main', 'no entry point: only the group is known');
  assert.equal(h.mainKindOf({ CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' }), 'main-headless');
  assert.equal(h.mainKindOf({ CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' }), 'main-interactive');
  assert.equal(h.mainKindOf({ CLAUDE_CODE_ENTRYPOINT: 'remote' }), null);
});

test('main model at startup (SessionStart carries none there): the process --model, ANTHROPIC_MODEL, inline --settings, project local, project, user settings, in that order; a bare fable/opus alias is its newest model', () => {
  const procIo = (argv) => ({ ...io.nodeIo(), readText: (f) => (f === '/proc/4242/cmdline' ? argv.join('\0') + '\0' : io.nodeIo().readText(f)) });
  const ctxFor = (env, argv) => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...env }, cfgDir: path.join(base, 'cfg'), home: base, now: () => now, ...(argv ? { io: procIo(argv) } : {}) });
  const M = (env, argv, fields = {}) => h.mainModelOf(ctxFor(env, argv), { cwd: base, ...fields });
  const claude = ['/hm/u/.local/share/claude/versions/2.1.330', '-p', 'hi'];
  assert.deepEqual(M({ CLAUDE_PID: '4242' }, [...claude, '--model', 'claude-fable-5-2']), { model: 'claude-fable-5-2', source: 'cli --model', oneM: false });
  assert.deepEqual(M({ CLAUDE_PID: '4242' }, [...claude, '--model=claude-opus-5-5']), { model: 'claude-opus-5-5', source: 'cli --model', oneM: false });
  assert.deepEqual(M({ CLAUDE_PID: '4242', ANTHROPIC_MODEL: 'claude-sonnet-5-5' }, [...claude, '--model', 'claude-fable-5-2']).source, 'cli --model', 'the flag wins over the variable');
  assert.deepEqual(M({ CLAUDE_PID: '4242', ANTHROPIC_MODEL: 'claude-sonnet-5-5' }, claude), { model: 'claude-sonnet-5-5', source: 'ANTHROPIC_MODEL', oneM: false });
  assert.deepEqual(M({ CLAUDE_PID: '4242' }, [...claude, '--settings', '{"model":"claude-mythos-5-2","enabledPlugins":{}}']), { model: 'claude-mythos-5-2', source: 'cli --settings', oneM: false });
  assert.deepEqual(M({ CLAUDE_PID: '4242' }, [...claude, '--model', 'claude-fable-5-2'], { model: 'claude-haiku-5-5' }), { model: 'claude-haiku-5-5', source: 'hook-input', oneM: false }, 'the hook input wins');
  write(path.join(base, 'cfg', 'settings.json'), '{"model":"claude-opus-5-5"}');
  assert.deepEqual(M({}), { model: 'claude-opus-5-5', source: 'user settings.json', oneM: false });
  write(path.join(base, '.claude', 'settings.json'), '{"model":"claude-fable-5-2"}');
  assert.deepEqual(M({}), { model: 'claude-fable-5-2', source: 'project settings.json', oneM: false });
  write(path.join(base, '.claude', 'settings.local.json'), '{"model":"fable"}');
  assert.deepEqual(M({}), { model: 'fable', source: 'project settings.local.json', oneM: false });
  assert.deepEqual(M({ CLAUDE_PID: 'not-a-pid' }).source, 'project settings.local.json', 'a bad pid reads no /proc file');
  // Through the hook: `fable` is what 2.1.330 resolves to claude-fable-5-2: r025, full.
  assert.equal(textOf(sessionStart({}, INTERACTIVE)), FULL_M);
  assert.deepEqual([last().model, last().modelSource, last().cell.family, last().cell.class], ['claude-fable-5-2', 'project settings.local.json (alias fable)', 'fable', 'r025']);
  fs.rmSync(path.join(base, '.claude', 'settings.local.json'));
  assert.equal(textOf(sessionStart({ session_id: 's2' }, INTERACTIVE)), FULL_M, 'the full id from the project settings: r025, full');
});

test('main: a resume that already has the text gets nothing; a compaction re-sends it once; /clear (a new session) sends it', () => {
  assert.equal(textOf(sessionStart({ model: 'claude-fable-5-2' }, INTERACTIVE)), FULL_M);
  now += 1000;
  assert.deepEqual(sessionStart({ source: 'resume', model: 'claude-fable-5-2' }, INTERACTIVE), {});
  now += 1000;
  assert.equal(textOf(sessionStart({ source: 'compact', model: 'claude-fable-5-2' }, INTERACTIVE)), FULL_M, 'after the native summary');
  now += 1000;
  assert.deepEqual(sessionStart({ source: 'resume', model: 'claude-fable-5-2' }, INTERACTIVE), {}, 'a resume after that still has it');
  assert.equal(textOf(sessionStart({ session_id: 'sess-clear', source: 'clear', model: 'claude-fable-5-2' }, INTERACTIVE)), FULL_M);
  assert.deepEqual(ruleEvents().map((e) => `${e.action}:${e.reinject || ''}`), ['injected:', 'skip-repeat:', 'injected:after-compaction', 'skip-repeat:', 'injected:']);
  const texts = injected().map((e) => e.textSha256);
  assert.equal(new Set(texts).size, 1, 'byte-identical every time');
});

test('main: the effort the hook input names reaches the cell (STRONG at max: the strong level); CLAUDE_EFFORT (inherited, not set for SessionStart) is not read; unknown effort keeps full', () => {
  const strongCfg = { version: 2, profile: 'strong' };
  const t = textOf(sessionStart({ model: 'claude-fable-5-2', effort: { level: 'max' } }, INTERACTIVE, strongCfg));
  assert.equal(t, [FULL0, pieces.strong[0], ...CODE].join('\n'), '0.5.0 WP7 W4: with the code lines on, level strong drops its scope line');
  assert.deepEqual([last().level, last().lines.strong, last().lines.code, last().effortSource], ['strong', ['tools'], 'min', 'hook-input']);
  assert.equal(textOf(sessionStart({ session_id: 's2', model: 'claude-fable-5-2' }, { ...INTERACTIVE, CLAUDE_EFFORT: 'xhigh' }, strongCfg)), FULL_M, 'CLAUDE_EFFORT is ignored');
  assert.deepEqual([last().cell.effort, last().effortSource], [null, null]);
  assert.equal(textOf(sessionStart({ session_id: 's3', model: 'claude-fable-5-2', effort: { level: 'bogus' } }, INTERACTIVE, strongCfg)), FULL_M, 'not an effort level: unknown');
  assert.equal(textOf(sessionStart({ session_id: 's4', model: 'claude-mythos-5-2', effort: { level: 'max' } }, HEADLESS, strongCfg)), [FULL0, pieces.strong[0], ...CODE].join('\n'), 'a Mythos main session never gets the pack, so not the pack lines either');
});

test('main: kinds.main off, exclude.modelRegex, rules.enabled false, profile off: nothing; rules.byModel sets the level per family or model', () => {
  assert.deepEqual(sessionStart({ model: 'claude-haiku-5-5' }, {}, { version: 2, kinds: { main: false } }), {});
  assert.deepEqual(sessionStart({ session_id: 's2', model: 'claude-haiku-5-5' }, {}, { version: 2, exclude: { modelRegex: 'haiku' } }), {});
  assert.deepEqual(sessionStart({ session_id: 's3' }, {}, { version: 2, rules: { enabled: false } }), {});
  assert.deepEqual(sessionStart({ session_id: 's4' }, {}, { version: 2, profile: 'off' }), {});
  assert.deepEqual(ruleEvents().map((e) => `${e.action}:${e.reason || ''}`), ['skip:kinds.main is off', 'skip:excluded by exclude.modelRegex /haiku/']);
  assert.equal(textOf(sessionStart({ session_id: 's5', model: 'claude-haiku-5-5' }, {}, { version: 2, rules: { byModel: { haiku: 'full' } } })), FULL);
  assert.equal(last().sources['rules.level'], 'config:rules.byModel.haiku');
  assert.equal(textOf(sessionStart({ session_id: 's6', model: 'claude-fable-5-2' }, {}, { version: 2, rules: { byModel: { 'claude-fable-5-2': 'lite' } } })), LITE);
});

// ---------------------------------------------------------------- subagents and teammates (SubagentStart)

test('subagent one-shot and background: the level of their cell (model from the record), no long-agent lines; the hook agent_type is the type', () => {
  own('a1', { subagentType: 'general-purpose', model: 'claude-fable-5-2', kind: 'subagent-oneshot', effort: 'high' });
  assert.equal(textOf(subagentStart({ agent_id: 'a1' })), FULL);
  assert.deepEqual([last().cell.kind, last().cell.effort, last().effortSource, last().record, last().lines.longAgent], ['subagent-oneshot', 'high', 'parent-at-spawn', 'spawn', []]);
  own('b1', { subagentType: 'Explore', model: 'claude-opus-5-5', background: true, kind: 'subagent-background' });
  assert.equal(textOf(subagentStart({ agent_id: 'b1', agent_type: 'Explore' })), LITE0, 'a reader: no code lines');
  assert.equal(last().cell.kind, 'subagent-background');
  // A record from before B2 (no kind field) still tells the kind.
  own('b2', { subagentType: 'Explore', model: 'claude-opus-5-5', background: true });
  subagentStart({ agent_id: 'b2', agent_type: 'Explore' });
  assert.equal(last().cell.kind, 'subagent-background');
});

test('subagent resumed: its first text was decided as one-shot; the resume (a repeat SubagentStart) hands the long-agent lines, under the add-on header, to the mod (pre-release M1: never as a repeat SubagentStart context, which Claude Code drops); only the lines the mod delivered count as sent', () => {
  own('r1', { subagentType: 'general-purpose', model: 'claude-opus-5-5', kind: 'subagent-oneshot' });
  assert.equal(textOf(subagentStart({ agent_id: 'r1' })), LITE);
  const dir = path.join(data, 'state', 'sess-1', 'r1');
  const pendingOf = () => JSON.parse(fs.readFileSync(path.join(dir, h.ADDON_PENDING_FILE), 'utf8'));
  // What the mod does once the engine accepted its $.session.append row (hooks/mod.mjs addOnRecord).
  const delivered = (lines) => {
    const f = path.join(dir, 'inject-once.json');
    const once = JSON.parse(fs.readFileSync(f, 'utf8'));
    once.addOn = { at: now, channel: 'session.append', lines: [...((once.addOn && once.addOn.lines) || []), ...lines] };
    fs.writeFileSync(f, JSON.stringify(once));
  };
  now += 60_000;
  assert.deepEqual(subagentStart({ agent_id: 'r1' }), {}, 'no additionalContext at a resume');
  let p = pendingOf();
  assert.equal(p.text, [pieces.addOnHeader[0], ...L3].join('\n'));
  assert.deepEqual([p.v, p.at, p.agentId, p.textSha256, p.chars, p.lines], [1, now, 'r1', sha(p.text), p.text.length, LONG3]);
  assert.deepEqual([p.event.part, p.event.reinject, p.event.cell.kind, p.event.lines.longAgent, p.event.level, p.event.source, p.event.textSha256], ['add-on', 'resumed', 'subagent-resumed', LONG3, 'lite', 'builtin-add-on', sha(p.text)]);
  assert.equal(p.event.text, undefined, 'the event fields never carry the text');
  assert.equal(injected().length, 1, 'the hook counts nothing as sent');
  const pe = ruleEvents().at(-1);
  assert.deepEqual([pe.action, pe.part, pe.chars, pe.lines, pe.pendingSaved, pe.cell.kind], ['add-on-pending', 'add-on', p.chars, LONG3, true, 'subagent-resumed']);
  // Not delivered (no mod, or the append refused): the next resume offers the same lines again.
  now += 60_000;
  assert.deepEqual(subagentStart({ agent_id: 'r1' }), {});
  p = pendingOf();
  assert.deepEqual([p.at, p.lines], [now, LONG3]);
  delivered(LONG3);
  now += 60_000;
  assert.deepEqual(subagentStart({ agent_id: 'r1' }), {}, 'the next resume after a delivery: nothing new');
  assert.equal(pendingOf().at, now - 60_000, 'no new hand-over');
  // STRONG later in the session: only the three lines not sent yet.
  now += 60_000;
  assert.deepEqual(subagentStart({ agent_id: 'r1' }, {}, { version: 2, profile: 'strong' }), {});
  assert.equal(pendingOf().text, [pieces.addOnHeader[0], ...pieces.longAgent.slice(3)].join('\n'));
  assert.deepEqual(ruleEvents().map((e) => `${e.action}:${e.part || ''}`), ['injected:text', 'add-on-pending:add-on', 'add-on-pending:add-on', 'skip-repeat:', 'add-on-pending:add-on']);
  // A resumed agent compacted: the whole text again, now for the resumed cell (lines included): a start after a
  // compaction is no repeat (the first copy is summarized away), so it goes as the hook's context.
  preCompact('r1');
  now += 1000;
  assert.equal(textOf(subagentStart({ agent_id: 'r1' })), [LITE, ...L3].join('\n'));
});

test('teammate: the hook agent_type is its name; the text carries the long-agent lines; a wake gets nothing; after its compaction the text comes back once', () => {
  own('t1', { subagentType: 'teammate', name: 'fable-A', isTeammate: true, model: 'claude-fable-5-2', kind: 'teammate', effort: 'max' });
  assert.equal(textOf(subagentStart({ agent_id: 't1', agent_type: 'fable-A' })), [FULL, ...L3, MATE].join('\n'));
  assert.deepEqual([last().cell.kind, last().lines.longAgent], ['teammate', LONG3]);
  now += 1000;
  assert.deepEqual(subagentStart({ agent_id: 't1', agent_type: 'fable-A' }), {}, 'a wake: never an add-on for a teammate');
  preCompact('t1');
  now += 1000;
  assert.equal(textOf(subagentStart({ agent_id: 't1', agent_type: 'fable-A' })), [FULL, ...L3, MATE].join('\n'));
  now += 1000;
  assert.deepEqual(subagentStart({ agent_id: 't1', agent_type: 'fable-A' }), {});
  assert.deepEqual(ruleEvents().map((e) => `${e.action}:${e.reinject || ''}`), ['injected:', 'skip-repeat:', 'compaction-seen:', 'injected:after-compaction', 'skip-repeat:']);
});

test('agent compaction through SessionStart(compact) with its agent_id: the text is re-sent there, and the next SubagentStart does not repeat it', () => {
  own('t2', { subagentType: 'teammate', name: 'opus-A', isTeammate: true, model: 'claude-opus-5-5', kind: 'teammate' });
  assert.equal(textOf(subagentStart({ agent_id: 't2', agent_type: 'opus-A' })), [LITE, ...L3, MATE].join('\n'));
  now += 1000;
  preCompact('t2');
  now += 1000;
  const out = sessionStart({ source: 'compact', agent_id: 't2', agent_type: 'opus-A' });
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.equal(textOf(out), [LITE, ...L3, MATE].join('\n'));
  assert.deepEqual([last().channel, last().reinject, last().cell.kind], ['SessionStart', 'after-compaction', 'teammate']);
  now += 1000;
  assert.deepEqual(subagentStart({ agent_id: 't2', agent_type: 'opus-A' }), {}, 'SessionStart(compact) already re-sent it');
  // A one-shot subagent's own compaction mid-run is not a resume.
  own('o1', { subagentType: 'general-purpose', model: 'claude-opus-5-5', kind: 'subagent-oneshot' });
  subagentStart({ agent_id: 'o1' });
  now += 1000;
  assert.equal(textOf(sessionStart({ source: 'compact', agent_id: 'o1', agent_type: 'general-purpose' })), LITE);
  assert.equal(last().cell.kind, 'subagent-oneshot');
});

test('STRONG: Fable teammate at max gets strong (tools, scope) + six lines; a review role gets tools-middle; a Mythos (pack) teammate gets the pack + tools-middle + six lines', () => {
  packOn = true;
  const strong = { version: 2, profile: 'strong' };
  own('s1', { subagentType: 'teammate', name: 'fable-A', isTeammate: true, model: 'claude-fable-5-2', kind: 'teammate', effort: 'max' });
  assert.equal(textOf(subagentStart({ agent_id: 's1', agent_type: 'fable-A' }, {}, strong)), [FULL0, pieces.strong[0], ...CODE, ...pieces.longAgent, MATE].join('\n'));
  own('s2', { subagentType: 'opus-reviewer', model: 'claude-fable-5-2', kind: 'subagent-oneshot', effort: 'xhigh' });
  assert.equal(textOf(subagentStart({ agent_id: 's2', agent_type: 'opus-reviewer' }, {}, strong)), [FULL0, pieces.toolsMiddle[0]].join('\n'), 'a review role: no code lines');
  own('s3', { subagentType: 'teammate', name: 'mythos-A', isTeammate: true, model: 'claude-mythos-5-2', kind: 'teammate', effort: 'xhigh' });
  assert.equal(textOf(subagentStart({ agent_id: 's3', agent_type: 'mythos-A' }, {}, strong)), [PACK, HEADER, pieces.toolsMiddle[0], ...pieces.longAgent, MATE].join('\n'), 'B2 review F6: the header between the pack and its lines');
  assert.deepEqual([last().pack, last().level, last().by, last().lines.strong], ['hunter-v2', 'strong', 'model', ['tools-middle']]);
  own('s4', { subagentType: 'general-purpose', model: 'claude-fable-5-2', kind: 'subagent-oneshot', effort: 'medium' });
  assert.equal(textOf(subagentStart({ agent_id: 's4' }, {}, strong)), FULL, 'r025 below xhigh: full');
  own('s5', { subagentType: 'general-purpose', model: 'claude-fable-5-2', kind: 'subagent-oneshot' });
  assert.equal(textOf(subagentStart({ agent_id: 's5' }, {}, strong)), FULL, 'effort unknown: full');
});

test('pack targeting as 0.2.1 (type, model, an unverified guess does not count) plus G6 name patterns (config nameRegex, an overlay rule by name)', () => {
  packOn = true;
  assert.equal(textOf(subagentStart({ agent_id: 'h1', agent_type: 'hunter-finder' })), PACK, 'by type, no record');
  assert.deepEqual([last().by, last().kindAssumed, last().cell.kind], ['type', true, 'subagent-oneshot']);
  pending('m-1', { subagentType: 'teammate', name: 'm-1', isTeammate: true, model: 'claude-mythos-5-2', modelSource: 'parent-unverified', kind: 'teammate' });
  assert.equal(textOf(subagentStart({ agent_id: 'm1', agent_type: 'm-1' })), [LITE, ...L3, MATE].join('\n'), 'an unverified Mythos guess: no pack, model unknown');
  const named = { version: 2, rules: { packs: { hunter: { nameRegex: '^m[1-5]-' } } } };
  own('n1', { subagentType: 'teammate', name: 'm1-parser', isTeammate: true, model: 'claude-opus-5-5', kind: 'teammate' });
  assert.equal(textOf(subagentStart({ agent_id: 'n1', agent_type: 'm1-parser' }, {}, named)), [PACK, HEADER, ...L3, MATE].join('\n'));
  assert.equal(last().by, 'name');
  // The G8 example overlay (rules by name) as the user's policy.json.
  fs.copyFileSync(path.join(ROOT, 'config', 'examples', 'team-workflow.overlay.json'), path.join(data, 'policy.json'));
  own('n2', { subagentType: 'teammate', name: 'm2-net', isTeammate: true, model: 'claude-opus-5-5', kind: 'teammate' });
  assert.equal(textOf(subagentStart({ agent_id: 'n2', agent_type: 'm2-net' })), [PACK, HEADER, ...L3, MATE].join('\n'));
  assert.equal(last().sources['rules.pack'], 'policy.json:team-members');
  own('n3', { subagentType: 'teammate', name: 'scout', isTeammate: true, model: 'claude-opus-5-5', kind: 'teammate' });
  assert.equal(textOf(subagentStart({ agent_id: 'n3', agent_type: 'scout' })), [LITE, ...L3, MATE].join('\n'), 'another name: the level text');
});

test('exclude lists and kinds: an excluded agent, a teammate with kinds.teammate off, an agent with no record while a kind is off get nothing', () => {
  own('x1', { subagentType: 'general-purpose', model: 'claude-opus-5-5', kind: 'subagent-oneshot' });
  assert.deepEqual(subagentStart({ agent_id: 'x1' }, {}, { version: 2, exclude: { agentRegex: '^general-' } }), {});
  own('x2', { subagentType: 'teammate', name: 'mate', isTeammate: true, model: 'claude-opus-5-5', kind: 'teammate' });
  assert.deepEqual(subagentStart({ agent_id: 'x2', agent_type: 'mate' }, {}, { version: 2, kinds: { teammate: false } }), {});
  assert.ok(textOf(subagentStart({ agent_id: 'x1' }, {}, { version: 2, kinds: { teammate: false } })), 'a subagent is still served');
  assert.deepEqual(subagentStart({ agent_id: 'x3', agent_type: 'unknown-type' }, {}, { version: 2, kinds: { teammate: false } }), {}, 'no record: its kind is unknown');
  assert.deepEqual(ruleEvents().map((e) => e.reason || e.action), [
    'excluded by exclude.agentRegex /^general-/ (type or name)',
    'kinds.teammate is off',
    'injected',
    'agent kind unknown (no agent record) and kinds.subagent or kinds.teammate is off',
  ]);
});

test('shaping switches: no saved-output line with Bash shaping off, no outline line with Read shaping off', () => {
  own('f1', { subagentType: 'general-purpose', model: 'claude-fable-5-2', kind: 'subagent-oneshot' });
  const t = textOf(subagentStart({ agent_id: 'f1' }, {}, { version: 2, shape: { bash: { enabled: false }, read: { enabled: false } } }));
  assert.equal(t, [...pieces.full.filter((l) => l !== pieces.savedOutput[0] && l !== pieces.outline[0]), ...CODE].join('\n'));
  own('f2', { subagentType: 'general-purpose', model: 'claude-opus-5-5', kind: 'subagent-oneshot' });
  assert.equal(textOf(subagentStart({ agent_id: 'f2' }, {}, { version: 2, shape: { bash: { enabled: false } } })), [...pieces.lite, ...CODE].join('\n'));
});

test('a broken user config or policy.json, or a missing rule text: nothing is sent and an error says why; other channels keep working', () => {
  packOn = true;
  write(path.join(data, 'config.json'), '{broken');
  assert.deepEqual(subagentStart({ agent_id: 'e1' }), {});
  assert.equal(readEvents(data).filter((e) => e.component === 'error').at(-1).action, 'rules-blocked');
  // round X3 (Y3): the reason speaks to the user, not "the user"
  assert.equal(readEvents(data).filter((e) => e.component === 'error').at(-1).reason, 'your config could not be read or parsed');
  fs.rmSync(path.join(data, 'config.json'));
  write(path.join(data, 'policy.json'), '{"rules":[{"id":"x","when":{},"set":{"effort.level":"low"}}]}');
  assert.deepEqual(subagentStart({ agent_id: 'e2' }), {}, 'a policy that names effort is rejected whole: nothing is sent');
  assert.match(readEvents(data).filter((e) => e.component === 'error').at(-1).problems.join(' '), /effort/);
  fs.rmSync(path.join(data, 'policy.json'));
  // A rule text file that cannot be read: the hook sends nothing for a cell that needs it.
  const broken = (op) => ({ ...io.nodeIo(), readText: (f) => (f.endsWith(path.join('rules', 'lite.txt')) ? (() => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); })() : op(f)) });
  const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base, now: () => now, io: broken(io.nodeIo().readText) });
  assert.deepEqual(h.runHook('subagent-start', { session_id: 'sess-1', agent_id: 'e3', agent_type: 'general-purpose', hook_event_name: 'SubagentStart', cwd: base }, ctx), {});
  assert.match(readEvents(data).filter((e) => e.component === 'error').at(-1).message, /lite\.txt is not available/);
  // The pack does not need the files: a hunter-finder still gets it.
  const ctx2 = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, USAGE_SAVER_CONFIG: JSON.stringify(withHunter()) }, cfgDir: path.join(base, 'cfg'), home: base, now: () => now, io: broken(io.nodeIo().readText) });
  assert.equal(textOf(h.runHook('subagent-start', { session_id: 'sess-1', agent_id: 'e4', agent_type: 'hunter-finder', hook_event_name: 'SubagentStart', cwd: base }, ctx2)), PACK);
  assert.equal(readEvents(data).filter((e) => e.component === 'error').at(-1).action, 'rules-text', 'the unreadable file is still reported');
});

test('telemetry: one rules/injected event per text with level, sha, chars, channel and cell, and never the text itself', () => {
  own('t1', { subagentType: 'teammate', name: 'fable-A', isTeammate: true, model: 'claude-fable-5-2', kind: 'teammate', effort: 'max' });
  const t = textOf(subagentStart({ agent_id: 't1', agent_type: 'fable-A' }));
  sessionStart({ model: 'claude-haiku-5-5' }, HEADLESS);
  const raw = fs.readFileSync(path.join(data, 'events.jsonl'), 'utf8');
  for (const line of [...t.split('\n'), ...LITE.split('\n')]) assert.ok(!raw.includes(line.slice(2, 60)), `the log never holds the text: ${line.slice(0, 40)}`);
  for (const e of injected()) {
    for (const k of ['level', 'textSha256', 'chars', 'channel', 'cell', 'tokensEst', 'lines', 'sources', 'pinned']) assert.ok(k in e, k);
    assert.deepEqual(Object.keys(e.cell), ['family', 'class', 'kind', 'effort', 'ctxBand', 'reqBand']);
  }
  // The once marker keeps what B5 needs to join read-back of saved output by level (G1).
  const marker = JSON.parse(fs.readFileSync(path.join(data, 'state', 'sess-1', 't1', 'inject-once.json'), 'utf8'));
  assert.deepEqual([marker.level, marker.lines.savedOutput, marker.channel, marker.textSha256], ['full', true, 'SubagentStart', sha(t)]);
});

test('byte stability: the same cell in two sessions and two agents gives the same bytes', () => {
  own('a1', { subagentType: 'general-purpose', model: 'claude-opus-5-5', kind: 'subagent-oneshot', effort: 'high' });
  own('a2', { subagentType: 'Explore', model: 'claude-sonnet-5-5', kind: 'subagent-oneshot', effort: 'low' });
  const t1 = textOf(subagentStart({ agent_id: 'a1' }));
  now += 3_600_000;
  const t2 = textOf(subagentStart({ agent_id: 'a2', agent_type: 'Explore' }));
  const t3 = textOf(sessionStart({ session_id: 'other', model: 'claude-haiku-5-5' }));
  assert.equal(t1, LITE);
  assert.equal(t2, LITE0, 'a reader (Explore): no code lines');
  assert.equal(t3, LITE);
});

// ---------------------------------------------------------------- the mod's records (kind, parent effort)

function fakeMod() {
  const written = {};
  const store = { '/plugin/config/defaults.json': JSON.stringify(DEFAULTS) };
  const $ = {
    plugin: { name: 'usage-saver', root: '/plugin' },
    env: { get: async (n) => ({ USAGE_SAVER_DATA_DIR: '/data' })[n] },
    fs: {
      read: async (p) => {
        if (p in written) return written[p];
        if (p in store) return store[p];
        throw new Error('ENOENT ' + p);
      },
      write: async (p, t) => {
        written[p] = t;
      },
      list: async () => {
        throw new Error('ENOENT');
      },
    },
    agent: { list: async () => [] },
    session: { id: async () => 'sess-1', messages: async () => [{ role: 'user' }] },
  };
  return { $, written };
}

test('mod: the pre-spawn and spawn records carry the kind and the effort of the parent loop\'s latest request (main, or the parent agent)', async () => {
  mod.resetForTest(() => 1_000_000);
  const hooks = {};
  mod.register((event, hook) => {
    hooks[event] = hook;
    return { catch: () => {} };
  });
  const { $, written } = fakeMod();
  const step = async (e) => {
    const gen = hooks['turn.step']($, Object.freeze(e), async function* () {
      return { usage: { input_tokens: 1, output_tokens: 1 } };
    });
    for (let r = await gen.next(); !r.done; r = await gen.next());
  };
  await step({ turnId: 't', index: 0, model: 'claude-fable-5-2', effort: 'max' });
  await step({ turnId: 't', index: 0, model: 'claude-opus-5-5', effort: 'medium', agentId: 'lead-sub' });
  const spawn = (e, r) => hooks['agent.spawn']($, { tool_use_id: `toolu_${r.agentId}`, prompt: 'p', description: 'd', parentModel: 'claude-fable-5-2', background: false, fork: false, ...e }, async () => r);
  await spawn({ subagentType: 'teammate', name: 'fable-A', isTeammate: true, background: true }, { agentId: 'tm1', model: 'claude-fable-5-2' });
  await spawn({ subagentType: 'Explore', background: true, parentAgentId: 'lead-sub' }, { agentId: 'sub1', model: 'claude-opus-5-5' });
  const rec = (id) => JSON.parse(written[`/data/state/sess-1/agents/${id}.json`]);
  assert.deepEqual([rec('tm1').kind, rec('tm1').effort, rec('tm1').background], ['teammate', 'max', true]);
  assert.deepEqual([rec('sub1').kind, rec('sub1').effort], ['subagent-background', 'medium'], 'the parent agent\'s own latest effort');
  const pend = JSON.parse(Object.entries(written).find(([k]) => k.includes('/pending/fable-A/'))[1]);
  assert.ok(pend.resolved, 'the pending record was marked resolved after the spawn');
  // And the hook reads them: a record written by the mod gives the cell its kind and effort.
  write(c.agentRecordPath(data, 'sess-1', 'tm1'), written['/data/state/sess-1/agents/tm1.json']);
  const out = subagentStart({ agent_id: 'tm1', agent_type: 'fable-A' }, {}, { version: 2, profile: 'strong' });
  assert.equal(textOf(out), [FULL0, pieces.strong[0], ...CODE, ...pieces.longAgent, MATE].join('\n'));
  assert.deepEqual([last().cell.kind, last().cell.effort, last().effortSource], ['teammate', 'max', 'parent-at-spawn']);
});

test('mod: noteStep and parentEffort read only (the request is not changed); a spawn before any request has no parent effort', () => {
  const st = mod.createState();
  const e = Object.freeze({ turnId: 't', index: 0, model: 'claude-fable-5-2', effort: 'xhigh' });
  mod.noteStep(st, e, 5);
  assert.deepEqual(st.lastStep.get('main'), { effort: 'xhigh', model: 'claude-fable-5-2', at: 5 });
  assert.equal(mod.parentEffort(st, { subagentType: 'x' }), 'xhigh');
  assert.equal(mod.parentEffort(st, { subagentType: 'x', parentAgentId: 'nobody' }), null);
  mod.noteStep(st, Object.freeze({ agentId: 'a', effort: 3 }), 6);
  assert.equal(mod.parentEffort(st, { parentAgentId: 'a' }), null, 'a numeric effort is not a level');
  assert.equal(mod.parentEffort(mod.createState(), {}), null);
});

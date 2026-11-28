// C1 text sources and hashes, once-per-agent injection with re-injection after a compaction, and
// targeting by model (the mod's spawn record) for C1, C2 and C3.
// B2: every agent now gets a rules text: the hunter pack (the v0.2.1 block) where the pack's targeting
// matches, the level text of its cell (lite by default) elsewhere; events are component `rules`
// (`injected`, `skip-repeat`, `compaction-seen`, `ambiguous-pending`). "Not targeted" below means: the
// level text, not the pack.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as c from '../lib/core.mjs';
import * as h from '../lib/handlers.mjs';
import { ROOT, DEFAULTS, HUNTER_DEFAULTS, withHunter, tmpDir, rm, write, readEvents, bigMarkdown, bigOutput, hookInput, isolatedEnv } from './helpers.mjs';

let base;
let data;
let now;
// 0.5.0 WP4: the hunter pack is off unless a case sets packOn (the cases of the hunter text and of targeting by model).
let packOn = false;
beforeEach(() => {
  packOn = false;
  base = tmpDir();
  data = path.join(base, 'data');
  now = 1_000;
});
afterEach(() => rm(base));

const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
// A fresh context per hook call, as each hook runs in its own process.
const ctxWith = (config) =>
  h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...(packOn ? { USAGE_SAVER_CONFIG: JSON.stringify(withHunter(config)) } : config ? { USAGE_SAVER_CONFIG: JSON.stringify(config) } : {}) }, cfgDir: path.join(base, 'cfg'), home: base, now: () => now });
const start = (fields = {}, config) => h.runHook('subagent-start', hookInput({ hook_event_name: 'SubagentStart', cwd: base, ...fields }), ctxWith(config));
const injectEvents = () => readEvents(data).filter((e) => e.component === 'rules');
const LITE = /^Notes from the usage-saver plugin\. They remove waste, not work; /;
const sourceOf = (out) => (out && out.hookSpecificOutput ? (out.hookSpecificOutput.additionalContext.startsWith('Working notes') ? 'pack' : LITE.test(out.hookSpecificOutput.additionalContext) ? 'lite' : 'other') : 'none');
const record = (agentId, model, extra = {}) =>
  write(c.agentRecordPath(data, 'sess-1', agentId), JSON.stringify(c.agentRecord({ sessionId: 'sess-1', agentId, subagentType: 'teammate', name: 'mythos-A', model, isTeammate: true, ...extra })));

// ---------------------------------------------------------------- text sources and hashes

test('built-in text: every inject event logs textSha256 and chars of the text actually injected', () => {
  packOn = true;
  const out = start();
  const text = out.hookSpecificOutput.additionalContext;
  assert.equal(text, c.buildRuleBlock(DEFAULTS));
  const ev = injectEvents();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].action, 'injected');
  assert.equal(ev[0].source, 'builtin-v2');
  assert.equal(ev[0].chars, text.length);
  assert.equal(ev[0].textSha256, sha(text));
  assert.equal(ev[0].by, 'type');
});

test('inject.textFile replaces the built-in block byte for byte (trailing newline, non-ASCII kept); hash matches the file', () => {
  const body = 'Variant c1-lite notes.\n- Line two with ü and `POC:`.\n';
  const file = write(path.join(base, 'variants', 'c1-lite.txt'), body);
  const out = start({}, { inject: { textFile: file } });
  assert.equal(out.hookSpecificOutput.additionalContext, body);
  const ev = injectEvents()[0];
  assert.equal(ev.source, 'textFile');
  assert.equal(ev.file, path.basename(file), 'the base name only, never the path (round X2, Y3)');
  assert.equal(ev.chars, body.length);
  assert.equal(ev.textSha256, crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), 'the runner can hash the file itself');
});

test('inject.textFile is read on every call: an edit between two agents shows up', () => {
  const file = write(path.join(base, 'c1.txt'), 'first text');
  assert.equal(start({ agent_id: 'a1' }, { inject: { textFile: file } }).hookSpecificOutput.additionalContext, 'first text');
  write(file, 'second text');
  assert.equal(start({ agent_id: 'a2' }, { inject: { textFile: file } }).hookSpecificOutput.additionalContext, 'second text');
});

test('inject.text inline replaces the built-in block; textFile wins over text', () => {
  assert.equal(start({ agent_id: 'a1' }, { inject: { text: 'inline notes' } }).hookSpecificOutput.additionalContext, 'inline notes');
  const file = write(path.join(base, 'c1.txt'), 'file notes');
  assert.equal(start({ agent_id: 'a2' }, { inject: { text: 'inline notes', textFile: file } }).hookSpecificOutput.additionalContext, 'file notes');
  assert.deepEqual(injectEvents().map((e) => `${e.source}:${e.textSha256 === sha(e.source === 'text' ? 'inline notes' : 'file notes')}`), ['text:true', 'textFile:true']);
});

test('fail open: a missing, empty or relative textFile injects the built-in text and logs an error', () => {
  packOn = true;
  const empty = write(path.join(base, 'empty.txt'), '  \n');
  const cases = [path.join(base, 'missing.txt'), empty, 'relative/c1.txt'];
  cases.forEach((file, i) => {
    const out = start({ agent_id: `a${i}` }, { inject: { textFile: file } });
    assert.equal(out.hookSpecificOutput.additionalContext, c.buildRuleBlock(DEFAULTS), file);
  });
  const errors = readEvents(data).filter((e) => e.component === 'error');
  assert.deepEqual(errors.map((e) => `${e.action}:${e.fallback}`), ['inject-text-file:builtin-v2', 'inject-text-file:builtin-v2', 'inject-text-file:builtin-v2']);
  assert.match(errors[0].message, /ENOENT/);
  assert.match(errors[1].message, /empty/);
  assert.match(errors[2].message, /absolute/);
  assert.ok(injectEvents().every((e) => e.source === 'builtin-v2' && e.textSha256 === sha(c.buildRuleBlock(DEFAULTS))));
});

test('a text over 10,000 characters is injected and flagged (Claude Code then shows a 2,000-character preview)', () => {
  start({}, { inject: { text: 'x'.repeat(10001) } });
  assert.equal(injectEvents()[0].overLimit, true);
});

// ---------------------------------------------------------------- once per agent

test('oncePerAgent (default): a wake of the same agent gets nothing; another agent or session gets the block', () => {
  assert.ok(start({ agent_id: 'tm1' }).hookSpecificOutput);
  now += 60_000;
  assert.deepEqual(start({ agent_id: 'tm1' }), {}, 'second SubagentStart of tm1 (a teammate wake)');
  assert.deepEqual(start({ agent_id: 'tm1' }), {});
  assert.ok(start({ agent_id: 'tm2' }).hookSpecificOutput, 'another agent');
  assert.ok(start({ agent_id: 'tm1', session_id: 'sess-2' }).hookSpecificOutput, 'the same id in another session');
  const ev = injectEvents();
  assert.deepEqual(ev.map((e) => `${e.agent}:${e.action}`), ['tm1:injected', 'tm1:skip-repeat', 'tm1:skip-repeat', 'tm2:injected', 'tm1:injected']);
  assert.equal(ev[1].textSha256, ev[0].textSha256, 'the skip names what went out first');
  assert.equal(ev[1].firstAt, 1_000);
});

test('oncePerAgent false: every SubagentStart injects (the old behaviour)', () => {
  const cfg = { inject: { oncePerAgent: false } };
  assert.ok(start({ agent_id: 'tm1' }, cfg).hookSpecificOutput);
  assert.ok(start({ agent_id: 'tm1' }, cfg).hookSpecificOutput);
  assert.deepEqual(injectEvents().map((e) => e.action), ['injected', 'injected']);
});

test('a compaction of the agent (PreCompact with its agent_id) brings the block back on its next start', () => {
  packOn = true;
  assert.ok(start({ agent_id: 'tm1' }).hookSpecificOutput);
  now += 1000;
  assert.deepEqual(start({ agent_id: 'tm1' }), {});
  now += 1000;
  const compact = (fields) => h.runHook('compact', hookInput({ cwd: base, agent_id: 'tm1', ...fields }), ctxWith());
  // B7: the PreCompact answer is now the summary instructions (STANDARD: compaction.instructions on).
  assert.deepEqual(Object.keys(compact({ hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: null })), ['compactInstructions']);
  now += 1000;
  const again = start({ agent_id: 'tm1' });
  assert.equal(again.hookSpecificOutput.additionalContext, c.buildRuleBlock(DEFAULTS));
  now += 1000;
  assert.deepEqual(start({ agent_id: 'tm1' }), {}, 'once again after the re-injection');
  assert.deepEqual(injectEvents().map((e) => `${e.action}:${e.reinject || e.event || ''}`), [
    'injected:',
    'skip-repeat:',
    'compaction-seen:PreCompact',
    'injected:after-compaction',
    'skip-repeat:',
  ]);
});

// B7: a native compaction of the main session now leaves its note (native-compact.json, read by the rules
// re-send after a stub compaction) and answers with the summary instructions; no rules event.
test('a main-session compaction (no agent_id) leaves only the native-compaction note and no rules event', () => {
  const out = h.runHook('compact', { session_id: 'sess-1', hook_event_name: 'PreCompact', trigger: 'manual', cwd: base }, ctxWith());
  assert.deepEqual(Object.keys(out), ['compactInstructions']);
  assert.deepEqual(fs.readdirSync(path.join(data, 'state', 'sess-1', 'main')), ['native-compact.json']);
  assert.equal(fs.existsSync(path.join(data, 'state', 'sess-1', 'main', 'compacted.json')), false);
  assert.equal(injectEvents().length, 0);
});

test('hook.mjs compact prints the plain summary instructions, never JSON (PreCompact stdout joins the compaction instructions); other handlers print JSON', () => {
  const env = isolatedEnv(base, { USAGE_SAVER_DATA_DIR: data });
  const run = (name, input) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hook.mjs'), name], { input: JSON.stringify(input), encoding: 'utf8', env });
  const pre = run('compact', { session_id: 's', agent_id: 'tm1', hook_event_name: 'PreCompact', trigger: 'auto', cwd: base });
  assert.equal(pre.status, 0);
  // B7: the instructions text (STANDARD), never JSON; nothing for an unusable input.
  assert.ok(pre.stdout.startsWith("Summary format from the usage-saver plugin."), pre.stdout.slice(0, 80));
  assert.doesNotMatch(pre.stdout, /^\s*[{[]/);
  assert.equal(run('compact', 'not json').stdout, '');
  assert.ok(fs.existsSync(path.join(data, 'state', 's', 'tm1', 'compacted.json')));
  assert.equal(run('pre-read', { session_id: 's', tool_name: 'Read', tool_input: {} }).stdout, '{}');
});

// ---------------------------------------------------------------- targeting by model

test('C1 by model: a named teammate (agent_type = its name) on Mythos is targeted through the spawn record', () => {
  packOn = true;
  assert.equal(sourceOf(start({ agent_id: 'tm0', agent_type: 'mythos-A' })), 'lite', 'no record yet: fail open, not targeted (the level text)');
  record('tm1', 'claude-mythos-5-2');
  const out = start({ agent_id: 'tm1', agent_type: 'mythos-A' });
  assert.equal(sourceOf(out), 'pack');
  const ev = injectEvents().filter((e) => e.action === 'injected');
  assert.equal(ev.length, 2);
  assert.equal(ev[1].by, 'model');
  assert.equal(ev[1].model, 'claude-mythos-5-2');
});

test('C1 by model: other models, an empty targetModelRegex and a broken record do not target', () => {
  packOn = true;
  record('tm1', 'claude-opus-5-5');
  assert.equal(sourceOf(start({ agent_id: 'tm1', agent_type: 'opus-A' })), 'lite');
  record('tm2', 'claude-mythos-5-2');
  const noRoute = start({ agent_id: 'tm2', agent_type: 'mythos-B' }, { targetModelRegex: '' });
  assert.equal(sourceOf(noRoute), 'other', 'not the pack: the level of a Mythos teammate (r025: full) plus the long-agent lines');
  assert.equal(injectEvents().at(-1).source, 'builtin-full');
  write(c.agentRecordPath(data, 'sess-1', 'tm3'), '{not json');
  assert.equal(sourceOf(start({ agent_id: 'tm3', agent_type: 'mythos-C' })), 'lite');
  assert.equal(readEvents(data).filter((e) => e.component === 'error').length, 0, 'a broken record is a miss, not an error');
  record('tm4', 'claude-haiku-5-5');
  assert.equal(sourceOf(start({ agent_id: 'tm4', agent_type: 'smoke-mate' }, { targetModelRegex: 'haiku' })), 'pack');
});

// B3: Read and Bash shaping reach every agent kind; the pack's model targeting no longer gates them (0.2.x
// shaped only pack targets). The hook's Read refusal is the hooks-only fallback (switched on here).
test('C2 (B3, fallback on): a whole-file Read of a large doc by a teammate is outlined with or without its record', () => {
  const doc = write(path.join(base, 'ws', 'brief.md'), bigMarkdown());
  const read = (agent_id) => h.runHook('pre-read', hookInput({ cwd: path.join(base, 'ws'), agent_id, agent_type: 'mythos-A', tool_name: 'Read', tool_input: { file_path: doc } }), ctxWith({ version: 2, shape: { read: { refusalFallback: true } } }));
  assert.equal(read('tm0').hookSpecificOutput.permissionDecision, 'deny');
  record('tm1', 'claude-mythos-5-2');
  assert.equal(read('tm1').hookSpecificOutput.permissionDecision, 'deny');
});

test('C3: a long Bash output of a teammate is spilled with or without its record', () => {
  const bash = (agent_id) =>
    h.runHook('post-bash', hookInput({ cwd: base, agent_id, agent_type: 'mythos-A', tool_name: 'Bash', tool_use_id: `toolu_${agent_id}`, tool_input: { command: 'node gen.js' }, tool_response: { stdout: bigOutput(400), stderr: '', interrupted: false, isImage: false } }), ctxWith());
  assert.ok(bash('tm0').hookSpecificOutput.updatedToolOutput.stdout.startsWith('[usage-saver] This output had'));
  record('tm1', 'claude-mythos-5-2');
  assert.ok(bash('tm1').hookSpecificOutput.updatedToolOutput.stdout.startsWith('[usage-saver] This output had'));
});

// ---------------------------------------------------------------- the pending (pre-spawn) record

let spawnN = 0;
const pending = (key, fields, at = new Date(now).toISOString()) => write(c.pendingRecordPath(data, 'sess-1', key, `toolu_${++spawnN}`), JSON.stringify(c.agentRecord({ sessionId: 'sess-1', agentId: null, at, ...fields })));

test('first SubagentStart of a teammate: the pending record by name targets it by its spawn type (production: hunter-finder as mythos-A)', () => {
  packOn = true;
  pending('mythos-A', { subagentType: 'hunter-finder', name: 'mythos-A', isTeammate: true, model: 'claude-opus-5-5', modelSource: 'parent' });
  const out = start({ agent_id: 'amythos-A-1', agent_type: 'mythos-A' });
  assert.ok(out.hookSpecificOutput);
  assert.equal(sourceOf(out), 'pack');
  const ev = injectEvents()[0];
  assert.deepEqual([ev.by, ev.record, ev.modelSource], ['type', 'pending', 'parent']);
});

test('first SubagentStart of a teammate: the pending record targets it by a guessed model', () => {
  packOn = true;
  pending('smoke-mate', { subagentType: 'teammate', name: 'smoke-mate', isTeammate: true, model: 'haiku', modelSource: 'call' });
  assert.equal(sourceOf(start({ agent_id: 'tm1', agent_type: 'smoke-mate' }, { targetModelRegex: 'haiku' })), 'pack');
  assert.deepEqual([injectEvents()[0].by, injectEvents()[0].record], ['model', 'pending']);
});

test('the agent\'s own record wins over a pending one; a stale or other-name pending record is ignored', () => {
  pending('mythos-B', { subagentType: 'teammate', name: 'mythos-B', isTeammate: true, model: 'claude-mythos-5-2', modelSource: 'parent' });
  record('tmB', 'claude-opus-5-5', { name: 'mythos-B' });
  assert.equal(sourceOf(start({ agent_id: 'tmB', agent_type: 'mythos-B' })), 'lite', 'resolved model (opus) beats the guess (mythos)');
  pending('mythos-C', { subagentType: 'teammate', name: 'mythos-C', model: 'claude-mythos-5-2' }, new Date(now - 10 * 60 * 1000).toISOString());
  assert.equal(sourceOf(start({ agent_id: 'tmC', agent_type: 'mythos-C' })), 'lite', 'ten minutes old');
  pending('mythos-D', { subagentType: 'teammate', name: 'mythos-D', model: 'claude-mythos-5-2' });
  assert.equal(sourceOf(start({ agent_id: 'tmE', agent_type: 'mythos-E' })), 'lite', 'another name');
  assert.deepEqual(injectEvents().map((e) => `${e.source}:${e.record}`), ['builtin-lite:spawn', 'builtin-lite:null', 'builtin-lite:null']);
});

test('F3: a teammate Claude Code renamed (scout -> scout-2) finds the pending record of the name the call used', () => {
  packOn = true;
  pending('scout', { subagentType: 'hunter-finder', name: 'scout', isTeammate: true, model: 'claude-opus-5-5', modelSource: 'parent' });
  assert.equal(sourceOf(start({ agent_id: 'ascout-2-1', agent_type: 'scout-2' })), 'pack');
  assert.deepEqual([injectEvents()[0].by, injectEvents()[0].record], ['type', 'pending']);
  assert.equal(sourceOf(start({ agent_id: 'x1', agent_type: 'other-3' })), 'lite', 'no record under other-3 or other');
  assert.equal(injectEvents().at(-1).record, null);
});

test('F4: parallel pending records of one key that disagree are ambiguous (no injection, logged); agreeing ones target', () => {
  packOn = true;
  pending('general-purpose', { subagentType: 'general-purpose', model: 'claude-mythos-5-2', modelSource: 'parent' });
  pending('general-purpose', { subagentType: 'general-purpose', model: 'opus', modelSource: 'call' });
  assert.deepEqual(start({ agent_id: 'g1', agent_type: 'general-purpose' }), {});
  const amb = injectEvents().find((e) => e.action === 'ambiguous-pending');
  assert.deepEqual(amb.records.map((r) => `${r.model}:${r.targeted}`).sort(), ['claude-mythos-5-2:true', 'opus:false']);
  // Once one spawn resolved (its file marked) the other one decides alone.
  const dir = c.pendingDirPath(data, 'sess-1', 'general-purpose');
  const opusFile = fs.readdirSync(dir).map((n) => path.join(dir, n)).find((f) => JSON.parse(fs.readFileSync(f, 'utf8')).model === 'opus');
  write(opusFile, JSON.stringify({ resolved: 'g0', at: new Date(now).toISOString() }));
  assert.equal(sourceOf(start({ agent_id: 'g1', agent_type: 'general-purpose' })), 'pack');
  pending('Explore', { subagentType: 'Explore', model: 'claude-mythos-5-2', modelSource: 'parent' });
  pending('Explore', { subagentType: 'Explore', model: 'claude-mythos-5-2', modelSource: 'env-default' });
  assert.ok(start({ agent_id: 'e1', agent_type: 'Explore' }).hookSpecificOutput, 'two records that agree');
  assert.equal(injectEvents().filter((e) => e.action === 'injected').at(-1).record, 'pending(2)');
});

test('F5: an unverified model guess (a type that may pin its own model) does not target by model', () => {
  packOn = true;
  pending('statusline-setup', { subagentType: 'statusline-setup', model: 'claude-mythos-5-2', modelSource: 'parent-unverified' });
  assert.equal(sourceOf(start({ agent_id: 's1', agent_type: 'statusline-setup' })), 'lite', 'not the pack; the model is unknown, so the conservative level');
  assert.equal(injectEvents().at(-1).model, null);
  pending('hunter-finder', { subagentType: 'hunter-finder', model: 'claude-opus-5-5', modelSource: 'parent-unverified' });
  assert.equal(sourceOf(start({ agent_id: 'h1', agent_type: 'hunter-finder' })), 'pack', 'the type route still works');
  record('s2', 'claude-mythos-5-2', { name: null, subagentType: 'statusline-setup' });
  assert.equal(sourceOf(start({ agent_id: 's2', agent_type: 'statusline-setup' })), 'pack', 'the resolved model of the own record counts');
});

test('F8: skip-repeat names textSha256, chars and source of what went out; compaction-seen carries them as null', () => {
  const file = write(path.join(base, 'v.txt'), 'variant text');
  start({ agent_id: 'tm1' }, { inject: { textFile: file } });
  now += 1000;
  start({ agent_id: 'tm1' }, { inject: { textFile: file } });
  h.runHook('compact', hookInput({ cwd: base, agent_id: 'tm1', hook_event_name: 'PreCompact', trigger: 'auto' }), ctxWith());
  const [, skip, seen] = injectEvents();
  assert.deepEqual([skip.action, skip.textSha256, skip.chars, skip.source], ['skip-repeat', sha('variant text'), 12, 'textFile']);
  assert.deepEqual([seen.action, seen.textSha256, seen.chars, seen.source], ['compaction-seen', null, null, null]);
});

test('F9: only PreCompact records a compaction; a re-injection during the compaction is not repeated at the next wake', () => {
  assert.ok(start({ agent_id: 'tm1' }).hookSpecificOutput);
  now += 1000;
  const compact = (ev) => h.runHook('compact', hookInput({ cwd: base, agent_id: 'tm1', hook_event_name: ev, trigger: 'auto' }), ctxWith());
  compact('PreCompact');
  now += 1000;
  assert.ok(start({ agent_id: 'tm1' }).hookSpecificOutput, 'a SubagentStart during the compaction re-injects');
  now += 1000;
  compact('PostCompact');
  now += 1000;
  assert.deepEqual(start({ agent_id: 'tm1' }), {}, 'the next wake gets nothing: PostCompact recorded nothing');
  assert.deepEqual(injectEvents().map((e) => e.action), ['injected', 'compaction-seen', 'injected', 'skip-repeat']);
});

test('round X2 Y3/Y4: the inject-text-file error and the injected event carry the base name of the file, and the error text no directory', () => {
  packOn = true;
  const missing = path.join(base, 'deep', 'dir', 'missing-notes.txt');
  start({ agent_id: 'a1' }, { inject: { textFile: missing } });
  const err = readEvents(data).filter((e) => e.component === 'error' && e.action === 'inject-text-file')[0];
  assert.equal(err.file, 'missing-notes.txt');
  assert.match(err.message, /ENOENT/);
  assert.equal(err.message.includes(base), false, err.message);
  assert.equal(err.message.includes('deep'), false, err.message);
  assert.match(err.message, /missing-notes\.txt/, 'the base name stays');
});

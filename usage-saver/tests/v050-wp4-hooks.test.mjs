// 0.5.0 WP4 (SPEC-0.5.0 R4.3, accept "a Mythos subagent with no pack gets no hunter text"; plan T15-T19): through the real hook
// handlers on a temp data folder. With the pack OFF (the default) a Mythos agent gets the same class text as a Fable agent,
// the Bash view keeps SAFETY-STOP lines only, only `src` is never trimmed, and the spawn guard is off; with the pack ON
// every one of those behaves as in 0.4.6. FF = fails first on the tree as WP3 left it.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as core from '../lib/core.mjs';
import * as h from '../lib/handlers.mjs';
import { ROOT, HUNTER_ON, tmpDir, rm, write, readEvents, hookInput, bigMarkdown } from './helpers.mjs';

let base;
let data;
let ws;
let cfgDir;
beforeEach(() => {
  base = tmpDir();
  data = path.join(base, 'data');
  ws = path.join(base, 'ws');
  cfgDir = path.join(base, 'cfg');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(path.join(cfgDir, 'agents'), { recursive: true });
});
afterEach(() => rm(base));

const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
const ctxWith = (env = {}) => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...env }, cfgDir, home: base });
const setPack = (on) => write(path.join(data, 'config.json'), JSON.stringify(on ? HUNTER_ON : { version: 2 }));
const start = (fields, env) => h.runHook('subagent-start', hookInput({ hook_event_name: 'SubagentStart', cwd: ws, ...fields }), ctxWith(env));
const own = (agentId, model, extra = {}) => write(core.agentRecordPath(data, 'sess-1', agentId), JSON.stringify(core.agentRecord({ sessionId: 'sess-1', agentId, subagentType: 'general-purpose', model, ...extra })));
const textOf = (out) => out.hookSpecificOutput.additionalContext;
const lastInject = () => readEvents(data).filter((e) => e.component === 'rules' && e.action === 'injected').at(-1);
const V2 = path.join(ROOT, 'tests', 'fixtures', 'hunter-v2', 'v2.txt');

test('FF T15 SubagentStart for hunter-finder: no config gives the lite text; with the pack on, the hunter-v2 text of the fixture, by type', () => {
  const off = start({ agent_id: 'f1', agent_type: 'hunter-finder' });
  assert.match(textOf(off), /^Notes from the usage-saver plugin\./);
  assert.deepEqual([lastInject().source, lastInject().pack], ['builtin-lite', 'none']);
  setPack(true);
  const on = start({ agent_id: 'f2', agent_type: 'hunter-finder' });
  assert.equal(textOf(on), fs.readFileSync(V2, 'utf8'));
  assert.deepEqual([lastInject().source, lastInject().by], ['builtin-v2', 'type']);
});

test('FF T16 a Mythos 5.2 general-purpose subagent: pack off gets the same text and the same event as a Fable 5.2 one (no hunter text); pack on gets builtin-v2, by model', () => {
  own('mm', 'claude-mythos-5-2');
  own('ff', 'claude-fable-5-2');
  const m = start({ agent_id: 'mm', agent_type: 'general-purpose' });
  const evM = lastInject();
  const f = start({ agent_id: 'ff', agent_type: 'general-purpose' });
  const evF = lastInject();
  assert.equal(textOf(m), textOf(f), 'the same text for Mythos and Fable');
  assert.equal(sha(textOf(m)), sha(textOf(f)));
  assert.deepEqual([evM.source, evM.pack, evM.by], [evF.source, evF.pack, evF.by]);
  assert.equal(evM.pack, 'none');
  assert.notEqual(evM.source, 'builtin-v2');
  assert.doesNotMatch(textOf(m), /Working notes from the usage-saver plugin for this agent\./);
  setPack(true);
  own('m2', 'claude-mythos-5-2');
  const on = start({ agent_id: 'm2', agent_type: 'general-purpose' });
  assert.deepEqual([lastInject().source, lastInject().by], ['builtin-v2', 'model']);
  assert.equal(textOf(on), fs.readFileSync(V2, 'utf8'));
  // a Fable agent is not a Mythos one: it stays generic with the pack on
  own('f3', 'claude-fable-5-2');
  start({ agent_id: 'f3', agent_type: 'general-purpose' });
  assert.equal(lastInject().pack, 'none');
});

const bashOutput = () => {
  const L = [];
  for (let i = 1; i <= 400; i++) {
    if (i === 150) L.push('POC: payload reached the sink at step 77');
    else if (i === 250) L.push('SAFETY-STOP: scope limit reached, stopping');
    else L.push(`step ${i}: compiling unit ${i} ${'.'.repeat(60)}`);
  }
  return L.join('\n') + '\n';
};
const postBash = (env, id = 'toolu_x1') => h.runHook('post-bash', hookInput({ hook_event_name: 'PostToolUse', cwd: ws, agent_id: 'a1', tool_name: 'Bash', tool_use_id: id, tool_input: { command: 'make all' }, tool_response: { stdout: bashOutput(), stderr: '', interrupted: false, isImage: false } }), ctxWith(env));
const viewOf = (out) => out.hookSpecificOutput && out.hookSpecificOutput.updatedToolOutput && out.hookSpecificOutput.updatedToolOutput.stdout;

test('FF T17 a 20k-char Bash output with a POC: and a SAFETY-STOP: line in the middle: pack off keeps the SAFETY-STOP line and loses the POC line from the view; pack on keeps both (0.4.6)', () => {
  const off = viewOf(postBash());
  assert.ok(off && off.startsWith('[usage-saver]'), 'the output was spilled');
  assert.ok(off.includes('SAFETY-STOP: scope limit reached'), 'SAFETY-STOP is generic');
  assert.equal(off.includes('POC: payload reached the sink'), false, 'POC: is a hunter marker');
  setPack(true);
  const on = viewOf(postBash(undefined, 'toolu_x2'));
  assert.ok(on.includes('SAFETY-STOP: scope limit reached'));
  assert.ok(on.includes('POC: payload reached the sink at step 77'));
});

test('FF T18 a Read of src-latest/notes.md (600 lines): pack off outlines it; pack on reads it whole; src/notes.md is whole in both', () => {
  const doc = bigMarkdown(12, 50);
  write(path.join(ws, 'src-latest', 'notes.md'), doc);
  write(path.join(ws, 'src', 'notes.md'), doc);
  const read = (rel, env) => h.runHook('pre-read', hookInput({ hook_event_name: 'PreToolUse', cwd: ws, tool_name: 'Read', tool_input: { file_path: path.join(ws, rel) } }), ctxWith(env));
  const cfg = (on) => JSON.stringify({ version: 2, shape: { read: { refusalFallback: true } }, ...(on ? HUNTER_ON : {}) , ...(on ? { shape: { read: { refusalFallback: true } } } : {}) });
  const env = (on) => ({ USAGE_SAVER_CONFIG: cfg(on) });
  assert.equal(read('src-latest/notes.md', env(false)).hookSpecificOutput.permissionDecision, 'deny', 'off: outlined');
  assert.deepEqual(read('src-latest/notes.md', env(true)), {}, 'on: whole');
  assert.deepEqual(read('src/notes.md', env(false)), {}, 'src is never trimmed, off');
  assert.deepEqual(read('src/notes.md', env(true)), {}, 'src is never trimmed, on');
});

test('FF T19 PreToolUse Agent: a generic spawn that says "You are hunter-verifier." with the definition present passes with the pack off and is denied with the pack on', () => {
  write(path.join(cfgDir, 'agents', 'hunter-verifier.md'), '---\nname: hunter-verifier\n---\n');
  const call = () => h.runHook('pre-agent', hookInput({ hook_event_name: 'PreToolUse', cwd: ws, tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'You are hunter-verifier. Verify U1.' } }), ctxWith());
  assert.deepEqual(call(), {});
  assert.equal(readEvents(data).some((e) => e.component === 'guard'), false, 'no guard event');
  setPack(true);
  const on = call();
  assert.equal(on.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(readEvents(data).filter((e) => e.component === 'guard' && e.action === 'deny').length, 1);
});

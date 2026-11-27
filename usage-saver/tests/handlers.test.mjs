import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as h from '../lib/handlers.mjs';
import * as io from '../lib/node-io.mjs';
import { tmpDir, rm, write, readEvents, bigMarkdown, bigJson, bigOutput, hookInput, spillFileOf, saltOf, HUNTER_ON, withHunter } from './helpers.mjs';
import * as tel from '../lib/telemetry.mjs';

let base;
let ctx;
let ws;
let cfgDir;
// 0.5.0 WP4: the pack is off unless a case calls pack() (the cases of the hunter text, the guard and the src-latest folder).
let packOn = false;
const mkCtx = () => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: path.join(base, 'data'), ...(packOn ? { USAGE_SAVER_CONFIG: JSON.stringify(HUNTER_ON) } : {}) }, cfgDir, home: base });
const pack = () => {
  packOn = true;
  ctx = mkCtx();
};

beforeEach(() => {
  base = tmpDir();
  ws = path.join(base, 'ws');
  cfgDir = path.join(base, 'cfg');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(path.join(cfgDir, 'agents'), { recursive: true });
  packOn = false;
  ctx = mkCtx();
});
afterEach(() => rm(base));

const input = (fields) => hookInput({ cwd: ws, ...fields });
const fresh = (env = {}) => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: ctx.dataDir, ...env, ...(packOn ? { USAGE_SAVER_CONFIG: JSON.stringify(withHunter(env.USAGE_SAVER_CONFIG ? JSON.parse(env.USAGE_SAVER_CONFIG) : null)) } : {}) }, cfgDir, home: base });

test('session-start writes plugin-root.json, logs the profile and prunes old spill/state folders', () => {
  const old = path.join(ctx.dataDir, 'spill', 'old-session');
  fs.mkdirSync(old, { recursive: true });
  const t = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  fs.utimesSync(old, t, t);
  // B2: the main session (no agent_id) gets its rules text at SessionStart.
  const out = h.runHook('session-start', input({ agent_id: undefined, agent_type: undefined, hook_event_name: 'SessionStart', source: 'startup' }), ctx);
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(out.hookSpecificOutput.additionalContext, /^Notes from the usage-saver plugin\./);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'plugin-root.json'), 'utf8')).root, io.PLUGIN_ROOT);
  assert.equal(fs.existsSync(old), false);
  const ev = readEvents(ctx.dataDir).find((e) => e.component === 'session');
  assert.equal(ev.profile, 'standard', 'config v2: the plugin profile');
  assert.equal(ev.effortProfile, undefined, 'the governor is gone: the event has no such field');
  assert.equal(ev.pruned, 1);
});

// B2: every agent gets a rules text; the hunter pack (the v0.2.1 block) goes to the agents it targets,
// the level text (lite by default) to the others; nothing while the plugin is disabled.
test('C1 subagent-start: the pack for targeted agents, the level text for the others, nothing when disabled', () => {
  pack();
  const out = h.runHook('subagent-start', input({ hook_event_name: 'SubagentStart' }), ctx);
  assert.equal(out.hookSpecificOutput.hookEventName, 'SubagentStart');
  assert.ok(out.hookSpecificOutput.additionalContext.startsWith("Working notes from the usage-saver plugin"));
  const gp = h.runHook('subagent-start', input({ agent_id: 'agent-2', agent_type: 'general-purpose' }), fresh());
  assert.match(gp.hookSpecificOutput.additionalContext, /^Notes from the usage-saver plugin\./);
  const untyped = h.runHook('subagent-start', input({ agent_id: 'agent-3', agent_type: undefined }), fresh());
  assert.match(untyped.hookSpecificOutput.additionalContext, /^Notes from the usage-saver plugin\./);
  assert.deepEqual(h.runHook('subagent-start', input({ agent_id: 'agent-4' }), fresh({ USAGE_SAVER_DISABLE: '1' })), {});
  const ev = readEvents(ctx.dataDir).filter((e) => e.component === 'rules' && e.action === 'injected');
  assert.deepEqual(ev.map((e) => `${e.agentType}:${e.source}`), ['hunter-finder:builtin-v2', 'general-purpose:builtin-lite', 'null:builtin-lite']);
});

// B3: Read shaping is the mod's (tool.call: head + outline in one round trip). The command hook's v0.2.1
// refusal is the hooks-only fallback: OFF by default (`shape.read.refusalFallback`), and while the mod of the
// process is alive it stands down. These C2 tests switch the fallback on.
const FALLBACK = { USAGE_SAVER_CONFIG: JSON.stringify({ version: 2, shape: { read: { refusalFallback: true } } }) };

test('C2 pre-read (fallback on): a large Markdown reference gets an outline, the second identical call passes', () => {
  const file = write(path.join(ws, 'prompts', 'brief.md'), bigMarkdown());
  const call = input({ tool_name: 'Read', tool_input: { file_path: file } });
  assert.deepEqual(h.runHook('pre-read', call, ctx), {}, 'B3: off by default, the Read runs (the mod answers it)');
  const first = h.runHook('pre-read', call, fresh(FALLBACK));
  assert.equal(first.hookSpecificOutput.permissionDecision, 'deny');
  assert.ok(first.hookSpecificOutput.permissionDecisionReason.includes('## Section 1'));
  assert.deepEqual(h.runHook('pre-read', call, fresh(FALLBACK)), {});
  assert.deepEqual(h.runHook('pre-read', call, fresh(FALLBACK)), {});
  const other = input({ agent_id: 'agent-2', tool_name: 'Read', tool_input: { file_path: file } });
  assert.equal(h.runHook('pre-read', other, fresh(FALLBACK)).hookSpecificOutput.permissionDecision, 'deny', 'another agent gets its own outline');
  const ev = readEvents(ctx.dataDir).filter((e) => e.component === 'outline').map((e) => e.action);
  assert.deepEqual(ev, ['outline', 'pass-repeat', 'pass-repeat', 'outline']);
});

test('C2 pre-read (fallback on): it stands down while the mod of this process is alive (its heartbeat)', () => {
  const file = write(path.join(ws, 'prompts', 'brief.md'), bigMarkdown());
  const call = input({ tool_name: 'Read', tool_input: { file_path: file } });
  write(path.join(ctx.dataDir, 'state', 'mod-pid-4242.json'), JSON.stringify({ heartbeat: 1, pid: '4242', session: 'sess-1', atMs: 1, outcome: 'applied', switches: {} }));
  assert.deepEqual(h.runHook('pre-read', call, fresh({ ...FALLBACK, CLAUDE_PID: '4242' })), {}, 'the mod answers this Read');
  assert.equal(h.runHook('pre-read', call, fresh({ ...FALLBACK, CLAUDE_PID: '5555' })).hookSpecificOutput.permissionDecision, 'deny', 'another process: no live mod, the fallback acts');
});

test('C2 pre-read (fallback on): JSON documents anywhere get a key outline (JSON opt-in in the include list, B3 review F10)', () => {
  const file = write(path.join(base, 'elsewhere', 'report-schema.json'), bigJson());
  const withJson = { USAGE_SAVER_CONFIG: JSON.stringify({ version: 2, shape: { read: { refusalFallback: true, include: ['**/*.md', '**/*.json'] } } }) };
  const out = h.runHook('pre-read', input({ tool_name: 'Read', tool_input: { file_path: file } }), fresh(withJson));
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /"properties": object\(80 keys\)/);
});

test('C2 pre-read (fallback on): passes ranged reads, allow_large, small files, source under audit, code, missing files; every kind is outlined', () => {
  pack();
  const big = bigMarkdown();
  const doc = write(path.join(ws, 'notes.md'), big);
  const src = write(path.join(ws, 'src', 'README.md'), big);
  // B3 review F12: re/ is no default never-trim folder any more; src-latest/ is.
  const re = write(path.join(ws, 'src-latest', 'fn.md'), big);
  const small = write(path.join(ws, 'small.md'), '# t\n'.repeat(50));
  const outside = write(path.join(base, 'outside', 'notes.md'), big);
  const code = write(path.join(ws, 'main.c'), 'int x;\n'.repeat(2000));
  const cases = [
    input({ tool_name: 'Read', tool_input: { file_path: doc, offset: 1, limit: 50 } }),
    input({ tool_name: 'Read', tool_input: { file_path: doc, allow_large: true } }),
    input({ tool_name: 'Read', tool_input: { file_path: small } }),
    input({ tool_name: 'Read', tool_input: { file_path: src } }),
    input({ tool_name: 'Read', tool_input: { file_path: re } }),
    input({ tool_name: 'Read', tool_input: { file_path: code } }),
    input({ tool_name: 'Read', tool_input: { file_path: path.join(ws, 'missing.md') } }),
    input({ tool_name: 'Grep', tool_input: { pattern: 'x' } }),
  ];
  for (const c of cases) assert.deepEqual(h.runHook('pre-read', c, fresh(FALLBACK)), {}, JSON.stringify(c.tool_input));
  assert.equal(readEvents(ctx.dataDir).length, 0);
  // B3: every kind and every Markdown document (0.2.x: the hunter pack's agents and listed folders only).
  assert.equal(h.runHook('pre-read', input({ agent_type: 'general-purpose', tool_name: 'Read', tool_input: { file_path: doc } }), fresh(FALLBACK)).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(h.runHook('pre-read', input({ agent_id: 'agent-3', tool_name: 'Read', tool_input: { file_path: outside } }), fresh(FALLBACK)).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(h.runHook('pre-read', input({ agent_id: undefined, agent_type: undefined, tool_name: 'Read', tool_input: { file_path: doc } }), fresh(FALLBACK)).hookSpecificOutput.permissionDecision, 'deny', 'the main session too');
});

test('C2 pre-read (fallback on): skill docs under the config dir are outlined', () => {
  const file = write(path.join(cfgDir, 'skills', 'hunter', 'HUNTING.md'), bigMarkdown());
  const out = h.runHook('pre-read', input({ tool_name: 'Read', tool_input: { file_path: file }, cwd: path.join(base, 'other') }), fresh(FALLBACK));
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('C2 pre-read (fallback on): a large Markdown file without headings passes and is logged', () => {
  const file = write(path.join(ws, 'flat.md'), 'plain text line\n'.repeat(900));
  assert.deepEqual(h.runHook('pre-read', input({ tool_name: 'Read', tool_input: { file_path: file } }), fresh(FALLBACK)), {});
  assert.equal(readEvents(ctx.dataDir)[0].action, 'skip-no-structure');
});

test('C5 pre-agent: generic type with a hunter definition is denied once, the repeat passes', () => {
  pack();
  write(path.join(cfgDir, 'agents', 'hunter-finder.md'), '---\nname: hunter-finder\n---\n');
  const call = input({ agent_id: undefined, agent_type: undefined, tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', description: 'hunt', prompt: 'Follow ~/.claude/agents/hunter-finder.md. Hunt U1.' } });
  const out = h.runHook('pre-agent', call, ctx);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /subagent_type "hunter-finder"/);
  assert.deepEqual(h.runHook('pre-agent', call, fresh()), {});
  const ok = input({ tool_name: 'Agent', tool_input: { subagent_type: 'hunter-finder', prompt: 'Follow ~/.claude/agents/hunter-finder.md.' } });
  assert.deepEqual(h.runHook('pre-agent', ok, fresh()), {});
  const missing = input({ tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'You are hunter-verifier.' } });
  assert.deepEqual(h.runHook('pre-agent', missing, fresh()), {});
  const project = write(path.join(ws, '.claude', 'agents', 'hunter-verifier.md'), 'x');
  assert.ok(fs.existsSync(project));
  assert.equal(h.runHook('pre-agent', input({ tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'You are hunter-verifier.' } }), fresh()).hookSpecificOutput.permissionDecision, 'deny');
  const acts = readEvents(ctx.dataDir).filter((e) => e.component === 'guard').map((e) => e.action);
  assert.deepEqual(acts, ['deny', 'pass-repeat', 'skip-definition-missing', 'deny']);
});

test('C3 post-bash: huge output is spilled losslessly, the summary keeps the evidence line', () => {
  const text = bigOutput(400);
  const resp = { stdout: text, stderr: '', interrupted: false, isImage: false, noOutputExpected: false };
  const out = h.runHook('post-bash', input({ tool_name: 'Bash', tool_use_id: 'toolu_X1', tool_input: { command: 'node gen.js' }, tool_response: resp }), ctx);
  const upd = out.hookSpecificOutput.updatedToolOutput;
  assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.equal(upd.interrupted, false);
  assert.equal(upd.noOutputExpected, false);
  assert.equal(upd.stderr, '');
  assert.ok(upd.stdout.includes('ERROR: AddressSanitizer: heap-buffer-overflow'));
  const ev = readEvents(ctx.dataDir).find((e) => e.component === 'spill');
  assert.equal(ev.where, 'data');
  // B5 review F5: the event keeps the salted hash of the file the view names, never the path.
  const file = spillFileOf(upd.stdout);
  assert.equal(ev.file, undefined);
  assert.equal(ev.pathHash, tel.pathHash(file, saltOf(ctx.dataDir)));
  assert.equal(fs.readFileSync(file, 'utf8'), text, 'spill file holds the full output');
  assert.ok(ev.savedChars > 10000);
  assert.equal(ev.evidenceKinds.sanitizer, 1);
});

test('C3 post-bash: stderr is kept in the spill file and its evidence in the summary', () => {
  const resp = { stdout: 'x\n'.repeat(7000), stderr: 'boom\nSUMMARY: AddressSanitizer: SEGV\n', interrupted: false, isImage: false };
  const out = h.runHook('post-bash', input({ tool_name: 'Bash', tool_use_id: 't2', tool_input: { command: 'run' }, tool_response: resp }), ctx);
  assert.ok(out.hookSpecificOutput.updatedToolOutput.stdout.includes('SUMMARY: AddressSanitizer: SEGV'));
  assert.ok(fs.readFileSync(spillFileOf(out.hookSpecificOutput.updatedToolOutput.stdout), 'utf8').endsWith('--- stderr ---\nboom\nSUMMARY: AddressSanitizer: SEGV\n'));
});

test('C3 post-bash: spills next to the agent scratch folder named in the command', () => {
  fs.mkdirSync(path.join(ws, 'agents', 'f1', 'scratch'), { recursive: true });
  const resp = { stdout: bigOutput(400), stderr: '', interrupted: false, isImage: false };
  const cmd = 'bash ~/.claude/skills/hunter/audit-sandbox.sh --work agents/f1/scratch --ro src:/src -- ./poc';
  const out = h.runHook('post-bash', input({ tool_name: 'Bash', tool_use_id: 't3', tool_input: { command: cmd }, tool_response: resp }), ctx);
  const ev = readEvents(ctx.dataDir).find((e) => e.component === 'spill');
  assert.equal(ev.where, 'scratch');
  assert.ok(path.resolve(spillFileOf(out.hookSpecificOutput.updatedToolOutput.stdout)).startsWith(path.resolve(ws, 'agents', 'f1', 'scratch', 'usage-saver-spill')));
});

test('C3 post-bash: passes small output, persisted output with no readable file, interrupted runs and non-Bash tools; B3: every agent kind and the main session spill', () => {
  const big = { stdout: bigOutput(400), stderr: '', interrupted: false, isImage: false };
  const cases = [
    input({ tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: 'a\n', stderr: '', interrupted: false, isImage: false } }),
    input({ tool_name: 'Bash', tool_input: { command: 'x' }, tool_response: { ...big, persistedOutputPath: '/p.txt' } }),
    input({ tool_name: 'Read', tool_input: { file_path: '/x' }, tool_response: big }),
    input({ tool_name: 'Bash', tool_input: { command: 'x' }, tool_response: 'not an object' }),
    input({ tool_name: 'Bash', tool_input: { command: 'x' }, tool_response: { ...big, interrupted: true } }),
    input({ tool_name: 'Bash', tool_input: { command: 'x' }, tool_response: { ...big, backgroundTaskId: 'b1' } }),
  ];
  for (const c of cases) assert.deepEqual(h.runHook('post-bash', c, fresh()), {});
  const acts = readEvents(ctx.dataDir).map((e) => `${e.component}:${e.action}`);
  assert.deepEqual(acts, ['spill:skip-already-persisted', 'spill:skip-interrupted']);
  // B3: a generic subagent, a teammate and the main session get the same spill (0.2.x: pack targets only).
  for (const [who, fields] of [['general-purpose', { agent_type: 'general-purpose', agent_id: 'g1' }], ['teammate', { agent_type: 'scout', agent_id: 't1' }], ['main', { agent_id: undefined, agent_type: undefined }]]) {
    const out = h.runHook('post-bash', input({ ...fields, tool_name: 'Bash', tool_use_id: `toolu_${who}`, tool_input: { command: 'node gen.js' }, tool_response: big }), fresh());
    assert.ok(out.hookSpecificOutput.updatedToolOutput.stdout.includes('The full text is saved in'), who);
  }
});

test('C3 post-bash: output Claude Code already saved gets evidence-first preview from its own file', () => {
  const full = bigOutput(560);
  const saved = write(path.join(base, 'tool-results', 'abc.txt'), full);
  const resp = { stdout: full.slice(0, 2000), stderr: '', interrupted: false, isImage: false, persistedOutputPath: saved, persistedOutputSize: full.length };
  const out = h.runHook('post-bash', input({ tool_name: 'Bash', tool_use_id: 't6', tool_input: { command: 'node gen40.js' }, tool_response: resp }), ctx);
  const upd = out.hookSpecificOutput.updatedToolOutput;
  assert.equal(upd.persistedOutputPath, saved, 'other fields kept');
  assert.ok(upd.stdout.includes('saved in full in the file named above'), 'Claude Code shows the path above the preview');
  const evAt = upd.stdout.indexOf('AddressSanitizer');
  const headAt = upd.stdout.indexOf('--- lines 1-');
  assert.ok(evAt > 0 && evAt < headAt, 'evidence comes before the head');
  assert.ok(upd.stdout.length <= 2048, `fits the 2 KB preview Claude Code keeps (${upd.stdout.length})`);
  assert.ok(upd.stdout.includes('progress 560:'), 'the tail survives');
  assert.equal(fs.readFileSync(saved, 'utf8'), full, 'the saved file is untouched');
  const ev = readEvents(ctx.dataDir).find((e) => e.component === 'spill');
  assert.equal(ev.action, 'enrich-persisted');
  assert.equal(ev.previewChars, 2000);
  const off = fresh({ USAGE_SAVER_CONFIG: JSON.stringify({ spill: { persisted: { enabled: false } } }) });
  assert.deepEqual(h.runHook('post-bash', input({ tool_name: 'Bash', tool_use_id: 't7', tool_input: { command: 'x' }, tool_response: resp }), off), {});
});

test('fail open: an unwritable configured spill folder falls back to the data folder', () => {
  const blocker = write(path.join(base, 'blocker'), 'a file, not a folder');
  const c2 = fresh({ USAGE_SAVER_CONFIG: JSON.stringify({ spill: { dir: path.join(blocker, 'sub') } }) });
  const resp = { stdout: bigOutput(400), stderr: '', interrupted: false, isImage: false };
  const out = h.runHook('post-bash', input({ tool_name: 'Bash', tool_use_id: 't4', tool_input: { command: 'x' }, tool_response: resp }), c2);
  assert.ok(out.hookSpecificOutput.updatedToolOutput);
  assert.equal(readEvents(ctx.dataDir).find((e) => e.component === 'spill').where, 'data');
});

test('fail open: when no spill copy can be written the original output passes and an error is logged', () => {
  write(path.join(ctx.dataDir, 'spill'), 'a file where the spill folder should be');
  const resp = { stdout: bigOutput(400), stderr: '', interrupted: false, isImage: false };
  const out = h.runHook('post-bash', input({ tool_name: 'Bash', tool_use_id: 't5', tool_input: { command: 'x' }, tool_response: resp }), ctx);
  assert.deepEqual(out, {});
  const err = readEvents(ctx.dataDir).find((e) => e.component === 'error');
  assert.equal(err.action, 'post-bash');
  assert.equal(readEvents(ctx.dataDir).filter((e) => e.component === 'spill').length, 0);
});

test('fail open: missing defaults, bad input and unknown handlers return {}', () => {
  const broken = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: ctx.dataDir }, root: path.join(base, 'no-plugin-here'), cfgDir, home: base });
  assert.deepEqual(h.runHook('subagent-start', input({}), broken), {});
  assert.equal(readEvents(ctx.dataDir).find((e) => e.component === 'error').action, 'subagent-start');
  assert.deepEqual(h.runHook('subagent-start', null, fresh()), {});
  assert.deepEqual(h.runHook('subagent-start', 'text', fresh()), {});
  assert.deepEqual(h.runHook('no-such-handler', input({}), fresh()), {});
});

test('fail open: an unwritable data folder never throws', () => {
  const blocker = write(path.join(base, 'datafile'), 'x');
  const c3 = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: blocker }, cfgDir, home: base });
  assert.ok(h.runHook('subagent-start', input({}), c3).hookSpecificOutput, 'injection still works without a log');
  // B8 (state suite): a data folder that cannot be made or written no longer costs the session start's text
  // (the plugin-root.json write and the folder made fail open): it is sent like the subagent's.
  assert.match(h.runHook('session-start', input({}), c3).hookSpecificOutput.additionalContext, /usage-saver plugin/);
});

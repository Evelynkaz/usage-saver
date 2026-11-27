// Final review round (0.2.1): one test per finding.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as c from '../lib/core.mjs';
import * as h from '../lib/handlers.mjs';
import * as mod from '../hooks/mod.mjs';
import { DEFAULTS, tmpDir, rm, write, readEvents, bigMarkdown, hookInput, HUNTER_DEFAULTS } from './helpers.mjs';

const ex = HUNTER_DEFAULTS.shape.neverTrim.dirs;
let base;
let data;
beforeEach(() => {
  base = tmpDir();
  data = path.join(base, 'data');
});
afterEach(() => rm(base));
const ctxAt = (now = Date.now(), env = {}) => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...env }, cfgDir: path.join(base, 'cfg'), home: base, now: () => now });

// ---------------------------------------------------------------- F1

const grepHits = () => Array.from({ length: 300 }, (_, i) => `./net/parse_${i % 17}.c:${100 + i}:    memcpy(dst, src + off, len); /* copy record body */`).join('\n');
const bash = (command, stdout) => hookInput({ cwd: base, tool_name: 'Bash', tool_use_id: 'toolu_f1', tool_input: { command }, tool_response: { stdout, stderr: '', interrupted: false, isImage: false } });

test('F1: searches over audited source are source views: cd into a source folder, no path, xargs, recursive', () => {
  for (const cmd of [
    'cd /work/target/src && grep -rn memcpy .',
    'rg -n "memcpy|strcpy"',
    'git grep -n memcpy',
    'grep -rn memcpy .',
    'find . -name "*.c" | xargs grep -n memcpy',
    'grep -rn --include=*.c memcpy',
    'cd src-latest; grep -n memcpy net.h.txt',
    'timeout 60 grep -Rn alloc vendor/',
    'sudo -n rg alloc',
    'ag --cc memcpy',
    'ack memcpy lib',
    'find . -type f | xargs cat',
  ]) assert.equal(c.isSourceViewCommand(cmd, ex, 'posix'), true, cmd);
  for (const cmd of [
    'grep -n ERROR build.log',
    'cat build.log | grep ERROR',
    'grep -rn AddressSanitizer /d/spill/s1/bash-20261120-051753-call.txt',
    'rg -n heap agents/f1/scratch/usage-saver-spill/bash-20261120-051753-x.txt',
    'grep -rn SEGV /hm/u/.claude/projects/p/s/tool-results/b1.txt',
    'cd notes && cat plan.md',
    'bash ~/.claude/skills/hunter/audit-sandbox.sh --work agents/f1/scratch -- ./poc.sh',
    'make test',
  ]) assert.equal(c.isSourceViewCommand(cmd, ex, 'posix'), false, cmd);
});

test('F1: the 22.9k `cd .../src && grep -rn` output passes untouched; a sandbox run of the same size still spills', () => {
  const out = grepHits();
  assert.ok(out.length > DEFAULTS.shape.bash.minChars);
  assert.deepEqual(h.runHook('post-bash', bash('cd /work/target/src && grep -rn memcpy .', out), ctxAt()), {});
  const run = out.replace(/memcpy/g, 'step').split('\n').map((l, i) => (i === 150 ? '==1==ERROR: AddressSanitizer: heap-buffer-overflow' : l)).join('\n');
  const r = h.runHook('post-bash', bash('bash ~/.claude/skills/hunter/audit-sandbox.sh --work agents/f1/scratch -- ./poc.sh', run), ctxAt());
  assert.match(r.hookSpecificOutput.updatedToolOutput.stdout, /^\[usage-saver\] This output had/);
  assert.deepEqual(readEvents(data).filter((e) => e.component === 'spill').map((e) => e.action), ['skip-source-view', 'spill']);
});

// ---------------------------------------------------------------- F2

test('F2: a main session started with --agent hunter-finder (agent_type, no agent_id) gets no SubagentStart rules (B3: its long outputs and Reads are shaped like any main session)', () => {
  const doc = write(path.join(base, 'ws', 'brief.md'), bigMarkdown());
  const main = { session_id: 's1', agent_type: 'hunter-finder', cwd: path.join(base, 'ws') };
  const FALLBACK = { USAGE_SAVER_CONFIG: JSON.stringify({ version: 2, shape: { read: { refusalFallback: true } } }) };
  assert.deepEqual(h.runHook('subagent-start', { ...main, hook_event_name: 'SubagentStart' }, ctxAt()), {});
  // B3: Bash and Read shaping reach the main session (every kind); the pack does not.
  const out = h.runHook('post-bash', { ...main, tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: './run.sh' }, tool_response: { stdout: ('x'.repeat(100) + '\n').repeat(400), stderr: '' } }, ctxAt());
  // 400 identical lines: a noise fold (the original whole in the file named in the view).
  assert.match(out.hookSpecificOutput.updatedToolOutput.stdout, /^\[usage-saver\] Noise folded .* saved whole in \S+/);
  assert.equal(h.runHook('pre-read', { ...main, tool_name: 'Read', tool_input: { file_path: doc } }, ctxAt(Date.now(), FALLBACK)).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(h.runHook('pre-read', { ...main, agent_id: 'a1', tool_name: 'Read', tool_input: { file_path: doc } }, ctxAt(Date.now(), FALLBACK)).hookSpecificOutput.permissionDecision, 'deny');
});

// ---------------------------------------------------------------- F5, F6

test('F5: session start prunes rotated hook logs and mod logs older than spill.retentionDays, never events.jsonl', () => {
  const day = 24 * 3600 * 1000;
  const now = Date.now();
  const old = new Date(now - 20 * day);
  const files = ['events.jsonl', 'events-1700000000000.jsonl', 'events-mod-abc-0.jsonl', 'events-mod-new-1.jsonl', 'config.json', 'events-notes.txt'];
  for (const f of files) write(path.join(data, f), '{}\n');
  for (const f of ['events.jsonl', 'events-1700000000000.jsonl', 'events-mod-abc-0.jsonl', 'config.json', 'events-notes.txt']) fs.utimesSync(path.join(data, f), old, old);
  h.runHook('session-start', hookInput({ hook_event_name: 'SessionStart', source: 'startup', cwd: base }), ctxAt(now));
  const left = fs.readdirSync(data).sort();
  for (const f of ['events.jsonl', 'events-mod-new-1.jsonl', 'config.json', 'events-notes.txt']) assert.ok(left.includes(f), f);
  for (const f of ['events-1700000000000.jsonl', 'events-mod-abc-0.jsonl']) assert.ok(!left.includes(f), f);
  assert.equal(readEvents(data).find((e) => e.component === 'session').pruned, 2);
});

test('F6: every SubagentStart (start or wake) keeps the session state fresh, so the 3-day prune spares a running session', () => {
  const day = 24 * 3600 * 1000;
  const t0 = Date.now() - 5 * day;
  h.runHook('subagent-start', hookInput({ hook_event_name: 'SubagentStart', cwd: base, agent_id: 'tm1' }), ctxAt(t0));
  const dir = path.join(data, 'state', 'sess-1');
  fs.utimesSync(dir, new Date(t0), new Date(t0));
  // A wake 4 days later touches it.
  h.runHook('subagent-start', hookInput({ hook_event_name: 'SubagentStart', cwd: base, agent_id: 'tm1' }), ctxAt(Date.now()));
  h.runHook('session-start', hookInput({ session_id: 'sess-2', hook_event_name: 'SessionStart', source: 'startup', cwd: base }), ctxAt(Date.now()));
  assert.ok(fs.existsSync(path.join(dir, 'tm1', 'inject-once.json')), 'the running session keeps its once marker');
  // An untouched old session is still pruned.
  const stale = path.join(data, 'state', 'sess-old');
  fs.mkdirSync(stale, { recursive: true });
  fs.utimesSync(stale, new Date(t0), new Date(t0));
  h.runHook('session-start', hookInput({ session_id: 'sess-3', hook_event_name: 'SessionStart', source: 'startup', cwd: base }), ctxAt(Date.now()));
  assert.equal(fs.existsSync(stale), false);
});

// ---------------------------------------------------------------- mod: F4, F7, F10

const P = (p) => String(p).replace(/\\/g, '/');
function fake({ env = {}, files = {}, root, cwd } = {}) {
  const store = { [P('/plugin/config/defaults.json')]: JSON.stringify(DEFAULTS) };
  for (const [k, v] of Object.entries(files)) store[P(k)] = v;
  const written = {};
  const $ = {
    plugin: { name: 'usage-saver', root: '/plugin' },
    env: { get: async (n) => env[n] },
    fs: {
      read: async (p) => {
        const k = P(p);
        if (k in written) return written[k];
        if (k in store) return store[k];
        throw new Error('ENOENT ' + k);
      },
      write: async (p, t) => {
        written[P(p)] = t;
      },
      list: async () => {
        throw new Error('ENOENT');
      },
    },
    agent: { list: async () => [] },
    session: {
      id: async () => 'sess-1',
      messages: async () => [{ role: 'user', text: 'p', toolUses: [] }],
      ...(root ? { root: async () => root } : {}),
      ...(cwd ? { cwd: async () => cwd } : {}),
    },
  };
  return { $, written };
}
function hooksOf() {
  const hooks = {};
  mod.register((ev, fn) => (hooks[ev] = fn));
  return hooks;
}
async function step(hooks, $, e) {
  const sent = [];
  const next = async function* (x) {
    sent.push(x);
    return { turnId: x.turnId, index: x.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null };
  };
  const g = hooks['turn.step']($, Object.freeze(e), next);
  for (;;) if ((await g.next()).done) break;
  return sent[0];
}
const req = (o = {}) => ({ turnId: 't1', index: 0, model: 'claude-mythos-5-2', effort: 'xhigh', messageCount: 9, agentId: 'f1', ...o });
const spawnF = (hooks, $, extra = {}) => hooks['agent.spawn']($, { tool_use_id: 'toolu_1', subagentType: 'hunter-finder', prompt: 'p', description: 'd', ...extra }, async () => ({ model: 'claude-mythos-5-2', agentId: 'f1' }));

test('F10: the project agent file is read from the project folder (CLAUDE_PROJECT_DIR, else the session root)', async () => {
  const def = '---\nname: hunter-finder\nmodel: claude-mythos-5-2\n---\nbody';
  for (const [opts, label] of [[{ env: { USAGE_SAVER_DATA_DIR: '/data', CLAUDE_PROJECT_DIR: '/proj' } }, 'env'], [{ env: { USAGE_SAVER_DATA_DIR: '/data' }, root: '/proj' }, 'session root']]) {
    mod.resetForTest(() => 1_000_000);
    const hooks = hooksOf();
    const { $, written } = fake({ ...opts, files: { '/proj/.claude/agents/hunter-finder.md': def } });
    let pendingAtNext = null;
    await hooks['agent.spawn']($, { tool_use_id: 'toolu_9', subagentType: 'hunter-finder', prompt: 'p', description: 'd', parentModel: 'claude-opus-5-5' }, async () => {
      pendingAtNext = JSON.parse(written['/data/state/sess-1/pending/hunter-finder/toolu_9.json']);
      return { model: 'claude-mythos-5-2', agentId: 'f9' };
    });
    assert.deepEqual([pendingAtNext.model, pendingAtNext.modelSource], ['claude-mythos-5-2', 'definition'], label);
  }
  // A relative `.claude/agents/...` path is no longer read.
  mod.resetForTest(() => 1_000_000);
  const hooks = hooksOf();
  const { $, written } = fake({ env: { USAGE_SAVER_DATA_DIR: '/data' }, files: { '.claude/agents/hunter-finder.md': def } });
  await hooks['agent.spawn']($, { tool_use_id: 'toolu_8', subagentType: 'hunter-finder', prompt: 'p', description: 'd', parentModel: 'claude-opus-5-5' }, async () => ({ model: 'm', agentId: 'f8' }));
  const ev = written[Object.keys(written).find((k) => k.includes('events-mod-'))].split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((x) => x.action === 'pre-spawn');
  assert.equal(ev.modelSource, 'parent-unverified');
});

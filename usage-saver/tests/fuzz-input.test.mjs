// B8 fuzz-input (PLAN §9 R3): every command-hook handler and every mod hook on seeded random and malformed
// input (missing fields, wrong types, huge strings, binary, invalid UTF-8, prototype keys). Fail-open means:
// never a throw; a hook's output is valid JSON with only documented keys; an output that is not a
// pass-through is one of the documented answers (and a spill view names a file holding the whole output:
// nothing lost); a mod hook calls `next` exactly once with the identical event and returns its result by
// identity or one of the documented rewrites, never anything else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as h from '../lib/handlers.mjs';
import * as mod from '../hooks/mod.mjs';
import { ROOT, tmpDir, rm, isolatedEnv, timed, HUNTER_ON } from './helpers.mjs';
import { fake, capture, withOrigin } from './mod-fake.mjs';

const PER_HANDLER = 2000;
const PER_MOD_HOOK = 400;

// mulberry32: a small seeded PRNG (the same inputs on every run).
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (r, list) => list[Math.floor(r() * list.length)];
const WORDS = ['Bash', 'Read', 'Write', 'Edit', 'Agent', 'Task', 'hunter-finder', 'general-purpose', 'startup', 'resume', 'compact', 'clear', 'fork', 'usage-saver:profile', 'usage-saver:stats', 'usage-saver:doctor', 'skill_listing', '/w/GUIDE.md', '../../etc/passwd', '\u0000', '\ud800', '日本語', 'POC: x', '$(touch /tmp/pwn)', '`id`', '__proto__', 'constructor'];
function garbage(r, depth = 0) {
  const k = Math.floor(r() * 14);
  switch (k) {
    case 0: return undefined;
    case 1: return null;
    case 2: return r() < 0.5;
    case 3: return pick(r, [0, -0, 1, -1, NaN, Infinity, -Infinity, 1e308, 2 ** 53 + 1, 0.5]);
    case 4: return '';
    case 5: return pick(r, WORDS);
    case 6: return 'x'.repeat(Math.floor(r() * 70000));
    case 7: return String.fromCharCode(...Array.from({ length: 40 }, () => Math.floor(r() * 0xffff)));
    case 8: return Array.from({ length: Math.floor(r() * 400) }, (_, i) => (i % 7 === 0 ? 'error: line FAILED' : `line ${i} ${'.'.repeat(Math.floor(r() * 300))}`)).join(r() < 0.5 ? '\n' : '\r\n');
    case 9: return depth < 3 ? Array.from({ length: Math.floor(r() * 5) }, () => garbage(r, depth + 1)) : [];
    case 10: return depth < 3 ? Object.fromEntries(Array.from({ length: Math.floor(r() * 5) }, () => [pick(r, [...WORDS, 'stdout', 'file_path', 'command', 'agent_id']), garbage(r, depth + 1)])) : {};
    case 11: return JSON.parse('{"__proto__": {"polluted": true}, "constructor": {"prototype": {"x": 1}}}');
    case 12: return Symbol.for('x').toString();
    default: return { toString: 'not a function', valueOf: 1 };
  }
}

// A valid-looking input per handler, then mutated: fields deleted, replaced by garbage, or garbage added.
const TEMPLATES = {
  'session-start': () => ({ session_id: 'f-sess', transcript_path: '/nonexistent/t.jsonl', cwd: '/w', hook_event_name: 'SessionStart', source: 'startup', model: 'claude-haiku-5-5' }),
  'mod-check': () => ({ session_id: 'f-sess', cwd: '/w', hook_event_name: 'SessionStart', source: 'startup' }),
  'subagent-start': () => ({ session_id: 'f-sess', agent_id: 'a1', agent_type: 'hunter-finder', cwd: '/w', hook_event_name: 'SubagentStart' }),
  'subagent-stop': () => ({ session_id: 'f-sess', agent_id: 'a1', agent_type: '', cwd: '/w', hook_event_name: 'SubagentStop' }),
  compact: () => ({ session_id: 'f-sess', agent_id: 'a1', cwd: '/w', hook_event_name: 'PreCompact', trigger: 'auto' }),
  'pre-read': () => ({ session_id: 'f-sess', cwd: '/w', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/w/GUIDE.md' } }),
  'pre-agent': () => ({ session_id: 'f-sess', cwd: '/w', hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'You are hunter-verifier.' } }),
  'post-bash': () => ({ session_id: 'f-sess', cwd: '/w', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_f', tool_input: { command: 'make test' }, tool_response: { stdout: 'a\n'.repeat(9000), stderr: '', interrupted: false } }),
};
function mutate(r, obj) {
  if (r() < 0.05) return garbage(r);
  const o = obj;
  const keys = Object.keys(o);
  for (let n = 1 + Math.floor(r() * 4); n > 0; n--) {
    const what = r();
    const key = pick(r, keys.length ? keys : ['x']);
    if (what < 0.3) delete o[key];
    else if (what < 0.75) o[key] = garbage(r);
    else if (what < 0.9 && o.tool_input && typeof o.tool_input === 'object') o.tool_input[pick(r, ['command', 'file_path', 'offset', 'limit', 'prompt', 'subagent_type'])] = garbage(r);
    else if (o.tool_response && typeof o.tool_response === 'object') o.tool_response[pick(r, ['stdout', 'stderr', 'interrupted', 'isImage', 'persistedOutputPath', 'backgroundTaskId'])] = garbage(r);
    else o[pick(r, WORDS)] = garbage(r);
  }
  return o;
}

const EVENT_OF = { 'session-start': 'SessionStart', 'mod-check': 'SessionStart', 'subagent-start': 'SubagentStart', 'subagent-stop': 'SubagentStop', compact: 'PreCompact', 'pre-read': 'PreToolUse', 'pre-agent': 'PreToolUse', 'post-bash': 'PostToolUse' };

function checkHookOutput(name, input, out, label) {
  assert.ok(out && typeof out === 'object' && !Array.isArray(out), `${label}: an object`);
  const json = JSON.stringify(out);
  assert.equal(typeof json, 'string', `${label}: serialisable`);
  for (const k of Object.keys(out)) assert.ok(['hookSpecificOutput', 'systemMessage'].includes(k) || (name === 'compact' && k === 'compactInstructions'), `${label}: documented key only (${k})`);
  // B7: PreCompact answers with the summary instructions only (plain text, at most 10,000 chars).
  if (out.compactInstructions !== undefined) assert.ok(typeof out.compactInstructions === 'string' && out.compactInstructions.length <= 10000 && Object.keys(out).length === 1, `${label}: instructions text only`);
  if (!out.hookSpecificOutput) return;
  const o = out.hookSpecificOutput;
  assert.equal(o.hookEventName, EVENT_OF[name], `${label}: the hook's own event`);
  const allowed = { SessionStart: ['hookEventName', 'additionalContext'], SubagentStart: ['hookEventName', 'additionalContext'], PreToolUse: ['hookEventName', 'permissionDecision', 'permissionDecisionReason'], PostToolUse: ['hookEventName', 'updatedToolOutput'] }[o.hookEventName] || ['hookEventName'];
  for (const k of Object.keys(o)) assert.ok(allowed.includes(k), `${label}: ${k} is not an answer of ${o.hookEventName}`);
  if (o.permissionDecision !== undefined) assert.equal(o.permissionDecision, 'deny');
  if (o.updatedToolOutput) {
    // Never lose information: the view names a file that holds the whole output, byte for byte.
    const m = /saved (?:in|whole in) (\S+?)[;( ]/.exec(o.updatedToolOutput.stdout || '');
    const resp = input.tool_response;
    if (m) {
      // (core.combineOutput: stdout, a newline when it lacks one, the stderr marker line, stderr.)
      const out = typeof resp.stdout === 'string' ? resp.stdout : '';
      const err = typeof resp.stderr === 'string' ? resp.stderr : '';
      const want = err === '' ? out : out === '' ? err : out + (out.endsWith('\n') ? '' : '\n') + '--- stderr ---\n' + err;
      assert.equal(fs.readFileSync(m[1], 'utf8'), want, `${label}: the spill file holds the whole output`);
    } else assert.ok(resp && (resp.persistedOutputPath || resp.stdoutHoldsOutputEnd), `${label}: a rewritten output without a file of its own is the enrich preview of Claude Code's saved file`);
  }
}

for (const name of Object.keys(TEMPLATES)) {
  test(`fuzz-input ${name}: ${PER_HANDLER} seeded malformed inputs in-process: no throw, documented output only, nothing lost, each under 1 s`, () => {
    const base = tmpDir('ms-fuzz-');
    try {
      fs.mkdirSync(path.join(base, 'w'), { recursive: true });
      // The spawn guard acts only for a definition that exists (its acting path is fuzzed too).
      fs.mkdirSync(path.join(base, 'cfg', 'agents'), { recursive: true });
      fs.writeFileSync(path.join(base, 'cfg', 'agents', 'hunter-verifier.md'), '---\nname: hunter-verifier\n---\n');
      // 0.5.0 WP4: the hunter pack is off; only pre-agent needs it on (the spawn guard has no pattern without it).
      const packOn = name === 'pre-agent';
      const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: path.join(base, 'data'), ...(packOn ? { USAGE_SAVER_CONFIG: JSON.stringify(HUNTER_ON) } : {}), HOME: base }, cfgDir: path.join(base, 'cfg'), home: base, modCheck: { polls: 0, pollMs: 0 } });
      const r = rng(0x5eed + name.length * 7919);
      let acted = 0;
      for (let i = 0; i < PER_HANDLER; i++) {
        const input = mutate(r, TEMPLATES[name]());
        const label = `${name} #${i}`;
        let out;
        // 0.4.5 FS12 (fix round 2): 1 s idle; over it the loaded bound and one re-run (tests/helpers.mjs timed)
        assert.doesNotThrow(() => (out = timed(1000, label, () => h.runHook(name, input, ctx))), label);
        checkHookOutput(name, input, out, label);
        if (Object.keys(out).length) acted++;
      }
      // Some inputs still reach the acting path (the fuzz is not only rejected at the door).
      if (['session-start', 'subagent-start', 'post-bash', 'pre-agent'].includes(name)) assert.ok(acted > 0, `${name}: some inputs acted`);
    } finally {
      rm(base);
    }
  });
}

test('fuzz-input post-bash: pathological 200,000-char commands (one word, slashes, quotes, many words, a heredoc, nested shells, agents paths) each run in under 1 s', () => {
  const base = tmpDir('ms-fuzz-');
  try {
    const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: path.join(base, 'data'), HOME: base }, cfgDir: path.join(base, 'cfg'), home: base });
    const N = 200000;
    const commands = ['x'.repeat(N), '/'.repeat(N), '"'.repeat(N), "'".repeat(N), 'a b '.repeat(N / 4), `cat > f <<'EOF'\n${'line of text;|&\n'.repeat(N / 16)}EOF`, 'sh -c "'.repeat(N / 7), 'agents/'.repeat(N / 7), 'agents/a/scratch'.repeat(N / 16), ('cd src && ').repeat(N / 10), '--work '.repeat(N / 7), `grep -r ${'a*'.repeat(N / 2)}`, '\\'.repeat(N), '$('.repeat(N / 2), '{'.repeat(N), `find . -exec ${'cat '.repeat(N / 4)}`];
    for (const [i, command] of commands.entries()) {
      const input = { session_id: 'p-sess', cwd: base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: `toolu_p${i}`, tool_input: { command }, tool_response: { stdout: 'line\n'.repeat(4000), stderr: '', interrupted: false } };
      const out = timed(1000, `command #${i} (${command.slice(0, 20)}...)`, () => h.runHook('post-bash', input, ctx));
      checkHookOutput('post-bash', input, out, `pathological #${i}`);
    }
  } finally {
    rm(base);
  }
});

test('fuzz-input hook.mjs as a process: 20 MB of stdin, invalid UTF-8, binary, a JSON array, deep nesting: exit 0 and valid JSON ({} or nothing for PreCompact)', () => {
  const base = tmpDir('ms-fuzz-');
  try {
    const r = rng(42);
    const bins = [
      Buffer.from('{"session_id":"s","tool_name":"Bash","tool_response":{"stdout":"' + 'y'.repeat(20 * 1024 * 1024) + '"}}'),
      Buffer.from([0xc3, 0x28, 0xa0, 0xa1, 0xe2, 0x28, 0xa1, 0xf0, 0x28, 0x8c, 0xbc, 0x7b, 0x7d]),
      Buffer.from(Array.from({ length: 4096 }, () => Math.floor(r() * 256))),
      Buffer.from('[1,2,3]'),
      Buffer.from('['.repeat(50000) + ']'.repeat(50000)),
      Buffer.from('{"session_id":"s","hook_event_name":"SessionStart","source":"startup","model":"𐏿￾"}'),
    ];
    for (const name of ['session-start', 'post-bash', 'pre-read', 'pre-agent', 'compact', 'subagent-start']) {
      for (const [i, input] of bins.entries()) {
        const t0 = Date.now();
        const p = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hook.mjs'), name], { input, encoding: 'utf8', env: isolatedEnv(base, { USAGE_SAVER_DATA_DIR: path.join(base, 'data') }), timeout: 30000, maxBuffer: 64 * 1024 * 1024 });
        assert.equal(p.status, 0, `${name} #${i}: exit 0 (${p.stderr})`);
        if (name === 'compact') assert.equal(p.stdout, '', `${name} #${i}`);
        else assert.equal(typeof JSON.parse(p.stdout), 'object', `${name} #${i}: valid JSON`);
        assert.ok(Date.now() - t0 < 15000, `${name} #${i}: bounded`);
      }
    }
  } finally {
    rm(base);
  }
});

// The mod hooks: garbage events through the real handlers on a healthy fake engine.
const MOD_HOOKS = ['session.start', 'agent.spawn', 'turn.step', 'command.run', 'session.measure', 'session.end', 'tool.call', 'tool.describe', 'tool.offer', 'prompt.attachment', 'classic.SessionStart', 'classic.SubagentStart', 'classic.PostToolUse', 'session.compact', 'classic.PostCompact'];
const MOD_TEMPLATES = {
  'session.start': () => ({ cwd: '/w', surface: null, isInteractive: false }),
  'agent.spawn': () => ({ tool_use_id: 't1', subagentType: 'general-purpose', prompt: 'p', description: 'd', background: false, fork: false }),
  'turn.step': () => ({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3, agentId: 'a1' }),
  'command.run': () => ({ command: 'other:cmd', args: '' }),
  'session.measure': () => ({ changed: ['rate'], rate: [{ kind: 'five_hour', pct: 10 }] }),
  'session.end': () => ({ reason: 'other', sessionId: 'sess-1' }),
  'tool.call': () => ({ tool: 'Read', file_path: '/w/GUIDE.md' }),
  'tool.describe': () => ({ tool: 'Artifact', description: 'x'.repeat(500), provider: { plugin: 'engine', tier: 'core' } }),
  'tool.offer': () => ({ tool: 'Skill', provider: { plugin: 'engine', tier: 'core' }, agentId: 'a1', subagentType: 'general-purpose', for: 'list' }),
  'prompt.attachment': () => ({ type: 'skill_listing', text: '- a: ' + 'b'.repeat(300) + '\n- c: ' + 'd'.repeat(300), agentId: 'a1' }),
  'classic.SessionStart': () => ({ session_id: 'sess-1', hook_event_name: 'SessionStart', source: 'startup' }),
  'classic.SubagentStart': () => ({ session_id: 'sess-1', agent_id: 'a1', hook_event_name: 'SubagentStart' }),
  'classic.PostToolUse': () => ({ session_id: 'sess-1', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: { stdout: 'x' } }),
  // B7 (defaults: the native summary, so next with the identical event and the result by identity).
  'session.compact': () => ({ trigger: 'auto', messages: [{ role: 'user', text: 'task', toolUses: [], handle: 'h0' }, { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'toolu_1', tool: 'Bash', input: { command: 'make' } }], handle: 'h1' }, { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'toolu_1', isError: false, text: 'x'.repeat(5000) }], handle: 'h2' }, { role: 'assistant', text: 'ok', toolUses: [], handle: 'h3' }] }),
  'classic.PostCompact': () => ({ session_id: 'sess-1', hook_event_name: 'PostCompact', trigger: 'auto', compact_summary: '1. Scope: a\n2. Task table: b\n4. Read map: c\n6. Open items: d' }),
};
const OURS = new Set(['usage-saver:profile', 'usage-saver:stats', 'usage-saver:doctor']);

function checkModAnswer(ev, e, result, ret, sent, label) {
  if (ev === 'command.run' && e && OURS.has(e.command)) {
    assert.equal(sent.length, 0, `${label}: our command answers without next`);
    assert.equal(typeof ret.text, 'string');
    assert.equal(ret.isTextDisplayOnly, true);
    return;
  }
  assert.equal(sent.length, 1, `${label}: next exactly once`);
  if (ev === 'tool.call' && e && sent[0] !== e) {
    // The only rewrite of a call: a line limit on a whole-file Read.
    const { limit, ...rest } = sent[0];
    assert.deepEqual(rest, { ...e }, `${label}: only a limit added`);
    assert.equal(limit, 80);
  } else assert.equal(sent[0], e, `${label}: the identical event`);
  if (ret === result) return;
  if (ev === 'tool.describe') assert.deepEqual(ret, { ...result, isDeferred: true }, label);
  else if (ev === 'tool.offer') assert.deepEqual(ret, { ...result, isOffered: false }, label);
  else if (ev === 'prompt.attachment') assert.deepEqual(Object.keys(ret), Object.keys(result), label);
  else if (ev === 'tool.call') {
    const { context, ...rest } = ret;
    assert.deepEqual(rest, result, `${label}: only context added`);
    assert.ok(Array.isArray(context));
  } else assert.fail(`${label}: ${ev} must return next's result by identity`);
}

for (const ev of MOD_HOOKS) {
  test(`fuzz-input mod ${ev}: ${PER_MOD_HOOK} seeded malformed events: no throw, next once with the identical event, the result by identity or a documented rewrite`, async () => {
    const r = rng(0xf00d + ev.length * 104729);
    mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    const { $ } = fake({ env: { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data' }, files: { '/w/GUIDE.md': 'x\n'.repeat(1200) } });
    await hooks['session.start']($, Object.freeze({ cwd: '/w', surface: null, isInteractive: false }), async () => ({}));
    for (let i = 0; i < PER_MOD_HOOK; i++) {
      const e = mutate(r, MOD_TEMPLATES[ev]());
      const label = `${ev} #${i}`;
      const sent = [];
      const result = ev === 'tool.offer' ? { isOffered: true } : ev === 'tool.call' ? { ref: 1, result: { type: 'text', file: { numLines: 80, totalLines: 1200 } } } : { text: 'r', n: i };
      let ret;
      if (ev === 'turn.step') {
        const next = async function* (x) {
          sent.push(x);
          yield { kind: 'text', text: 'a' };
          return result;
        };
        const g = hooks[ev]($, e, next);
        let step;
        do step = await g.next();
        while (!step.done);
        ret = step.value;
        assert.equal(sent.length, 1, `${label}: next once`);
        assert.equal(sent[0], e, `${label}: identical request (governor off)`);
        assert.equal(ret, result, `${label}: result by identity`);
        continue;
      }
      const next = withOrigin(async (x) => (sent.push(x), result));
      await assert.doesNotReject(async () => (ret = await hooks[ev]($, e, next)), label);
      checkModAnswer(ev, e, result, ret, sent, label);
    }
  });
}

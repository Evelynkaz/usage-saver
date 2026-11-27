// telemetry-privacy: no record the plugin writes holds prompt or response text, tool arguments, file
// contents or environment values. Markers are planted in every one of those places; then every record file
// and event log is scanned (the spill files, which ARE the saved output, and the hooks' working state are
// not records), and so is everything stats prints, as text and as JSON.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as h from '../lib/handlers.mjs';
import * as stats from '../scripts/stats.mjs';
import { tmpDir, rm, write, hookInput } from './helpers.mjs';
import { fake, capture, runStep, runSpawn, runStart } from './mod-fake.mjs';

const M = {
  prompt: 'PRIVPROMPTx71',
  answer: 'PRIVANSWERx72',
  thinking: 'PRIVTHINKx73',
  arg: 'PRIVARGx74',
  command: 'PRIVCMDx75',
  content: 'PRIVFILEx76',
  env: 'PRIVENVx77',
  result: 'PRIVRESULTx78',
  email: 'priv.person.x79@example.invalid',
};
const ALL = Object.values(M);
const leaks = (text) => ALL.filter((m) => text.includes(m));

function filesUnder(dir) {
  const out = [];
  const walk = (d) => {
    for (const n of fs.readdirSync(d)) {
      const p = path.join(d, n);
      if (fs.statSync(p).isDirectory()) walk(p);
      else out.push(p);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

test('the mod: req, spawn, limits and end records and the mod log hold no prompt, answer, thinking, argument, file content or env value', async () => {
  mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const env = { HOME: '/hm/u', USAGE_SAVER_DATA_DIR: '/data', USERPROFILE: `/x/${M.env}`, SOME_TOKEN: M.env, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' };
  const files = { [`/work/.claude/agents/priv-agent.md`]: `---\nmodel: haiku\n---\n${M.content}\n`, '/work/notes.txt': M.content };
  const f = fake({ env, files, hookEnv: { CLAUDE_PID: '4242', CLAUDE_PLUGIN_DATA: '/data', SECRET: M.env } });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: null, isInteractive: true }));
  await runSpawn(hooks, f.$, Object.freeze({ tool_use_id: 'tu1', subagentType: 'priv-agent', prompt: `do it ${M.prompt}`, description: `desc ${M.prompt}`, parentModel: 'claude-opus-5-5' }), { agentId: 'a1', model: 'claude-haiku-5-5' });
  const e = Object.freeze({ turnId: 't', index: 0, model: 'claude-haiku-5-5', effort: 'high', messageCount: 4, agentId: 'a1' });
  const toolUses = [
    { name: 'Write', input: { file_path: '/work/out.md', content: `${M.content} ${M.arg}` } },
    { name: 'Bash', input: { command: `echo ${M.command} > /tmp/usage-saver-spill/x.txt && cat /tmp/usage-saver-spill/x.txt`, description: M.arg } },
    { name: 'Edit', input: { file_path: '/work/out.md', old_string: M.arg, new_string: M.content } },
    { name: 'Grep', input: { pattern: M.arg, path: '/work' } },
    { name: 'WebFetch', input: { url: `https://example.invalid/${M.arg}`, prompt: M.prompt } },
    { name: 'Agent', input: { prompt: M.prompt, subagent_type: 'general-purpose' } },
  ];
  const result = { turnId: 't', index: 0, answer: M.answer, toolUses, stopReason: 'tool_use', usage: { input_tokens: 3, output_tokens: 40, cache_read_input_tokens: 10, cache_creation_input_tokens: 100, ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 100, model: 'claude-haiku-5-5', output_tokens_details: { thinking_tokens: 12 } } };
  const sent = [];
  const next = async function* (x) {
    sent.push(x);
    yield { kind: 'thinking', index: 0, text: M.thinking };
    yield { kind: 'text', index: 1, text: M.answer };
    return result;
  };
  const g = hooks['turn.step'](f.$, e, next);
  let r;
  do r = await g.next();
  while (!r.done);
  assert.equal(sent[0], e);
  await hooks['session.measure'](f.$, { rateLimits: [{ kind: 'five_hour', percentUsed: 3 }], cost: { usd: 0.1 }, context: { percent: 1 }, changed: ['cost'] }, async (x) => x);
  await hooks['session.end'](f.$, { reason: 'other', sessionId: 'sess-1' }, async (x) => x);
  await mod.flushTelemetryForTest(f.$);
  const recordFiles = Object.keys(f.written).filter((k) => k.startsWith('/data/telemetry/') || k.includes('events-mod-'));
  assert.ok(recordFiles.some((k) => k.startsWith('/data/telemetry/')), 'records were written');
  for (const k of recordFiles) assert.deepEqual(leaks(f.written[k]), [], k);
  const req = recordFiles.filter((k) => k.startsWith('/data/telemetry/')).flatMap((k) => f.written[k].trim().split('\n')).map((l) => JSON.parse(l)).find((x) => x.t === 'req');
  assert.equal(req.think, 12, 'thinking is kept as a count only');
  assert.equal(req.uses.length, 6);
  assert.equal(req.uses[1].saved.mode, 'whole', 'the saved-output read (the cat after the echo) is classified without its command');
});

test('the hooks: rules, spill, outline, guard, compaction and hidden-fork events hold no command text, output, file content or env value', () => {
  const base = tmpDir('b5-priv-hooks');
  try {
    const data = path.join(base, 'data');
    const env = { HOME: path.join(base, 'home'), USAGE_SAVER_DATA_DIR: data, CLAUDE_CODE_ENTRYPOINT: 'cli', SOME_TOKEN: M.env, CLAUDE_PROJECT_DIR: path.join(base, 'proj') };
    const ctx = () => h.makeContext({ dataDir: data, env });
    const doc = path.join(base, 'proj', 'docs', 'BIG.md');
    write(doc, Array.from({ length: 600 }, (_, i) => (i % 40 === 0 ? `## Section ${i}` : `${M.content} line ${i} with some filler text to make it long enough for an outline`)).join('\n'));
    const output = Array.from({ length: 2000 }, (_, i) => `${M.result} out line ${i} ${'x'.repeat(40)}`).join('\n');
    const runs = [
      ['session-start', hookInput({ hook_event_name: 'SessionStart', source: 'startup', agent_id: undefined, agent_type: undefined, model: 'claude-fable-5-2' })],
      ['subagent-start', hookInput({ hook_event_name: 'SubagentStart', agent_id: 'f1', agent_type: 'general-purpose' })],
      ['post-bash', hookInput({ hook_event_name: 'PostToolUse', tool_name: 'Bash', agent_id: 'f1', agent_type: 'hunter-finder', tool_use_id: 'toolu_1', tool_input: { command: `run --token ${M.command} ${M.env}`, description: M.arg }, tool_response: { stdout: output, stderr: '', interrupted: false } })],
      ['pre-read', hookInput({ hook_event_name: 'PreToolUse', tool_name: 'Read', agent_id: 'f1', agent_type: 'hunter-finder', cwd: path.join(base, 'proj'), tool_input: { file_path: doc } })],
      ['pre-agent', hookInput({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: `Read agents/hunter-x.md and act as it. ${M.prompt}`, description: M.prompt } })],
      ['compact', hookInput({ hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: M.prompt })],
      ['compact', hookInput({ hook_event_name: 'PreCompact', trigger: 'manual', agent_id: 'f1', custom_instructions: M.prompt })],
      ['subagent-stop', hookInput({ hook_event_name: 'SubagentStop', agent_id: 'fork1', agent_type: '', last_assistant_message: M.answer })],
    ];
    for (const [name, input] of runs) h.runHook(name, input, ctx());
    const events = fs.readFileSync(path.join(data, 'events.jsonl'), 'utf8');
    const kinds = events.trim().split('\n').map((l) => JSON.parse(l)).map((x) => `${x.component}:${x.action}`);
    for (const k of ['rules:injected', 'spill:spill', 'telemetry:compact', 'telemetry:hidden-fork']) assert.ok(kinds.includes(k), `${k} logged (the paths are exercised): ${kinds.join(', ')}`);
    assert.deepEqual(leaks(events), [], 'events.jsonl');
    const spill = JSON.parse(events.trim().split('\n').find((l) => l.includes('"spill"')));
    assert.equal(spill.command, undefined, 'the command line is not kept');
    assert.equal(spill.commandClass, 'other');
    assert.match(spill.commandHash, /^[0-9a-f]{16}$/);
    // Everything else the hooks wrote that is a record (not the spill copy itself, not working state).
    for (const f of filesUnder(data).filter((p) => !p.includes(`${path.sep}spill${path.sep}`) && !p.includes(`${path.sep}state${path.sep}`))) assert.deepEqual(leaks(fs.readFileSync(f, 'utf8')), [], f);
  } finally {
    rm(base);
  }
});

test('stats prints counts and ids only: a transcript full of markers (prompt, answer, thinking, arguments, results, an email in an attachment) leaks none, as text or JSON', async () => {
  const base = tmpDir('b5-priv-stats');
  try {
    const cfg = path.join(base, 'cfg');
    const project = path.join(base, 'proj');
    const sid = '99999999-0000-4000-8000-000000000001';
    const pdir = path.join(cfg, 'projects', project.replace(/[^A-Za-z0-9]/g, '-'));
    const ts = (s) => new Date(Date.parse('2026-11-23T10:00:00Z') + s * 1000).toISOString();
    const usage = { input_tokens: 3, cache_creation_input_tokens: 500, cache_read_input_tokens: 100, output_tokens: 50, output_tokens_details: { thinking_tokens: 20 }, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 500 } };
    const rows = [
      { type: 'attachment', timestamp: ts(0), attachment: { type: 'session_context', context: { userEmail: `The user's email address is ${M.email}.` } } },
      { type: 'user', timestamp: ts(1), message: { role: 'user', content: `please ${M.prompt}` } },
      { type: 'assistant', timestamp: ts(2), message: { id: 'm1', model: 'claude-haiku-5-5', usage, stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: M.thinking }, { type: 'text', text: M.answer }, { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: `grep ${M.command} /h/.claude/projects/p/s/tool-results/b1.txt` } }, { type: 'tool_use', id: 'tu2', name: 'Write', input: { file_path: `/w/${M.arg}.md`, content: M.content } }, { type: 'tool_use', id: 'tu3', name: 'Agent', input: { prompt: M.prompt, subagent_type: 'general-purpose' } }] } },
      { type: 'user', timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: `${M.result}\nOutput too large. Full output saved to: /h/.claude/projects/p/s/tool-results/${M.result}.txt` }, { type: 'tool_result', tool_use_id: 'tu2', content: [{ type: 'text', text: M.result }] }] }, toolUseResult: { stdout: M.result } },
      { type: 'assistant', timestamp: ts(4), message: { id: 'm2', model: 'claude-haiku-5-5', usage, stop_reason: 'end_turn', content: [{ type: 'text', text: M.answer }] } },
    ];
    write(path.join(pdir, `${sid}.jsonl`), rows.map((r) => JSON.stringify({ sessionId: sid, ...r })).join('\n') + '\n');
    const data = path.join(base, 'data');
    write(path.join(data, 'events.jsonl'), JSON.stringify({ ts: ts(0), session: sid, agent: null, component: 'rules', action: 'injected', level: 'lite', chars: 567, tokensEst: 189, lines: { savedOutput: true } }) + '\n');
    const env = { CLAUDE_CONFIG_DIR: cfg, USAGE_SAVER_DATA_DIR: '', CLAUDE_PLUGIN_DATA: '', SOME_TOKEN: M.env };
    const rep = await stats.buildReport({ session: sid, project, data }, env);
    assert.equal(rep.error, undefined, rep.error);
    assert.equal(rep.totals.requests, 2);
    assert.equal(rep.g7.spill.byKind.persisted.saved, 1, 'the saved tool result was found (by its path, hashed)');
    const views = [{}, { byAgent: true }, { byCell: true }, { byModel: true }, { levers: true }];
    for (const v of views) assert.deepEqual(leaks(stats.formatReport(rep, v)), [], JSON.stringify(v));
    assert.deepEqual(leaks(JSON.stringify(rep)), [], 'JSON');
  } finally {
    rm(base);
  }
});

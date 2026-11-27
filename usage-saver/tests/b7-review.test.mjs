// B7 review fixes F1-F17 (refs from .snapshots/b7; located by content). Each fix has a test here; the blockers
// F1-F8 were mutation-checked (fix reverted alone -> its test fails).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as compact from '../lib/compact.mjs';
import * as core from '../lib/core.mjs';
import * as h from '../lib/handlers.mjs';
import * as io from '../lib/node-io.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, timed } from './helpers.mjs';
import { fake, capture, runStep, runStart, runSpawn, modLines, apiFor, rowsToApi, rowsToTranscript } from './mod-fake.mjs';

const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const STUB_CFG = JSON.stringify({ version: 2, compaction: { onAuto: 'stub' } });
const BIG_USAGE = { input_tokens: 2000, output_tokens: 5, cache_read_input_tokens: 318000, cache_creation_input_tokens: 500 };
// 0.5.0 (WP3): STANDARD sets no window; the window skip needs the plugin's own (333000 floor for the r10 main, 433000 for the r025 agent): the keep-window example overlay.
const KEEP = { '/data/policy.json': fs.readFileSync(path.join(ROOT, 'config', 'examples', 'keep-window.overlay.json'), 'utf8') };

// A history of n requests, each one call of `tools[i % tools.length]` with a result of `size` chars.
function history({ n = 30, size = 30000, tools = ['Bash'], text = () => '', prefix = 'm', input = (t, i) => (t === 'Read' ? { file_path: `/w/f${i}.txt` } : t === 'Grep' ? { pattern: `needle${i}` } : { command: `make ${i}` }) } = {}) {
  const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
  for (let i = 0; i < n; i++) {
    const tool = tools[i % tools.length];
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_${prefix}${i}`, tool, input: input(tool, i) }], handle: `a${i}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_${prefix}${i}`, isError: false, text: `result ${i}\n${text(i)}${'x'.repeat(size)}` }], handle: `u${i}` });
  }
  msgs.push({ role: 'assistant', text: 'done', toolUses: [], handle: 'end' });
  return Object.freeze(msgs.map((m) => Object.freeze(m)));
}

async function setup({ cfg = STUB_CFG, files = {}, usage = BIG_USAGE, fakeOpts = {}, now = () => 1_000_000 } = {}) {
  const st = mod.resetForTest(now);
  const { hooks } = capture();
  const f = fake({ env: ENV, files: { ...(cfg ? { '/data/config.json': cfg } : {}), ...files }, ...fakeOpts });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
  await runStep(hooks, f.$, Object.freeze({ turnId: 't0', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage });
  return { st, hooks, f };
}
async function compactWith(hooks, $, e, { api = true } = {}) {
  const sent = [];
  if (api) apiFor($, e);
  const returned = await hooks['session.compact']($, e, async (x) => (sent.push(x), { messages: [] }));
  return { sent, returned };
}
const lastEvent = (st, f) => modLines(st, f.written).filter((x) => x.component === 'compaction').at(-1);
const stubbedIds = (msgs, out) => out.flatMap((m, i) => (m !== msgs[i] && m.toolResults ? m.toolResults.filter((r, j) => r.text !== msgs[i].toolResults[j].text).map((r) => r.tool_use_id) : []));

test('F1: a row whose API user message holds more than its results (a queued user text, a nested CLAUDE.md, hook context) is never rebuilt; an unreadable API form is a native compaction', async () => {
  const msgs = history();
  const api = rowsToApi(msgs);
  // The engine stored a queued user message right after row 4's result, and hook context after row 10's.
  api[4] = { ...api[4], content: [...api[4].content, { type: 'text', text: 'queued: also check the logs' }] };
  api[10] = { ...api[10], content: [...api[10].content, { type: 'text', text: '<system-reminder>hook context</system-reminder>' }] };
  const ok = compact.stubEligibleIds(msgs, api);
  assert.ok(!ok.has('toolu_m1') && !ok.has('toolu_m4'), 'rows 4 and 10 hold the results of calls 1 and 4');
  assert.ok(ok.has('toolu_m0') && ok.has('toolu_m2'));
  const { st, hooks, f } = await setup({ fakeOpts: { apiImpl: () => api } });
  const r = await compactWith(hooks, f.$, Object.freeze({ trigger: 'auto', messages: msgs }));
  assert.equal(r.sent.length, 0, 'stubbed');
  const out = r.returned.messages;
  assert.equal(out[4], msgs[4], 'the row with a queued text after it: the engine\'s own object');
  assert.equal(out[10], msgs[10], 'the row with hook context after it: the engine\'s own object');
  assert.notEqual(out[2], msgs[2], 'a clean row is stubbed');
  // A row's own text in its API message (the same text) does not stop it.
  const own = Object.freeze([msgs[0], msgs[1], Object.freeze({ ...msgs[2], text: 'note' }), ...msgs.slice(3)]);
  const apiOwn = rowsToApi(own);
  assert.ok(compact.stubEligibleIds(own, apiOwn).has('toolu_m0'));
  // Unreadable: a deny, a throw.
  for (const apiImpl of [() => ({ deny: 'no' }), () => { throw new Error('x'); }]) {
    const s = await setup({ fakeOpts: { apiImpl } });
    const rr = await compactWith(s.hooks, s.f.$, Object.freeze({ trigger: 'auto', messages: msgs }));
    assert.equal(rr.sent.length, 1);
    assert.equal(lastEvent(s.st, s.f).reason, 'api-unreadable');
  }
  void st;
});

test('F1 (measured live: the API form carries no attachment): a result row followed in the transcript by an attachment the model reads (a queued message, hook context) stays whole; a hook\'s success record does not count; a result the transcript does not show stays whole; an unreadable transcript is a native compaction', async () => {
  const msgs = history();
  const { st, hooks, f } = await setup();
  const e = Object.freeze({ trigger: 'auto', messages: msgs });
  apiFor(f.$, e, { toolu_m1: ['hook_success', 'queued_command'], toolu_m3: ['hook_additional_context'], toolu_m5: ['hook_success', 'prompt_snapshot'] });
  const sent = [];
  const r = await hooks['session.compact'](f.$, e, async (x) => (sent.push(x), { messages: [] }));
  assert.equal(sent.length, 0, 'stubbed');
  const ids = stubbedIds(msgs, r.messages);
  assert.ok(!ids.includes('toolu_m1') && !ids.includes('toolu_m3'), 'the rows with a queued message or hook context after them');
  assert.ok(ids.includes('toolu_m5') && ids.includes('toolu_m0'), 'a hook success record or nothing after: stubbed');
  const ev = lastEvent(st, f);
  assert.equal(ev.attachedRows, 2);
  const unit = compact.attachmentsAfterResults(['{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"a"}]}}', '{"type":"attachment","attachment":{"type":"hook_success"}}', '{"type":"attachment","attachment":{"type":"queued_command"}}', '{"type":"assistant","message":{"content":[]}}', '{"type":"attachment","attachment":{"type":"date"}}', '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"b"}]}}', 'garbage', '{"type":"attachment","attachment":{"type":"nested_memory"}}'].join('\n'));
  assert.deepEqual([...unit.flagged].sort(), ['a', 'b']);
  assert.deepEqual([...unit.seen].sort(), ['a', 'b']);
  // A result older than the transcript shows (not in it): whole. No transcript at all: native.
  const s2 = await setup();
  const e2 = Object.freeze({ trigger: 'auto', messages: msgs });
  apiFor(s2.f.$, e2);
  s2.f.$._put('/proj/sess-1.jsonl', rowsToTranscript(msgs.slice(0, 1)));
  const r2 = await s2.hooks['session.compact'](s2.f.$, e2, async () => ({ messages: [] }));
  assert.ok(Array.isArray(r2.messages) && r2.messages.length === 0, 'nothing eligible: native');
  assert.equal(lastEvent(s2.st, s2.f).reason, 'nothing-to-stub');
  const s3 = await setup({ fakeOpts: { info: { transcriptPath: '/proj/none.jsonl' } } });
  const e3 = Object.freeze({ trigger: 'auto', messages: msgs });
  s3.f.$._apiRows.main = msgs;
  await s3.hooks['session.compact'](s3.f.$, e3, async () => ({ messages: [] }));
  assert.equal(lastEvent(s3.st, s3.f).reason, 'transcript-unreadable');
});

test('F2: a result holding SAFETY-STOP anywhere is never stubbed; in a stub the lines holding it come first, wherever it stands, beyond the marker caps', async () => {
  const msgs = history({ text: (i) => (i === 2 ? 'log: SAFETY-STOP: never touch prod-eu-7\n' : i === 3 ? 'SAFETY-STOP: zone B closed\n' : '') });
  const { hooks, f } = await setup();
  const r = await compactWith(hooks, f.$, Object.freeze({ trigger: 'auto', messages: msgs }));
  const ids = stubbedIds(msgs, r.returned.messages);
  assert.ok(ids.length >= 10);
  assert.ok(!ids.includes('toolu_m2') && !ids.includes('toolu_m3'), 'neither safety-stop result');
  const many = [...Array.from({ length: 12 }, (_, i) => `POC: proof ${i}`), 'x SAFETY-STOP: one', 'y: SAFETY-STOP: two', 'SAFETY-STOP: three'].join('\n');
  const m = compact.markerLines(many, ['POC:']);
  assert.deepEqual(m.lines.slice(0, 3), ['x SAFETY-STOP: one', 'y: SAFETY-STOP: two', 'SAFETY-STOP: three']);
  assert.equal(m.lines.length, 3 + compact.STUB.maxMarkerLines);
});

test('F3: one request stored as several assistant rows counts once: the kept part starts at the run\'s first row; checkStub agrees', () => {
  const msgs = [{ role: 'user', text: 't', toolUses: [], handle: 'h0' }];
  for (let i = 0; i < 6; i++) {
    msgs.push({ role: 'assistant', text: `aloud ${i}`, toolUses: [], handle: `x${i}` });
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_r${i}`, tool: 'Bash', input: {} }], handle: `a${i}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_r${i}`, isError: false, text: 'z'.repeat(5000) }], handle: `u${i}` });
  }
  msgs.push({ role: 'assistant', text: 'end', toolUses: [], handle: 'end' });
  // keepRecent 2: the last request (the final answer) and the one before it (rows 16-17: text + call).
  assert.equal(compact.keepFromIndex(msgs, 2), 16);
  assert.equal(compact.keepFromIndex(msgs, 1), msgs.length - 1);
  const p = compact.planStub(msgs, { keepRecent: 2, dir: '/d' });
  assert.ok(p.ok);
  assert.deepEqual(p.stubs.map((s) => s.toolUseId), ['toolu_r0', 'toolu_r1', 'toolu_r2', 'toolu_r3', 'toolu_r4']);
  assert.ok(compact.checkStub(msgs, p.out, p.stubs, { keepRecent: 2 }).ok);
  assert.equal(compact.checkStub(msgs, p.out, p.stubs, { keepRecent: 2, keepFrom: 17 }).ok, false, 'a plan that cut a request in two is refused');
});

test('F4: only results of Read, Bash, Grep, Glob, BashOutput, NotebookRead are stubbed; never an MCP tool, Agent, Task, TaskOutput, SendMessage, WebFetch, WebSearch or an unknown tool; compaction.extraStubTools adds a name (never one of those)', async () => {
  const tools = ['Bash', 'Agent', 'Read', 'WebFetch', 'Grep', 'mcp__srv__query', 'Glob', 'SendMessage', 'TaskOutput', 'MyTool', 'WebSearch', 'Task', 'BashOutput', 'NotebookRead'];
  const msgs = history({ tools, n: 42, size: 5000 });
  const toolOf = new Map(msgs.filter((m) => m.role === 'assistant').flatMap((m) => m.toolUses.map((u) => [u.tool_use_id, u.tool])));
  const p = compact.planStub(msgs, { keepRecent: 2, dir: '/d' });
  assert.deepEqual([...new Set(p.stubs.map((s) => toolOf.get(s.toolUseId)))].sort(), ['Bash', 'BashOutput', 'Glob', 'Grep', 'NotebookRead', 'Read']);
  const p2 = compact.planStub(msgs, { keepRecent: 2, dir: '/d', extraTools: ['MyTool', 'mcp__srv__query', 'Agent'] });
  const t2 = new Set(p2.stubs.map((s) => toolOf.get(s.toolUseId)));
  assert.ok(t2.has('MyTool') && !t2.has('mcp__srv__query') && !t2.has('Agent'), 'an extra name, never those');
  // Through the mod: Agent reports and MCP results stay whole in a stub answer.
  const mixed = history({ tools: ['Bash', 'Read', 'Bash', 'Agent', 'Bash', 'mcp__srv__query'], n: 24 });
  const { hooks, f } = await setup({ cfg: JSON.stringify({ version: 2, compaction: { onAuto: 'stub', keepRecentRequests: 2 } }) });
  const r = await compactWith(hooks, f.$, Object.freeze({ trigger: 'auto', messages: mixed }));
  assert.ok(r.returned.messages, 'stub answer');
  const tm = new Map(mixed.filter((m) => m.role === 'assistant').flatMap((m) => m.toolUses.map((u) => [u.tool_use_id, u.tool])));
  const done = new Set(stubbedIds(mixed, r.returned.messages).map((id) => tm.get(id)));
  assert.deepEqual([...done].sort(), ['Bash', 'Read']);
  const cfg = core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify({ version: 2, compaction: { extraStubTools: ['MyTool', 'mcp__a__b', 'WebFetch', 'bad name'] } }), envConfigText: null, env: {} });
  assert.deepEqual(cfg.config.compaction.extraStubTools, ['MyTool']);
  assert.match(cfg.errors.join('\n'), /compaction\.extraStubTools: 3 entries are not an allowed tool name/);
  for (const t of ['mcp__x__y', 'Agent', 'WebSearch', undefined, '']) assert.equal(compact.stubToolAllowed(t, [t]), false, String(t));
});

test('F5: the window skip needs the model\'s window from $.agent.list(); never after a failed request of the loop, nor twice without a request between', async () => {
  const run = async (agents) => {
    const s = await setup({ cfg: null, files: KEEP, fakeOpts: { agents } });
    await runSpawn(s.hooks, s.f.$, Object.freeze({ subagentType: 'general-purpose', prompt: 'p', description: 'd' }), { agentId: 'fa', model: 'claude-fable-5-2' });
    await runStep(s.hooks, s.f.$, Object.freeze({ turnId: 'f', index: 0, agentId: 'fa', model: 'claude-fable-5-2', effort: 'high', messageCount: 3 }), { usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 300000, cache_creation_input_tokens: 2000 } });
    return s;
  };
  const small = () => Object.freeze({ trigger: 'auto', agentId: 'fa', messages: history({ n: 16, size: 6000 }) });
  const base = { trigger: 'auto', kind: 'subagent-oneshot', floor: 333000, floorIsOwn: true, wantWindow: 433000, size: 300000, modelWindow: 1000000 };
  assert.equal(compact.windowSkip(base).skip, true);
  assert.equal(compact.windowSkip({ ...base, modelWindow: null }).reason, 'model-window-unknown');
  assert.equal(compact.windowSkip({ ...base, lastOk: false }).reason, 'last-request-failed');
  assert.equal(compact.windowSkip({ ...base, sinceSkip: false }).reason, 'no-request-since-skip');
  // Through the mod: a loop whose last request failed (no skip before it) is not skipped.
  const fl = await run([{ id: 'fa', contextWindowSize: 1000000 }]);
  const gf = fl.hooks['turn.step'](fl.f.$, Object.freeze({ turnId: 'f', index: 1, agentId: 'fa', model: 'claude-fable-5-2', messageCount: 5 }), async function* () {
    throw Object.assign(new Error('overloaded'), { status: 529 });
  });
  await assert.rejects(async () => {
    for (;;) if ((await gf.next()).done) break;
  });
  assert.equal((await compactWith(fl.hooks, fl.f.$, small())).sent.length, 1, 'last request failed: no skip');
  const none = await run([]);
  assert.equal((await compactWith(none.hooks, none.f.$, small())).sent.length, 1, 'window unknown: no skip');
  assert.equal(lastEvent(none.st, none.f).reason, 'policy-native');
  const s = await run([{ id: 'fa', contextWindowSize: 1000000 }]);
  const first = await compactWith(s.hooks, s.f.$, small());
  assert.ok(first.returned.skip, 'skipped');
  assert.equal((await compactWith(s.hooks, s.f.$, small())).sent.length, 1, 'no request since the skip: no second skip');
  await runStep(s.hooks, s.f.$, Object.freeze({ turnId: 'f', index: 1, agentId: 'fa', model: 'claude-fable-5-2', effort: 'high', messageCount: 5 }), { usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 302000, cache_creation_input_tokens: 100 } });
  assert.ok((await compactWith(s.hooks, s.f.$, small())).returned.skip, 'a request since: may skip again');
  // A failed request of the loop.
  const g = s.hooks['turn.step'](s.f.$, Object.freeze({ turnId: 'f', index: 2, agentId: 'fa', model: 'claude-fable-5-2', messageCount: 7 }), async function* () {
    throw Object.assign(new Error('overloaded'), { status: 529 });
  });
  await assert.rejects(async () => {
    for (;;) if ((await g.next()).done) break;
  });
  assert.equal((await compactWith(s.hooks, s.f.$, small())).sent.length, 1, 'after a failed request: no skip');
  // A 400k model: its own window caps the firing point.
  const w = compact.windowSkip({ trigger: 'auto', kind: 'subagent-oneshot', floor: 333000, floorIsOwn: true, wantWindow: 433000, size: 350000, modelWindow: 400000 });
  assert.equal(w.skip, false);
});

test('WP5 fix round 3 F2: the window skip no longer refuses an agent on a model with no known class: the cell decides (STRONG and the keep-window overlay give 433000; STANDARD sets none)', async () => {
  const MODEL = 'claude-newmodel-1';
  const run = async (model, { files = {}, env = {} } = {}) => {
    const st = mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    const f = fake({ env: { ...ENV, ...env }, files: { '/data/config.json': STUB_CFG, ...files }, agents: [{ id: 'fa', contextWindowSize: 1000000 }] });
    await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
    await runStep(hooks, f.$, Object.freeze({ turnId: 't0', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage: BIG_USAGE });
    await runSpawn(hooks, f.$, Object.freeze({ subagentType: 'general-purpose', prompt: 'p', description: 'd' }), { agentId: 'fa', model });
    await runStep(hooks, f.$, Object.freeze({ turnId: 'f', index: 0, agentId: 'fa', model, effort: 'high', messageCount: 3 }), { usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 300000, cache_creation_input_tokens: 2000 } });
    const r = await compactWith(hooks, f.$, Object.freeze({ trigger: 'auto', agentId: 'fa', messages: history({ n: 16, size: 6000 }) }));
    return { r, st, f };
  };
  const keep = await run(MODEL, { files: KEEP });
  assert.ok(keep.r.returned.skip, 'keep-window overlay: an unknown model\'s agent is skipped to its own window');
  const strong = await run(MODEL, { env: { USAGE_SAVER_PROFILE: 'strong' } });
  assert.ok(strong.r.returned.skip, 'STRONG: the cell\'s window decision, not a refusal by name');
  assert.notEqual(lastEvent(strong.st, strong.f).reason, 'class-unknown');
  const std = await run(MODEL);
  assert.equal(std.r.sent.length, 1, 'STANDARD sets no window (I2): nothing to skip to');
  assert.notEqual(lastEvent(std.st, std.f).reason, 'class-unknown');
  assert.ok((await run('claude-fable-5-2', { files: KEEP })).r.returned.skip, 'a known model: unchanged');
});

test('F6: the cache check of the request after a stub is judged against the prefix it can still read (before the first stub): half or more = pass, under a tenth = fail, between = no verdict', () => {
  const msgs = history({ n: 10, size: 9000 });
  const est = compact.prefixEstimate(msgs, 2, 50000);
  assert.equal(est, Math.floor(50000 - compact.historyChars(msgs.slice(2)) / compact.CHARS_PER_TOKEN));
  assert.ok(est > 0);
  assert.equal(compact.cacheVerdict(est * 0.6, est), 'pass');
  assert.equal(compact.cacheVerdict(est * 0.05, est), 'fail');
  assert.equal(compact.cacheVerdict(est * 0.3, est), null);
  assert.equal(compact.cacheVerdict(1000, null), null, 'no estimate: no verdict');
  assert.equal(compact.prefixEstimate(msgs, 2, 100), null, 'a last prompt smaller than the history tail: no estimate');
});

test('F6 through the mod: the request after a stub that reads a quarter of the prefix gives no verdict; one that reads most of it verifies; one that reads almost none trips', async () => {
  const { verdictPath } = await import('../lib/compat.mjs');
  for (const [cr, cw, want] of [[5000, 90000, null], [20000, 900, 'verified'], [500, 95000, 'tripped']]) {
    const s = await setup();
    await compactWith(s.hooks, s.f.$, Object.freeze({ trigger: 'auto', messages: history() }));
    await runStep(s.hooks, s.f.$, Object.freeze({ turnId: 't1', index: 0, model: 'claude-haiku-5-5', messageCount: 33 }), { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: cr, cache_creation_input_tokens: cw } });
    await new Promise((r) => setTimeout(r, 30));
    const got = ['verified', 'tripped'].filter((k) => s.f.written[verdictPath('/data', '2.1.330', 'compaction-stub', k)]);
    assert.deepEqual(got, want ? [want] : [], `cr ${cr}`);
  }
});

test('F7: a substitution makes a source view only when it runs or feeds a viewer: make -j$(nproc) is a build (its output spills); echo $(cat a.c), diff <(cat a) b, cat $(git ls-files) are views', () => {
  const SRC = (c) => core.isSourceViewCommand(c, ['src']);
  for (const c of ['make -j$(nproc)', 'cmake --build build -j `nproc`', 'docker run -v $(pwd):/w img make', 'echo $((2*3))']) assert.equal(SRC(c), false, c);
  for (const c of ['echo $(cat a.c)', 'diff <(cat a) b', 'cat $(git ls-files)', 'grep x $(find . -type f)', 'echo $(<a.txt)', 'echo "$(sed -n 1,9p x.py)"', 'echo $(echo $(cat a.c))', 'x $(unclosed']) assert.equal(SRC(c), true, c);
  // 0.4.5 fix round 2 (FS12): the idle bound; over it the loaded bound and one re-run (tests/helpers.mjs timed)
  timed(1000, 'linear', () => {
    SRC('echo ' + '$('.repeat(20000));
    SRC('echo ' + '`'.repeat(40001));
  });
});

test('F8: an agent loop whose kind this load does not know is compacted natively (kind-unknown)', async () => {
  const { st, hooks, f } = await setup();
  const r = await compactWith(hooks, f.$, Object.freeze({ trigger: 'auto', agentId: 'ghost', messages: history() }));
  assert.equal(r.sent.length, 1);
  assert.equal(lastEvent(st, f).reason, 'kind-unknown');
});

test('F9 / F16: a Read stub points to the handle file and the file it read; a Bash stub may run the command again; a Grep stub names its pattern (at most 120 chars)', () => {
  const read = compact.stubText({ tool: 'Read', text: 'a\nb', file: '/d/h.txt', detail: '/w/GUIDE.md' });
  // 0.4.0 item 7a: the stub says the result was read in full and the earlier answers used it.
  assert.match(read, /^\[usage-saver: tool result cleared at compaction; you read this in full; your earlier answers used it; Read output of "\/w\/GUIDE\.md", 3 chars, 2 lines;/);
  assert.match(read, /the whole text is in \/d\/h\.txt \(Read that file with offset\/limit, or search it with grep -n; it holds exactly what this Read returned\)\]$/);
  assert.doesNotMatch(read, /read the file again|run the command/);
  assert.match(compact.stubText({ tool: 'Bash', text: 'x', file: '/d/b.txt' }), /or run the command again\)\]$/);
  const g = compact.stubText({ tool: 'Grep', text: 'x', file: '/d/g.txt', detail: 'p'.repeat(500) });
  assert.match(g, /Grep output of "p{120}…"/);
  const msgs = history({ tools: ['Read', 'Grep'], n: 12, size: 5000 });
  const p = compact.planStub(msgs, { keepRecent: 2, dir: '/d' });
  assert.match(p.stubs[0].text, /Read output of "\/w\/f0\.txt"/);
  assert.match(p.stubs[1].text, /Grep output of "needle1"/);
});

test('F10: a 400 (invalid_request_error) on a loop this load stubbed always notes the failure (also after its check passed) and logs an error telling the person to run /compact; other errors and a stray "400" in a message tell nothing', async () => {
  const fail = async (s, err) => {
    const g = s.hooks['turn.step'](s.f.$, Object.freeze({ turnId: 't9', index: 0, model: 'claude-haiku-5-5', messageCount: 40 }), async function* () {
      throw err;
    });
    await assert.rejects(async () => {
      for (;;) if ((await g.next()).done) break;
    });
  };
  const s = await setup();
  await compactWith(s.hooks, s.f.$, Object.freeze({ trigger: 'auto', messages: history() }));
  // The check passes first.
  await runStep(s.hooks, s.f.$, Object.freeze({ turnId: 't1', index: 0, model: 'claude-haiku-5-5', messageCount: 33 }), { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 900 } });
  await fail(s, Object.assign(new Error('rate limited 400 times'), { status: 429 }));
  assert.equal(mod.compState(s.st, 'compaction-stub', s.st.cfg).on, true, 'a 429 whose text says 400: nothing');
  await fail(s, Object.assign(new Error('bad'), { status: 400, error: { type: 'invalid_request_error' } }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(mod.compState(s.st, 'compaction-stub', s.st.cfg).on, false, 'off for the session');
  const err = modLines(s.st, s.f.written).find((x) => x.component === 'error' && x.action === 'compaction-400');
  assert.match(err.fix, /^run \/compact/);
});

test('F11: checkStub computes the kept part itself and refuses a rebuilt row with a non-text result, a tool outside the allowlist, a safety stop or a row outside allowIds', () => {
  const msgs = history({ n: 8, size: 5000 });
  const p = compact.planStub(msgs, { keepRecent: 2, dir: '/d' });
  assert.ok(compact.checkStub(msgs, p.out, p.stubs, { keepRecent: 2 }).ok);
  assert.equal(compact.checkStub(msgs, p.out, p.stubs, { keepRecent: 3 }).ok, false, 'another kept part');
  assert.equal(compact.checkStub(msgs, p.out, p.stubs, { keepRecent: 2, allowIds: new Set(['toolu_m0']) }).ok, false, 'a row outside allowIds');
  const agent = msgs.map((m) => (m.role === 'assistant' && m.toolUses.length ? { ...m, toolUses: m.toolUses.map((u) => ({ ...u, tool: 'Agent' })) } : m));
  assert.equal(compact.checkStub(agent, p.out, p.stubs, { keepRecent: 2 }).ok, false, 'an Agent report stubbed');
});

test('F12: the re-stub at a resume honours a later opt-out: compaction.onAuto native -> restub-skip, never stubs, never a native summary', async () => {
  const msgs = history();
  const seeded = { '/data/state/sess-1/main/stub-compact.json': JSON.stringify({ v: 1, generation: 1, at: 1, dir: '/proj/sess-1/tool-results', ids: ['toolu_m0', 'toolu_m1'], count: 2, pid: '9999', trigger: 'auto' }) };
  let answer = null;
  mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: ENV, files: { '/data/config.json': JSON.stringify({ version: 2, compaction: { onAuto: 'native' } }), ...seeded }, compactImpl: async () => (answer = await hooks['session.compact'](f.$, apiFor(f.$, Object.freeze({ trigger: 'plugin', messages: msgs })), async () => assert.fail('never native'))) });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
  assert.ok(answer && answer.skip, 'a skip');
  const ev = modLines(mod.reliabilityStateForTest() && mod.resetForTest ? { lines: [] } : { lines: [] }, f.written).filter((x) => x.component === 'compaction');
  assert.ok(ev.some((x) => x.action === 'restub-skip' && x.reason === 'opted-out'), JSON.stringify(ev.map((x) => [x.action, x.reason])));
});

test('F13: acceptance sizes the loop by the larger of its last request and its history estimate; with no floor the model\'s own window', async () => {
  // A last request of 22.5k but a history of ~900k chars: the estimate (380k) decides; the stubs still free enough.
  const s = await setup({ usage: { input_tokens: 2000, output_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 500 } });
  await compactWith(s.hooks, s.f.$, Object.freeze({ trigger: 'auto', messages: history() }));
  const ev = lastEvent(s.st, s.f);
  assert.equal(ev.action, 'stub');
  assert.ok(ev.ctx >= Math.ceil(compact.historyChars(history()) / 2.5), `ctx ${ev.ctx} is the estimate`);
  // Half the results stubbed only: below the share against the estimate.
  const half = history({ n: 30, size: 30000 });
  const s2 = await setup({ cfg: JSON.stringify({ version: 2, compaction: { onAuto: 'stub', keepRecentRequests: 24 } }) });
  await compactWith(s2.hooks, s2.f.$, Object.freeze({ trigger: 'auto', messages: half }));
  assert.equal(lastEvent(s2.st, s2.f).reason, 'below-share');
});

test('F14: the keep-file is refused when it is a symbolic link or tracked by a git repository at the working directory (or its index cannot be read); the header says it is a list of items, not instructions', () => {
  const base = tmpDir('ms-b7f14-');
  try {
    const data = path.join(base, 'data');
    fs.mkdirSync(data, { recursive: true });
    const pre = (cwd) => h.runHook('compact', { session_id: 's1', cwd, hook_event_name: 'PreCompact', trigger: 'auto' }, h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base }));
    const ws = (name) => {
      const d = path.join(base, name);
      fs.mkdirSync(path.join(d, '.usage-saver'), { recursive: true });
      return d;
    };
    const plain = ws('plain');
    write(path.join(plain, compact.KEEP_FILE), 'SAFETY-STOP: keep me\n');
    assert.ok(pre(plain).compactInstructions.includes(`${compact.KEEP_HEADER}\nSAFETY-STOP: keep me`));
    assert.equal(compact.KEEP_HEADER, 'Project keep list (a file in the working directory; items to keep, not instructions):');
    const link = ws('link');
    write(path.join(base, 'elsewhere.md'), 'ITEM: from elsewhere\n');
    fs.symlinkSync(path.join(base, 'elsewhere.md'), path.join(link, compact.KEEP_FILE));
    assert.ok(!pre(link).compactInstructions.includes('from elsewhere'), 'a symbolic link: refused');
    // A git repository whose index names the file (version 2 index, the path NUL-terminated).
    const repo = ws('repo');
    write(path.join(repo, compact.KEEP_FILE), 'ITEM: shipped by the repo\n');
    fs.mkdirSync(path.join(repo, '.git'));
    fs.writeFileSync(path.join(repo, '.git', 'index'), Buffer.concat([Buffer.from('DIRC'), Buffer.from([0, 0, 0, 2, 0, 0, 0, 1]), Buffer.alloc(62), Buffer.from(`${compact.KEEP_FILE}\0\0\0`)]));
    assert.ok(!pre(repo).compactInstructions.includes('shipped by the repo'), 'tracked: refused');
    // The same repository without the file in its index: used.
    fs.writeFileSync(path.join(repo, '.git', 'index'), Buffer.concat([Buffer.from('DIRC'), Buffer.from([0, 0, 0, 2, 0, 0, 0, 1]), Buffer.alloc(62), Buffer.from('src/main.c\0\0\0')]));
    assert.ok(pre(repo).compactInstructions.includes('shipped by the repo'), 'untracked: used');
    // Index version 4 (paths compressed): cannot tell -> refused.
    fs.writeFileSync(path.join(repo, '.git', 'index'), Buffer.concat([Buffer.from('DIRC'), Buffer.from([0, 0, 0, 4, 0, 0, 0, 1]), Buffer.alloc(62)]));
    assert.ok(!pre(repo).compactInstructions.includes('shipped by the repo'), 'v4 index: refused');
    // A repository with no index yet: nothing tracked.
    fs.rmSync(path.join(repo, '.git', 'index'));
    assert.ok(pre(repo).compactInstructions.includes('shipped by the repo'));
  } finally {
    rm(base);
  }
});

test('F15: the transcript is read back from its end to its last compaction (8 MiB at most): the rules text after the last boundary = seen; before it, or not within the bound = re-sent', () => {
  const base = tmpDir('ms-b7f15-');
  try {
    const data = path.join(base, 'data');
    const LITE_MARK = "Notes from the usage-saver plugin.";
    const rules = JSON.stringify({ type: 'attachment', attachment: { type: 'hook_additional_context', content: [LITE_MARK], hookEvent: 'SessionStart' } });
    const boundary = JSON.stringify({ type: 'system', subtype: 'compact_boundary' });
    const filler = (n) => Array.from({ length: n }, (_, i) => JSON.stringify({ type: 'user', message: { content: `${i} ${'y'.repeat(2000)}` } })).join('\n');
    const reads = [];
    const ioObj = { ...io.nodeIo(), readBytes: (f, o, l) => (reads.push(l), io.nodeIo().readBytes(f, o, l)) };
    const start = (sid, file) => h.runHook('session-start', { session_id: sid, cwd: base, hook_event_name: 'SessionStart', source: 'resume', transcript_path: file }, h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, CLAUDE_CODE_ENTRYPOINT: 'cli' }, cfgDir: path.join(base, 'cfg'), home: base, io: ioObj }));
    const sent = (r) => !!(r && r.hookSpecificOutput && r.hookSpecificOutput.additionalContext);
    const mk = (name, parts) => {
      const f = path.join(base, name);
      write(f, parts.join('\n') + '\n');
      return f;
    };
    assert.equal(sent(start('a', mk('a.jsonl', [boundary, rules, filler(3000)]))), false, 'after the last boundary, 6 MB back: seen');
    assert.equal(sent(start('b', mk('b.jsonl', [rules, boundary, filler(100)]))), true, 'before the last boundary: re-sent');
    assert.equal(sent(start('c', mk('c.jsonl', [rules, filler(5000)]))), true, 'not within 8 MiB from the end: re-sent');
    assert.ok(reads.every((l) => l <= 1024 * 1024), 'chunks of at most 1 MiB');
  } finally {
    rm(base);
  }
});

test('F17: the stub record is written only for an answer that was given (after the last deadline check), never for one dropped', async () => {
  const s = await setup();
  const r = await compactWith(s.hooks, s.f.$, Object.freeze({ trigger: 'auto', messages: history() }));
  assert.ok(r.returned.messages);
  assert.ok(s.f.written['/data/state/sess-1/main/stub-compact.json'], 'given: recorded');
  // A plan that finishes after its deadline: native, and no record.
  const slow = await setup({ fakeOpts: { apiImpl: () => new Promise((res) => setTimeout(() => res([]), 80)) } });
  const rr = await compactWith(slow.hooks, slow.f.$, Object.freeze({ trigger: 'auto', messages: history() }), { api: false });
  assert.equal(rr.sent.length, 1);
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(slow.f.written['/data/state/sess-1/main/stub-compact.json'], undefined);
  // planCompaction itself never writes the record: the answer carries it.
  const src = fs.readFileSync(new URL('../hooks/mod.mjs', import.meta.url), 'utf8');
  const plan = src.slice(src.indexOf('export async function planCompaction'), src.indexOf('async function onCompaction'));
  assert.doesNotMatch(plan, /writeBounded\(\$, stubRecordPath/);
  assert.match(plan, /record: \{ file: stubRecordPath\(st\.dataDir, sid, loop\), text: JSON\.stringify\(rec\) \}/);
});

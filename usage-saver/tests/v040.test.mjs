// 0.4.0 items 7, 8 and 10 (SPEC-0.4.0): the stub's read note and the observed characters per token; the compaction
// moment (the stub cut after the model's reply; the opt-in one-round wait of the engine's summary); the warm advice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../hooks/mod.mjs';
import * as compact from '../lib/compact.mjs';
import * as L from '../lib/ledger.mjs';
import { fake, capture, runStep, runStart, modLines, apiFor } from './mod-fake.mjs';

const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
// 0.5.0 WP3 (setup moved): STANDARD sets no window, so the one-round wait and the cut after the reply (both bounded by the firing point in force) get the plugin's own from a config key.
const STUB_CFG = JSON.stringify({ version: 2, window: { tokens: 333000 }, compaction: { onAuto: 'stub' } });
const WIN_CFG = JSON.stringify({ version: 2, window: { tokens: 333000 } });

// ---------------------------------------------------------------- item 7

test('item 7a: every stub says the result was read in full and the earlier answers used it, right after the prefix', () => {
  assert.equal(compact.STUB_READ_NOTE, 'you read this in full; your earlier answers used it;');
  for (const tool of ['Read', 'Bash', 'Grep', 'Glob', 'BashOutput', 'NotebookRead']) {
    const t = compact.stubText({ tool, text: 'first\nsecond', file: '/d/h.txt', markers: [], detail: 'x' });
    assert.ok(t.startsWith(`${compact.STUB_PREFIX} ${compact.STUB_READ_NOTE} ${tool} output`), t);
  }
  // The note names no effort, thinking or model setting.
  assert.doesNotMatch(compact.STUB_READ_NOTE, /effort|thinking|model|reasoning/i);
});

test('item 7b: observedCharsPerToken: the loop\'s own rate within [1.2, 4.0], else the default 3 with the reason', () => {
  assert.deepEqual(compact.observedCharsPerToken({}), { cpt: 3, source: 'default' });
  assert.deepEqual(compact.observedCharsPerToken({ totalChars: 0, ctxTokens: 100000 }), { cpt: 3, source: 'default' });
  assert.deepEqual(compact.observedCharsPerToken({ totalChars: 30000, ctxTokens: 15000 }), { cpt: 3, source: 'too-small' });
  // Code-dense history: 165k characters over 100k tokens.
  assert.deepEqual(compact.observedCharsPerToken({ totalChars: 165000, ctxTokens: 100000 }), { cpt: 1.65, source: 'observed', raw: 1.65 });
  // The system prompt and tools as measured come off the tokens (when under half the context).
  assert.deepEqual(compact.observedCharsPerToken({ totalChars: 160000, ctxTokens: 100000, sysTools: 20000 }), { cpt: 2, source: 'observed', raw: 2 });
  assert.deepEqual(compact.observedCharsPerToken({ totalChars: 160000, ctxTokens: 100000, sysTools: 60000 }), { cpt: 1.6, source: 'observed', raw: 1.6 }, 'a sys figure over half the context is ignored');
  assert.equal(compact.observedCharsPerToken({ totalChars: 50000, ctxTokens: 100000 }).source, 'implausible');
  assert.equal(compact.observedCharsPerToken({ totalChars: 500000, ctxTokens: 100000 }).source, 'implausible');
  assert.equal(compact.observedCharsPerToken({ totalChars: 500000, ctxTokens: 100000 }).cpt, 3);
});

test('item 7b: acceptStub converts the freed characters at the observed rate (more tokens freed for code); an out-of-range rate is the default 3', () => {
  const args = { ctxTokens: 200000, totalChars: 330000, freedChars: 120000, window: 433000, minFreedShare: 0.35 };
  const at3 = compact.acceptStub(args);
  const at165 = compact.acceptStub({ ...args, charsPerToken: 1.65 });
  assert.equal(at3.freedTokens, 40000);
  assert.equal(at3.ok, false, 'at 3 chars per token the cut frees 20%: below the share');
  assert.equal(at165.freedTokens, Math.floor(120000 / 1.65));
  assert.equal(at165.ok, true, 'at the loop\'s own 1.65 it frees 36%');
  for (const bad of [0.5, 9, NaN, '2', null]) assert.equal(compact.acceptStub({ ...args, charsPerToken: bad }).freedTokens, 40000, String(bad));
  // The verdict's prefix estimate stays at 3 (its bounds were set for it).
  const msgs = [{ role: 'user', text: 'x'.repeat(3000) }, { role: 'user', text: 'y'.repeat(3000) }];
  assert.equal(compact.prefixEstimate(msgs, 1, 10000), 9000);
});

// ---------------------------------------------------------------- item 8

const roundEnd = (n = 30, size = 30000) => {
  const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
  for (let i = 0; i < n; i++) {
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_m${i}`, tool: 'Bash', input: { command: `make ${i}` } }], handle: `a${i}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_m${i}`, isError: false, text: `result ${i}\n${'x'.repeat(size)}` }], handle: `u${i}` });
  }
  return Object.freeze(msgs.map((m) => Object.freeze(m)));
};
const replyEnd = (n, size) => Object.freeze([...roundEnd(n, size), Object.freeze({ role: 'assistant', text: 'done', toolUses: [], handle: 'end' })]);

test('item 8 unit: endsInToolRound and afterRoundSkip say why at each step', () => {
  assert.equal(compact.endsInToolRound(roundEnd(2, 10)), true);
  assert.equal(compact.endsInToolRound(replyEnd(2, 10)), false);
  assert.equal(compact.endsInToolRound([]), false);
  assert.equal(compact.endsInToolRound(null), false);
  // 0.5.0 WP3 D3 (setup moved): the headroom is judged against the firing point in force; the plugin's window of 300k stands here (no firing: Claude Code's own point, 967k, so the wait is inert).
  const base = { trigger: 'auto', on: true, kind: 'main-interactive', messages: roundEnd(2, 10), size: 300000, lastCtx: 290000, modelWindow: 1000000, firing: 300000, skipped: false };
  assert.deepEqual(compact.afterRoundSkip(base), { skip: true, reason: 'after-tool-round' });
  const cases = [
    [{ trigger: 'manual' }, 'not-auto'],
    [{ trigger: 'precompute' }, 'not-auto'],
    [{ on: false }, 'knob-off'],
    [{ on: 'true' }, 'knob-off'],
    [{ kind: 'teammate' }, 'teammate'],
    [{ messages: replyEnd(2, 10) }, 'after-reply'],
    [{ skipped: true }, 'skipped-once'],
    [{ modelWindow: null }, 'window-unknown'],
    [{ size: NaN }, 'size-unknown'],
    [{ size: 950000 }, 'no-headroom'],
    // review O-F1: the last request's size unknown: never a skip
    [{ lastCtx: null }, 'last-size-unknown'],
    [{ lastCtx: 0 }, 'last-size-unknown'],
    [{ lastCtx: NaN }, 'last-size-unknown'],
    // 60k + 64k of headroom: 300k + 124k > 420k
    [{ modelWindow: 420000 }, 'no-headroom'],
  ];
  for (const [over, reason] of cases) assert.deepEqual(compact.afterRoundSkip({ ...base, ...over }), { skip: false, reason }, reason);
  assert.equal(compact.AFTER_ROUND_HEADROOM, 124000);
  assert.deepEqual(compact.afterRoundSkip({ ...base, modelWindow: 424001 }), { skip: true, reason: 'after-tool-round' });
});

test('review O-F1: a check that comes because the prompt is too long is never put off: the tool round after the last request counts at 1.2 chars per token', () => {
  // The last request was 600k; the batch it answered brought 600k chars of results (500k tokens at 1.2). The
  // history estimate (sizeNow at 2.5) alone would say 600k + headroom fits a 1M window; the round does not.
  const msgs = roundEnd(1, 600000);
  const size = compact.sizeNow(600000, compact.historyChars(msgs));
  assert.ok(size + compact.AFTER_ROUND_HEADROOM <= 1000000, 'the older estimate would have skipped');
  const d = compact.afterRoundSkip({ trigger: 'auto', on: true, kind: 'main-interactive', messages: msgs, size, lastCtx: 600000, modelWindow: 1000000, firing: 333000, skipped: false }); // 0.5.0 WP3: firing = the plugin window in force
  assert.deepEqual(d, { skip: false, reason: 'no-headroom' });
  // A small round after a large last request still fits: the skip stands.
  assert.equal(compact.afterRoundSkip({ trigger: 'auto', on: true, kind: 'main-interactive', messages: roundEnd(1, 1200), size: 600000, lastCtx: 600000, modelWindow: 1000000, firing: 333000, skipped: false }).skip, true);
});

async function setup({ cfg = STUB_CFG, files = {}, usage = { input_tokens: 2000, output_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 500 } } = {}) {
  const st = mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: ENV, files: { ...(cfg ? { '/data/config.json': cfg } : {}), ...files }, model: 'claude-haiku-5-5' });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
  await runStep(hooks, f.$, Object.freeze({ turnId: 't0', index: 0, model: 'claude-haiku-5-5', effort: 'medium', messageCount: 3 }), { usage });
  return { st, hooks, f };
}
async function compactWith(s, e) {
  const sent = [];
  apiFor(s.f.$, e);
  const result = Object.freeze({ messages: [], tokensBefore: 1, tokensAfter: 1 });
  const returned = await s.hooks['session.compact'](s.f.$, e, async (x) => (sent.push(x), result));
  return { sent, returned, result };
}
const cev = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'compaction');

test('item 8 (compaction.cutAfterReply, on in STANDARD): a stub cut whose auto check comes right after a tool round waits once ({ skip }); the next check cuts; a check after the reply cuts at once; a cut resets the wait', async () => {
  const s = await setup();
  const r1 = await compactWith(s, Object.freeze({ trigger: 'auto', messages: roundEnd() }));
  assert.equal(r1.sent.length, 0, 'no summary');
  assert.equal(typeof r1.returned.skip, 'string');
  assert.deepEqual(cev(s).map((x) => [x.action, x.reason]), [['cut-after-reply', 'after-tool-round']]);
  // The next check (still after a round: the model's reply was a new batch) cuts: one wait per loop.
  const r2 = await compactWith(s, Object.freeze({ trigger: 'auto', messages: roundEnd(32) }));
  assert.ok(Array.isArray(r2.returned.messages), 'stubbed');
  assert.equal(cev(s).at(-1).action, 'stub');
  // After that cut the loop may wait once again.
  const r3 = await compactWith(s, Object.freeze({ trigger: 'auto', messages: roundEnd(34) }));
  assert.equal(typeof r3.returned.skip, 'string');
  assert.equal(cev(s).at(-1).action, 'cut-after-reply');
  // A check after the reply: the cut at once.
  const t = await setup();
  const r4 = await compactWith(t, Object.freeze({ trigger: 'auto', messages: replyEnd(30, 30000) }));
  assert.ok(Array.isArray(r4.returned.messages));
  assert.equal(cev(t).filter((x) => x.action === 'cut-after-reply').length, 0);
  // /compact (manual) never waits.
  const u = await setup();
  const r5 = await compactWith(u, Object.freeze({ trigger: 'manual', messages: roundEnd() }));
  assert.ok(Array.isArray(r5.returned.messages));
});

test('item 8: with compaction.cutAfterReply off the cut comes at the check; the engine\'s summary waits one round after a tool round (compaction.skipAfterToolRound, on in STANDARD after probe i8), then goes; off: at once', async () => {
  const off = JSON.stringify({ version: 1, rules: [{ id: 'no-wait', when: {}, set: { 'compaction.cutAfterReply': false } }] });
  const s = await setup({ files: { '/data/policy.json': off } });
  const r = await compactWith(s, Object.freeze({ trigger: 'auto', messages: roundEnd() }));
  assert.ok(Array.isArray(r.returned.messages));
  // STANDARD native (no stub opt-in): one wait, then the summary with the identical event.
  const w = await setup({ cfg: WIN_CFG });
  const w1 = await compactWith(w, Object.freeze({ trigger: 'auto', messages: roundEnd() }));
  assert.equal(w1.sent.length, 0);
  assert.equal(typeof w1.returned.skip, 'string');
  assert.equal(cev(w).at(-1).action, 'skip-after-tool-round');
  const e2 = Object.freeze({ trigger: 'auto', messages: roundEnd(31) });
  const w2 = await compactWith(w, e2);
  assert.equal(w2.sent[0], e2, 'then the engine\'s summary with the identical event');
  assert.equal(w2.returned, w2.result);
  // After the reply: the summary at once.
  const ra = await setup({ cfg: WIN_CFG });
  const ea = Object.freeze({ trigger: 'auto', messages: replyEnd(30, 30000) });
  assert.equal((await compactWith(ra, ea)).sent[0], ea);
  // The knob off: at once.
  const knobOff = JSON.stringify({ version: 1, rules: [{ id: 'no-skip', when: {}, set: { 'compaction.skipAfterToolRound': false } }] });
  const n = await setup({ cfg: WIN_CFG, files: { '/data/policy.json': knobOff } });
  const e = Object.freeze({ trigger: 'auto', messages: roundEnd() });
  const rn = await compactWith(n, e);
  assert.equal(rn.sent.length, 1);
  assert.equal(rn.sent[0], e, 'the identical event');
  assert.equal(rn.returned, rn.result);
  // A loop near its own window never waits (no headroom): the summary at once.
  const big = await setup({ cfg: WIN_CFG, usage: { input_tokens: 2000, output_tokens: 5, cache_read_input_tokens: 950000, cache_creation_input_tokens: 500 } });
  const b1 = await compactWith(big, Object.freeze({ trigger: 'auto', messages: roundEnd() }));
  assert.equal(b1.sent.length, 1);
  // /compact never waits.
  const m = await setup({ cfg: WIN_CFG });
  const em = Object.freeze({ trigger: 'manual', messages: roundEnd() });
  assert.equal((await compactWith(m, em)).sent[0], em);
});

test('vp-b40 §1c (review O-F1): the measured overflow: a 105k-token batch after a 922k request at a 1M window is never put off', () => {
  // 10 results of ~20k chars (code at ~1.9 chars per token: ~105k tokens) after the request of 922,137.
  const msgs = Object.freeze([...roundEnd(5, 100), Object.freeze({ role: 'user', text: '', toolUses: [], toolResults: Array.from({ length: 10 }, (_, i) => ({ tool_use_id: `toolu_b${i}`, isError: false, text: 'x'.repeat(20000) })), handle: 'ub' })]);
  const d = compact.afterRoundSkip({ trigger: 'auto', on: true, kind: 'main-headless', messages: msgs, size: 922270, lastCtx: 922137, modelWindow: 1000000, skipped: false });
  assert.deepEqual(d, { skip: false, reason: 'no-headroom' });
});

test('vp-b40 §2: with onAuto stub, a stub the plugin does not make at a check right after a batch is the engine\'s summary, which waits one round too (skipAfterToolRound); then it goes', async () => {
  const s = await setup();
  // Results too small to stub: nothing-to-stub.
  const r1 = await compactWith(s, Object.freeze({ trigger: 'auto', messages: roundEnd(30, 100) }));
  assert.equal(r1.sent.length, 0, 'no summary in the batch');
  assert.equal(typeof r1.returned.skip, 'string');
  assert.deepEqual(cev(s).map((x) => [x.action, x.stubRefused]), [['skip-after-tool-round', 'nothing-to-stub']]);
  const e2 = Object.freeze({ trigger: 'auto', messages: roundEnd(31, 100) });
  const r2 = await compactWith(s, e2);
  assert.equal(r2.sent[0], e2, 'then the engine\'s summary with the identical event');
  // After the reply: the summary at once.
  const t = await setup();
  const e3 = Object.freeze({ trigger: 'auto', messages: replyEnd(30, 100) });
  assert.equal((await compactWith(t, e3)).sent[0], e3);
});

test('review O-F1 (mod): a loop whose last request size is unknown is never put off: the engine\'s summary at once', async () => {
  mod.resetForTest(() => 1_000_000);
  const { hooks } = capture();
  const f = fake({ env: ENV, files: {}, model: 'claude-haiku-5-5' });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
  const e = Object.freeze({ trigger: 'auto', messages: roundEnd() });
  apiFor(f.$, e);
  const sent = [];
  const result = Object.freeze({ messages: [], tokensBefore: 1, tokensAfter: 1 });
  const returned = await hooks['session.compact'](f.$, e, async (x) => (sent.push(x), result));
  assert.equal(sent.length, 1);
  assert.equal(sent[0], e, 'the identical event');
  assert.equal(returned, result);
});

test('0.4.0 shipped defaults: built-in constants off; STANDARD and STRONG turn the measured levers on for every cell (skipAfterToolRound on: its probe i8 passed; cache.midConvSystem stays keep: set from the mod it came too late, build probes i1 / i2h / i2h331)', async () => {
  const { DEFAULTS } = await import('./helpers.mjs');
  const { gridText } = await import('./policy-grid.mjs');
  assert.deepEqual([DEFAULTS.compaction.cutAfterReply, DEFAULTS.compaction.skipAfterToolRound, DEFAULTS.compaction.reattach], [false, false, false]);
  for (const profile of ['standard', 'strong']) {
    const baseCell = new Set(gridText(profile).split('\n')[0].split(' '));
    for (const kv of ['compaction.reattach=true', 'compaction.cutAfterReply=true', 'compaction.skipAfterToolRound=true', 'background.progressSummaries=off', 'cache.midConvSystem=keep', 'foreground.fanOut=true', 'foreground.agentBash=true']) assert.ok(baseCell.has(kv), `${profile}: ${kv}`);
    // 0.5.0 WP3 D4: the 400k warm-agent advice left both profiles with the window (it sat at its compaction point; was in this list).
    assert.ok(!baseCell.has('resume.warmAdviceMinContext=400000'), `${profile}: no warm advice at 400k`);
  }
});

// ---------------------------------------------------------------- item 10

const T0 = Date.parse('2026-11-25T10:00:00Z');
const M = 60000;

test('item 10a unit: warmAdviceDecision: an idle agent with a warm cache at or above the threshold, from the lead, plain text, once per idle period', () => {
  const rec = { ...L.emptyRecord('a1'), name: 'w1', model: 'claude-opus-5-5', ctx: 450000, ttl: '1h', lastAt: T0, status: 'idle' };
  const knobs = { warmAdviceMin: 400000 };
  const base = { rec, now: T0 + 10 * M, knobs, running: false, structured: false, sender: 'main' };
  const d = L.warmAdviceDecision(base);
  assert.equal(d.advise, true);
  assert.deepEqual([d.facts.ctx, d.facts.state, d.facts.ttl], [450000, 'warm', '1h']);
  const cases = [
    [{ rec: null }, 'no-target'],
    [{ rec: { ...rec, id: 'main' } }, 'no-target'],
    [{ sender: 'a2' }, 'not-lead'],
    [{ structured: true }, 'structured-message'],
    [{ running: true }, 'running'],
    [{ running: null }, 'running-unknown'],
    [{ now: T0 + 2 * 60 * M }, 'cache-lapsed'],
    [{ knobs: { warmAdviceMin: null } }, 'knob-off'],
    [{ knobs: null }, 'knob-off'],
    [{ rec: { ...rec, ctx: 399999 } }, 'below-threshold'],
    [{ rec: { ...rec, warmAdvisedFor: T0 } }, 'advised-this-idle-period'],
  ];
  for (const [over, why] of cases) {
    const r = L.warmAdviceDecision({ ...base, ...over });
    assert.equal(r.advise, false, why);
    assert.equal(r.why, why, why);
  }
  // A new idle period (a later request) may be advised again.
  assert.equal(L.warmAdviceDecision({ ...base, rec: { ...rec, warmAdvisedFor: T0 - 5 * M } }).advise, true);
  // Expiring (the last minutes of the TTL) still counts as warm here.
  assert.equal(L.warmAdviceDecision({ ...base, now: T0 + 55 * M }).advise, true);
});

test('item 10a/10b texts: the warm line names the context and a successor (with or without a handoff); the refusal without a handoff weighs the redo', () => {
  const rec = { ...L.emptyRecord('a1'), name: 'w1', model: 'claude-opus-5-5', ctx: 450000, ttl: '1h', lastAt: T0, status: 'idle' };
  const line = L.warmAdviceLine(rec, { ctx: 450000 });
  assert.match(line, /^usage-saver: w1 has about 450k tokens of context \(cache warm\): every request of this turn reads all of it again\./);
  assert.match(line, /w1 declared no handoff file; \/usage-saver:handoff w1 prints a prompt/);
  const withH = L.warmAdviceLine({ ...rec, handoff: { path: 'lanes/w1.md', note: null } }, { ctx: 450000 });
  assert.match(withH, /a successor started from its handoff \(Handoff file: lanes\/w1\.md; \/usage-saver:handoff w1 prints its prompt\) starts small\./);
  for (const t of [line, withH]) assert.doesNotMatch(t, /effort|thinking|reasoning|\bmodel\b/i);
  const stale = { ...rec, ttl: '1h', lastAt: T0 };
  const d = L.staleWakeDecision({ rec: stale, now: T0 + 2 * 60 * M, knobs: { adviceMin: 1, refuseOnce: true, refuseMin: 1 }, running: false, interactive: true, prices: {} });
  const refuse = L.refuseText(stale, d.facts);
  assert.match(refuse, /w1 declared no handoff file: a successor would redo whatever w1 found or built and did not save, which may cost more than this re-write\./);
  assert.doesNotMatch(refuse, /A successor can start from its handoff/);
});

// ---------------------------------------------------------------- item 1

test('item 1: STANDARD and STRONG set CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES=1 when unset (interactive and headless); a value of the user (any, the empty string too) or settings env stays; off / disabled / the knob keep set nothing', async () => {
  const NAME = 'CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES';
  const run = async (opts, interactive = true) => {
    mod.resetForTest(() => 1_000_000);
    const { hooks } = capture();
    const f = fake({ model: 'claude-opus-5-5', ...opts });
    await runStart(hooks, f.$, Object.freeze({ cwd: '/w', surface: interactive ? 'terminal' : null, isInteractive: interactive }));
    return f.sets.filter(([n]) => n === NAME);
  };
  for (const profile of ['standard', 'strong']) for (const i of [true, false]) assert.deepEqual(await run({ env: { ...ENV, USAGE_SAVER_PROFILE: profile } }, i), [[NAME, '1']], `${profile} ${i}`);
  for (const v of ['0', '', 'false', '1']) assert.deepEqual(await run({ env: { ...ENV, [NAME]: v } }), [], `env ${JSON.stringify(v)}`);
  assert.deepEqual(await run({ env: ENV, settings: { env: { [NAME]: '0' } } }), [], 'settings env');
  const keep = JSON.stringify({ version: 1, rules: [{ id: 'keep-ps', when: {}, set: { 'background.progressSummaries': 'keep' } }] });
  for (const [label, opts] of [['off', { env: { ...ENV, USAGE_SAVER_PROFILE: 'off' } }], ['disabled', { env: { ...ENV, USAGE_SAVER_DISABLE: '1' } }], ['keep', { env: ENV, files: { '/data/policy.json': keep } }]]) assert.deepEqual(await run(opts), [], label);
});

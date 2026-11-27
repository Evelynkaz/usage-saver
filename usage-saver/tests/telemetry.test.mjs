// telemetry: the pure record builders and classifiers (lib/telemetry.mjs) and the one price table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as t from '../lib/telemetry.mjs';
import * as policy from '../lib/policy.mjs';
import { DEFAULTS, timed } from './helpers.mjs';

const PRICES = DEFAULTS.stats.pricesPerMTok;

test('the one price table: pinned to the team table (the project notes, PLAN), writes 1.25x / 2x input, every model of the class table priced', () => {
  const pin = {
    'claude-fable-5-2': [8, 40, 0.2],
    'claude-mythos-5-2': [8, 40, 0.2],
    'claude-fable-5-1': [10, 50, 0.25],
    'claude-mythos-5-1': [10, 50, 0.25],
    'claude-fable-5': [10, 50, 1],
    'claude-mythos-5': [10, 50, 1],
    'claude-opus-5-5': [4, 20, 0.2],
    'claude-opus-4-8': [5, 25, 0.5],
    'claude-sonnet-5-5': [2, 10, 0.1],
    'claude-sonnet-5': [2, 10, 0.2],
    'claude-haiku-5-5': [0.1, 0.5, 0.01],
  };
  for (const [id, [i, o, r]] of Object.entries(pin)) {
    const p = t.priceFor(id, PRICES);
    assert.deepEqual([p.input, p.output, p.cacheRead], [i, o, r], id);
    assert.equal(p.cacheWrite5m, i * 1.25, `${id} 5m write`);
    assert.equal(p.cacheWrite1h, i * 2, `${id} 1h write`);
  }
  assert.deepEqual(t.priceTableProblems(PRICES), []);
  for (const id of Object.keys(DEFAULTS.models)) assert.ok(t.priceFor(id, PRICES), `${id} has a price`);
  // Spellings reach the plain id (the policy's normalisation), unknown models are unpriced.
  assert.equal(t.priceFor('claude-mythos-5-2[1m]', PRICES).output, 40);
  assert.equal(t.priceFor('claude-opus-5-5-20261101', PRICES).input, 4);
  assert.equal(t.priceFor('us.anthropic.claude-sonnet-5-5-v1:0', PRICES).input, 2);
  assert.equal(t.priceFor('claude-haiku-9-9', PRICES), null);
  assert.equal(t.priceFor(null, PRICES), null);
  // The table checker sees a wrong multiplier and an incomplete entry.
  assert.equal(t.priceTableProblems({ x: { input: 1, output: 5, cacheWrite5m: 2, cacheWrite1h: 2, cacheRead: 0.1 } }).length, 1);
  assert.equal(t.priceTableProblems({ x: { input: 1 } }).length, 1);
  // No other copy of the table: stats and accounting import priceFor from here; nothing else holds numbers.
});

test('usageOf: the API shape (transcripts) and the engine shape (turn.step), thinking only when reported; costOf prices each class', () => {
  const api = t.usageOf({ input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 50, output_tokens_details: { thinking_tokens: 30 }, cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 60 } });
  assert.deepEqual(api, { in: 2, cr: 1000, cw: 100, cw5: 40, cw1: 60, out: 50, think: 30 });
  const eng = t.usageOf({ input_tokens: 1, output_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 7, ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 7, model: 'm' });
  assert.deepEqual(eng, { in: 1, cr: 5, cw: 7, cw5: 0, cw1: 7, out: 3, think: null });
  assert.equal(t.usageOf(null), null);
  assert.deepEqual(t.usageOf({ input_tokens: NaN, output_tokens: -5, cache_read_input_tokens: 'x' }), { in: 0, cr: 0, cw: 0, cw5: 0, cw1: 0, out: 0, think: null });
  const p = t.priceFor('claude-fable-5-2', PRICES);
  assert.ok(Math.abs(t.costOf(api, p) - (2 * 8 + 50 * 40 + 40 * 10 + 60 * 16 + 1000 * 0.2) / 1e6) < 1e-12);
  // A write with no lifetime split is priced at 5 minutes (as /cost does).
  assert.ok(Math.abs(t.costOf({ in: 0, cr: 0, cw: 100, cw5: 0, cw1: 0, out: 0 }, p) - (100 * 10) / 1e6) < 1e-12);
  assert.equal(t.costOf(api, null), null);
});

test('fileKind / pathHash / bashClass / bashSavedRef: classes only, linear on long input', () => {
  assert.equal(t.fileKind('/tmp/s/usage-saver-spill/out-1.txt'), 'spill');
  assert.equal(t.fileKind('/h/.claude/plugins/data/usage-saver-inline/spill/s1/x.txt'), 'spill');
  assert.equal(t.fileKind('/d/spill/s1/x.txt', ['/d/spill']), 'spill');
  assert.equal(t.fileKind('/h/.claude/projects/p/s/tool-results/b1.txt'), 'persisted');
  assert.equal(t.fileKind('/a/b.rs'), 'code');
  assert.equal(t.fileKind('/a/README.md'), 'doc');
  assert.equal(t.fileKind('/a/x.json'), 'data');
  assert.equal(t.fileKind('/a/Makefile'), 'other');
  assert.equal(t.fileKind(null), 'other');
  assert.equal(t.pathHash('/a/./b//c.txt'), t.pathHash('/a/b/c.txt'), 'normalised before hashing');
  assert.match(t.pathHash('/a'), /^[0-9a-f]{16}$/);
  assert.equal(t.pathHash(''), null);
  const cls = { 'cd /x && grep -n foo bar': 'search', 'rg x': 'search', 'git grep x': 'search', 'cat a': 'file-view', 'sed -n 1,5p a': 'file-view', 'npm test': 'build/test', 'FOO=1 timeout 30 pytest -q': 'build/test', 'git status': 'git', 'ls -la': 'other', '': 'other' };
  for (const [c, want] of Object.entries(cls)) assert.equal(t.bashClass(c), want, c);
  assert.deepEqual(t.bashSavedRef('cat /tmp/x/usage-saver-spill/o.txt'), { mode: 'whole', pathHash: t.pathHash('/tmp/x/usage-saver-spill/o.txt') });
  assert.equal(t.bashSavedRef('cat /tmp/x/usage-saver-spill/o.txt | grep err').mode, 'ranged', 'a whole view piped on is a part');
  assert.equal(t.bashSavedRef('grep -n err "/h/.claude/projects/p/s/tool-results/b.txt"').mode, 'search');
  assert.equal(t.bashSavedRef('sed -n 1,20p /d/plugins/data/usage-saver-x/spill/s/o.txt').mode, 'ranged');
  assert.equal(t.bashSavedRef('cd /w && tail -50 /tmp/usage-saver-spill/o.txt').mode, 'ranged');
  assert.equal(t.bashSavedRef('echo hi'), null);
  for (const big of ['/' + 'a'.repeat(19999), 'x'.repeat(19999) + ' usage-saver-spill/', 'tool-results/'.repeat(1500)]) {
    // 0.4.5 FS12 (fix round 2): 50 ms idle; over it the loaded bound and one re-run (tests/helpers.mjs timed)
    timed(50, 'linear on 20k chars', () => {
      t.bashSavedRef(big);
      t.bashClass(big);
      t.fileKind(big);
    });
  }
});

test('toolUseRecord keeps classes, hashes and sizes, never an argument: Read ranged/whole, Write chars, Grep, Bash saved reads', () => {
  const SECRET = 'S3CRET-ARG-zz9';
  const recs = [
    t.toolUseRecord('Read', { file_path: `/w/${SECRET}.md` }),
    t.toolUseRecord('Read', { file_path: '/tmp/usage-saver-spill/o.txt', offset: 10, limit: 20 }),
    t.toolUseRecord('Write', { file_path: '/w/out.json', content: `{"k":"${SECRET}"}` }),
    t.toolUseRecord('Edit', { file_path: '/w/out.json', old_string: SECRET, new_string: SECRET }),
    t.toolUseRecord('Grep', { pattern: SECRET, path: '/x/tool-results/b.txt' }),
    t.toolUseRecord('Bash', { command: `grep ${SECRET} /tmp/usage-saver-spill/o.txt`, description: SECRET }),
    t.toolUseRecord('mcp__srv__tool', { q: SECRET }),
    t.toolUseRecord(null, null),
  ];
  assert.equal(JSON.stringify(recs).includes(SECRET), false, 'no argument text in any record');
  assert.deepEqual(recs[0], { tool: 'Read', fileKind: 'doc', pathHash: t.pathHash(`/w/${SECRET}.md`), ranged: false });
  assert.equal(recs[1].fileKind, 'spill');
  assert.equal(recs[1].ranged, true);
  assert.equal(recs[2].chars, `{"k":"${SECRET}"}`.length);
  assert.equal(recs[4].fileKind, 'persisted');
  assert.deepEqual(recs[5].saved.mode, 'search');
  assert.equal(recs[5].cls, 'search');
  assert.deepEqual(recs[6], { tool: 'mcp__srv__tool' });
  assert.deepEqual(recs[7], { tool: 'unknown' });
  assert.equal(t.savedReadMode(recs[1]), 'ranged');
  assert.equal(t.savedReadMode(recs[4]), 'search');
  assert.equal(t.savedReadMode(recs[5]), 'search');
  assert.equal(t.savedReadMode(recs[0]), null, 'a plain document read is no saved-output read');
  // At most LIMITS.uses records per response, the count of all kept.
  const many = t.toolUsesOf(Array.from({ length: 100 }, () => ({ name: 'Read', input: { file_path: '/a' } })));
  assert.equal(many.uses.length, t.LIMITS.uses);
  assert.equal(many.count, 100);
});

test('reqRecord: usage, cell, gap, TTL, cache miss and its cause (model, compaction, ttl>5m, ttl>1h, other); the loop state carries on', () => {
  const u = (cr, cw, extra = {}) => ({ input_tokens: 3, output_tokens: 10, cache_read_input_tokens: cr, cache_creation_input_tokens: cw, ephemeral_5m_input_tokens: extra.h ? 0 : cw, ephemeral_1h_input_tokens: extra.h ? cw : 0, model: extra.model || 'claude-opus-5-5' });
  const step = (i, extra = {}) => ({ turnId: 't', index: i, model: 'claude-opus-5-5', effort: 'high', messageCount: 5, agentId: 'a1', ...extra });
  const res = (usage, toolUses = []) => ({ answer: '', toolUses, stopReason: 'tool_use', usage });
  const base = { session: 's', load: 'L', agent: { kind: 'teammate', type: null, name: 'm1' }, models: DEFAULTS.models, profile: 'standard' };
  const r0 = t.reqRecord({ ...base, e: step(0), result: res(u(0, 50000)), startMs: 1000, endMs: 3000, prev: null });
  assert.equal(r0.rec.t, 'req');
  assert.equal(r0.rec.reqIndex, 0);
  assert.equal(r0.rec.ctx, 50003);
  assert.equal(r0.rec.miss, null, 'the first request has nothing to miss');
  assert.equal(r0.rec.durMs, 2000);
  assert.deepEqual(r0.rec.cell, { family: 'opus', class: 'r05', kind: 'teammate', effort: 'high', ctxBand: '50-100k', reqBand: '0-10' });
  assert.equal(r0.rec.ttl, '5m');
  const hit = t.reqRecord({ ...base, e: step(1), result: res(u(50000, 2000)), startMs: 5000, endMs: 6000, prev: r0.next });
  assert.equal(hit.rec.miss, false);
  assert.equal(hit.rec.gapMs, 4000);
  assert.equal(hit.rec.reqIndex, 1);
  const lapse5 = t.reqRecord({ ...base, e: step(2), result: res(u(0, 52000)), startMs: 5000 + 7 * 60000, endMs: 0, prev: hit.next });
  assert.deepEqual([lapse5.rec.miss, lapse5.rec.missCause], [true, 'ttl>5m']);
  const h1 = t.reqRecord({ ...base, e: step(3), result: res(u(0, 52000, { h: true })), startMs: 1e7, prev: lapse5.next });
  assert.equal(h1.rec.ttl, '1h');
  const lapse1h = t.reqRecord({ ...base, e: step(4), result: res(u(0, 52000, { h: true })), startMs: 1e7 + 62 * 60000, prev: { ...h1.next } });
  assert.equal(lapse1h.rec.missCause, 'ttl>1h');
  const comp = t.reqRecord({ ...base, e: step(5), result: res(u(1000, 9000)), startMs: 1e7 + 62 * 60000 + 1000, prev: lapse1h.next });
  assert.equal(comp.rec.missCause, 'compaction');
  const model = t.reqRecord({ ...base, e: step(6, { model: 'claude-sonnet-5-5' }), result: res(u(0, 10000, { model: 'claude-sonnet-5-5' })), startMs: 1e7 + 62 * 60000 + 2000, prev: comp.next });
  assert.equal(model.rec.missCause, 'model');
  const other = t.reqRecord({ ...base, e: step(7, { model: 'claude-sonnet-5-5' }), result: res(u(100, 10000, { model: 'claude-sonnet-5-5' })), startMs: 1e7 + 62 * 60000 + 3000, prev: model.next });
  assert.equal(other.rec.missCause, 'other');
  // A failed request (no result): a record with ok false, the loop state keeps its context.
  const failed = t.reqRecord({ ...base, e: step(8), result: null, startMs: 2e7, prev: other.next });
  assert.equal(failed.rec.ok, false);
  assert.equal(failed.rec.in, null);
  assert.equal(failed.next.ctx, other.next.ctx);
  // The main loop: no agent id.
  const main = t.reqRecord({ ...base, agent: { kind: 'main-headless' }, e: { turnId: 't', index: 0, model: 'claude-haiku-5-5', messageCount: 3 }, result: res(u(0, 100)), startMs: 1 });
  assert.equal(main.rec.agent, null);
  assert.equal(main.rec.cell.kind, 'main-headless');
  assert.equal(main.rec.effort, null, 'effort absent on the request: null, never guessed');
  // The model that answered is the record's model; the one the request named is kept beside it.
  const answered = t.reqRecord({ ...base, e: step(0), result: res(u(0, 1, { model: 'claude-opus-5-5-20261101' })), startMs: 1 });
  assert.equal(answered.rec.model, 'claude-opus-5-5-20261101');
  assert.equal(answered.rec.modelSent, 'claude-opus-5-5');
});

test('spawn prompt windows (G7c): fixed windows tiled from each line start; shared chars counted once; only hashes kept, in memory', () => {
  const W = t.LIMITS.windowChars;
  const block = 'A shared brief line that is copied into every spawn prompt of the run. '.repeat(4); // 288 chars
  const seen = new Set();
  const a = t.sharedPromptChars(`intro for agent one\n${block}\nown tail one`, seen);
  assert.equal(a.sharedChars, 0);
  assert.equal(a.windows, Math.floor(block.length / W));
  const b = t.sharedPromptChars(`another intro\n${block}\nown tail two`, seen);
  assert.equal(b.sharedWindows, Math.floor(block.length / W));
  assert.equal(b.sharedChars, Math.floor(block.length / W) * W);
  const c = t.sharedPromptChars('nothing in common here\nat all', seen);
  assert.equal(c.sharedChars, 0);
  for (const h of seen) assert.match(h, /^[0-9a-f]{16}$/, 'the set holds hashes only');
  // Bounds: a huge prompt is looked at up to LIMITS.promptChars / windowsPerPrompt.
  const huge = t.promptWindows(('x'.repeat(W) + '\n').repeat(10000));
  assert.ok(huge.length <= t.LIMITS.windowsPerPrompt);
  assert.deepEqual(t.promptWindows(''), []);
  assert.deepEqual(t.promptWindows(null), []);
});

test('boundLine: every line within the record bound; an oversized record keeps its core fields and says it was cut', () => {
  const rec = { t: 'req', v: 1, session: 's', agent: 'a', in: 1, out: 2, uses: Array.from({ length: 500 }, () => ({ tool: 'x'.repeat(60), pathHash: '0123456789abcdef' })) };
  const line = t.boundLine(rec);
  assert.ok(t.byteLength(line) <= t.LIMITS.recordBytes);
  const back = JSON.parse(line);
  assert.equal(back.truncated, true);
  assert.equal(back.in, 1);
  assert.equal(back.uses, undefined);
  const cyclic = { t: 'req' };
  cyclic.self = cyclic;
  assert.deepEqual(JSON.parse(t.boundLine(cyclic)), { t: 'req', truncated: true });
  assert.equal(t.byteLength('é€😀'), 2 + 3 + 4);
});

test('the sink: parts rotate by size and by session, the load cap and the buffer cap drop (counted), three failed writes trip it', () => {
  const s = t.createSink('L1');
  const line = 'x'.repeat(1000);
  let n = 0;
  while (s.bytes < t.LIMITS.partBytes * 2.5) {
    assert.equal(t.sinkPush(s, 'sess', line), 'ok');
    n++;
  }
  assert.equal(s.parts.length, 3, 'three parts of at most partBytes');
  for (const p of s.parts) assert.ok(p.bytes <= t.LIMITS.partBytes);
  t.sinkPush(s, 'other-session', line);
  assert.equal(s.parts.at(-1).session, 'other-session', 'a new session starts a new part');
  const pend = t.sinkPending(s);
  assert.equal(pend.length, 4);
  for (const { part } of pend) t.sinkWritten(s, part, part.lines.length);
  assert.equal(s.parts.length, 1, 'closed parts written in full leave memory; the open one stays');
  assert.equal(s.unwritten, 0);
  assert.equal(t.sinkPending(s).length, 0);
  // Buffer cap while writes fail.
  const b = t.createSink('L2');
  for (let i = 0; i < t.LIMITS.bufferLines; i++) t.sinkPush(b, 's', 'y');
  assert.equal(t.sinkPush(b, 's', 'y'), 'buffer-full');
  assert.equal(b.dropped, 1);
  // Load cap.
  const c = t.createSink('L3');
  c.bytes = t.LIMITS.loadBytes;
  assert.equal(t.sinkPush(c, 's', 'z'), 'load-cap');
  // Trip.
  const d = t.createSink('L4');
  t.sinkPush(d, 's', 'q');
  assert.equal(t.sinkFailed(d, 'ENOSPC'), false);
  assert.equal(t.sinkFailed(d, 'ENOSPC'), false);
  assert.equal(t.sinkFailed(d, 'ENOSPC'), true);
  assert.equal(d.tripped, true);
  assert.equal(d.dropped, 1, 'what was held is dropped and counted');
  assert.equal(t.sinkPush(d, 's', 'q'), 'tripped');
  // A success in between resets the run of failures.
  const e = t.createSink('L5');
  t.sinkPush(e, 's', 'q');
  t.sinkFailed(e, 'x');
  t.sinkFailed(e, 'x');
  t.sinkWritten(e, e.parts[0], 1);
  assert.equal(t.sinkFailed(e, 'x'), false);
  assert.equal(t.partFile('/d', { session: 'a/b', seq: 2 }, 'L', (...p) => p.join('/'), (x) => x.replace(/[^A-Za-z0-9_-]/g, '')), '/d/telemetry/ab/L-2.jsonl');
});

test('limitsRecord: rate-limit percentages, the engine cost, nothing else', () => {
  const r = t.limitsRecord({ e: { rateLimits: [{ kind: 'five_hour', percentUsed: 23.5, resetsAt: 'x' }, { kind: 'seven_day', percentUsed: 'bad' }, null], cost: { usd: 1.25 }, context: { percent: 12, window: 1000000 }, changed: ['cost', 7] }, ts: 0, session: 's', load: 'L' });
  assert.deepEqual(r.rate, [{ kind: 'five_hour', pct: 23.5 }]);
  assert.equal(r.usd, 1.25);
  assert.equal(r.ctxPercent, 12);
  assert.deepEqual(r.changed, ['cost']);
  assert.deepEqual(t.limitsRecord({ e: null, ts: 0 }).rate, []);
});

test('cell fields of a record match the policy engine bands', () => {
  for (const ctx of [0, 49999, 50000, 399999, 400000, 800000]) assert.equal(t.cellOf({ model: 'claude-haiku-5-5', ctx, requests: 1, models: DEFAULTS.models }).ctxBand, policy.ctxBand(ctx));
  assert.equal(t.cellOf({ model: 'nope', ctx: 1, requests: 400, models: DEFAULTS.models }).class, 'unknown', 'unknown model: class unknown (WP5 D2; was r10, the safest class)');
  assert.equal(t.cellOf({ model: 'x', ctx: 1, requests: 400 }).reqBand, '300+');
});

test('static: telemetry only observes: lib/telemetry.mjs and lib/accounting.mjs reach no engine, env or process; the mod\'s telemetry code calls no next and sets nothing', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { ROOT } = await import('./helpers.mjs');
  for (const f of ['telemetry.mjs', 'accounting.mjs']) {
    const src = fs.readFileSync(path.join(ROOT, 'lib', f), 'utf8').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(src, /\$\.|\bnext\(|env\.set|process\.|node:|\brequire\(|\bimport\(/, f);
  }
  const mod = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  const start = mod.indexOf('// ---------------------------------------------------------------- telemetry v2');
  const end = mod.indexOf('const timedOut = ');
  assert.ok(start > 0 && end > start);
  const block = mod.slice(start, end).replace(/\/\/.*$/gm, '');
  // (B5 review F3: `effortAsked` is the request's own effort handed to the record, read only.)
  assert.doesNotMatch(block, /\bnext\(|env\.set|\$\.env\.|\beffort\b|\bmodel\s*=/, 'the writer passes nothing to the engine but file writes');
  assert.doesNotMatch(block, /effortAsked\s*=[^=]/, 'the asked effort is never assigned');
  assert.match(block, /\$\.fs\.write\(/);
});

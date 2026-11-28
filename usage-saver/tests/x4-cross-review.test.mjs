// Cross-review round X4: model ids written into logs, the cold-return text, scrubPaths, the nested frontmatter
// key, the stand-down of an older module load and another hint's line. The mod runs on the fake engine; the clock is
// injected, nothing races real time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as H from '../lib/hints.mjs';
import * as core from '../lib/core.mjs';
import * as tel from '../lib/telemetry.mjs';
import { runStart } from './mod-fake.mjs';
import * as mod from '../hooks/mod.mjs';
import { setup, start, request, submit, compactManual, shownLines, hintEvents, T0, settle, INTERACTIVE, LOW } from './wp7-hints-kit.mjs';

// ---------------------------------------------------------------- F1, F2: no account or project part in a stored model id

const ACCT = '123456789012';
const IDS = [
  // [input, what reduceModelId stores, what telemetry's modelStr stores]
  ['arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-x-latest', 'us.anthropic.claude-x-latest', 'us.anthropic.claude-x-latest'],
  ['arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-x-1-v1:0', 'us.anthropic.claude-x-1-v1:0', 'us.anthropic.claude-x-1-v1:0'],
  ['projects/acct-42/locations/eu/publishers/anthropic/models/claude-x-1', 'claude-x-1', 'claude-x-1'],
  ['claude-opus-5-5/latest', 'claude-opus-5-5/latest', 'claude-opus-5-5/latest'],
  ['claude-opus-5-5/v2', 'v2', 'claude-opus-5-5'],
  ['claude-opus-5-5', 'claude-opus-5-5', 'claude-opus-5-5'],
  ['claude-haiku-5-5-20251001', 'claude-haiku-5-5-20251001', 'claude-haiku-5-5-20251001'],
];

test('F1 reduceModelId: the expected stored string per input; no account or project part', () => {
  for (const [input, want] of IDS) {
    const got = core.reduceModelId(input);
    assert.equal(got, want, input);
    assert.equal(/123456789012|acct-42/.test(got), false, got);
  }
});

test('F2 telemetry modelStr: the expected stored string per input; no account or project part; <id>/v2 keeps the model', () => {
  for (const [input, , want] of IDS) {
    const got = tel.modelStr(input);
    assert.equal(got, want, input);
    assert.equal(/123456789012|acct-42/.test(got), false, got);
  }
  assert.equal(tel.modelStr('bad id!'), null);
  assert.equal(tel.modelStr(7), null);
});

// ---------------------------------------------------------------- F5: scrubPaths

test('F5 scrubPaths: a quoted path with a space keeps no folder; a URL, a slash command, a date and a model id stay', () => {
  const table = [
    ["ENOENT: open '/home/ann/My Files/notes.txt'", "ENOENT: open 'notes.txt'"],
    ['EACCES: mkdir "/home/ann/My Files/sub dir"', 'EACCES: mkdir "sub dir"'],
    ["cannot open 'C:\\Users\\ann\\My Files\\a b.json'", "cannot open 'a b.json'"],
    ["cannot open 'C:\\Users\\ann\\data\\a.json' now", "cannot open 'a.json' now"],
    ['bad `~/my notes/n.txt` here', 'bad `n.txt` here'],
    ["ENOENT: open '/home/ann/.claude/state/x.json'", "ENOENT: open 'x.json'"],
    ['cannot read C:\\Users\\ann\\data\\a.json now', 'cannot read a.json now'],
    ['bad file ~/notes/n.txt here', 'bad file n.txt here'],
    ['open /var/lib/data/sub failed', 'open sub failed'],
    ['see https://example.com/docs/page for help', 'see https://example.com/docs/page for help'],
    ['fetch http://host:8080/a/b/c.json failed', 'fetch http://host:8080/a/b/c.json failed'],
    ['use /compact then /clear', 'use /compact then /clear'],
    ["try '/compact' or \"/clear\"", "try '/compact' or \"/clear\""],
    ['on 2026/01/15 at 3/4 full', 'on 2026/01/15 at 3/4 full'],
    ['model claude-opus-5-5/latest and a/b-1 kept', 'model claude-opus-5-5/latest and a/b-1 kept'],
    ['Unexpected token } in JSON at position 5', 'Unexpected token } in JSON at position 5'],
  ];
  for (const [input, want] of table) assert.equal(core.scrubPaths(input), want, input);
  // no output carries a folder of the quoted paths
  assert.equal(/ann|home|Users|Files\//.test(core.scrubPaths("open '/home/ann/My Files/notes.txt' and 'C:\\Users\\ann\\x y\\z.txt'")), false);
  assert.equal(core.scrubPaths(null), '');
});

// ---------------------------------------------------------------- F6: the nested key only at the first key's indent

test('F6 frontmatterCacheTtl: the key only at the indent of the block\'s first key', () => {
  const fm = (body) => `---\n${body}\n---\nbody\n`;
  assert.equal(core.frontmatterCacheTtl(fm('experimental:\n  cacheTtl: 1h')), '1h');
  assert.equal(core.frontmatterCacheTtl(fm('experimental:\n  other: 1\n  cacheTtl: 5m')), '5m');
  assert.equal(core.frontmatterCacheTtl(fm('experimental:\n    cacheTtl: 1h\n    other: 1')), '1h', 'a wider indent, the same for every key');
  assert.equal(core.frontmatterCacheTtl(fm('experimental:\n  other:\n    cacheTtl: 1h')), null, 'deeper than the block\'s keys: a key of another key');
  assert.equal(core.frontmatterCacheTtl(fm('experimental:\n    other: 1\n  cacheTtl: 1h')), null, 'shallower than the first key');
  assert.equal(core.frontmatterCacheTtl(fm('experimental:\n  nest:\n    a: 1\n    cacheTtl: 1h\n  cacheTtl: 5m')), '5m', 'the right level wins over a deeper one');
});

// ---------------------------------------------------------------- F3, F4: the cold-return text

test('F3 F4 the cold-return text: both figures and /compact in the first 80 characters; "Your next message writes"; the exact text', () => {
  const base = { modelId: 'claude-haiku-5-5', ctx: 200000, continueUsd: 0.2, compactUsd: 0.1390875, clearUsd: 0.016 };
  const small = H.coldReturnText(base);
  assert.equal(small, 'Cache expired: next message about $0.20, /compact first about $0.14 (estimates). Same task: /compact first (a summary replaces the conversation). New task: /clear, about $0.02. Your next message writes about 200k tokens again (claude-haiku-5-5).');
  const big = H.coldReturnText({ ...base, ctx: 900000, continueUsd: 12.5, compactUsd: 6.25, clearUsd: null });
  assert.equal(big, 'Cache expired: next message about $12.50, /compact first about $6.25 (estimates). Same task: /compact first (a summary replaces the conversation). Your next message writes about 900k tokens again (claude-haiku-5-5).');
  const tiny = H.coldReturnText({ ...base, continueUsd: 0.02, compactUsd: 0.004 });
  assert.match(tiny, /^Cache expired: next message about \$0\.02, \/compact first under \$0\.01 \(estimates\)\./);
  for (const t of [small, big, tiny]) {
    const head = t.slice(0, 80);
    assert.ok(/\$\d/.test(head) || /under/.test(head), head);
    assert.ok(head.includes('/compact') && /\(estimates\)|estimate/.test(t));
    assert.equal(/usage-saver/i.test(t), false);
    assert.equal(/\bIt writes\b/.test(t), false, 'no sentence that reads as /clear writing the context');
  }
  assert.ok(small.slice(0, 80).includes('$0.20') && small.slice(0, 80).includes('$0.14'), small.slice(0, 80));
  assert.ok(big.slice(0, 80).includes('$12.50') && big.slice(0, 80).includes('$6.25'), big.slice(0, 80));
  // a long id does not push anything out of the head
  const long = H.coldReturnText({ ...base, modelId: 'x'.repeat(80) });
  assert.ok(long.slice(0, 80).includes('$0.14') && long.slice(0, 80).includes('/compact'));
  assert.equal(H.coldReturnText({ ...base, compactUsd: null }), null);
});

// ---------------------------------------------------------------- F8: the stand-down of an older load needs the same process start

const HOUR = 3600000;
const MIN = 60000;
const SMALLCFG = { hints: { minUsd: 0.005 } };
const RATE = [{ kind: 'five_hour', percentUsed: 12 }];
const usage1h = (ctx) => ({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: ctx - 1010, cache_creation_input_tokens: 1000, ephemeral_1h_input_tokens: 1000 });
async function turn1(s, ctx) {
  const id = `t${s.T.now}`;
  await s.hooks['turn.start'](s.f.$, Object.freeze({ turnId: id }), async () => ({ turnId: id }));
  await request(s, { prompt: ctx, usage: usage1h(ctx) });
  await s.hooks['turn.complete'](s.f.$, Object.freeze({ turnId: id, reason: 'answer', answer: 'OK', durationMs: 900, isAborted: false }), async () => ({ text: 'OK' }));
  await settle();
}
let loadNo = 0;
async function secondLoad(s) {
  const mod2 = await import(`../hooks/mod.mjs?x4-second-load-${++loadNo}`);
  const hooks2 = {};
  mod2.register((event, hook) => ((hooks2[event] = hook), { catch: () => {} }));
  mod2.resetForTest(() => s.T.now);
  await runStart(hooks2, s.f.$, INTERACTIVE);
}
const pingsOf = (s, loadId) => String(s.f.written[`/data/events-mod-${loadId}-0.jsonl`] || '').split('\n').filter((l) => /"component":"keepalive","action":"ping"/.test(l)).length;

// an older load whose own timer fires after a reload; the heartbeat then names the new load with `hbStart` as its process start and
// the older load's own plan says `mine`
async function olderLoadPings(hbStart, mine) {
  const s = setup({ config: SMALLCFG, manualTimers: true, rateLimits: RATE });
  await start(s);
  await turn1(s, 150000);
  const older = s.f.liveTimers().filter((x) => x.ms > 30000 && x.ms !== HOUR + 60001);
  assert.equal(older.length, 1, 'the older load armed its ping');
  const olderLoad = s.st.loadId;
  await secondLoad(s);
  const hbFile = '/data/state/mod-pid-4242.json';
  const hb = JSON.parse(s.f.written[hbFile]);
  assert.notEqual(hb.loadId, olderLoad);
  s.f.written[hbFile] = JSON.stringify({ ...hb, procStart: hbStart });
  s.st.sessionPlan.procStart = mine;
  s.T.now = T0 + 54 * MIN;
  older[0].fired = true;
  await older[0].fn();
  await settle();
  return pingsOf(s, olderLoad);
}

test('F8 the older load stands down only when the heartbeat names the same process start; a different one, or one side unknown where the other is known, is not a stand-down only when both are known and differ', async () => {
  assert.equal(await olderLoadPings('1000', '1000'), 0, 'same pid, same process start, another load: stands down');
  assert.equal(await olderLoadPings('2000', '1000'), 1, 'a stale heartbeat of a dead process with the same pid: no stand-down');
  assert.equal(await olderLoadPings(null, '1000'), 0, 'the heartbeat cannot say: as before (stands down)');
  assert.equal(await olderLoadPings('1000', null), 0, 'this instance cannot say: as before (stands down)');
});

// ---------------------------------------------------------------- F10: settling one hint leaves another hint's line up

test('F10 the price-step line settles (ignored) while the cold-return line is up: the cold-return line stays', async () => {
  const s = setup({ config: LOW, manualTimers: true });
  await start(s);
  const turn = async (ctx, usage) => {
    const id = `t${s.T.now}`;
    await s.hooks['turn.start'](s.f.$, Object.freeze({ turnId: id }), async () => ({ turnId: id }));
    await request(s, { prompt: ctx, usage });
    await s.hooks['turn.complete'](s.f.$, Object.freeze({ turnId: id, reason: 'answer', answer: 'OK', durationMs: 900, isAborted: false }), async () => ({ text: 'OK' }));
    await settle();
  };
  await turn(80000, usage1h(80000));
  s.T.now = T0 + MIN;
  // a read-heavy request above the step: its figure stays under the budget, no price-step line yet
  await turn(200000, usage1h(200000));
  assert.deepEqual(shownLines(s), []);
  s.T.now = T0 + MIN + HOUR + 60001;
  await s.f.fire((x) => x.ms === HOUR + 60001);
  await settle();
  assert.match(shownLines(s)[0], /^Cache expired: next message/);
  // then a request above the step that writes 100,000 tokens: the price-step line goes up over it
  await request(s, { prompt: 200000, usage: { input_tokens: 100000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 100000, ephemeral_1h_input_tokens: 100000 } });
  assert.match(shownLines(s)[1], /price step/);
  assert.deepEqual([...s.st.hints.pending.keys()].sort(), ['cold-return', 'price-step']);
  assert.equal(s.st.hints.statusId, 'price-step');
  const before = s.f.statuses.length;
  // a prompt clears the line on the status line (once) and settles nothing yet
  await submit(s, 'go on');
  assert.equal(s.f.statuses.length, before + 1, 'the prompt cleared the one line');
  assert.equal(s.f.statuses[before], undefined);
  assert.equal(s.st.hints.statusId, null);
  // the next request settles the cold-return notice (ignored); the price-step one counts one request; nothing else is called on the status line
  await request(s, { prompt: 200000, usage: usage1h(200000) });
  assert.deepEqual(hintEvents(s, 'ignored').map((x) => x.id), ['cold-return']);
  assert.deepEqual([...s.st.hints.pending.keys()], ['price-step']);
  assert.equal(s.f.statuses.length, before + 1, 'settling the other hint called status() no more');
});

test('F10 a new line over another: the settled hint that is NOT on the status line clears nothing; the one that is, clears it once', async () => {
  const s = setup({ config: LOW, manualTimers: true });
  await start(s);
  const turn = async (ctx, usage) => {
    const id = `t${s.T.now}`;
    await s.hooks['turn.start'](s.f.$, Object.freeze({ turnId: id }), async () => ({ turnId: id }));
    await request(s, { prompt: ctx, usage });
    await s.hooks['turn.complete'](s.f.$, Object.freeze({ turnId: id, reason: 'answer', answer: 'OK', durationMs: 900, isAborted: false }), async () => ({ text: 'OK' }));
    await settle();
  };
  await turn(80000, usage1h(80000));
  s.T.now = T0 + MIN;
  await turn(200000, usage1h(200000));
  s.T.now = T0 + MIN + HOUR + 60001;
  await s.f.fire((x) => x.ms === HOUR + 60001);
  await settle();
  await request(s, { prompt: 200000, usage: { input_tokens: 100000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 100000, ephemeral_1h_input_tokens: 100000 } });
  assert.equal(s.st.hints.statusId, 'price-step');
  const before = s.f.statuses.length;
  await compactManual(s);
  assert.deepEqual(hintEvents(s, 'followed').map((x) => x.id).sort(), ['cold-return', 'price-step']);
  assert.equal(s.f.statuses.length, before + 1, 'cleared once, not once per settled hint');
  assert.equal(s.f.statuses[before], undefined);
  assert.equal(s.st.hints.statusId, null);
});

// 0.5.0 WP5 round 5 (WP5-PLAN section 4 row 3, D14, rulings L3): the stub gate reads the model's card instead of a name
// list. A probed id stays ok (the class-B canary as before); an id the user listed in `compaction.stubModelsExtra` is ok
// and its first-use check writes a verdict for (id, Claude Code version) into ITS card: a failure there refuses that id
// on that version (`model-failed-here`) and trips nothing for any other model; any other id keeps the native summary.
// The mod's clock is fixed (no real delay beyond the fake's own short flush).
// FF = fails first on the pre-round tree; REG = regression pin, passes before and after (named in the title).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as mc from '../lib/modelcard.mjs';
import * as compat from '../lib/compat.mjs';
import { ROOT } from './helpers.mjs';
import { fake, capture, runStep, runStart, modLines, apiFor } from './mod-fake.mjs';

const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const NEW = 'claude-newmodel-1';
const OTHER = 'claude-newmodel-2';
const T0 = 1_000_000;
const CTX = { now: T0, ccVersion: '2.1.330' };
const BIG = { input_tokens: 2000, output_tokens: 5, cache_read_input_tokens: 318000, cache_creation_input_tokens: 500 };
const cfgOf = (extra = [NEW], onAuto = 'stub') => JSON.stringify({ version: 2, compaction: { onAuto, stubModelsExtra: extra } });
const cardFile = (key) => `/data/models/${mc.cardFileName(key)}`;
const flush = () => new Promise((r) => setTimeout(r, 40));

function history(n = 30, size = 30000, prefix = 'm') {
  const msgs = [{ role: 'user', text: 'the task', toolUses: [], handle: 'h0' }];
  for (let i = 0; i < n; i++) {
    msgs.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `toolu_${prefix}${i}`, tool: 'Bash', input: { command: `make ${i}` } }], handle: `a${i}` });
    msgs.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `toolu_${prefix}${i}`, isError: false, text: `result ${i}\n${'x'.repeat(size)}` }], handle: `u${i}` });
  }
  msgs.push({ role: 'assistant', text: 'done', toolUses: [], handle: 'end' });
  return Object.freeze(msgs.map((m) => Object.freeze(m)));
}

async function setup({ model = NEW, cfg = cfgOf(), cards = [], fakeOpts = {} } = {}) {
  const st = mod.resetForTest(() => T0);
  const { hooks } = capture();
  const cardFiles = Object.fromEntries(cards.map((c) => [cardFile(c.key), mc.serializeCard(c)]));
  const f = fake({ env: ENV, files: { '/data/config.json': cfg, ...cardFiles }, model, modelLabel: 'New Model', ...fakeOpts });
  await runStart(hooks, f.$, Object.freeze({ cwd: '/work', surface: 'terminal', isInteractive: true }));
  await runStep(hooks, f.$, Object.freeze({ turnId: 't0', index: 0, model, effort: 'medium', messageCount: 3 }), { usage: BIG });
  await flush();
  return { st, hooks, f, model };
}
async function compactWith(s, e) {
  const sent = [];
  apiFor(s.f.$, e);
  const native = Object.freeze({ messages: [], tokensBefore: 1, tokensAfter: 1 });
  const returned = await s.hooks['session.compact'](s.f.$, e, async (x) => (sent.push(x), native));
  return { sent, returned, native };
}
const stubbed = (r) => r.returned !== r.native && r.returned && Array.isArray(r.returned.messages);
const next = (s, usage, turnId = 't1') => runStep(s.hooks, s.f.$, Object.freeze({ turnId, index: 0, model: s.model, effort: 'medium', messageCount: 33 }), { usage });
const events = (s) => modLines(s.st, s.f.written).filter((x) => x.component === 'compaction');
const verdictOf = (s, key = NEW, ver = '2.1.330') => {
  const c = s.st.cards.get(key);
  return c && c.stub && c.stub[ver] ? c.stub[ver].verdict : null;
};
const fileKeys = (s, re) => Object.keys(s.f.written).filter((k) => re.test(k));
const PASS = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 900 };
const FAIL = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20000 };
const err400 = (message = '400 invalid_request_error: messages.3.content') => Object.assign(new Error(message), { status: 400, error: { type: 'invalid_request_error' } });
async function failStep(s, err, turnId = 't9') {
  const g = s.hooks['turn.step'](s.f.$, Object.freeze({ turnId, index: 0, model: s.model, messageCount: 80 }), async function* () {
    throw err;
  });
  await assert.rejects(async () => {
    for (;;) if ((await g.next()).done) break;
  });
  await flush();
}

// ---------------------------------------------------------------- the gate

test('REG an id nobody listed keeps the native summary: model-not-probed, no stub, whatever the name', async () => {
  for (const model of [NEW, 'claude-opus-4-7', 'claude-mythos-5-3']) {
    const s = await setup({ model, cfg: cfgOf([]) });
    const r = await compactWith(s, Object.freeze({ trigger: 'auto', messages: history() }));
    assert.equal(r.sent.length, 1, model);
    assert.equal(r.returned, r.native);
    assert.equal(events(s).at(-1).reason, 'model-not-probed', model);
  }
});

test('REG a probed id and a listed id are answered with stubs (the gate lets them through)', async () => {
  const seed = await setup({ model: 'claude-haiku-5-5', cfg: cfgOf([]), fakeOpts: { modelLabel: 'Haiku 5.5' } });
  assert.ok(stubbed(await compactWith(seed, Object.freeze({ trigger: 'auto', messages: history() }))), 'a seed id');
  const listed = await setup({});
  assert.ok(stubbed(await compactWith(listed, Object.freeze({ trigger: 'auto', messages: history() }))), 'a listed id');
});

test('FF the first-use check of a LISTED id writes its verdict into its card: verified for a read cache; the component gets no version verdict', async () => {
  const s = await setup({});
  const r = await compactWith(s, Object.freeze({ trigger: 'auto', messages: history() }));
  assert.ok(stubbed(r));
  assert.equal(verdictOf(s), null, 'nothing before the next request');
  await next(s, PASS);
  await flush();
  assert.equal(verdictOf(s), 'verified');
  assert.equal(s.st.cards.get(NEW).stub['2.1.330'].check, 'next-request-cache');
  assert.equal(fileKeys(s, /\/compat\//).length, 0, `no component verdict file: ${fileKeys(s, /\/compat\//)}`);
  assert.equal(s.f.written[compat.verdictPath('/data', '2.1.330', 'compaction-stub', 'verified')], undefined);
  await s.hooks['session.end'](s.f.$, { reason: 'exit', sessionId: 'sess-1' }, async (x) => x);
  await flush();
  const onDisk = mc.parseCard(s.f.written[cardFile(NEW)]);
  assert.equal(onDisk.stub['2.1.330'].verdict, 'verified', 'the card file holds it');
  assert.ok(!/\/work|\/proj|\/data/.test(s.f.written[cardFile(NEW)]), 'no path in the card (I7)');
});

test('FF a listed id whose stub rewrote its cache: the card says failed for this version, nothing is tripped (no version file, no session breaker), the next automatic check is refused model-failed-here', async () => {
  const s = await setup({});
  assert.ok(stubbed(await compactWith(s, Object.freeze({ trigger: 'auto', messages: history() }))));
  await next(s, FAIL);
  await flush();
  assert.equal(verdictOf(s), 'failed');
  assert.equal(s.f.written[compat.verdictPath('/data', '2.1.330', 'compaction-stub', 'tripped')], undefined, 'no tripped.json for the version');
  assert.equal(fileKeys(s, /\/compat\//).length, 0);
  assert.equal(fileKeys(s, /breaker\/compaction-stub/).length, 0, 'no session breaker');
  assert.equal(mod.compOn(s.st, 'compaction-stub', s.st.cfg), true, 'the component stays on for every other model');
  const disk = mc.parseCard(s.f.written[cardFile(NEW)]);
  assert.ok(disk && disk.stub['2.1.330'].verdict === 'failed', 'written at once, not only at the session end');
  const r2 = await compactWith(s, Object.freeze({ trigger: 'auto', messages: history(16, 6000, 'q') }));
  assert.equal(r2.sent.length, 1, 'native');
  assert.equal(events(s).at(-1).reason, 'model-failed-here');
});

test('FF a 400 on the request right after a stub answer of a LISTED id: failed in its card, no version trip, no session breaker; the error passes on unchanged', async () => {
  const s = await setup({});
  assert.ok(stubbed(await compactWith(s, Object.freeze({ trigger: 'auto', messages: history() }))));
  const err = err400();
  const g = s.hooks['turn.step'](s.f.$, Object.freeze({ turnId: 't1', index: 0, model: NEW, effort: 'medium', messageCount: 33 }), async function* () {
    yield { kind: 'text', text: 'a' };
    throw err;
  });
  await assert.rejects(async () => {
    for (;;) if ((await g.next()).done) break;
  }, (x) => x === err);
  await flush();
  assert.equal(verdictOf(s), 'failed');
  assert.equal(s.st.cards.get(NEW).stub['2.1.330'].check, 'next-request-400', 'F6: the check word is the one that ran (a 400), not the cache check');
  assert.equal(fileKeys(s, /\/compat\//).length, 0);
  assert.equal(fileKeys(s, /breaker\/compaction-stub/).length, 0);
  const r2 = await compactWith(s, Object.freeze({ trigger: 'auto', messages: history(16, 6000, 'q') }));
  assert.equal(events(s).at(-1).reason, 'model-failed-here');
  assert.equal(r2.sent.length, 1);
});

test('F7 wording: a 400 after a stub answer of a listed id whose card cannot be held says the stub is off for the rest of the SESSION; with a card it still says for this model on this version', async () => {
  const fixOf = (s) => modLines(s.st, s.f.written).filter((x) => x.action === 'compaction-400').map((x) => x.fix);
  for (const [full, want] of [[true, /rest of this session/], [false, /for this model on this Claude Code version/]]) {
    const s = await setup({});
    assert.ok(stubbed(await compactWith(s, Object.freeze({ trigger: 'auto', messages: history() }))));
    if (full) {
      s.st.cards.delete(NEW);
      for (let i = 0; mc.MAX_CARDS > s.st.cards.size; i++) s.st.cards.set(`claude-filler-${i}`, mc.emptyCard(`claude-filler-${i}`, CTX));
    }
    const g = s.hooks['turn.step'](s.f.$, Object.freeze({ turnId: 't1', index: 0, model: NEW, effort: 'medium', messageCount: 33 }), async function* () {
      throw err400();
    });
    await assert.rejects(async () => {
      for (;;) if ((await g.next()).done) break;
    });
    await flush();
    const fixes = fixOf(s);
    assert.equal(fixes.length, 1, JSON.stringify(fixes));
    assert.match(fixes[0], want);
  }
});

test('F7 a listed id whose card cannot be held (the 64-card cap): a failed check counts for this session only (the session breaker), never a version-wide trip for every model; a passed check records nothing', async () => {
  for (const [usage, tripped] of [[FAIL, true], [PASS, false]]) {
    const s = await setup({});
    assert.ok(stubbed(await compactWith(s, Object.freeze({ trigger: 'auto', messages: history() }))));
    s.st.cards.delete(NEW);
    for (let i = 0; mc.MAX_CARDS > s.st.cards.size; i++) s.st.cards.set(`claude-filler-${i}`, mc.emptyCard(`claude-filler-${i}`, CTX));
    assert.equal(s.st.cards.size, mc.MAX_CARDS);
    await next(s, usage);
    await flush();
    assert.equal(s.st.cards.has(NEW), false, 'the card store is full: nothing recorded in a card');
    assert.equal(fileKeys(s, /\/compat\//).length, 0, `no component verdict file for the version: ${fileKeys(s, /\/compat\//)}`);
    assert.equal(s.f.written[compat.verdictPath('/data', '2.1.330', 'compaction-stub', 'tripped')], undefined);
    assert.equal(mod.compOn(s.st, 'compaction-stub', s.st.cfg), !tripped, 'a failure turns the stub off for this session only');
    assert.equal(fileKeys(s, /breaker\/compaction-stub/).length > 0, tripped);
  }
});


test('FF a failed verdict from an earlier session of this version refuses the listed id from the first check; the verdict of another version does not', async () => {
  const bad = mc.setStubVerdict(mc.emptyCard(NEW, CTX), '2.1.330', 'failed', CTX, 'next-request-cache');
  assert.equal(bad.stub['2.1.330'].verdict, 'failed');
  const same = await setup({ cards: [bad] });
  const r = await compactWith(same, Object.freeze({ trigger: 'auto', messages: history() }));
  assert.equal(r.sent.length, 1, 'refused: the engine compacts');
  assert.equal(events(same).at(-1).reason, 'model-failed-here');
  const other = mc.setStubVerdict(mc.emptyCard(NEW, CTX), '2.1.329', 'failed', CTX, 'next-request-cache');
  const ok = await setup({ cards: [other] });
  assert.ok(stubbed(await compactWith(ok, Object.freeze({ trigger: 'auto', messages: history() }))), 'another version: the stub answers');
});

test('REG a failure of one listed id does not touch another: the component stays on and a second listed id (card without a verdict) is answered with stubs', async () => {
  const bad = mc.setStubVerdict(mc.emptyCard(NEW, CTX), '2.1.330', 'failed', CTX, 'next-request-cache');
  const s = await setup({ model: OTHER, cfg: cfgOf([NEW, OTHER]), cards: [bad] });
  assert.ok(stubbed(await compactWith(s, Object.freeze({ trigger: 'auto', messages: history() }))), 'OTHER is not refused by NEW\'s verdict');
});

test('REG a PROBED id that fails keeps the class-B behaviour: tripped for the version, the next compaction is native, and its card holds no stub verdict', async () => {
  const s = await setup({ model: 'claude-haiku-5-5', cfg: cfgOf([]), fakeOpts: { modelLabel: 'Haiku 5.5' } });
  assert.ok(stubbed(await compactWith(s, Object.freeze({ trigger: 'auto', messages: history() }))));
  await next(s, FAIL);
  await flush();
  assert.ok(s.f.written[compat.verdictPath('/data', '2.1.330', 'compaction-stub', 'tripped')], 'tripped on the version');
  assert.equal(verdictOf(s, 'claude-haiku-5-5'), null);
  const r2 = await compactWith(s, Object.freeze({ trigger: 'auto', messages: history(16, 6000, 'q') }));
  assert.equal(r2.sent.length, 1);
  assert.match(events(s).at(-1).reason, /^component-/);
});

test('REG a probed id that passes is verified for the version as before (the component verdict), no stub entry in its card', async () => {
  const s = await setup({ model: 'claude-haiku-5-5', cfg: cfgOf([]), fakeOpts: { modelLabel: 'Haiku 5.5' } });
  assert.ok(stubbed(await compactWith(s, Object.freeze({ trigger: 'auto', messages: history() }))));
  await next(s, PASS);
  await flush();
  assert.ok(s.f.written[compat.verdictPath('/data', '2.1.330', 'compaction-stub', 'verified')], 'verified on 2.1.330');
  assert.equal(verdictOf(s, 'claude-haiku-5-5'), null);
});

test('REG a 400 that is only a size limit tells nothing about a listed id: no verdict at all', async () => {
  const s = await setup({});
  assert.ok(stubbed(await compactWith(s, Object.freeze({ trigger: 'auto', messages: history() }))));
  await failStep(s, err400('400 invalid_request_error: prompt is too long: 1200000 tokens'));
  assert.equal(verdictOf(s), null);
  assert.equal(fileKeys(s, /\/compat\//).length, 0);
});

// ---------------------------------------------------------------- the call sites

test('FF static: the three call sites (the stub answer, the cold cut, the re-stub arm) ask the card-reading gate; the old name gate is only a kept export', () => {
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  assert.equal((src.match(/stubGateOf\(/g) || []).length, 4, 'its definition and the three uses');
  assert.equal((src.match(/stubModelOk\(/g) || []).length, 1, 'only the kept export\'s definition');
  assert.match(src, /mc\.stubGate\(/);
});

test('REG the library\'s probed ids and the mod\'s STUB_MODELS name the same six ids, so the card-reading gate answers as the name gate did for every known id', () => {
  assert.equal(mc.STUB_SEED_IDS.length, 6);
  for (const id of mc.STUB_SEED_IDS) assert.ok(mod.STUB_MODELS.test(id), id);
  for (const id of [...mc.STUB_SEED_IDS, 'claude-opus-4-7', 'claude-sonnet-4-6', 'claude-haiku-4-5', NEW, 'claude-opus-4-8[1m]', 'claude-mythos-5-2-20261101']) {
    assert.equal(mc.stubGate(id, null, null, '2.1.330').ok, mod.stubModelOk(id, null), id);
  }
});

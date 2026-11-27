// 0.5.0 WP5 round 4b (WP5-PLAN sections 3.1, 3.5, 3.6, 6 Round 4b, 7): the mod learns a model's prices and class from
// Claude Code's own cost figure and the requests it observed. Time is virtual (the mod's injectable clock); the deadline
// tests use timers that fire at the next turn of the event loop, never a real delay. Every figure the fake gives is
// built from the list card R05 below, so a fit that is right gives its read share 0.05 (class r05).
// FF = fails first on the pre-round tree; REG = regression pin, passes before and after (named in the title).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as mc from '../lib/modelcard.mjs';
import { ROOT } from './helpers.mjs';
import { fake, capture, runStart, runSpawn, modLines, breakMethod } from './mod-fake.mjs';

const T0 = Date.UTC(2026, 10, 27);
const DATA = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const headless = Object.freeze({ cwd: '/w', surface: null, isInteractive: false });
const NEW = 'claude-newmodel-x';
const OTHER = 'claude-othermodel-2';
const R05 = { in: 3, w1: 6, cr: 0.15, out: 15 };
const MODELS = '/data/models/';
const fileOf = (key) => `${MODELS}${mc.cardFileName(key)}`;

function boot({ fig = null, ...opts } = {}) {
  const figure = fig || { usd: 0, unk: false, absent: false };
  const f = fake({ model: NEW, modelLabel: 'New', cost: () => (figure.absent ? undefined : { usd: figure.usd, hasUnknownPrice: figure.unk }), ...opts, env: { ...DATA, ...(opts.env || {}) } });
  const T = { now: T0 + 5000 };
  const st = mod.resetForTest(() => T.now);
  const { hooks } = capture();
  return { f, T, st, hooks, $: f.$, fig: figure };
}
const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
};
const start = async (b, e = headless) => {
  const r = await runStart(b.hooks, b.$, e);
  await settle();
  return r;
};
const end = async (b) => {
  await b.hooks['session.end'](b.$, { reason: 'exit', sessionId: 'sess-1' }, async (x) => x);
  await settle();
};
const u = (inp, cw1, cr, out) => ({ input_tokens: inp, output_tokens: out, cache_read_input_tokens: cr, cache_creation_input_tokens: cw1, ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: cw1 });
// the figure's rise for a request of the list card R05
const usdOf = (x, p = R05) => (x.input_tokens * p.in + x.ephemeral_1h_input_tokens * p.w1 + x.cache_read_input_tokens * p.cr + x.output_tokens * p.out) / 1e6;
const U1 = u(10, 12000, 0, 200);
const U2 = u(10, 500, 12000, 300);
const U3 = u(20, 800, 12500, 150);
const U4 = u(5, 100, 13300, 50);
const U5 = u(5, 100, 13400, 50);
const mainEv = (model, i = 0) => Object.freeze({ turnId: 't1', index: i, model, effort: 'medium', messageCount: 3 + i });
const agentEv = (id, model, i = 0) => Object.freeze({ turnId: `t-${id}`, index: i, model, effort: 'low', messageCount: 4 + i, agentId: id });
let seq = 0;

// A turn.step the test can hold open (a request in flight): `finish()` lets its response come back.
function open(b, e, usage, { extra = {}, boom = false } = {}) {
  let release = null;
  const gate = new Promise((r) => (release = r));
  const result = { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage, ...extra };
  const next = async function* () {
    await gate;
    if (boom) throw new Error('request failed');
    return result;
  };
  const g = b.hooks['turn.step'](b.$, e, next);
  const p = (async () => {
    for (;;) {
      const r = await g.next();
      if (r.done) return r.value;
    }
  })();
  p.catch(() => {});
  return {
    finish: async () => {
      release();
      let v;
      try {
        v = await p;
      } catch (err) {
        v = { threw: String(err.message) };
      }
      await settle();
      return v;
    },
  };
}
// One request the figure already holds (Claude Code counts it when the response is whole).
async function step(b, e, usage, opt = {}) {
  if (usage && !opt.noCost) b.fig.usd += usdOf(usage);
  const h = open(b, e, usage, opt);
  await settle();
  return h.finish();
}
const measure = async (b, cost, changed = ['cost']) => {
  await b.hooks['session.measure'](b.$, Object.freeze({ context: {}, rateLimits: [], changed, ...(cost === undefined ? {} : { cost }) }), async (x) => x);
  await settle();
};
// a turn of one request and the measure that follows it (the engine's order)
async function turn(b, usage, model = NEW, opt = {}) {
  await step(b, mainEv(model, seq++), usage, opt);
  await measure(b, b.fig.absent ? undefined : { usd: b.fig.usd, hasUnknownPrice: b.fig.unk });
}
const evs = (b, kind) => modLines(b.st, b.f.written).filter((x) => x.component === 'model-card' && (kind === undefined || x.action === kind));
const kinds = (b) => evs(b).map((x) => x.action);
const learnedOf = (b, key = NEW) => (b.st.cards.get(key) && b.st.cards.get(key).card) || null;
const readCard = (b, key = NEW) => mc.parseCard(b.f.written[fileOf(key)]);
function instant($) {
  return { ...$, clock: { ...$.clock, after: (ms, fn) => {
    if (ms >= 3000) return { cancel() {} };
    const t = setImmediate(fn);
    return { cancel: () => clearImmediate(t) };
  } } };
}
async function withoutPerStep(fn) {
  mod.cardPerStepForTest(false);
  try {
    await fn();
  } finally {
    mod.cardPerStepForTest(true);
  }
}

// ---------------------------------------------------------------- the main path (D12)

test('FF per request (the default): the second clean request gives `learned` class r05, the third `validated`, and the next cells carry the class', async () => {
  const b = boot();
  await start(b);
  assert.equal(b.st.cfg.models[NEW], undefined, 'class unknown before anything is learned');
  await turn(b, U1);
  assert.deepEqual(kinds(b), [], 'one interval fits nothing');
  await turn(b, U2);
  assert.deepEqual(kinds(b), ['learned']);
  const l = evs(b, 'learned')[0];
  assert.equal(l.key, NEW);
  assert.equal(l.class, null, 'L4d (was r05): a provisional card gives no class');
  assert.ok(Math.abs(l.readShare - 0.05) < 1e-9, `read share ${l.readShare}`);
  assert.equal(b.st.cfg.models[NEW], undefined, 'provisional: no class yet (a card gives class only when validated)');
  await turn(b, U3);
  // fix round 6: the validation gives the model its first class: a `class` event (queued, written after the others)
  assert.deepEqual(kinds(b), ['learned', 'validated', 'class']);
  assert.equal(b.st.cfg.models[NEW].class, 'r05');
  assert.equal(b.st.cfg.models[NEW].source, 'learned');
  const lc = learnedOf(b);
  assert.equal(lc.status, 'validated');
  assert.ok(Math.abs(lc.in - 3) < 1e-6 && Math.abs(lc.cr - 0.15) < 1e-6 && Math.abs(lc.out - 15) < 1e-6, JSON.stringify(lc));
  // D12: the next request's cells carry it (an agent on the model, spawned after the card validated)
  await runSpawn(b.hooks, b.$, Object.freeze({ tool_use_id: 'tu1', subagentType: 'general-purpose', prompt: 'x', description: 'd' }), { agentId: 'a1', model: NEW });
  await step(b, agentEv('a1', NEW), U4);
  const cells = modLines(b.st, b.f.written).filter((x) => x.component === 'policy' && x.action === 'cell' && x.agent === 'a1');
  assert.equal(cells.length, 1);
  assert.equal(cells[0].cell.class, 'r05');
  // the card file holds it after the session
  await end(b);
  const c = readCard(b);
  assert.equal(c.card.status, 'validated');
  assert.equal(mc.cardFacts(c).class, 'r05');
});

test('FF the per-measure fallback (the seam forces per-request closes off): one equation per measure, the same learning, and no session.usage read at a step', async () => {
  await withoutPerStep(async () => {
    const b = boot();
    await start(b);
    await turn(b, U1);
    const before = b.f.calls['session.usage'] || 0;
    await turn(b, U2);
    assert.deepEqual(kinds(b), ['learned']);
    await turn(b, U3);
    assert.deepEqual(kinds(b), ['learned', 'validated']);
    assert.equal(b.st.cfg.models[NEW].class, 'r05');
    assert.equal(b.f.calls['session.usage'] || 0, before, 'the figure came with the measures only');
  });
});

test('FF a measure after a per-request close adds nothing: the default does not read a step\'s figure twice, and a turn of several requests closes at each', async () => {
  const b = boot();
  await start(b);
  await step(b, mainEv(NEW, 0), U1);
  assert.equal(b.st.cardAcc.rows.length, 0, 'closed at the request');
  assert.equal(b.st.cardAcc.lastUsd, b.fig.usd);
  await step(b, mainEv(NEW, 1), U2);
  assert.deepEqual(kinds(b), ['learned'], 'two requests of one turn are two equations');
  await measure(b, { usd: b.fig.usd });
  assert.deepEqual(kinds(b), ['learned']);
});

test('FF overlapping loops fall back to the measure close: the first request to end leaves its row, the last to end closes one interval of both', async () => {
  const b = boot();
  await start(b);
  b.fig.usd += usdOf(U1);
  const a = open(b, mainEv(NEW, 0), U1);
  b.fig.usd += usdOf(U2);
  const c = open(b, agentEv('a9', NEW, 0), U2);
  await settle();
  assert.equal(b.st.cardAcc.inFlight, 2);
  await a.finish();
  assert.equal(b.st.cardAcc.rows.length, 1);
  assert.equal(b.st.cardAcc.lastUsd, 0, 'not closed while another request is in flight');
  await c.finish();
  assert.equal(b.st.cardAcc.inFlight, 0);
  assert.equal(b.st.cardAcc.rows.length, 0);
  assert.equal(b.st.cardAcc.lastUsd, b.fig.usd, 'one interval of both rows');
  assert.deepEqual(kinds(b), []);
  await turn(b, U3);
  assert.deepEqual(kinds(b), ['learned'], 'the overlapped pair counted as one equation');
  await turn(b, U4);
  assert.deepEqual(kinds(b), ['learned', 'validated', 'class']); // F2: the first class is an event
});

// ---------------------------------------------------------------- what is not used

// i1 = U1 (clean), the marked interval i2 = U2, then i3 = U3: with the marker `learned` comes only at i3.
async function markedScenario(marker, { perStep = true } = {}) {
  const run = async () => {
    const b = boot();
    await start(b);
    await turn(b, U1);
    await marker(b);
    assert.deepEqual(kinds(b), [], 'nothing learned from the marked interval');
    await turn(b, U3);
    assert.deepEqual(kinds(b), ['learned'], 'the interval after it is clean again');
    assert.equal(b.st.cardAcc.unclean, null);
    return b;
  };
  if (perStep) return run();
  let out;
  await withoutPerStep(async () => {
    out = await run();
  });
  return out;
}

test('FF unclean: a request with server-side tools is not used', async () => {
  await markedScenario(async (b) => {
    // no measure here: the next request's own close must be the one that drops the rows' unexplained cost
    await step(b, mainEv(NEW, 50), U2, { extra: { serverToolUses: [{ name: 'web_search' }] } });
    assert.equal(b.st.cardAcc.unclean, 'server-tools');
    b.fig.usd += 0.0005; // the tool's own charge, in no row
    await step(b, mainEv(NEW, 51), U2);
  });
});

test('FF unclean: a request that threw (the figure holds its cost), and one that came back without usage, are not used', async () => {
  await markedScenario(async (b) => {
    b.fig.usd += usdOf(U2);
    await open(b, mainEv(NEW, 50), U2, { boom: true }).finish();
    await step(b, mainEv(NEW, 51), U2);
  });
  await markedScenario(async (b) => {
    b.fig.usd += usdOf(U2);
    await step(b, mainEv(NEW, 50), null, { noCost: true });
    await step(b, mainEv(NEW, 51), U2);
  });
});

test('FF unclean: a compaction (any trigger) is not used', async () => {
  await markedScenario(async (b) => {
    b.fig.usd += 0.5;
    await b.hooks['session.compact'](b.$, Object.freeze({ trigger: 'auto' }), async () => ({}));
    await settle();
    await step(b, mainEv(NEW, 50), U2);
  });
});

test('FF unclean: a keep-alive fork step and a keep-alive fire are not used', async () => {
  await markedScenario(async (b) => {
    mod.kaStateForTest().forks.set('fk1', { requests: 0, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, resolve() {} });
    await step(b, agentEv('fk1', NEW), U2);
    assert.equal(b.st.cardAcc.rows.length, 0, 'the fork\'s request is no row');
    await step(b, mainEv(NEW, 51), U2);
  });
  await markedScenario(async (b) => {
    mod.kaStateForTest().idles.set('main', { key: 'k1' });
    b.fig.usd += 0.25;
    await mod.kaFireForTest(b.$, 'main');
    await settle();
    await step(b, mainEv(NEW, 51), U2);
  });
});

// L2 (was: "a measure while a request is in flight drops that interval and the next one, and no more"; the carry rule
// dropped intervals that agreed with the list once paired with the in-flight request's measure): a measure with a
// request in flight and no row yet moves nothing and marks nothing; the request's own measure closes ONE interval.
test('FF L2 a measure while a request is in flight with no row yet is deferred (no baseline move, no marker); the request\'s own measure gives one clean interval with the right sum', async () => {
  await withoutPerStep(async () => {
    const b = boot();
    await start(b);
    await turn(b, U1);
    const base = b.st.cardAcc.lastUsd;
    b.fig.usd += usdOf(U2) / 2; // the request's input is counted when its response begins
    const h = open(b, mainEv(NEW, 60), U2);
    await settle();
    await measure(b, { usd: b.fig.usd });
    assert.equal(b.st.cardAcc.carryUnclean, false, 'no marker');
    assert.equal(b.st.cardAcc.unclean, null);
    assert.equal(b.st.cardAcc.lastUsd, base, 'the baseline did not move');
    assert.equal(b.st.cardAcc.deferred, 1, 'counted');
    b.fig.usd += usdOf(U2) / 2;
    await h.finish();
    await measure(b, { usd: b.fig.usd });
    assert.deepEqual(kinds(b), ['learned'], 'U1 and the whole of U2 (the two halves summed) are the two clean intervals');
    assert.ok(Math.abs(learnedOf(b).in - 3) < 1e-6 && Math.abs(learnedOf(b).cr - 0.15) < 1e-6, JSON.stringify(learnedOf(b)));
    assert.equal(b.st.cardAcc.lastUsd, b.fig.usd);
  });
});

test('REG L2 rows that exist with a request in flight keep the old rule: that interval and the next one are not used', async () => {
  await withoutPerStep(async () => {
    const b = boot();
    await start(b);
    await turn(b, U1);
    // request A is done (its row waits), request B is in flight when the measure comes
    await step(b, mainEv(NEW, 70), U2);
    assert.equal(b.st.cardAcc.rows.length, 1);
    b.fig.usd += usdOf(U3) / 2;
    const h = open(b, mainEv(NEW, 71), U3);
    await settle();
    await measure(b, { usd: b.fig.usd });
    assert.equal(b.st.cardAcc.carryUnclean, true);
    assert.ok(!b.st.cardAcc.deferred, 'nothing deferred: the interval had rows');
    b.fig.usd += usdOf(U3) / 2;
    await h.finish();
    await measure(b, { usd: b.fig.usd });
    assert.equal(b.st.cardAcc.carryUnclean, false, 'only the next interval is lost');
    assert.deepEqual(kinds(b), [], 'neither interval was used');
    await turn(b, U4);
    assert.deepEqual(kinds(b), ['learned']);
  });
});

test('FF unclean: more than 64 requests in one interval are not used', async () => {
  await markedScenario(async (b) => {
    for (let i = 0; i < 65; i++) await step(b, mainEv(NEW, 100 + i), u(1, 1, 190, 1));
    assert.equal(b.st.cardAcc.unclean, 'too-many');
    await measure(b, { usd: b.fig.usd });
  }, { perStep: false });
});

test('FF a figure that goes down, or is absent, learns nothing and throws nothing; the next clean intervals learn again', async () => {
  const b = boot();
  await start(b);
  await turn(b, U1);
  b.fig.usd *= 0.1; // the figure went down (a reset, another session)
  await turn(b, U2);
  assert.deepEqual(kinds(b), []);
  b.fig.absent = true;
  await turn(b, U3);
  assert.deepEqual(kinds(b), [], 'an absent figure: nothing learned');
  assert.equal(b.st.cardAcc.rows.length, 0);
  assert.equal(b.st.cardAcc.lastUsd, null, 'no baseline until a figure comes back');
  b.fig.absent = false;
  await turn(b, U4);
  assert.deepEqual(kinds(b), [], 'the first figure after a gap is only the new baseline');
  await turn(b, U5);
  assert.deepEqual(kinds(b), ['learned'], 'U1 and U5 are the two clean intervals');
});

test('FF a measure without a cost figure, or with a hostile one, resets and throws nothing (per-measure fallback)', async () => {
  await withoutPerStep(async () => {
    const b = boot();
    await start(b);
    await step(b, mainEv(NEW, 0), U1);
    await measure(b, undefined);
    assert.equal(b.st.cardAcc.rows.length, 0);
    for (const bad of ['x', { usd: NaN }, { usd: -1 }, { usd: 'a' }, { usd: Infinity }, null, 7]) {
      await step(b, mainEv(NEW, 1), U2, { noCost: true });
      await measure(b, bad);
    }
    await b.hooks['session.measure'](b.$, Object.freeze({ changed: 5, cost: { usd: 1 } }), async (x) => x);
    await b.hooks['session.measure'](b.$, undefined, async (x) => x);
    assert.deepEqual(kinds(b), []);
  });
});

test('FF two unknown models in one interval: the interval is skipped (one model per equation)', async () => {
  await withoutPerStep(async () => {
    const b = boot();
    await start(b);
    await step(b, mainEv(NEW, 0), U1);
    await step(b, mainEv(OTHER, 1), U2);
    await measure(b, { usd: b.fig.usd });
    assert.equal(learnedOf(b, NEW), null);
    assert.equal(learnedOf(b, OTHER), null);
    await step(b, mainEv(NEW, 2), U3);
    await measure(b, { usd: b.fig.usd });
    await step(b, mainEv(NEW, 3), U4);
    await measure(b, { usd: b.fig.usd });
    assert.deepEqual(kinds(b), ['learned'], 'one model alone teaches');
    assert.equal(evs(b, 'learned')[0].key, NEW);
  });
});

// ---------------------------------------------------------------- Claude Code does not price it

test('FF hasUnknownPrice at the model\'s first interval: cc-default, no class, no price, nothing else learned', async () => {
  const b = boot();
  await start(b);
  b.fig.unk = true;
  await turn(b, U1);
  await turn(b, U2);
  await turn(b, U3);
  assert.ok(evs(b, 'cc-default').length === 1, kinds(b).join());
  assert.equal(evs(b, 'cc-default')[0].why, 'hasUnknownPrice');
  assert.equal(b.st.cfg.models[NEW], undefined, 'class stays unknown');
  assert.equal(b.st.cfg.stats.pricesPerMTok[NEW], undefined, 'no price');
  assert.equal(evs(b, 'validated').length, 0);
  const lc = learnedOf(b);
  assert.ok(lc === null || lc.source === 'cc-default', JSON.stringify(lc));
  await end(b);
  const c = readCard(b);
  assert.equal(mc.cardFacts(c).class, null);
  assert.equal(mc.effective(c, { now: T0, ccVersion: '2.1.330' }) === 'fresh', false);
});

test('REG (passes before: nothing learned at all) a model Claude Code has no label for ("unknown-model") is cc-default from the first interval; nothing is learned from it', async () => {
  const b = boot({ modelLabel: undefined });
  await start(b);
  await turn(b, U1);
  await turn(b, U2);
  await turn(b, U3);
  assert.equal(b.st.cfg.models[NEW], undefined);
  assert.equal(evs(b, 'validated').length, 0);
});

// F4 (fix round 6; was: `learned` at the interval in which the flag appeared): that interval holds the unpriced request's
// cost, so nothing is learned from it; the next clean interval (flag still up, this model seen priced) learns.
test('FF the flag from another (unobserved) model after this model was priced does not stop this model learning, from the next clean interval on', async () => {
  const b = boot();
  await start(b);
  await turn(b, U1);
  b.fig.unk = true;
  await turn(b, U2);
  assert.deepEqual(kinds(b), []);
  await turn(b, U3);
  assert.deepEqual(kinds(b), ['learned']);
  assert.equal(evs(b, 'cc-default').length, 0);
});

// ---------------------------------------------------------------- the user's entries and the seeds

test('FF I5: the user\'s models entry wins over what is learned; the user\'s price entry means nothing is learned for the key', async () => {
  const cls = boot({ files: { '/data/config.json': JSON.stringify({ version: 2, models: { [NEW]: { class: 'r10' } } }) } });
  await start(cls);
  for (const x of [U1, U2, U3, U4]) await turn(cls, x);
  assert.equal(learnedOf(cls).status, 'validated', 'the card itself is learned');
  assert.equal(cls.st.cfg.models[NEW].class, 'r10');
  assert.equal(cls.st.cfg.models[NEW].source, 'user');
  const price = { input: 1, output: 5, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1 };
  const usr = boot({ files: { '/data/config.json': JSON.stringify({ version: 2, stats: { pricesPerMTok: { [NEW]: price } } }) } });
  await start(usr);
  for (const x of [U1, U2, U3, U4]) await turn(usr, x);
  assert.equal(learnedOf(usr), null, 'a priced key teaches nothing');
  assert.deepEqual(usr.st.cfg.stats.pricesPerMTok[NEW], price);
  assert.equal(usr.st.cfg.models[NEW], undefined);
});

test('FF a seed model whose figure follows its seed: `seed-confirmed` for the Claude Code version, no learned card', async () => {
  const b = boot({ model: 'claude-haiku-5-5', modelLabel: 'Haiku 5.5' });
  await start(b);
  const seed = { in: 0.1, w1: 0.2, cr: 0.01, out: 0.5 };
  b.fig.usd += usdOf(U1, seed);
  await step(b, mainEv('claude-haiku-5-5', 0), U1, { noCost: true });
  assert.deepEqual(kinds(b), ['seed-confirmed']);
  assert.equal(evs(b, 'seed-confirmed')[0].ccVersion, '2.1.330');
  for (const x of [U2, U3]) {
    b.fig.usd += usdOf(x, seed);
    await step(b, mainEv('claude-haiku-5-5', 1), x, { noCost: true });
  }
  const c = b.st.cards.get('claude-haiku-5-5');
  assert.equal(typeof c.seedOk['2.1.330'], 'number');
  assert.equal(c.card, null, 'no learned card for a confirmed seed');
  assert.equal(b.st.cfg.models['claude-haiku-5-5'].class, 'r10', 'nothing changes for a known model');
});

// ---------------------------------------------------------------- the events, and failing open

test('FF events: category model-card, numbers and enum words and the clipped id only, at most one of each kind per key per load', async () => {
  const b = boot();
  await start(b);
  for (const x of [U1, U2, U3, U4, U5, U1, U2]) await turn(b, x);
  const all = evs(b);
  assert.ok(all.length >= 2);
  const seen = new Set();
  for (const x of all) {
    const tag = `${x.action}|${x.key}`;
    assert.equal(seen.has(tag), false, `${tag} twice`);
    seen.add(tag);
    for (const [k, v] of Object.entries(x)) {
      if (['ts', 'session', 'agent', 'agentType', 'component', 'action'].includes(k)) continue;
      if (x.action === 'learned' && k === 'class' && v === null) continue; // L4d (was: always a word): no class before validated
      assert.ok((typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= 64 && !/[\\/ ]/.test(v)), `${k}=${JSON.stringify(v)}`);
      assert.equal(/usd|dollar|path|prompt|text/i.test(k), false, k);
    }
  }
  assert.deepEqual(Object.keys(evs(b, 'learned')[0]).filter((k) => !['ts', 'session', 'agent', 'agentType', 'component', 'action'].includes(k)).sort(), ['class', 'key', 'n', 'readShare']);
  assert.equal(JSON.stringify(b.st.cardAcc).includes('$'), false, 'no `$` in the state');
});

test('FF fail open: a figure read that throws, rejects, hangs or lies changes nothing for the step, and nothing is learned from it', async () => {
  for (const mode of ['throw', 'reject', 'hang', 'garbage']) {
    const b = boot();
    await start(b);
    await turn(b, U1);
    b.$ = instant(breakMethod(b.$, 'session.usage', mode));
    b.fig.usd += usdOf(U2);
    const h = open(b, mainEv(NEW, 70), U2);
    await settle();
    const r = await h.finish();
    assert.equal(r.stopReason, 'end_turn', mode);
    assert.equal(r.usage, U2, mode);
    assert.deepEqual(kinds(b), [], mode);
    assert.equal(b.st.cardAcc.rows.length, 1, `${mode}: the row waits for the next close`);
  }
});

test('REG (passes before: no learner) a learner that throws changes nothing: the step and the measure still return as before', async () => {
  const b = boot();
  await start(b);
  const seen = b.st.cards;
  b.st.cards = null; // the library gets nonsense: every call fails open
  await turn(b, U1);
  await turn(b, U2);
  const r = await step(b, mainEv(NEW, 5), U3);
  assert.equal(r.stopReason, 'end_turn');
  b.st.cards = seen;
});

// ---------------------------------------------------------------- live-check fixes (L1, L4b)

// the figure rises by `mult` times the list cost of the request: mult != 1 is a cost no row explains (or a cheaper one)
async function skewed(b, usage, mult) {
  b.T.now += 10000; // the mirror writes at most every 2 s of the injected clock
  b.fig.usd += usdOf(usage) * (mult - 1);
  await turn(b, usage);
}

test('REG (passes before when no write lands between the contest and the next close) L1 the live sequence: a card contested in memory is not undone by the provisional card on disk (the mirror\'s read-merge-write): learning restarts and ends validated at the true price', async () => {
  const b = boot();
  await start(b);
  await skewed(b, U1, 1);
  await skewed(b, U2, 1);
  assert.equal(learnedOf(b).status, 'provisional');
  // an unexplained extra cost, and cheaper ones: four misses, one of them negative (the provisional card, with its
  // misses so far, reaches the disk at the next request's write: the live case)
  for (const [x, m] of [[U3, 0.6], [U4, 1.8], [U5, 0.5]]) await skewed(b, x, m);
  assert.equal(readCard(b).card.status, 'provisional', 'the provisional card with its misses is on the disk');
  assert.equal(readCard(b).missRun, 2);
  await skewed(b, U1, 2.2);
  assert.equal(b.st.cards.get(NEW).card.status, 'contested');
  // the next request's write merges the contested card in memory with the provisional one on the disk
  await skewed(b, U2, 1);
  assert.equal(b.st.cards.get(NEW).card.status, 'contested', 'the mirror did not put the old provisional card back');
  assert.equal(b.st.cards.get(NEW).missRun, 0);
  assert.equal(b.st.cards.get(NEW).pending.length, 1, 'only the clean interval since the contest');
  // the next clean interval completes the pair: a fresh fit, a third validates it
  await skewed(b, U3, 1);
  assert.equal(b.st.cards.get(NEW).card.status, 'provisional');
  assert.ok(Math.abs(learnedOf(b).in - 3) < 1e-6 && Math.abs(learnedOf(b).cr - 0.15) < 1e-6, JSON.stringify(learnedOf(b)));
  await skewed(b, U4, 1);
  assert.equal(learnedOf(b).status, 'validated');
  assert.ok(Math.abs(learnedOf(b).out - 15) < 1e-6);
  assert.equal(b.st.cfg.models[NEW].class, 'r05');
  await end(b);
  assert.equal(readCard(b).card.status, 'validated');
});

test('FF L1 the mirror\'s write after a contest (read-merge-write with the provisional card on the disk) leaves the memory card contested', async () => {
  const b = boot();
  await start(b);
  await skewed(b, U1, 1);
  await skewed(b, U2, 1);
  for (const [x, m] of [[U3, 0.6], [U4, 1.8], [U5, 0.5]]) await skewed(b, x, m);
  assert.equal(readCard(b).card.status, 'provisional', 'the disk holds the provisional card with its misses');
  await skewed(b, U1, 2.2);
  assert.equal(b.st.cards.get(NEW).card.status, 'contested');
  await end(b); // the forced write: no interval closes while it merges
  assert.equal(b.st.cards.get(NEW).card.status, 'contested', 'memory: the old provisional card did not come back');
  assert.equal(b.st.cards.get(NEW).missRun, 0);
  assert.equal(readCard(b).card.status, 'contested', 'disk: the newer contest was written');
  assert.deepEqual(readCard(b).pending, []);
});

test('FF L1 a later session starts from the contested card on disk, not from the old provisional one', async () => {
  const b = boot();
  await start(b);
  await skewed(b, U1, 1);
  await skewed(b, U2, 1);
  for (const [x, m] of [[U3, 0.6], [U4, 1.8], [U5, 0.5], [U1, 2.2]]) await skewed(b, x, m);
  await end(b);
  const disk = readCard(b);
  assert.equal(disk.card.status, 'contested');
  const b2 = boot({ files: { [fileOf(NEW)]: b.f.written[fileOf(NEW)] } });
  await start(b2);
  await skewed(b2, U1, 1);
  await skewed(b2, U2, 1);
  assert.equal(learnedOf(b2).status, 'provisional', 'learning restarted from request 1 of the new session');
  assert.ok(Math.abs(learnedOf(b2).in - 3) < 1e-6);
});

test('FF L4b the repeats the one-per-kind-per-key dedup leaves out are counted on the next event of that kind (a number only)', async () => {
  const b = boot();
  await start(b);
  await skewed(b, U1, 1);
  await skewed(b, U2, 1);
  assert.deepEqual(kinds(b), ['learned']);
  for (const [x, m] of [[U3, 0.6], [U4, 1.8], [U5, 0.5], [U1, 2.2]]) await skewed(b, x, m);
  assert.deepEqual(kinds(b), ['learned', 'contested']);
  await skewed(b, U2, 1);
  await skewed(b, U3, 1); // `learned` again for the same key: left out, counted
  assert.deepEqual(kinds(b), ['learned', 'contested'], 'still one of each');
  assert.equal(evs(b, 'learned')[0].count, undefined, 'the first event carries no count');
  // the next `learned` event, of another key, carries the number left out
  // (F15, fix round 6: a model is learned only when Claude Code was seen to know it: this one has a window and a label)
  mc.observeStart(b.st.cards, { model: OTHER, window: 1000000, source: 'model-default', label: 'present' }, { now: T0 + 5000, ccVersion: '2.1.330' });
  await runSpawn(b.hooks, b.$, Object.freeze({ tool_use_id: 'tu9', subagentType: 'general-purpose', prompt: 'x', description: 'd' }), { agentId: 'a2', model: OTHER });
  await step(b, agentEv('a2', OTHER, 0), U1);
  await step(b, agentEv('a2', OTHER, 1), U2);
  const l = evs(b, 'learned');
  assert.equal(l.length, 2);
  assert.equal(l[1].key, OTHER);
  assert.equal(l[1].count, 1);
  assert.equal(b.st.cardMeta.suppressed.has('learned'), false, 'the count restarts');
});

test('REG static: the learner adds no environment read and no write of effort, thinking or model', () => {
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  for (const m of src.matchAll(/\$\.env\.(get|set)\(([^)]*)\)/g)) assert.match(m[2], /^'[A-Z_0-9]+'/, m[0]);
  assert.equal(/\$\.env\.get\('(ANTHROPIC_|CLAUDE_CODE_USE_)/.test(src), false);
  const learner = src.slice(src.indexOf('function cardClose'), src.indexOf('function cardClose') + 6000);
  assert.ok(learner.length > 100, 'the learner is in the source');
  assert.equal(/\.env\.|setEffort|\.effort\s*=|thinking\s*=/.test(learner), false);
});

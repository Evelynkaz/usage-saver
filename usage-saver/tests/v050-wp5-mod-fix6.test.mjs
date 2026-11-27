// 0.5.0 WP5, fix round 6 (review of rounds 4a + 4b: F1-F15). The mod's card code: what is learned, when,
// and what is never learned. Time is virtual (the mod's injectable clock); the deadline tests use timers that fire at the
// next turn of the event loop or that the test holds and fires itself, never a real delay. Every figure the fake gives is
// built from the list card R05, so a fit that is right gives its read share 0.05 (class r05).
// FF = fails first on the tree before the round (run on a scratch copy of snapshot 21 with this file); REG = passes before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../hooks/mod.mjs';
import * as mc from '../lib/modelcard.mjs';
import * as ledger from '../lib/ledger.mjs';
import { DEFAULTS } from './helpers.mjs';
import { fake, capture, runStart, modLines } from './mod-fake.mjs';

const T0 = Date.UTC(2026, 10, 27);
const DATA = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const headless = Object.freeze({ cwd: '/w', surface: null, isInteractive: false });
const NEW = 'claude-newmodel-x';
const OTHER = 'claude-othermodel-2';
const R05 = { in: 3, w1: 6, cr: 0.15, out: 15 };
const MODELS = '/data/models/';
const fileOf = (key) => `${MODELS}${mc.cardFileName(key)}`;
const OFF = { '/data/config.json': JSON.stringify({ version: 2, profile: 'off' }) };
const CTX = { now: T0, ccVersion: '2.1.330' };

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
const end = async (b, reason = 'exit') => {
  await b.hooks['session.end'](b.$, { reason, sessionId: 'sess-1' }, async (x) => x);
  await settle();
};
const u = (inp, cw1, cr, out) => ({ input_tokens: inp, output_tokens: out, cache_read_input_tokens: cr, cache_creation_input_tokens: cw1, ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: cw1 });
// a response that does not split its cache write between the lifetimes
const un = (inp, cw, cr, out) => ({ input_tokens: inp, output_tokens: out, cache_read_input_tokens: cr, cache_creation_input_tokens: cw, ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 });
const usdOf = (x, p = R05) => (x.input_tokens * p.in + x.ephemeral_1h_input_tokens * p.w1 + x.cache_read_input_tokens * p.cr + x.output_tokens * p.out) / 1e6;
// Claude Code prices an unsplit write at the session's lifetime (1h here)
const usdUnsplit = (x) => usdOf({ ...x, ephemeral_1h_input_tokens: x.cache_creation_input_tokens });
const U1 = u(10, 12000, 0, 200);
const U2 = u(10, 500, 12000, 300);
const U3 = u(20, 800, 12500, 150);
const U4 = u(5, 100, 13300, 50);
const U5 = u(5, 100, 13400, 50);
const mainEv = (model, i = 0) => Object.freeze({ turnId: 't1', index: i, model, effort: 'medium', messageCount: 3 + i });
const agentEv = (id, model, i = 0) => Object.freeze({ turnId: `t-${id}`, index: i, model, effort: 'low', messageCount: 4 + i, agentId: id });
let seq = 100;

function open(b, e, usage, { extra = {} } = {}) {
  let release = null;
  const gate = new Promise((r) => (release = r));
  const result = { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage, ...extra };
  const next = async function* () {
    await gate;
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
    p,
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
const figureNow = (b) => ({ usd: b.fig.usd, hasUnknownPrice: b.fig.unk });
async function turn(b, usage, model = NEW, opt = {}) {
  await step(b, mainEv(model, seq++), usage, opt);
  await measure(b, b.fig.absent ? undefined : figureNow(b));
}
const evs = (b, kind) => modLines(b.st, b.f.written).filter((x) => x.component === 'model-card' && (kind === undefined || x.action === kind));
const kinds = (b) => evs(b).map((x) => x.action);
const learnedOf = (b, key = NEW) => (b.st.cards.get(key) && b.st.cards.get(key).card) || null;
const cardText = (c) => mc.serializeCard(c);
// A validated card as the learner leaves it (the version and the time are the fake's).
function learnedCard(raw, prices = { in: 3, w5: 3.75, w1: 6, cr: 0.15, out: 15 }) {
  const c = mc.emptyCard(raw, CTX);
  c.card = { ...prices, fit: 'tied', status: 'validated', source: 'cc-cost', n: 5, maxResidual: 1e-15, inferred: ['w5'], validatedAt: T0, ccVersion: '2.1.330', fitMaxPrompt: 40000 };
  c.class = { value: mc.classOf(prices.cr / prices.in), readShare: prices.cr / prices.in, at: T0 };
  c.ccKnows = { window: true, price: true, label: true };
  return c;
}
// `$` whose first `session.usage` read fails (no start observation); later reads work.
function usageFailsOnce($) {
  let n = 0;
  const real = $.session.usage;
  return { ...$, session: { ...$.session, usage: (...a) => (n++ === 0 ? Promise.reject(new Error('no start reading')) : real(...a)) } };
}
// `$` whose read of a card file fails with `read` (an error code) and whose listing of the card folder fails when `list`.
function brokenCards($, { read = null, list = false }) {
  const norm = (p) => String(p).replace(/\\/g, '/');
  const realRead = $.fs.read;
  const realList = $.fs.list;
  return {
    ...$,
    fs: {
      ...$.fs,
      read: (p, ...r) => (read && norm(p).startsWith(MODELS) ? Promise.reject(Object.assign(new Error(`${read} chaos`), { code: read })) : realRead(p, ...r)),
      list: (p, ...r) => (list && norm(p).replace(/\/$/, '') === '/data/models' ? Promise.reject(new Error('list chaos')) : realList(p, ...r)),
    },
  };
}
const positive = (b, key) => mc.observeStart(b.st.cards, { model: key, window: 1000000, source: 'model-default', label: 'present' }, CTX);

// ---------------------------------------------------------------- F1 / F15: nothing is fitted unless Claude Code positively knows the model

test('FF F1 profile off: the start is observed into the card only (plan.observed stays null); a model Claude Code has no name for learns nothing from another model\'s rates', async () => {
  const b = boot({ files: OFF, windowSource: 'unknown-model', modelLabel: undefined });
  await start(b);
  assert.equal(b.st.sessionPlan.observed, null, 'the window package sees no observation under profile off');
  for (const x of [U1, U2, U3, U4]) await turn(b, x);
  const c = b.st.cards.get(NEW);
  assert.ok(c, 'a card of the session model');
  assert.equal(c.ccKnows.window, false, 'the start observation was made');
  assert.equal(c.ccKnows.label, false);
  assert.equal(learnedOf(b), null, 'nothing learned from a default rate');
  assert.equal(evs(b, 'learned').length, 0);
  await end(b);
  assert.equal(b.f.written[fileOf(NEW)] === undefined || mc.parseCard(b.f.written[fileOf(NEW)]).card === null, true, 'no fitted card on disk');
});

test('FF F1 profile off: a model Claude Code names is observed (window, label) and learns as under any profile', async () => {
  const b = boot({ files: OFF });
  await start(b);
  assert.equal(b.st.sessionPlan.observed, null);
  assert.equal(b.f.calls['session.usage'], 1, 'one start reading');
  const c = b.st.cards.get(NEW);
  assert.ok(c && c.ccKnows.window === true && c.ccKnows.label === true, JSON.stringify(c && c.ccKnows));
  for (const x of [U1, U2, U3, U4]) await turn(b, x);
  assert.equal(learnedOf(b).status, 'validated');
});

test('FF F15 a session model with no start observation is not learned: its intervals are kept out as cc-unknown', async () => {
  const b = boot();
  b.$ = usageFailsOnce(b.$);
  await start(b);
  assert.equal(b.st.sessionPlan.observed, null);
  for (const x of [U1, U2, U3, U4, U5]) await turn(b, x);
  assert.equal(learnedOf(b), null);
  assert.deepEqual(kinds(b), []);
  assert.ok(b.st.cardAcc.kept['cc-unknown'] > 0, JSON.stringify(b.st.cardAcc.kept));
});

// Fix round 5b R1 (changed: "an agent-only model learns when its window was observed from agent.list, and does not when none
// was" -> "an agent-only UNKNOWN model is never fitted, with or without a window the engine listed"): Claude Code reports a
// window for ANY id, so an agent's window is no sign that it knows the model.
test('R1 an agent-only UNKNOWN model is never fitted, with or without a window the engine listed: no card, kept out as cc-unknown', async () => {
  const agents = [{ id: 'a1', model: OTHER, type: 'general-purpose', status: 'running', contextWindowSize: 1000000, kind: 'subagent' }];
  const run = async (withWindow) => {
    const b = boot({ agents });
    await start(b);
    if (withWindow) ledger.noteList(mod.lifeStateForTest().ledger, agents, b.T.now);
    const xs = [U1, U2, U3, U4, U5];
    for (let i = 0; i < xs.length; i++) await step(b, agentEv('a1', OTHER, i), xs[i]);
    return b;
  };
  for (const withWindow of [true, false]) {
    const b = await run(withWindow);
    assert.equal(learnedOf(b, OTHER), null, `no card, window listed: ${withWindow}`);
    assert.ok(b.st.cardAcc.kept['cc-unknown'] > 0, JSON.stringify(b.st.cardAcc.kept));
  }
});

test('R1 an agent-only KNOWN model (a Sonnet 5.5 subagent under another main model) is seed-confirmed: its price is in the shipped table and Claude Code priced it', async () => {
  const SON = 'claude-sonnet-5-5';
  const S = { in: 2, w1: 4, cr: 0.1, out: 10 };
  const agents = [{ id: 'a1', model: SON, type: 'general-purpose', status: 'running', kind: 'subagent' }];
  const b = boot({ agents });
  await start(b);
  const xs = [U1, U2, U3, U4, U5];
  for (let i = 0; i < xs.length; i++) {
    b.fig.usd += usdOf(xs[i], S);
    await step(b, agentEv('a1', SON, i), xs[i], { noCost: true });
  }
  assert.equal(b.st.cardAcc.kept['cc-unknown'] || 0, 0, JSON.stringify(b.st.cardAcc.kept));
  assert.ok(kinds(b).includes('seed-confirmed'), JSON.stringify(kinds(b)));
});

// Learner R1b: "known to Claude Code by its price" is an exact key of the SHIPPED table, not a containment match and not a
// price the user added.
test('R1b an agent-only id that merely CONTAINS a shipped id (corp-claude-sonnet-5-5, claude-sonnet-5-5-finetune) with ccKnows.price true is not known: no card, cc-unknown', async () => {
  for (const id of ['corp-claude-sonnet-5-5', 'claude-sonnet-5-5-finetune', 'my-claude-opus-5-5']) {
    const c = mc.emptyCard(id, CTX);
    c.ccKnows = { window: null, price: true, label: null };
    const agents = [{ id: 'a1', model: id, type: 'general-purpose', status: 'running', kind: 'subagent' }];
    const b = boot({ agents, files: { [fileOf(id)]: cardText(c) } });
    await start(b);
    const xs = [U1, U2, U3, U4, U5];
    for (let i = 0; i < xs.length; i++) await step(b, agentEv('a1', id, i), xs[i]);
    assert.equal(learnedOf(b, id), null, `no card for ${id}`);
    assert.ok(b.st.cardAcc.kept['cc-unknown'] > 0, `${id} ${JSON.stringify(b.st.cardAcc.kept)}`);
  }
});

test('R1b a price entry the USER added for an unknown id does not make it known', async () => {
  const c = mc.emptyCard(OTHER, CTX);
  c.ccKnows = { window: null, price: true, label: null };
  const own = { input: 3, output: 15, cacheWrite5m: 3.75, cacheWrite1h: 6, cacheRead: 0.3 };
  const files = { [fileOf(OTHER)]: cardText(c), '/data/config.json': JSON.stringify({ version: 2, stats: { pricesPerMTok: { [OTHER]: own } } }) };
  const agents = [{ id: 'a1', model: OTHER, type: 'general-purpose', status: 'running', kind: 'subagent' }];
  const b = boot({ agents, files });
  await start(b);
  const xs = [U1, U2, U3, U4, U5];
  for (let i = 0; i < xs.length; i++) await step(b, agentEv('a1', OTHER, i), xs[i]);
  assert.equal(learnedOf(b, OTHER), null, 'no card');
  assert.ok(b.st.cardAcc.kept['cc-unknown'] > 0, JSON.stringify(b.st.cardAcc.kept));
});

test('R1 an agent-only unknown id whose STORED card carries label true from an earlier main session still learns', async () => {
  const c = mc.emptyCard(OTHER, CTX);
  c.ccKnows = { window: null, price: null, label: true };
  const agents = [{ id: 'a1', model: OTHER, type: 'general-purpose', status: 'running', kind: 'subagent' }];
  const b = boot({ agents, files: { [fileOf(OTHER)]: cardText(c) } });
  await start(b);
  const xs = [U1, U2, U3, U4, U5];
  for (let i = 0; i < xs.length; i++) await step(b, agentEv('a1', OTHER, i), xs[i]);
  assert.ok(learnedOf(b, OTHER), 'learned');
  assert.equal(b.st.cardAcc.kept['cc-unknown'] || 0, 0);
});

// ---------------------------------------------------------------- F2: the class event

test('FF F2 a card whose validation first gives a model a class: one `class` event (from unknown to r05, source learned)', async () => {
  const b = boot();
  await start(b);
  for (const x of [U1, U2, U3, U4]) await turn(b, x);
  await end(b);
  const cs = evs(b, 'class');
  assert.equal(cs.length, 1, kinds(b).join());
  assert.equal(cs[0].key, NEW);
  assert.equal(cs[0].from, 'unknown');
  assert.equal(cs[0].to, 'r05');
  assert.equal(cs[0].source, 'learned');
});

test('FF F2 a KNOWN model whose fresh validated card overrides the seed: its class change is an event too (card loaded from disk)', async () => {
  const H = 'claude-haiku-5-5';
  const seed = DEFAULTS.models[H].class;
  assert.notEqual(seed, 'r05');
  const b = boot({ model: H, modelLabel: 'Haiku 5.5', files: { [fileOf(H)]: cardText(learnedCard(H)) } });
  await start(b);
  assert.equal(b.st.cfg.models[H].class, 'r05');
  await end(b);
  const cs = evs(b, 'class');
  assert.equal(cs.length, 1, kinds(b).join());
  assert.deepEqual({ key: cs[0].key, from: cs[0].from, to: cs[0].to }, { key: H, from: seed, to: 'r05' });
});

// ---------------------------------------------------------------- F3: a compaction and a keep-alive fork are requests in flight

test('FF F3 a compaction in flight across two agent closes: neither interval is used, the rows wait, and only the clean intervals teach', async () => {
  const b = boot();
  await start(b);
  await turn(b, U1);
  let rel;
  const gate = new Promise((r) => (rel = r));
  const cp = b.hooks['session.compact'](b.$, Object.freeze({ trigger: 'auto' }), async () => {
    await gate;
    return {};
  });
  await settle();
  await step(b, agentEv('a1', NEW, 0), U2);
  b.fig.usd += 0.004; // the summary request's cost lands in the figure
  await step(b, agentEv('a1', NEW, 1), U3);
  assert.deepEqual(kinds(b), [], 'no interval holding the compaction\'s cost is used');
  assert.equal(b.st.cardAcc.rows.length, 2, 'both rows wait for a close with nothing in flight');
  rel();
  await cp;
  await settle();
  assert.equal(b.st.cardAcc.inFlight, 0);
  await measure(b, figureNow(b));
  assert.deepEqual(kinds(b), [], 'the interval with the compaction in it is dropped');
  await turn(b, U4);
  assert.deepEqual(kinds(b), ['learned']);
  assert.equal(learnedOf(b).n, 2, 'from the two clean intervals only');
});

test('FF F3 a keep-alive fork in flight across two agent closes: the same', async () => {
  const b = boot();
  await start(b);
  await turn(b, U1);
  mod.kaStateForTest().forks.set('fk1', { requests: 0, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, resolve() {} });
  const fk = open(b, agentEv('fk1', NEW), U5);
  await settle();
  await step(b, agentEv('a1', NEW, 0), U2);
  b.fig.usd += 0.004;
  await step(b, agentEv('a1', NEW, 1), U3);
  assert.deepEqual(kinds(b), []);
  assert.equal(b.st.cardAcc.rows.length, 2);
  await fk.finish();
  assert.equal(b.st.cardAcc.inFlight, 0);
  await measure(b, figureNow(b));
  await turn(b, U4);
  assert.deepEqual(kinds(b), ['learned']);
  assert.equal(learnedOf(b).n, 2);
});

// ---------------------------------------------------------------- F5: /clear and /resume start the figure over

test('FF F5 a resume (no session start) starts Claude Code\'s figure over: the accumulator\'s baseline, rows and markers go; the first figure of the new session is a baseline only', async () => {
  const b = boot();
  await start(b);
  await turn(b, U1);
  await end(b, 'resume');
  assert.equal(b.st.cardAcc.lastUsd, null);
  assert.deepEqual(b.st.cardAcc.rows, []);
  b.fig.usd = 5; // the resumed session's figure
  await step(b, mainEv(NEW, 900), U2, { noCost: true });
  b.fig.usd += usdOf(U2);
  await measure(b, figureNow(b));
  assert.deepEqual(kinds(b), [], 'no interval across the swap of figures');
  await turn(b, U4);
  assert.deepEqual(kinds(b), ['learned']);
  await end(b, 'clear');
  assert.equal(b.st.cardAcc.lastUsd, null);
});

test('REG F5 an exit does not reset, and a request in flight keeps its count over a clear', async () => {
  const b = boot();
  await start(b);
  await turn(b, U1);
  const h = open(b, mainEv(NEW, 901), U2);
  await settle();
  await end(b, 'clear');
  assert.equal(b.st.cardAcc.inFlight, 1);
  await h.finish();
  assert.equal(b.st.cardAcc.inFlight, 0);
});

// ---------------------------------------------------------------- F4: the interval in which the flag first appears

test('FF F4 the interval in which hasUnknownPrice first appears holds the unpriced request\'s cost: it is not learned from, the next clean one is', async () => {
  const b = boot();
  await start(b);
  await turn(b, U1);
  b.fig.unk = true;
  b.fig.usd += 0.002; // another model's request Claude Code could not price (no row)
  await turn(b, U2);
  assert.deepEqual(kinds(b), [], 'not this interval');
  assert.equal(evs(b, 'cc-default').length, 0);
  await turn(b, U3);
  assert.deepEqual(kinds(b), ['learned'], 'the next clean interval (the flag stays up; this model was seen priced)');
  assert.equal(learnedOf(b).n, 2);
});

// ---------------------------------------------------------------- F6: the per-request close never holds a request's result

test('FF F6 a hung figure read holds nothing: the step returns at once, and after the first timeout of that read the per-request closes are off for the load', async () => {
  const b = boot();
  await start(b);
  await turn(b, U1);
  const held = [];
  let reads = 0;
  const base = b.$;
  b.$ = {
    ...base,
    session: { ...base.session, usage: () => (reads++, new Promise(() => {})) },
    clock: { ...base.clock, after: (ms, fn) => {
      if (ms === 1000) {
        held.push(fn);
        return { cancel() {} };
      }
      if (ms >= 2000) return { cancel() {} };
      const t = setImmediate(fn);
      return { cancel: () => clearImmediate(t) };
    } },
  };
  b.fig.usd += usdOf(U2);
  const h = open(b, mainEv(NEW, 902), U2);
  let done = false;
  const p = h.finish().then((v) => {
    done = true;
    return v;
  });
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal(done, true, 'the result is back before the read\'s bound fired');
  assert.ok(reads >= 1, 'the read was made');
  for (const f of held.splice(0)) f();
  await p;
  await settle();
  const before = reads;
  b.fig.usd += usdOf(U3);
  await step(b, mainEv(NEW, 903), U3, { noCost: true });
  assert.equal(reads, before, 'no further per-request read after the timeout');
  // the per-measure close still works: its figure arrives with the event
  await measure(b, figureNow(b));
});

// ---------------------------------------------------------------- F7: one deadline for the engine version and the card

// answers after eight turns of the event loop (the instant timers of these tests fire at the next one)
const slowly = (fn) => new Promise((resolve) => {
  let n = 0;
  const tick = () => (++n >= 8 ? resolve(fn()) : setImmediate(tick));
  setImmediate(tick);
});

test('FF F7 the engine-version read and the card read share one deadline (one timer of the card budget, not two in turn)', async () => {
  const b = boot();
  const base = b.$;
  const ms = [];
  let calls = 0;
  b.$ = {
    ...base,
    // the first read (the card's, at the session's start) answers only after the deadline passed; the later one (the heartbeat's) at once
    session: { ...base.session, version: (...a) => (calls++ === 0 ? slowly(() => base.session.version(...a)) : base.session.version(...a)) },
    fs: { ...base.fs, read: (p, ...r) => (String(p).replace(/\\/g, '/').startsWith(MODELS) ? slowly(() => base.fs.read(p, ...r)) : base.fs.read(p, ...r)) },
    clock: { ...base.clock, after: (t, fn) => {
      ms.push(t);
      if (t >= 3000) return { cancel() {} };
      const h = setImmediate(fn);
      return { cancel: () => clearImmediate(h) };
    } },
  };
  await start(b);
  assert.equal(ms.filter((t) => t === 500).length, 1, JSON.stringify(ms));
});

// ---------------------------------------------------------------- F8: the start observation and the accumulator

test('FF F8a the start observation sets the baseline only when it is still null and no row is pending', async () => {
  const keep = boot();
  keep.st.cardAcc.lastUsd = 0.9;
  keep.fig.usd = 0.1;
  await start(keep);
  assert.equal(keep.st.cardAcc.lastUsd, 0.9, 'a baseline already set stays');
  const pend = boot();
  pend.st.cardAcc.rows.push({ key: NEW, in: 1, cw5: 0, cw1: 0, cr: 0, out: 1, prompt: 1 });
  pend.fig.usd = 0.1;
  await start(pend);
  assert.equal(pend.st.cardAcc.lastUsd, null, 'pending rows: no baseline from an earlier reading');
  assert.equal(pend.st.cardAcc.rows.length, 1);
  const fresh = boot();
  fresh.fig.usd = 0.1;
  await start(fresh);
  assert.equal(fresh.st.cardAcc.lastUsd, 0.1);
});

test('FF F8b a resumed session\'s sticky flag is seeded from the start observation: it is not blamed on the first interval\'s model', async () => {
  const b = boot({ fig: { usd: 0.3, unk: true, absent: false } });
  await start(b);
  assert.equal(b.st.cardAcc.lastUnknown, true);
  await turn(b, U1);
  await turn(b, U2);
  assert.equal(evs(b, 'cc-default').length, 0, kinds(b).join());
  assert.equal(b.st.cards.get(NEW).ccKnows.price, null, 'neither priced nor unpriced yet');
  assert.equal(learnedOf(b), null);
});

// ---------------------------------------------------------------- F9: a request cut short is no row

test('FF F9 a request whose stop reason is not a usage-complete one (an estimated output) marks the interval unclean and is no row', async () => {
  const b = boot();
  await start(b);
  await turn(b, U1);
  await turn(b, U2, NEW, { extra: { stopReason: 'refusal' } });
  assert.deepEqual(kinds(b), []);
  await turn(b, U3);
  assert.deepEqual(kinds(b), ['learned'], 'U1 and U3 are the two clean intervals');
  assert.equal(learnedOf(b).n, 2, 'U2 was never used');
});

// ---------------------------------------------------------------- F10: the four tests a mutation survived

test('FF F10a a compaction between two requests: the cost it left in the figure is not used (an amount the library would accept)', async () => {
  const b = boot();
  await start(b);
  await turn(b, U1);
  b.fig.usd += 0.004;
  await b.hooks['session.compact'](b.$, Object.freeze({ trigger: 'auto' }), async () => ({}));
  await settle();
  await turn(b, U2);
  assert.deepEqual(kinds(b), [], 'the interval with the compaction in it is dropped');
  await turn(b, U3);
  assert.deepEqual(kinds(b), ['learned']);
  assert.equal(learnedOf(b).n, 2);
});

test('FF F10b the flag is up: only a key already seen priced learns (a second unknown model that first appears now gets no card)', async () => {
  const b = boot({ fig: { usd: 0, unk: true, absent: false } });
  await start(b);
  positive(b, OTHER); // Claude Code knows its window and label, but never priced it
  for (const x of [U1, U2, U3, U4]) await turn(b, x, OTHER);
  assert.equal(learnedOf(b, OTHER), null);
  assert.equal(b.st.cards.get(OTHER).ccKnows.price, null);
  assert.equal(evs(b, 'learned').length, 0);
});

test('FF F10c the re-check after the figure read: a request that begins during a slow read keeps the first one\'s interval from closing on a figure that holds both', async () => {
  const b = boot();
  await start(b);
  await turn(b, U1);
  let release = null;
  const hold = new Promise((r) => (release = r));
  const base = b.$;
  let slow = true;
  b.$ = { ...base, session: { ...base.session, usage: async (...a) => {
    if (slow) {
      slow = false;
      await hold;
    }
    return base.session.usage(...a);
  } } };
  b.fig.usd += usdOf(U2);
  const fa = open(b, mainEv(NEW, 910), U2).finish(); // its close reads the figure slowly
  await settle();
  const hb = open(b, mainEv(NEW, 911), U3); // begins during the read; Claude Code counts its input already
  await settle();
  b.fig.usd += usdOf(U3);
  release();
  await settle();
  assert.deepEqual(kinds(b), [], 'the first request\'s close saw a request in flight and left its row');
  assert.equal(b.st.cardAcc.rows.length, 1);
  await hb.finish();
  await fa;
});

test('FF F10d a card file the listing shows and the read cannot open (EACCES) is left alone, never overwritten', async () => {
  const old = learnedCard(NEW);
  const b = boot({ files: { [fileOf(NEW)]: cardText(old) } });
  b.$ = brokenCards(b.$, { read: 'EACCES' });
  await start(b);
  await end(b);
  assert.equal(b.f.written[fileOf(NEW)], undefined);
});

// ---------------------------------------------------------------- F11: the listing failed

test('FF F11 the card folder cannot be listed and the read of an existing card fails (EACCES): the card is left alone; a read that says ENOENT is a new card', async () => {
  const old = learnedCard(NEW);
  const a = boot({ files: { [fileOf(NEW)]: cardText(old) } });
  a.$ = brokenCards(a.$, { read: 'EACCES', list: true });
  await start(a);
  await end(a);
  assert.equal(a.f.written[fileOf(NEW)], undefined, 'not overwritten without a merge');
  const c = boot();
  c.$ = brokenCards(c.$, { list: true });
  await start(c);
  await end(c);
  assert.ok(c.f.written[fileOf(NEW)], 'ENOENT: the first write of this card');
});

// ---------------------------------------------------------------- F12: the card cap

test('FF F12 at the cap of cards an interval of a key that cannot be kept is not used, and no card beyond the cap is made', async () => {
  const price = { input: 1, output: 5, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1 };
  const H = 'claude-haiku-5-5';
  const b = boot({ model: H, modelLabel: 'Haiku 5.5', files: { '/data/config.json': JSON.stringify({ version: 2, stats: { pricesPerMTok: { [H]: price } } }) } });
  await start(b);
  for (let i = 0; b.st.cards.size < mc.MAX_CARDS; i++) b.st.cards.set(`claude-filler-${i}`, mc.emptyCard(`claude-filler-${i}`, CTX));
  assert.equal(b.st.cards.size, mc.MAX_CARDS);
  // two requests in flight together: one interval holds both rows
  b.fig.usd += usdOf(U1) + usdOf(U2);
  const ha = open(b, mainEv(H, 920), U1);
  const hb = open(b, mainEv(OTHER, 921), U2);
  await settle();
  await ha.finish();
  await hb.finish();
  await measure(b, figureNow(b));
  assert.equal(b.st.cards.size, mc.MAX_CARDS);
  assert.equal(b.st.cards.has(OTHER), false);
});

// ---------------------------------------------------------------- F13: an unsplit write is priced at the lifetime the loop showed

test('FF F13 an unsplit cache write is priced at the lifetime the loop last showed (1h here), as Claude Code prices it: the card validates at the true prices', async () => {
  const b = boot();
  await start(b);
  await turn(b, U1);
  assert.equal(mod.lifeStateForTest().ledger.agents.get('main').ttl, '1h');
  for (const x of [un(10, 20000, 0, 200), un(10, 500, 20000, 300), un(20, 800, 20500, 150)]) {
    b.fig.usd += usdUnsplit(x);
    await turn(b, x, NEW, { noCost: true });
  }
  const lc = learnedOf(b);
  assert.equal(lc.status, 'validated', kinds(b).join());
  assert.ok(Math.abs(lc.cr / lc.in - 0.05) < 1e-9);
  assert.ok(Math.abs(lc.w1 / lc.in - 2) < 1e-9, 'w1/in ' + lc.w1 / lc.in);
});

test('FF F13 an unsplit write before the loop showed any lifetime makes its interval unclean', async () => {
  const b = boot();
  await start(b);
  const x = un(10, 12000, 0, 200);
  b.fig.usd += usdUnsplit(x);
  await step(b, mainEv(NEW, seq++), x, { noCost: true });
  assert.equal(b.st.cardAcc.unclean, 'unsplit', 'no lifetime to price it at: its interval is marked');
  assert.equal(b.st.cardAcc.rows.length, 0);
  await measure(b, figureNow(b));
  await turn(b, U2);
  assert.deepEqual(kinds(b), [], 'the unsplit request\'s interval was dropped; this is the first clean one');
  await turn(b, U3);
  assert.deepEqual(kinds(b), ['learned']);
  assert.equal(learnedOf(b).n, 2);
});

// ---------------------------------------------------------------- F14: the engine version arrives after the card was read

test('FF F14 an engine version learned at the start observation refreshes the configuration then (a card of another version is stale from that moment)', async () => {
  const old = learnedCard(NEW);
  old.card.ccVersion = '2.1.329';
  const b = boot({ files: { [fileOf(NEW)]: cardText(old) } });
  let n = 0;
  const base = b.$;
  b.$ = { ...base, session: { ...base.session, version: (...a) => (n++ === 0 ? Promise.reject(new Error('not yet')) : base.session.version(...a)) } };
  await start(b);
  assert.equal(b.st.engineVersion, '2.1.330');
  assert.equal(b.st.cfg.models[NEW].status, 'stale', JSON.stringify(b.st.cfg.models[NEW]));
});

// 0.5.0 WP5 round 4a (WP5-PLAN sections 2.3, 2.4, 2.5, 6 Round 4a, 7, 9): the mod stores and loads model cards and
// observes at session start and per step. Nothing learns prices here (round 4b). Time is virtual: the mod's injectable
// clock; the deadline tests use timers that fire at the next turn of the event loop, never a real delay.
// FF = fails first on the pre-round tree; REG = regression pin, passes before and after (named in the title).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import * as mc from '../lib/modelcard.mjs';
import * as core from '../lib/core.mjs';
import * as lc from '../lib/lifecycle.mjs';
import * as ledger from '../lib/ledger.mjs';
import { ROOT } from './helpers.mjs';
import { fake, capture, runStart, runStep, runSpawn, modLines, MODES, breakMethod } from './mod-fake.mjs';

const T0 = Date.UTC(2026, 10, 27);
const DATA = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
const headless = Object.freeze({ cwd: '/w', surface: null, isInteractive: false });
const NEW = 'claude-newmodel-1';
const R05 = { in: 3, w5: 3.75, w1: 6, cr: 0.15, out: 15 };
const MODELS = '/data/models/';
const fileOf = (key) => `${MODELS}${mc.cardFileName(key)}`;
const CTX = { now: T0, ccVersion: '2.1.330' };

// A validated card as the learner leaves it (the version and the time are the fake's).
function learned(raw, prices = R05, over = {}) {
  const c = mc.emptyCard(raw, CTX);
  c.card = { ...prices, fit: 'tied', status: 'validated', source: 'cc-cost', n: 5, maxResidual: 1e-15, inferred: ['w5'], validatedAt: T0, ccVersion: '2.1.330', fitMaxPrompt: 40000 };
  c.class = { value: mc.classOf(prices.cr / prices.in), readShare: prices.cr / prices.in, at: T0 };
  return Object.assign(c, over);
}
const cardText = (c) => mc.serializeCard(c);

// A session of the real hooks on the fake: a virtual clock (`b.T.now`), the hooks captured fresh.
function boot({ wrap = null, ...opts } = {}) {
  const f = fake({ ...opts, env: { ...DATA, ...(opts.env || {}) } });
  const T = { now: T0 + 5000 };
  const st = mod.resetForTest(() => T.now);
  const { hooks } = capture();
  return { f, T, st, hooks, $: wrap ? wrap(f.$) : f.$ };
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
const usage = (extra = {}) => ({ input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0, ...extra });
const mainEv = (model, i = 0, extra = {}) => Object.freeze({ turnId: 't1', index: i, model, effort: 'medium', messageCount: 3 + i, ...extra });
const agentEv = (id, model, i = 0) => Object.freeze({ turnId: `t-${id}`, index: i, model, effort: 'low', messageCount: 4 + i, agentId: id });
const step = async (b, e, u = usage()) => {
  const r = await runStep(b.hooks, b.$, e, { usage: u });
  await settle();
  return r;
};
const readCard = (b, key) => mc.parseCard(b.f.written[fileOf(key)]);
const modelFiles = (written) => Object.keys(written).filter((k) => k.startsWith(MODELS));
// `$` whose timers fire at the next turn of the event loop (a deadline passes without waiting), except the 3 s session one.
function instant($) {
  return { ...$, clock: { ...$.clock, after: (ms, fn) => {
    if (ms >= 3000) return { cancel() {} };
    const t = setImmediate(fn);
    return { cancel: () => clearImmediate(t) };
  } } };
}
// `$` whose `fs.read` / `fs.write` of a card file (under /data/models/) fails in `mode`.
function breakCards($, which, mode) {
  const real = $.fs[which];
  const bad = (p) => String(p).replace(/\\/g, '/').startsWith(MODELS);
  const hit = (p, ...rest) => {
    if (!bad(p)) return real(p, ...rest);
    if (mode === 'throw') throw new Error('chaos');
    if (mode === 'reject' || mode === 'eacces') return Promise.reject(Object.assign(new Error('chaos'), mode === 'eacces' ? { code: 'EACCES' } : {}));
    if (mode === 'hang') return new Promise(() => {});
    return Promise.resolve(which === 'read' ? '{"not json' : 'ok?');
  };
  return { ...$, fs: { ...$.fs, [which]: hit } };
}
const hbOf = (f) => JSON.parse(f.written['/data/state/sess-1/mod.json']);

// ---------------------------------------------------------------- the start observation reaches the card file

test('FF the start observation is in the card file after session.end: window, threshold, offset, what Claude Code knows', async () => {
  const b = boot({ model: 'claude-haiku-5-5', ctxWindow: 1000000, threshold: 967000, modelLabel: 'Haiku 5.5', cost: 0 });
  await start(b);
  await end(b);
  const c = readCard(b, 'claude-haiku-5-5');
  assert.ok(c, 'a card file for the session model');
  assert.equal(c.key, 'claude-haiku-5-5');
  assert.deepEqual({ tokens: c.window.tokens, from: c.window.from }, { tokens: 1000000, from: 'session' });
  assert.equal(c.threshold.tokens, 967000);
  assert.equal(c.threshold.raw, 1000000);
  assert.equal(c.threshold.offset, 33000);
  assert.equal(c.threshold.source, 'model-default');
  assert.equal(c.ccKnows.window, true);
  assert.equal(c.ccKnows.label, true);
  assert.equal(c.card, null, 'nothing is learned in this round');
  assert.equal(c.class, null);
  // the file name is the unsalted hash of the key (L5)
  assert.deepEqual(modelFiles(b.f.written), [`${MODELS}${core.hashKey('claude-haiku-5-5')}.json`]);
});

test('FF a model Claude Code has no name for (source unknown-model, no label) reads ccKnows window false and label false; its first request does not fail the session', async () => {
  const b = boot({ model: NEW, windowSource: 'unknown-model', ctxWindow: 1000000, threshold: 967000 });
  await start(b);
  await step(b, mainEv(NEW));
  await end(b);
  const c = readCard(b, NEW);
  assert.equal(c.ccKnows.window, false);
  assert.equal(c.ccKnows.label, false);
  assert.equal(c.threshold.source, 'unknown-model');
  assert.equal(mc.cardFacts(c).class, null, 'no class from an observation');
});

test('FF a request records the TTL split, the effort, the answered id and a window exceeded in the card; the main loop and an agent alike', async () => {
  const b = boot({ model: 'claude-haiku-5-5', cost: 0 });
  await start(b);
  await step(b, mainEv('claude-haiku-5-5', 0), usage({ cache_creation_input_tokens: 500, ephemeral_1h_input_tokens: 500, model: 'claude-haiku-5-5' }));
  await step(b, mainEv('claude-haiku-5-5', 1), usage({ cache_creation_input_tokens: 300, ephemeral_5m_input_tokens: 300 }));
  await step(b, mainEv('claude-haiku-5-5', 2), usage({ cache_creation_input_tokens: 40 }));
  await step(b, mainEv('claude-haiku-4-5', 3), usage({ input_tokens: 5, model: 'claude-haiku-4-5-20251001' }));
  await end(b);
  const h = mc.cardFacts(readCard(b, 'claude-haiku-5-5'));
  assert.deepEqual(h.ttlSeen, { '5m': 1, '1h': 1, none: 1 });
  assert.equal(h.effortSeen, true);
  const o = readCard(b, 'claude-haiku-4-5');
  assert.ok(o, 'the key the request asked for gets its own card');
  assert.deepEqual(o.answeredAs, [], 'asked and answered are the same key once normalised');
});

test('FF a request answered by another model key records it in answeredAs of the asked key', async () => {
  const b = boot({ model: 'claude-haiku-5-5', cost: 0 });
  await start(b);
  await step(b, mainEv('claude-sonnet-5-5'), usage({ model: 'claude-opus-5-5' }));
  await end(b);
  assert.deepEqual(readCard(b, 'claude-sonnet-5-5').answeredAs, ['claude-opus-5-5']);
});

test('FF a stop on the model window records the prompt size it was exceeded at', async () => {
  const b = boot({ model: 'claude-haiku-5-5', cost: 0 });
  await start(b);
  const e = mainEv('claude-haiku-5-5');
  const next = async function* () { return { turnId: 't1', index: 0, answer: '', toolUses: [], stopReason: 'model_context_window_exceeded', usage: usage({ input_tokens: 100, cache_read_input_tokens: 199000 }) }; };
  const g = b.hooks['turn.step'](b.$, e, next);
  for (;;) if ((await g.next()).done) break;
  await settle();
  await end(b);
  assert.equal(mc.cardFacts(readCard(b, 'claude-haiku-5-5')).exceededAt, 199100);
});

test('FF agent windows: an agent\'s contextWindowSize from agent.list lands in its model\'s card (from agent); the session\'s own window is not overwritten', async () => {
  const agents = [{ id: 'a1', model: 'claude-haiku-4-5', type: 'general-purpose', status: 'running', contextWindowSize: 200000, kind: 'subagent' }, { id: 'a2', model: 'claude-haiku-5-5', type: 'general-purpose', status: 'running', contextWindowSize: 555000, kind: 'subagent' }];
  const b = boot({ model: 'claude-haiku-5-5', cost: 0, agents });
  await start(b);
  await runSpawn(b.hooks, b.$, Object.freeze({ tool_use_id: 'tu1', subagentType: 'general-purpose', prompt: 'x', description: 'd' }), { agentId: 'a1', model: 'claude-haiku-4-5' });
  await runSpawn(b.hooks, b.$, Object.freeze({ tool_use_id: 'tu2', subagentType: 'general-purpose', prompt: 'y', description: 'd' }), { agentId: 'a2', model: 'claude-haiku-5-5' });
  // (the ledger learns the windows from agent.list, which other paths read: here the same read is made by hand)
  ledger.noteList(mod.lifeStateForTest().ledger, agents, b.T.now);
  await step(b, agentEv('a1', 'claude-haiku-4-5'));
  await step(b, agentEv('a2', 'claude-haiku-5-5'));
  await end(b);
  const a = readCard(b, 'claude-haiku-4-5');
  assert.deepEqual({ tokens: a.window.tokens, from: a.window.from }, { tokens: 200000, from: 'agent' });
  const s = readCard(b, 'claude-haiku-5-5');
  assert.deepEqual({ tokens: s.window.tokens, from: s.window.from }, { tokens: 1000000, from: 'session' });
});

// ---------------------------------------------------------------- a stored card is loaded and decides

test('FF a card file present at start (validated r05 for an unknown model) gives the main cell its class: lifecycle/applied carries class r05; without the file it is unknown', async () => {
  // (Claude Code has a name for the model: a label. Without one the card would be read as `cc-default`, section 3.5.)
  const files = { [fileOf(NEW)]: cardText(learned(NEW)) };
  const b = boot({ model: NEW, files, modelLabel: 'New', cost: 0 });
  await start(b);
  const applied = modLines(b.st, b.f.written).find((x) => x.component === 'lifecycle' && (x.action === 'applied' || x.action === 'skip'));
  assert.equal(applied.cell.class, 'r05');
  assert.equal(b.st.cfg.models[NEW].class, 'r05');
  assert.equal(b.st.cfg.models[NEW].source, 'learned');
  const none = boot({ model: NEW });
  await start(none);
  const a2 = modLines(none.st, none.f.written).find((x) => x.component === 'lifecycle' && (x.action === 'applied' || x.action === 'skip'));
  assert.equal(a2.cell.class, 'unknown');
  assert.equal(none.st.cfg.models[NEW], undefined);
});

test('FF F1: with a stored validated card for claude-newmodel-1 (r05), the cell of an agent on claude-newmodel-1-mini is class unknown and the cell on claude-newmodel-1 is r05', async () => {
  const MINI = `${NEW}-mini`;
  const b = boot({ model: NEW, files: { [fileOf(NEW)]: cardText(learned(NEW)) }, modelLabel: 'New', cost: 0 });
  await start(b);
  assert.equal(b.st.cfg.models[NEW].class, 'r05');
  const spawn = (n, model) => runSpawn(b.hooks, b.$, Object.freeze({ tool_use_id: `tu${n}`, subagentType: 'general-purpose', prompt: 'x', description: 'd' }), { agentId: `a${n}`, model });
  await spawn(1, MINI);
  await spawn(2, NEW);
  await step(b, agentEv('a1', MINI));
  await step(b, agentEv('a2', NEW));
  const cellOf = (id) => modLines(b.st, b.f.written).filter((x) => x.component === 'policy' && x.action === 'cell' && x.agent === id);
  assert.equal(cellOf('a1').length, 1);
  assert.equal(cellOf('a1')[0].cell.class, 'unknown');
  assert.equal(cellOf('a2')[0].cell.class, 'r05');
});

test('FF a learned card of a model Claude Code has no label for is read as cc-default at the start observation: no class from it, and the file says so', async () => {
  const b = boot({ model: NEW, files: { [fileOf(NEW)]: cardText(learned(NEW)) }, cost: 0 });
  await start(b);
  assert.equal(b.st.cfg.models[NEW], undefined, 'no class for a model Claude Code does not know');
  await end(b);
  const c = readCard(b, NEW);
  assert.equal(c.card.source, 'cc-default');
  assert.equal(c.card.status, 'validated', 'the fit itself is kept');
  assert.equal(mc.cardFacts(c).class, null);
});

test('FF the card is read before the main cell is built, and a card of another model is read only at its first request, in the background; the next agent\'s cell carries the learned class', async () => {
  const OTHER = 'claude-othermodel-2';
  const files = { [fileOf(OTHER)]: cardText(learned(OTHER)) };
  const b = boot({ model: 'claude-haiku-5-5', files });
  await start(b);
  assert.equal(b.f.reads.includes(fileOf(OTHER)), false, 'not read at start');
  assert.equal(b.f.reads.includes(fileOf('claude-haiku-5-5')), true, 'the session model\'s file is read at start');
  await runSpawn(b.hooks, b.$, Object.freeze({ tool_use_id: 'tu1', subagentType: 'general-purpose', prompt: 'x', description: 'd' }), { agentId: 'a1', model: OTHER });
  await runSpawn(b.hooks, b.$, Object.freeze({ tool_use_id: 'tu2', subagentType: 'general-purpose', prompt: 'y', description: 'd' }), { agentId: 'a2', model: OTHER });
  await step(b, agentEv('a1', OTHER));
  assert.equal(b.f.reads.includes(fileOf(OTHER)), true, 'read at its first request');
  assert.equal(b.f.reads.filter((p) => p === fileOf(OTHER)).length, 1);
  assert.equal(b.st.cfg.models[OTHER].class, 'r05');
  await step(b, agentEv('a2', OTHER));
  assert.equal(b.f.reads.filter((p) => p === fileOf(OTHER)).length, 1, 'once per key per load');
  const cells = modLines(b.st, b.f.written).filter((x) => x.component === 'policy' && x.action === 'cell' && x.agent === 'a2');
  assert.equal(cells.length, 1);
  assert.equal(cells[0].cell.class, 'r05');
  // the card file the agent's cell used is still the stored one (an observation merged into it, nothing learned lost)
  await end(b);
  assert.equal(readCard(b, OTHER).card.status, 'validated');
});

test('FF a stored learned card survives an observation in the same session: the file written at the end holds both the disk\'s fit and this session\'s start observation', async () => {
  const files = { [fileOf(NEW)]: cardText(learned(NEW, R05, { effortSeen: true })) };
  const b = boot({ model: NEW, files, threshold: 967000, modelLabel: 'x', cost: 0 });
  await start(b);
  await step(b, mainEv(NEW), usage({ cache_creation_input_tokens: 10, ephemeral_1h_input_tokens: 10 }));
  await end(b);
  const c = readCard(b, NEW);
  assert.equal(c.card.status, 'validated');
  assert.equal(c.card.in, 3);
  assert.equal(c.threshold.tokens, 967000);
  assert.equal(c.ttlSeen['1h'], 1);
  assert.equal(c.effortSeen, true);
});

test('FF I5: a user models entry wins over a card (class user); a stale card (30 days) does not override the seed of a known model', async () => {
  const files = { [fileOf(NEW)]: cardText(learned(NEW)), '/data/config.json': JSON.stringify({ version: 2, models: { [NEW]: { class: 'r10' } } }) };
  const b = boot({ model: NEW, files });
  await start(b);
  assert.equal(b.st.cfg.models[NEW].class, 'r10');
  assert.equal(b.st.cfg.models[NEW].source, 'user');
  const old = learned('claude-haiku-5-5', { in: 10, w5: 12.5, w1: 20, cr: 0.25, out: 50 }, {});
  old.card.validatedAt = T0 - 31 * 86400000;
  const s = boot({ model: 'claude-haiku-5-5', files: { [fileOf('claude-haiku-5-5')]: cardText(old) } });
  await start(s);
  assert.equal(s.st.cfg.models['claude-haiku-5-5'].class, 'r10', 'the seed class stands');
  // cardFacts with the mod's context reports the same card as stale (no class); without a context staleness is not judged
  const ctx = { now: s.T.now, ccVersion: '2.1.330' };
  assert.equal(mc.effective(old, ctx), 'stale');
  assert.equal(mc.cardFacts(old, ctx).class, null);
  assert.equal(mc.cardFacts(old).class, 'r025');
  assert.equal(mc.cardFacts(learned(NEW), ctx).class, 'r05', 'a fresh card still gives its class');
});

test('FF a card file that is corrupt, huge, half written, hostile or another model\'s changes nothing: no throw, class unknown, the session starts and the file is healed at the end', async () => {
  const bads = {
    corrupt: '{"v":1,"key":"claude-newm',
    huge: JSON.stringify({ v: 1, key: NEW, junk: 'x'.repeat(300000) }),
    wrongType: JSON.stringify({ v: 1, key: NEW, card: 'a string', window: 7, pending: 'no' }),
    foreign: cardText(learned('claude-other-3')),
    hostile: JSON.stringify({ v: 1, key: NEW, __proto__: { class: 'r025' }, constructor: { prototype: { x: 1 } }, id: 'a b\nc', card: { in: -1, cr: 99, w5: 1, w1: 1, out: 1, status: 'validated', source: 'cc-cost' } }),
    empty: '',
    html: '<html>no</html>',
  };
  for (const [name, text] of Object.entries(bads)) {
    const b = boot({ model: NEW, files: { [fileOf(NEW)]: text }, cost: 0 });
    await start(b);
    const applied = modLines(b.st, b.f.written).find((x) => x.component === 'lifecycle' && (x.action === 'applied' || x.action === 'skip'));
    assert.equal(applied.cell.class, 'unknown', name);
    assert.equal(b.st.cfg.models[NEW], undefined, name);
    await step(b, mainEv(NEW));
    await end(b);
    const healed = readCard(b, NEW);
    assert.ok(healed && healed.key === NEW, `${name}: the file now holds a valid card`);
    assert.equal(healed.card, null, name);
    const errs = modLines(b.st, b.f.written).filter((x) => x.component === 'error');
    for (const x of errs) assert.doesNotMatch(String(x.message), /not json|junk|html|string/, `${name}: no file content in an error`);
  }
});

// ---------------------------------------------------------------- disabled, failures, deadlines

test('FF disabled: no card file is read or written (fully inert), however many requests come', async () => {
  for (const env of [{ USAGE_SAVER_DISABLE: '1' }, { MYTHOS_SAVER_DISABLE: '1' }]) { // legacy-0.4.6: the old name still disables (R1.2)
    const b = boot({ model: NEW, env, files: { [fileOf(NEW)]: cardText(learned(NEW)) } });
    await start(b);
    await step(b, mainEv(NEW), usage({ cache_creation_input_tokens: 5, ephemeral_1h_input_tokens: 5 }));
    await step(b, agentEv('a1', 'claude-opus-5-5'));
    await end(b);
    assert.equal(b.f.reads.some((p) => p.startsWith(MODELS)), false, `no read: ${JSON.stringify(env)}`);
    assert.deepEqual(modelFiles(b.f.written), [], `no write: ${JSON.stringify(env)}`);
    assert.equal(b.st.cards.size, 0);
  }
});

test('REG a failing, throwing, hanging or garbage $.fs.read / $.fs.write of a card file, and a broken $.session.usage: the session goes on, no throw, the switches are still set', async () => {
  for (const mode of MODES) {
    for (const which of ['read', 'write']) {
      const b = boot({ model: 'claude-haiku-5-5', cost: 0, wrap: (x) => instant(breakCards(x, which, mode)) });
      await start(b);
      assert.ok(b.f.sets.length > 0, `${which} ${mode}: switches set`);
      await step(b, mainEv('claude-haiku-5-5'), usage({ cache_creation_input_tokens: 4, ephemeral_1h_input_tokens: 4 }));
      await step(b, agentEv('a9', 'claude-opus-5-5'));
      await end(b);
    }
    const u = boot({ model: 'claude-haiku-5-5', cost: 0, wrap: (x) => instant(breakMethod(x, 'session.usage', mode)) });
    await start(u);
    assert.ok(u.f.sets.length > 0, `usage ${mode}: switches set`);
    await step(u, mainEv('claude-haiku-5-5'));
    await end(u);
  }
});

test('FF a hung card read at start does not hold the switches: they are all set, in order, and the heartbeat is written', async () => {
  const base = boot({ model: NEW });
  await start(base);
  const b = boot({ model: NEW, files: { [fileOf(NEW)]: cardText(learned(NEW)) }, wrap: (x) => instant(breakCards(x, 'read', 'hang')) });
  await start(b);
  assert.deepEqual(b.f.sets.map((s) => s[0]), base.f.sets.map((s) => s[0]));
  assert.ok(b.f.written['/data/state/sess-1/mod.json']);
  assert.equal(b.st.cfg.models[NEW], undefined, 'the unloaded card changes nothing');
});

// ---------------------------------------------------------------- the mirror

test('FF the mirror is debounced (one write while MIRROR_EVERY_MS has not passed), forced at session end, and merges with what another process wrote meanwhile', async () => {
  const b = boot({ model: 'claude-haiku-5-5', cost: 0 });
  const key = 'claude-haiku-5-5';
  const writes = [];
  const real = b.f.$.fs.write;
  b.f.$.fs.write = async (p, t) => {
    if (String(p).startsWith(MODELS)) writes.push(JSON.parse(t));
    return real(p, t);
  };
  await start(b);
  const afterStart = writes.length;
  assert.equal(afterStart, 1, 'the start observation is written at once');
  for (let i = 0; i < 3; i++) await step(b, mainEv(key, i), usage({ cache_creation_input_tokens: 10, ephemeral_1h_input_tokens: 10 }));
  assert.equal(writes.length, afterStart, 'three requests inside the debounce window write nothing');
  // another process learned a price for this key in the meantime
  b.f.written[fileOf(key)] = cardText(learned(key, { in: 0.5, w5: 0.625, w1: 1, cr: 0.05, out: 2.5 }, { stub: { '2.1.330': { verdict: 'verified', at: T0, check: 'x' } } }));
  b.T.now += 2500;
  await step(b, mainEv(key, 3), usage({ cache_creation_input_tokens: 10, ephemeral_1h_input_tokens: 10 }));
  assert.equal(writes.length, afterStart + 1, 'a request after the window writes again');
  await end(b);
  const c = readCard(b, key);
  assert.equal(c.card.status, 'validated', 'the other process\'s fit is kept');
  assert.equal(c.card.in, 0.5);
  assert.equal(c.threshold === null || typeof c.threshold === 'object', true);
  assert.equal(c.ttlSeen['1h'], 4, 'this process\'s four requests counted');
});

test('FF the number of card files is capped at MAX_CARDS: a new key beyond it stays in memory, one model-card/not-stored event, nothing is written for it; a key already stored is still updated', async () => {
  const files = {};
  // 63 other files and the stored key's own: the folder holds MAX_CARDS files, none of them the session model's
  for (let i = 1; i < mc.MAX_CARDS; i++) files[`${MODELS}${String(i).padStart(16, '0')}.json`] = JSON.stringify({ v: 1, key: `claude-fill-${i}` });
  const stored = 'claude-opus-5-5';
  files[fileOf(stored)] = cardText(mc.emptyCard(stored, CTX));
  const b = boot({ model: 'claude-haiku-5-5', cost: 0, files });
  await start(b);
  await step(b, mainEv('claude-haiku-5-5'));
  await step(b, mainEv('claude-haiku-5-5', 1));
  await step(b, mainEv(stored, 2), usage({ cache_creation_input_tokens: 10, ephemeral_1h_input_tokens: 10 }));
  await end(b);
  assert.equal(modelFiles(b.f.written).includes(fileOf('claude-haiku-5-5')), false, 'no 65th file');
  assert.equal(b.st.cards.has('claude-haiku-5-5'), true, 'still observed in memory');
  const ev = modLines(b.st, b.f.written).filter((x) => x.component === 'model-card' && x.action === 'not-stored');
  assert.equal(ev.length, 1, 'once per key per load');
  assert.equal(ev[0].key, 'claude-haiku-5-5');
  assert.equal(readCard(b, stored).ttlSeen['1h'], 1, 'a stored key is still written');
});

// ---------------------------------------------------------------- the heartbeat

test('FF the heartbeat carries card { key, class, classSource, priceSource } for the session model: a seed model, a learned one, an unknown one, a user one', async () => {
  const seed = boot({ model: 'claude-haiku-5-5' });
  await start(seed);
  assert.deepEqual(hbOf(seed.f).card, { key: 'claude-haiku-5-5', class: 'r10', classSource: 'table', priceSource: 'seed' });
  const files = { [fileOf(NEW)]: cardText(learned(NEW)) };
  const lrn = boot({ model: NEW, files, modelLabel: 'New', cost: 0 });
  await start(lrn);
  assert.deepEqual(hbOf(lrn.f).card, { key: NEW, class: 'r05', classSource: 'learned', priceSource: 'learned' });
  const unk = boot({ model: NEW });
  await start(unk);
  assert.deepEqual(hbOf(unk.f).card, { key: NEW, class: 'unknown', classSource: 'unknown-model', priceSource: 'none' });
  const usr = boot({ model: NEW, files: { '/data/config.json': JSON.stringify({ version: 2, models: { [NEW]: { class: 'r05' } }, stats: { pricesPerMTok: { [NEW]: { input: 1, output: 5, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1 } } } }) } });
  await start(usr);
  assert.deepEqual(hbOf(usr.f).card, { key: NEW, class: 'r05', classSource: 'user', priceSource: 'user' });
  const none = boot({ model: null });
  await start(none);
  assert.equal('card' in hbOf(none.f) && hbOf(none.f).card !== null, false, 'no model: no card field');
});

test('FF makeHeartbeat and parseHeartbeat keep the card field (clipped to words and numbers); an old heartbeat without it stays valid', () => {
  const plan = { sessionId: 's', pid: '1', decisions: [], outcome: 'applied' };
  const card = { key: 'claude-x-1', class: 'r05', classSource: 'learned', priceSource: 'seed' };
  const hb = lc.makeHeartbeat({ plan, nowMs: T0, card });
  assert.deepEqual(hb.card, card);
  assert.deepEqual(lc.parseHeartbeat(JSON.stringify(hb)).card, card);
  const dirty = lc.makeHeartbeat({ plan, nowMs: T0, card: { key: 'k'.repeat(300), class: 'r999 x', classSource: { a: 1 }, priceSource: 'seed', extra: 1 } });
  assert.ok(dirty.card === undefined || (dirty.card.key.length <= 80 && dirty.card.extra === undefined && /^[a-z0-9-]*$/.test(String(dirty.card.class))));
  const old = lc.makeHeartbeat({ plan, nowMs: T0 });
  assert.equal('card' in old, false);
  assert.ok(lc.parseHeartbeat(JSON.stringify(old)));
});

test('FF a one-million-flag session model is carried by the heartbeat as oneM (D7a)', async () => {
  const b = boot({ model: 'claude-opus-4-6[1m]' });
  await start(b);
  assert.equal(hbOf(b.f).oneM, true);
  const p = boot({ model: 'claude-opus-4-6' });
  await start(p);
  assert.equal('oneM' in hbOf(p.f), false);
});

// ---------------------------------------------------------------- the mod's rules

const ENV_NAMES_BEFORE = ['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'CLAUDE_CODE_DISABLE_1M_CONTEXT', 'CLAUDE_CODE_PROMPT_CACHE_TTL', 'DISABLE_PROMPT_CACHING', 'DISABLE_COMPACT','CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES', 'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS', 'CLAUDE_CODE_ENABLE_AWAY_SUMMARY', 'CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION', 'CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS', 'CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS', 'CLAUDE_CODE_MODEL_CAPABILITIES', 'CLAUDE_CODE_SUBAGENT_MODEL','CLAUDE_CODE_SUBAGENT_MODEL_FORCE', 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', 'CLAUDE_CODE_TOTAL_TOKENS_REMINDER', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_PROJECT_DIR', 'DISABLE_AUTO_COMPACT', 'ENABLE_PROMPT_CACHING_1H', 'ENABLE_PROMPT_CACHING_1H_BEDROCK', 'ENABLE_TOOL_SEARCH', 'FORCE_PROMPT_CACHING_5M', 'HOME', 'MYTHOS_SAVER_CONFIG', 'MYTHOS_SAVER_DATA_DIR', 'MYTHOS_SAVER_DISABLE', 'MYTHOS_SAVER_PROFILE', 'MYTHOS_SAVER_SAFE', 'USAGE_SAVER_CONFIG', 'USAGE_SAVER_DATA_DIR', 'USAGE_SAVER_DISABLE', 'USAGE_SAVER_PROFILE', 'USAGE_SAVER_SAFE', 'USERPROFILE', 'SLASH_COMMAND_TOOL_CHAR_BUDGET']; // legacy-0.4.6: the five old names are read as before (R1.2)
const ENV_SETS_BEFORE = ['CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES', 'CLAUDE_CODE_ENABLE_AWAY_SUMMARY', 'CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION', 'CLAUDE_CODE_MODEL_CAPABILITIES', 'CLAUDE_CODE_PROMPT_CACHE_TTL', 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', 'CLAUDE_CODE_TOTAL_TOKENS_REMINDER', 'SLASH_COMMAND_TOOL_CHAR_BUDGET'];

test('REG static: the mod reads no new environment variable (one literal $.env.get line per name), sets no new one, writes no effort / thinking / model, imports no seedWindow, and stores no `$`', () => {
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  const gets = [...new Set([...src.matchAll(/\$\.env\.get\('([A-Z_0-9]+)'\)/g)].map((m) => m[1]))].sort();
  assert.deepEqual(gets, [...ENV_NAMES_BEFORE].sort());
  assert.equal([...src.matchAll(/\$\.env\.get\(/g)].length, [...src.matchAll(/\$\.env\.get\('[A-Z_0-9]+'\)/g)].length, 'every read is a literal name');
  const sets = [...new Set([...src.matchAll(/\$\.env\.set\('([A-Z_0-9]+)'/g)].map((m) => m[1]))].sort();
  assert.deepEqual(sets, [...ENV_SETS_BEFORE].sort());
  assert.doesNotMatch(src, /\bseedWindow\b/);
  assert.doesNotMatch(src, /\$\.model\.(set|use|switch)\b|\$\.effort\./);
  // the functions that take `$` never keep it in a card or in the state
  assert.doesNotMatch(src, /\bst\.card[A-Za-z]*(\.[A-Za-z]+)*\s*=\s*\$\b/);
  assert.doesNotMatch(src, /cards\.set\([^)]*,\s*\$\s*[,)]/);
});

test('FF what the state keeps for cards is plain data: numbers, words, arrays, maps and sets of them, never `$` or a function', async () => {
  const b = boot({ model: 'claude-haiku-5-5', cost: 0, files: { [fileOf(NEW)]: cardText(learned(NEW)) } });
  await start(b);
  await step(b, mainEv('claude-haiku-5-5'), usage({ cache_creation_input_tokens: 10, ephemeral_1h_input_tokens: 10 }));
  await step(b, agentEv('a1', NEW));
  const bad = [];
  const seen = new Set();
  const walk = (v, p) => {
    if (typeof v === 'function' || typeof v === 'symbol') bad.push(`${p}: ${typeof v}`);
    else if (v && typeof v === 'object' && !seen.has(v)) {
      seen.add(v);
      if (v instanceof Map) for (const [k, x] of v) walk(x, `${p}[${String(k)}]`);
      else if (v instanceof Set) for (const x of v) walk(x, `${p}{}`);
      else if (typeof v.then === 'function') bad.push(`${p}: a promise`);
      else for (const [k, x] of Object.entries(v)) walk(x, `${p}.${k}`);
    }
  };
  for (const k of Object.keys(b.st)) if (/^card/.test(k)) walk(b.st[k], k);
  assert.deepEqual(bad, []);
  assert.ok(b.st.cards instanceof Map && b.st.cards.size >= 2);
  assert.equal(typeof b.st.cardAcc, 'object');
  assert.ok(b.st.cfgBase && b.st.cfgBase !== b.st.cfg, 'the parsed config is kept apart from the overlaid one');
  assert.equal(b.st.cfgBase.models[NEW], undefined, 'the base config never holds a learned entry (T10, T18)');
  await end(b);
  for (const t of Object.values(b.f.written).filter((x, i) => Object.keys(b.f.written)[i].startsWith(MODELS))) assert.doesNotMatch(t, /\/data|\/home|\/w\b|CLAUDE|sess-1/, 'no path, env or session text in a card file (I7)');
});

test('REG I8: with no card file and no observation figures, a known model\'s decisions are as before: the config the mod uses holds the same class and price entries as the shipped table', async () => {
  const b = boot({ model: 'claude-sonnet-5-5' });
  await start(b);
  await step(b, mainEv('claude-sonnet-5-5'));
  await end(b);
  const base = core.resolveConfig({ defaults: JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'defaults.json'), 'utf8')), env: { USAGE_SAVER_DATA_DIR: '/data' } }).config;
  assert.deepEqual(b.st.cfg.models, base.models);
  assert.deepEqual(b.st.cfg.stats.pricesPerMTok, base.stats.pricesPerMTok);
});

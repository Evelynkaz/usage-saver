// 0.5.0 WP5 round 3 (WP5-PLAN D2, D3, section 2.5, section 6 Round 3; invariants I4, I5, I7, I8): the class of a model
// comes from its learned card in every cell: policy, hooks and scripts. A model with no facts is `unknown` (class rules
// wait, class-free rules act); a validated card gives its class; a user's entry or a recognised name may only add to or
// override that. The window choice never refuses a model for its name.
// FF = fails first on the pre-round tree; REG = regression pin, passes before and after (named in the title).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as policy from '../lib/policy.mjs';
import * as lifecycle from '../lib/lifecycle.mjs';
import * as core from '../lib/core.mjs';
import * as mc from '../lib/modelcard.mjs';
import * as h from '../lib/handlers.mjs';
import * as telemetry from '../lib/telemetry.mjs';
import * as nodeIo from '../lib/node-io.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, readEvents, isolatedEnv, clone } from './helpers.mjs';
import { shippedPolicies, knownCells } from './policy-grid.mjs';

const T0 = Date.UTC(2026, 10, 27);
const CTX = { now: T0, ccVersion: '2.1.330' };
const R05 = { in: 3, w5: 3.75, w1: 6, cr: 0.15, out: 15 };
const R025 = { in: 10, w5: 12.5, w1: 20, cr: 0.25, out: 50 };
const NEW = 'claude-newmodel-1';

// A card as the learner leaves it: `status` validated unless said otherwise.
function card(raw, prices, over = {}) {
  const c = mc.emptyCard(raw, CTX);
  c.card = { ...prices, fit: 'tied', status: 'validated', source: 'cc-cost', n: 5, maxResidual: 1e-15, inferred: ['w5'], validatedAt: T0, ccVersion: '2.1.330', fitMaxPrompt: 40000, ...(over.card || {}) };
  c.class = { value: mc.classOf(prices.cr / prices.in), readShare: prices.cr / prices.in, at: T0 };
  const { card: _drop, ...rest } = over;
  return Object.assign(c, rest);
}
const cfgFor = (profile, userConfig) => core.resolveConfig({ defaults: DEFAULTS, fileText: userConfig ? JSON.stringify(userConfig) : undefined, env: { USAGE_SAVER_PROFILE: profile } });
const SHIPPED = shippedPolicies();
const resolve = (r, cell) => policy.resolveCell({ cell, cfg: r.config, defaults: r.defaults, explicit: r.explicit, shipped: SHIPPED, overlay: null });

// ---------------------------------------------------------------- policy: classes and where they come from

test('FF D2: SAFEST_CLASS is unknown, CELL_CLASSES adds it to the three price classes', () => {
  assert.equal(policy.SAFEST_CLASS, 'unknown');
  assert.deepEqual(policy.CELL_CLASSES, ['r025', 'r05', 'r10', 'unknown']);
  assert.deepEqual(policy.PRICE_CLASSES, ['r025', 'r05', 'r10']);
});

test('FF modelInfo: a model with no facts is class unknown (unknown-model; no model: no-model); a seed is table; a validated card is learned; a user entry is user', () => {
  const base = cfgFor('standard');
  const cfg = base.config;
  let i = policy.modelInfo(NEW, cfg.models);
  assert.deepEqual([i.class, i.classSource], ['unknown', 'unknown-model']);
  i = policy.modelInfo(null, cfg.models);
  assert.deepEqual([i.class, i.classSource], ['unknown', 'no-model']);
  i = policy.modelInfo('claude-fable-5-2', cfg.models);
  assert.deepEqual([i.class, i.classSource], ['r025', 'table']);
  // a validated card
  const withCard = mc.withCards(cfg, base.explicit, [card(NEW, R05)], CTX);
  i = policy.modelInfo(NEW, withCard.models);
  assert.deepEqual([i.class, i.classSource], ['r05', 'learned']);
  // the user's own entry wins over the card, and says so
  const mine = cfgFor('standard', { version: 2, models: { [NEW]: { class: 'r10' } } });
  const both = mc.withCards(mine.config, mine.explicit, [card(NEW, R025)], CTX);
  i = policy.modelInfo(NEW, both.models);
  assert.deepEqual([i.class, i.classSource], ['r10', 'user']);
  // a user entry without any card is `user` too
  const alone = mc.withCards(mine.config, mine.explicit, [], CTX);
  assert.equal(policy.modelInfo(NEW, alone.models).classSource, 'user');
  // a user entry for a known model overrides the seed class
  const over = cfgFor('standard', { version: 2, models: { 'claude-fable-5-2': { class: 'r10' } } });
  i = policy.modelInfo('claude-fable-5-2', mc.withCards(over.config, over.explicit, [], CTX).models);
  assert.deepEqual([i.class, i.classSource], ['r10', 'user']);
});

test('REG withCards leaves an entry the user did not write as it was (no source mark), and does not change the input', () => {
  const base = cfgFor('standard');
  const frozen = JSON.stringify(base.config.models);
  const out = mc.withCards(base.config, base.explicit, [], CTX);
  assert.equal(JSON.stringify(base.config.models), frozen);
  assert.deepEqual(out.models['claude-fable-5-2'], base.config.models['claude-fable-5-2']);
  assert.equal(policy.modelInfo('claude-fable-5-2', out.models).classSource, 'table');
});

test('FF F1: a learned card gives its class and price to its exact key only, never to another id that merely contains the key', () => {
  const base = cfgFor('standard');
  // a model with no seed: the card of claude-newmodel-1 is not the class of claude-newmodel-1-mini
  const a = mc.withCards(base.config, base.explicit, [card(NEW, R05)], CTX);
  assert.equal(policy.makeCell({ model: NEW }, a).class, 'r05');
  const mini = policy.makeCell({ model: `${NEW}-mini` }, a);
  assert.deepEqual([mini.class, mini.classSource], ['unknown', 'unknown-model']);
  // a known model: a fresh r025 card of claude-opus-5-5 changes it, but the suffixed id keeps the table's class
  const OPUS = 'claude-opus-5-5';
  const b = mc.withCards(base.config, base.explicit, [card(OPUS, R025)], CTX);
  assert.deepEqual([policy.makeCell({ model: OPUS }, b).class, policy.makeCell({ model: OPUS }, b).classSource], ['r025', 'learned']);
  const sfx = policy.makeCell({ model: `${OPUS}-x` }, b);
  assert.deepEqual([sfx.class, sfx.classSource], ['r05', 'table']);
  assert.equal(policy.makeCell({ model: `my-${OPUS}-deploy` }, base.config).class, 'r05', 'the seed rule for a suffixed id still holds');
  // the price: the suffixed id takes the seed price, the exact key the learned one
  const prices = b.stats.pricesPerMTok;
  assert.equal(telemetry.priceFor(OPUS, prices).input, R025.in);
  assert.equal(telemetry.priceFor(`${OPUS}-x`, prices).input, base.config.stats.pricesPerMTok[OPUS].input);
  assert.equal(telemetry.priceFor(`${NEW}-mini`, mc.withCards(base.config, base.explicit, [card(NEW, R025)], CTX).stats.pricesPerMTok), null, 'a learned price of the shorter key is not the longer id\'s');
  assert.equal(telemetry.priceFor(NEW, mc.withCards(base.config, base.explicit, [card(NEW, R025)], CTX).stats.pricesPerMTok).input, R025.in);
});

test('FF F1: profile cell for an id that contains a learned key stays unknown', () => {
  const base = tmpDir('ms-wp5-class-f1-');
  const data = path.join(base, 'data');
  try {
    write(path.join(data, 'models', mc.cardFileName(NEW)), mc.serializeCard(card(NEW, R05, { card: { validatedAt: Date.now() } })));
    const run = (args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'profile.mjs'), '--data', data, ...args], { encoding: 'utf8', env: isolatedEnv(base, {}) });
    const a = run(['cell', '--model', NEW]);
    assert.match(a.stdout, /class r05: learned from Claude Code's cost figure\)/);
    const m = run(['cell', '--model', `${NEW}-mini`]);
    assert.equal(m.status, 0, m.stderr);
    assert.match(m.stdout, /class unknown: not learned yet/);
    assert.doesNotMatch(m.stdout, /learned from Claude Code/);
  } finally {
    rm(base);
  }
});

test('FF F9: the class of a stale validated card reads "learned from Claude Code\'s cost figure, stale"; a fresh one has no "stale"', () => {
  const base = cfgFor('standard');
  const DAY = 86400000;
  const line = (cfg) => policy.formatCell(resolve({ ...base, config: cfg }, policy.makeCell({ model: NEW }, cfg))).split('\n').find((l) => /^cell:/.test(l));
  const fresh = mc.withCards(base.config, base.explicit, [card(NEW, R05)], CTX);
  assert.match(line(fresh), /class r05: learned from Claude Code's cost figure\)/);
  const old = card(NEW, R05, { card: { validatedAt: T0 - 40 * DAY } });
  const stale = mc.withCards(base.config, base.explicit, [old], CTX);
  assert.equal(policy.modelInfo(NEW, stale.models).class, 'r05', 'a stale card still gives the class where the seed gives none');
  assert.match(line(stale), /class r05: learned from Claude Code's cost figure, stale\)/);
  assert.equal(policy.makeCell({ model: NEW }, stale).classStale, true);
  assert.equal('classStale' in policy.makeCell({ model: NEW }, fresh), false, 'a fresh cell has no stale field');
  assert.equal('classStale' in policy.makeCell({ model: 'claude-fable-5-2' }, stale), false);
});

test('FF F5: a user entry whose key merely starts with another key and a dot (models.claude-x.1) does not mark `claude-x` as the user\'s: the card of claude-x counts, and a seed key stays a table key', () => {
  const PRICE = { input: 7, output: 35, cacheWrite5m: 8.75, cacheWrite1h: 14, cacheRead: 0.7 };
  const mine = cfgFor('standard', { version: 2, models: { 'claude-newmodel-1.1': { class: 'r10' }, 'claude-opus-5-5.1': { class: 'r10' } }, stats: { pricesPerMTok: { 'claude-newmodel-1.1': PRICE } } });
  assert.ok(mine.explicit['models.claude-newmodel-1.1'], 'the user key reached the explicit map');
  const out = mc.withCards(mine.config, mine.explicit, [card(NEW, R05)], CTX);
  const i = policy.modelInfo(NEW, out.models);
  assert.deepEqual([i.class, i.classSource], ['r05', 'learned'], 'the card of claude-newmodel-1 is not shadowed by claude-newmodel-1.1');
  assert.equal(telemetry.priceFor(NEW, out.stats.pricesPerMTok).input, R05.in, 'nor its price');
  assert.equal(mc.priceSourceOf(out, mine.explicit, NEW), 'learned');
  const opus = policy.modelInfo('claude-opus-5-5', out.models);
  assert.deepEqual([opus.class, opus.classSource], ['r05', 'table'], 'the seed entry is not marked user');
  assert.equal(policy.modelInfo('claude-newmodel-1.1', out.models).classSource, 'user', 'the user\'s own key is');
});

test('FF makeCell classHint (D3): the class when the model gives none, source hint; a model with a class keeps it; a bad hint is ignored', () => {
  const cfg = cfgFor('standard').config;
  let c = policy.makeCell({ model: null, kind: 'teammate', teams: true, classHint: 'r025' }, cfg);
  assert.deepEqual([c.model, c.family, c.class, c.classSource], [null, null, 'r025', 'hint']);
  c = policy.makeCell({ model: NEW, kind: 'teammate', classHint: 'r05' }, cfg);
  assert.deepEqual([c.class, c.classSource], ['r05', 'hint']);
  c = policy.makeCell({ model: 'claude-haiku-5-5', kind: 'teammate', classHint: 'r025' }, cfg);
  assert.deepEqual([c.class, c.classSource], ['r10', 'table'], 'the table gives a class: the hint is not used');
  for (const bad of ['unknown', 'r99', 7, null, undefined, {}]) {
    c = policy.makeCell({ model: NEW, classHint: bad }, cfg);
    assert.deepEqual([c.class, c.classSource], ['unknown', 'unknown-model'], String(bad));
  }
  // a user entry beats the hint
  const mine = cfgFor('standard', { version: 2, models: { [NEW]: { class: 'r10' } } });
  c = policy.makeCell({ model: NEW, classHint: 'r025' }, mc.withCards(mine.config, mine.explicit, [], CTX));
  assert.deepEqual([c.class, c.classSource], ['r10', 'user']);
});

test('FF describeCell: each source says where the class came from; an unknown model reads "not learned yet: class rules wait for its first priced requests"', () => {
  const base = cfgFor('standard');
  const say = (cfg, facts) => policy.formatCell(resolve({ ...base, config: cfg }, policy.makeCell(facts, cfg)));
  const line = (text) => text.split('\n').find((l) => /^cell:/.test(l));
  assert.match(line(say(base.config, { model: 'claude-fable-5-2' })), /^cell: model claude-fable-5-2 \(fable, class r025\) · /);
  assert.match(line(say(base.config, { model: NEW })), /model claude-newmodel-1 \(family unknown, class unknown: not learned yet: class rules wait for its first priced requests\)/);
  assert.match(line(say(base.config, {})), /model unknown \(family unknown, class unknown: model unknown: class rules wait for its first priced requests\)/);
  const learned = mc.withCards(base.config, base.explicit, [card(NEW, R05)], CTX);
  assert.match(line(say(learned, { model: NEW })), /class r05: learned from Claude Code's cost figure\)/);
  const mine = cfgFor('standard', { version: 2, models: { [NEW]: { class: 'r10' } } });
  assert.match(line(say(mc.withCards(mine.config, mine.explicit, [], CTX), { model: NEW })), /class r10: your models entry\)/);
  assert.match(line(say(base.config, { model: null, kind: 'teammate', classHint: 'r025' })), /class r025: assumed for a teammate window \(no model\)\)/);
  assert.match(line(say(base.config, { model: NEW, kind: 'teammate', classHint: 'r025' })), /class r025: assumed r025 \(a hint, not learned\)\)/);
});

// ---------------------------------------------------------------- when.class: unknown

test('FF checkWhen: when.class accepts unknown (with the price classes), matches only unknown cells, still rejects other words', () => {
  const ok = policy.validatePolicy({ version: 1, rules: [{ id: 'u', when: { class: ['unknown'] }, set: { 'rules.level': 'lite' } }, { id: 'v', when: { class: ['r05', 'unknown'] }, set: { 'rules.level': 'lite' } }] }, 'test');
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.rules.length, 2);
  const cfg = cfgFor('standard').config;
  const unknownCell = policy.makeCell({ model: NEW }, cfg);
  const known = policy.makeCell({ model: 'claude-fable-5-2' }, cfg);
  assert.equal(policy.matchRule({ class: ['unknown'] }, unknownCell), true);
  assert.equal(policy.matchRule({ class: ['unknown'] }, known), false);
  assert.equal(policy.matchRule({ class: ['r05', 'r10'] }, unknownCell), false, 'an unknown model matches no price-class rule');
  assert.equal(policy.matchRule({ class: ['r05', 'unknown'] }, unknownCell), true);
  const bad = policy.validatePolicy({ version: 1, rules: [{ id: 'w', when: { class: ['r99'] }, set: { 'rules.level': 'lite' } }] }, 'test');
  assert.equal(bad.rules.length, 0);
  assert.match(bad.errors.join('\n'), /class/);
});

test('REG I8: both shipped policies and every file of config/examples validate with 0 errors', () => {
  for (const f of ['policy.standard.json', 'policy.strong.json']) {
    const r = policy.validatePolicy(JSON.parse(fs.readFileSync(path.join(ROOT, 'config', f), 'utf8')), f);
    assert.deepEqual(r.errors, [], f);
    assert.equal(r.rejected, false, f);
  }
  const dir = path.join(ROOT, 'config', 'examples');
  const files = fs.readdirSync(dir);
  assert.ok(files.length >= 4);
  for (const f of files) {
    const obj = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (/overlay/.test(f)) {
      const r = policy.validatePolicy(obj, f);
      assert.deepEqual(r.errors, [], f);
      assert.equal(r.rejected, false, f);
    } else {
      const r = core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify(obj), env: {} });
      assert.deepEqual(r.errors, [], f);
    }
  }
});

// ---------------------------------------------------------------- cells: unknown model, learned class

test('FF STANDARD and STRONG: an unknown model\'s main, subagent and teammate cells use no class-keyed rule; rules.level is lite; a learned r05 card gives STRONG full (strong:others-full)', () => {
  for (const profile of ['standard', 'strong']) {
    const r = cfgFor(profile);
    const keyed = new Set(Object.entries(SHIPPED).flatMap(([name, p]) => p.rules.filter((x) => x.when && x.when.class).map((x) => `${name}:${x.id}`)));
    assert.ok(keyed.size >= 6);
    for (const kind of policy.KINDS) {
      for (const effort of ['low', 'high', 'max', null]) {
        const res = resolve(r, policy.makeCell({ model: NEW, kind, effort, agentType: kind.startsWith('main') ? null : kind === 'teammate' ? 'teammate' : 'general-purpose' }, r.config));
        for (const p of policy.KNOB_PATHS) {
          const src = res.knobs[p].source;
          assert.ok(!keyed.has(src), `${profile} ${kind} ${effort} ${p} comes from a class rule ${src}`);
        }
        assert.equal(res.knobs['rules.level'].value, 'lite', `${profile} ${kind} ${effort}`);
      }
    }
    if (profile === 'strong') {
      assert.equal(resolve(r, policy.makeCell({ model: NEW, kind: 'main-interactive', effort: 'high' }, r.config)).knobs['window.tokens'].value, 433000, 'STRONG base window for an unknown model');
      const cfg = mc.withCards(r.config, r.explicit, [card(NEW, R05)], CTX);
      const res = resolve(r, policy.makeCell({ model: NEW, kind: 'main-interactive', effort: 'high' }, cfg));
      assert.equal(res.knobs['rules.level'].value, 'full');
      assert.equal(res.knobs['rules.level'].source, 'strong:others-full');
    }
  }
});

test('REG (withCards, round 2) a validated r025 card makes the unknown model act like the r025 table models (STANDARD full text); a provisional card changes nothing', () => {
  const r = cfgFor('standard');
  const lvl = (cards) => resolve(r, policy.makeCell({ model: NEW, kind: 'main-interactive', effort: 'high' }, mc.withCards(r.config, r.explicit, cards, CTX))).knobs['rules.level'].value;
  assert.equal(lvl([]), 'lite');
  assert.equal(lvl([card(NEW, R025)]), 'full');
  assert.equal(lvl([card(NEW, R025, { card: { status: 'provisional', validatedAt: null, n: 2 } })]), 'lite');
});

// ---------------------------------------------------------------- window choice (D3)

const knobsOf = (r, facts) => {
  const cell = policy.makeCell(facts, r.config);
  const res = resolve(r, cell);
  return { cell, knobs: res.knobs };
};
const choose = (r, mainFacts, teams) => {
  const m = knobsOf(r, { kind: 'main-interactive', teams, ...mainFacts });
  const tcell = lifecycle.teammateWindowCell(r.config);
  const tk = teams === true ? resolve(r, tcell).knobs : null;
  return lifecycle.windowChoice({ mainCell: m.cell, mainKnobs: m.knobs, teams, teammateKnobs: tk });
};

test('FF windowChoice (D3): STRONG, unknown or missing main, no teams -> the main cell\'s own value (433000), reason "the main session cell"', () => {
  const r = cfgFor('strong');
  for (const facts of [{ model: NEW }, { model: null }]) {
    const w = choose(r, facts, undefined);
    assert.equal(w.value, 433000, JSON.stringify(facts));
    assert.equal(w.reason, 'the main session cell');
    assert.ok(!w.quiet);
  }
  // a known model is unchanged
  assert.equal(choose(r, { model: 'claude-haiku-5-5' }, false).value, 333000);
  assert.equal(choose(r, { model: 'claude-opus-5-5' }, false).value, 433000);
});

test('FF windowChoice (D3): agent teams with an unknown main -> the main cell\'s value with the m8 reason, never the teammate window; a known main takes the teammate value', () => {
  const r = cfgFor('strong');
  const t = resolve(r, lifecycle.teammateWindowCell(r.config)).knobs['window.tokens'];
  assert.ok(Number.isInteger(t.value));
  const unknown = choose(r, { model: NEW }, true);
  assert.equal(unknown.value, 433000);
  assert.equal(unknown.reason, 'agent teams on, but the main model\'s class is not learned yet: its own cell\'s value, not the teammate window');
  const known = choose(r, { model: 'claude-haiku-5-5' }, true);
  assert.equal(known.value, t.value);
  assert.equal(known.rule, t.source);
  assert.match(known.reason, /^agent teams on: the teammate window/);
  // a learned class makes the main model known
  const learned = { ...r, config: mc.withCards(r.config, r.explicit, [card(NEW, R05)], CTX) };
  assert.equal(choose(learned, { model: NEW }, true).value, t.value);
  // a user's entry makes it known too
  const mine = cfgFor('strong', { version: 2, models: { [NEW]: { class: 'r10' } } });
  const mineC = { ...mine, config: mc.withCards(mine.config, mine.explicit, [], CTX) };
  assert.equal(choose(mineC, { model: NEW }, true).value, resolve(mineC, lifecycle.teammateWindowCell(mineC.config)).knobs['window.tokens'].value);
});

test('FF teammateWindowCell: a teammate cell of class r025 with no model and no family, source hint, on any table (no table lookup)', () => {
  for (const cfg of [cfgFor('strong').config, { ...cfgFor('strong').config, models: {} }]) {
    const c = lifecycle.teammateWindowCell(cfg);
    assert.ok(c);
    assert.deepEqual([c.model, c.family, c.class, c.classSource, c.kind, c.teams], [null, null, 'r025', 'hint', 'teammate', true]);
  }
});

test('REG windowChoice: a policy that sets no window is quiet; teams with no teammate knob uses the main value', () => {
  const r = cfgFor('standard');
  const w = choose(r, { model: NEW }, false);
  assert.equal(w.value, null);
  assert.equal(w.quiet, true);
  assert.deepEqual(lifecycle.windowChoice({ mainCell: null, mainKnobs: { 'window.tokens': { value: 400000, source: 'x' } }, teams: true, teammateKnobs: null }), { value: 400000, rule: 'x', reason: 'the main session cell' });
});

// ---------------------------------------------------------------- the library helpers for hooks and scripts

test('FF readCard and scriptCards: injected reader, fail open; a hostile, corrupt, misnamed or unreadable file gives nothing and throws nothing', () => {
  const key = NEW;
  const good = card(key, R05);
  const text = mc.serializeCard(good);
  const files = { [`/d/models/${mc.cardFileName(key)}`]: text };
  const readText = (f) => {
    if (files[f] === undefined) throw new Error('ENOENT');
    return files[f];
  };
  assert.equal(mc.readCard('/d', key, readText).key, key);
  assert.equal(mc.readCard('/d', 'claude-other-1', readText), null, 'no file');
  assert.equal(mc.readCard('/d', null, readText), null);
  assert.equal(mc.readCard(null, key, readText), null);
  assert.equal(mc.readCard('/d', key, () => { throw new Error('boom'); }), null);
  assert.equal(mc.readCard('/d', key, () => 42), null);
  assert.equal(mc.readCard('/d', key, () => '{"key": "x"'), null);
  // a card file whose key is another model's: not this model's card
  const other = card('claude-other-1', R025);
  assert.equal(mc.readCard('/d', key, () => mc.serializeCard(other)), null);

  // scriptCards: sorted by file name, at most MAX_CARDS, only valid cards under their own name
  const names = [];
  const store = {};
  for (let i = 0; i < 70; i += 1) {
    const k = `claude-m${String(i).padStart(2, '0')}-1`;
    store[mc.cardFileName(k)] = mc.serializeCard(card(k, R05));
    names.push(mc.cardFileName(k));
  }
  store['0000000000000000.json'] = mc.serializeCard(card('claude-misnamed-1', R05));
  store['zzzz.json'] = 'not json';
  store['notes.txt'] = 'x';
  const listDir = () => [...names, '0000000000000000.json', 'zzzz.json', 'notes.txt'];
  const list = mc.scriptCards('/d', { readText: (f) => store[f.split('/').pop()], listDir });
  assert.equal(list.length, mc.MAX_CARDS);
  assert.deepEqual(list.map((c) => c.key), list.map((c) => c.key).slice().sort((a, b) => mc.cardFileName(a).localeCompare(mc.cardFileName(b))));
  assert.ok(list.every((c) => c.key !== 'claude-misnamed-1'));
  assert.deepEqual(mc.scriptCards('/d', { readText, listDir: () => null }), []);
  assert.deepEqual(mc.scriptCards('/d', { readText, listDir: () => { throw new Error('x'); } }), []);
  assert.deepEqual(mc.scriptCards(null, { readText, listDir }), []);
  assert.deepEqual(mc.scriptCards('/d', {}), []);
  assert.deepEqual(mc.scriptCards('/d', { readText: () => { throw new Error('x'); }, listDir }), []);
  assert.deepEqual(mc.scriptCards('/d', { readText, listDir: () => 'nope' }), []);
});

test('REG the card library imports no Node module (the helpers take an injected reader)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'modelcard.mjs'), 'utf8');
  assert.deepEqual([...src.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]).sort(), ['./core.mjs', './policy.mjs', './telemetry.mjs']);
  assert.doesNotMatch(src, /node:/);
});

// ---------------------------------------------------------------- hooks: SessionStart reads the card file

const INTERACTIVE = { CLAUDE_CODE_ENTRYPOINT: 'cli' };
// `runs`: how many times the hook runs in the ONE context (a memo per context is only seen by a second run);
// `prepare(dataDir)`: makes something else under the data folder (a folder, a FIFO); `noRead`: a read of a card path is
// recorded in `count` and then refused (a FIFO would block the test), so the count says whether the hook tried.
function hookRun(t, { files = {}, config, env = {}, count = null, throwOn = null, runs = 1, prepare = null, noRead = false } = {}) {
  const base = tmpDir('ms-wp5-class-');
  const data = path.join(base, 'data');
  try {
    for (const [rel, text] of Object.entries(files)) write(path.join(data, rel), text);
    if (prepare) prepare(data);
    const real = h.makeContext({}).io;
    const io = {
      ...real,
      readText: (f) => {
        if (count && f.includes(`${path.sep}models${path.sep}`)) count.push(f);
        if ((throwOn || noRead) && f.includes(`${path.sep}models${path.sep}`)) throw new Error(`EIO ${f}`);
        return real.readText(f);
      },
    };
    const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...(config ? { USAGE_SAVER_CONFIG: JSON.stringify(config) } : {}), ...INTERACTIVE, ...env }, cfgDir: path.join(base, 'cfg'), home: base, now: () => T0, io });
    let out;
    for (let i = 0; i < runs; i++) assert.doesNotThrow(() => { out = h.runHook('session-start', { session_id: 'sess-1', cwd: base, hook_event_name: 'SessionStart', source: 'startup', model: NEW }, ctx); });
    const ev = readEvents(data);
    const inj = ev.filter((e) => e.component === 'rules' && e.action === 'injected').at(-1);
    const all = ev.map((e) => JSON.stringify(e)).join('\n');
    return { out, level: inj ? inj.level : null, cls: inj && inj.cell ? inj.cell.class : null, all };
  } finally {
    rm(base);
  }
}
const cardFile = (c) => ({ [`models/${mc.cardFileName(c.key)}`]: mc.serializeCard(c) });

test('FF hooks: SessionStart for --model claude-newmodel-1 with a validated r025 card file -> full text; without the file -> lite; corrupt, provisional, misnamed -> lite, no throw', () => {
  const none = hookRun(null);
  assert.equal(none.level, 'lite');
  assert.equal(none.cls, 'unknown');
  const full = hookRun(null, { files: cardFile(card(NEW, R025)) });
  assert.equal(full.level, 'full');
  assert.equal(full.cls, 'r025');
  assert.equal(hookRun(null, { files: cardFile(card(NEW, R05)) }).level, 'lite', 'r05 under STANDARD: no full text');
  assert.equal(hookRun(null, { files: cardFile(card(NEW, R025, { card: { status: 'provisional', validatedAt: null, n: 2 } })) }).level, 'lite', 'provisional card: nothing');
  assert.equal(hookRun(null, { files: cardFile(card(NEW, R025, { card: { source: 'cc-default' } })) }).level, 'lite', 'cc-default card: nothing');
  const SECRET = 'SECRET-CARD-TEXT-9f3a';
  const corrupt = hookRun(null, { files: { [`models/${mc.cardFileName(NEW)}`]: `{"key": "${SECRET}", "card": ` } });
  assert.equal(corrupt.level, 'lite');
  assert.ok(!corrupt.all.includes(SECRET), 'no file text in any event (I7)');
  const hostile = hookRun(null, { files: { [`models/${mc.cardFileName(NEW)}`]: JSON.stringify({ ...JSON.parse(mc.serializeCard(card(NEW, R025))), key: 'claude-other-1', id: SECRET }) } });
  assert.equal(hostile.level, 'lite', 'a card of another key under this name is not this model\'s');
  assert.ok(!hostile.all.includes(SECRET));
  const unreadable = hookRun(null, { files: cardFile(card(NEW, R025)), throwOn: true });
  assert.equal(unreadable.level, 'lite');
  assert.ok(!unreadable.all.includes('EIO'), 'no error text of the failed read');
});

test('FF hooks (I5): the user\'s models entry wins over the card; the card file is read once per hook run', () => {
  const mine = { version: 2, models: { [NEW]: { class: 'r10' } } };
  const r = hookRun(null, { files: cardFile(card(NEW, R025)), config: mine });
  assert.equal(r.level, 'lite');
  assert.equal(r.cls, 'r10');
  const reads = [];
  hookRun(null, { files: cardFile(card(NEW, R025)), count: reads });
  assert.equal(reads.length, 1, `one read of the card file: ${reads.length}`);
});

test('FF F3: the card read is memoised per key in the context: two runs of a hook in one context read the file once', () => {
  const reads = [];
  const r = hookRun(null, { files: cardFile(card(NEW, R025)), count: reads, runs: 2 });
  assert.equal(r.level, 'full');
  assert.equal(reads.length, 1, `one read for two runs: ${reads.length}`);
  const three = [];
  hookRun(null, { files: cardFile(card(NEW, R025)), count: three, runs: 3 });
  assert.equal(three.length, 1, `one read for three runs: ${three.length}`);
});

test('FF F6: a card path that is a folder, a FIFO or an oversized file is never read by the hooks (stat first); a regular card of the same name still is', () => {
  const name = `models/${mc.cardFileName(NEW)}`;
  const dirReads = [];
  const dir = hookRun(null, { count: dirReads, noRead: true, prepare: (d) => fs.mkdirSync(path.join(d, name), { recursive: true }) });
  assert.equal(dir.level, 'lite');
  assert.deepEqual(dirReads, [], 'a folder: not opened');
  const big = [];
  const bigRun = hookRun(null, { count: big, noRead: true, files: { [name]: `${mc.serializeCard(card(NEW, R025))}${' '.repeat(5 * 4 * mc.MAX_CARD_BYTES)}` } });
  assert.deepEqual(big, [], 'a file over 4 x MAX_CARD_BYTES: not read');
  assert.equal(bigRun.level, 'lite');
  const mk = (d) => {
    fs.mkdirSync(path.join(d, 'models'), { recursive: true });
    const r = spawnSync('mkfifo', [path.join(d, name)]);
    if (r.status !== 0) throw new Error('no mkfifo');
  };
  let fifo = null;
  try {
    const reads = [];
    fifo = hookRun(null, { count: reads, noRead: true, prepare: mk });
    assert.deepEqual(reads, [], 'a FIFO: not opened');
    assert.equal(fifo.level, 'lite');
  } catch (e) {
    if (!/no mkfifo/.test(String(e && e.message))) throw e;
  }
  const small = hookRun(null, { files: cardFile(card(NEW, R025)) });
  assert.equal(small.level, 'full');
});

test('FF F6: the lib reader and profile cell: oversized, folder and FIFO card files give nothing and do not block', () => {
  const base = tmpDir('ms-wp5-class-f6-');
  try {
    write(path.join(base, 'small.txt'), 'abc');
    write(path.join(base, 'big.txt'), 'x'.repeat(100));
    fs.mkdirSync(path.join(base, 'dir'));
    assert.equal(nodeIo.readTextBounded(path.join(base, 'small.txt'), 50), 'abc');
    assert.equal(nodeIo.readTextBounded(path.join(base, 'big.txt'), 50), null);
    assert.equal(nodeIo.readTextBounded(path.join(base, 'dir'), 50), null);
    assert.equal(nodeIo.readTextBounded(path.join(base, 'missing'), 50), null);
    const data = path.join(base, 'data');
    const file = path.join(data, 'models', mc.cardFileName(NEW));
    fs.mkdirSync(path.join(data, 'models'), { recursive: true });
    const run = () => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'profile.mjs'), '--data', data, 'cell', '--model', NEW], { encoding: 'utf8', env: isolatedEnv(base, {}), timeout: 20000 });
    write(file, `${mc.serializeCard(card(NEW, R05, { card: { validatedAt: Date.now() } }))}${' '.repeat(5 * 4 * mc.MAX_CARD_BYTES)}`);
    let a = run();
    assert.equal(a.status, 0, a.stderr);
    assert.match(a.stdout, /class unknown: not learned yet/, 'oversized card file: as if none');
    rm(file);
    fs.mkdirSync(file);
    a = run();
    assert.match(a.stdout, /class unknown: not learned yet/, 'a folder under the card name');
    fs.rmdirSync(file);
    if (spawnSync('mkfifo', [file]).status === 0) {
      a = run();
      assert.equal(a.status, 0, `a FIFO under the card name must not block: ${a.signal || a.error}`);
      assert.match(a.stdout, /class unknown: not learned yet/);
    }
  } finally {
    rm(base);
  }
});

test('FF hooks: for a known model a fresh validated card of another class overrides the seed class (ruling L2); a card older than 30 days is a prior below the seed', () => {
  const FAB = 'claude-fable-5-2';
  const DAY = 86400000;
  const fresh = cardFile(card(FAB, R05));
  const stale = cardFile(card(FAB, R05, { card: { validatedAt: T0 - 40 * DAY } }));
  const run = (files) => {
    const base = tmpDir('ms-wp5-class-');
    const data = path.join(base, 'data');
    try {
      for (const [rel, text] of Object.entries(files)) write(path.join(data, rel), text);
      const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...INTERACTIVE }, cfgDir: path.join(base, 'cfg'), home: base, now: () => T0 });
      h.runHook('session-start', { session_id: 'sess-1', cwd: base, hook_event_name: 'SessionStart', source: 'startup', model: FAB }, ctx);
      return readEvents(data).filter((e) => e.component === 'rules' && e.action === 'injected').at(-1).level;
    } finally {
      rm(base);
    }
  };
  assert.equal(run({}), 'full');
  assert.equal(run(stale), 'full', 'stale: the seed stays');
  assert.equal(run(cardFile(card(FAB, R025))), 'full');
  assert.equal(run(fresh), 'lite', 'fresh r05 card on Fable: the learned class (STANDARD gives r05 no full text)');
});

// ---------------------------------------------------------------- scripts: profile cell reads the data folder's cards

test('FF profile cell: --model claude-newmodel-1 says not learned yet; with a card file in <data>/models/ it says learned, with the learned class', () => {
  const base = tmpDir('ms-wp5-class-cli-');
  const data = path.join(base, 'data');
  try {
    const run = (args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'profile.mjs'), '--data', data, ...args], { encoding: 'utf8', env: isolatedEnv(base, {}) });
    let a = run(['cell', '--model', NEW]);
    assert.equal(a.status, 0, a.stderr);
    assert.match(a.stdout, /model claude-newmodel-1 \(family unknown, class unknown: not learned yet: class rules wait for its first priced requests\)/);
    // a fresh card: validated now (the CLI reads the clock; a card validated in the future is never stale)
    const c = card(NEW, R05, { card: { validatedAt: Date.now() } });
    write(path.join(data, 'models', mc.cardFileName(NEW)), mc.serializeCard(c));
    a = run(['cell', '--model', NEW]);
    assert.match(a.stdout, /class r05: learned from Claude Code's cost figure\)/);
    // a corrupt card file: as if there were none, no file text in the output
    write(path.join(data, 'models', mc.cardFileName(NEW)), '{"SECRET-CLI-TEXT":');
    a = run(['cell', '--model', NEW]);
    assert.equal(a.status, 0, a.stderr);
    assert.match(a.stdout, /not learned yet/);
    assert.ok(!a.stdout.includes('SECRET-CLI-TEXT') && !a.stderr.includes('SECRET-CLI-TEXT'));
  } finally {
    rm(base);
  }
});

// ---------------------------------------------------------------- I8: every known cell is unchanged

test('REG I8: every known-model grid cell resolves to the knobs of tests/fixtures/v050-known-cells.json; the fixture is byte-identical', () => {
  const file = path.join(ROOT, 'tests', 'fixtures', 'v050-known-cells.json');
  const text = fs.readFileSync(file, 'utf8');
  const want = JSON.parse(text);
  const got = knownCells();
  for (const profile of ['standard', 'strong']) {
    assert.equal(want[profile].length, 432, profile);
    assert.deepEqual(got[profile], want[profile], profile);
  }
});

test('FF grid: the base cell and every cell of the unknown model are class unknown; no known-model cell is', () => {
  const cfg = cfgFor('standard').config;
  const cells = policy.gridCells(cfg);
  const unk = cells.filter((c) => c.model === null);
  assert.ok(unk.length > 50);
  assert.ok(unk.every((c) => c.class === 'unknown' && c.classSource === 'no-model'));
  assert.ok(cells.filter((c) => c.model !== null).every((c) => c.class !== 'unknown' && c.classSource === 'table'));
  assert.equal(policy.makeCell({}, cfg).class, 'unknown');
  assert.equal(clone(cfg).models['claude-fable-5-2'].class, 'r025');
});

// ---------------------------------------------------------------- statics

test('FF static: no hook or script reads a model\'s name to choose a class; hooks/mod.mjs goes through teammateWindowCell and keeps no table lookup for the teams branch', () => {
  const mod = fs.readFileSync(path.join(ROOT, 'hooks', 'mod.mjs'), 'utf8');
  assert.match(mod, /teammateWindowCell\(cfg\)/);
  assert.doesNotMatch(mod, /\.class === 'r025'/);
  const prof = fs.readFileSync(path.join(ROOT, 'scripts', 'profile.mjs'), 'utf8');
  assert.doesNotMatch(prof, /\.class === 'r025'/);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'lib', 'lifecycle.mjs'), 'utf8'), /\.class === 'r025'/);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'lib', 'lifecycle.mjs'), 'utf8'), /the main model is not known/);
});

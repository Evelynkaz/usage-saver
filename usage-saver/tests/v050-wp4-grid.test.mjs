// 0.5.0 WP4 (SPEC-0.5.0 section 4, R4.2, R4.3; review M11): the hunter pack is off by default. With it ON every cell
// equals what 0.4.6 resolved (the frozen golden tools/v046-cells, taken from the untouched 0.4.6 tree, outside the
// named exclusion set); with it OFF no hunter-specific rule, text or marker acts.
// FF = fails first on the tree as WP3 left it; REG = regression pin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as core from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import * as rules from '../lib/rules.mjs';
import * as io from '../lib/node-io.mjs';
import { ROOT, DEFAULTS, HUNTER_ON } from './helpers.mjs';
import { shippedPolicies } from './policy-grid.mjs';

const GOLDEN = path.join(ROOT, 'tests', 'fixtures', 'v046-cells');
const PROFILES = ['standard', 'strong', 'safe'];

import { EXCLUDED, EXCLUDED_PREFIXES, SOURCE_MAP, ALLOWED_TRANSITIONS } from './v046-exclusions.mjs';
const excluded = (p) => p in EXCLUDED || EXCLUDED_PREFIXES.some((x) => p.startsWith(x));

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const pieces = rules.parsePieces(io.loadRuleTexts({ root: ROOT }).texts).pieces;
const SHIPPED = shippedPolicies();

function open(profile, on) {
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText: on ? JSON.stringify(HUNTER_ON) : undefined, env: { USAGE_SAVER_PROFILE: profile } });
  return { cfg: r.config, defaults: r.defaults, explicit: r.explicit };
}

// `patch` (optional): { '<knob>': [value, source] } laid over the resolved knobs before the text is composed (the
// normalisation of the declared 0.5.0 changes of a cell with no known model, see T9/T10 below).
function evaluate(o, facts, patch = null) {
  const cell = policy.makeCell(facts, o.cfg);
  const res = policy.resolveCell({ cell, cfg: o.cfg, defaults: o.defaults, explicit: o.explicit, shipped: SHIPPED, overlay: null });
  const rk = patch ? { ...res.knobs, ...Object.fromEntries(Object.entries(patch).map(([p, [value, source]]) => [p, { ...res.knobs[p], value, source }])) } : res.knobs;
  const knobs = {};
  for (const p of policy.KNOB_PATHS) knobs[p] = [rk[p].value, rk[p].source];
  // 0.5.0 WP7 W4: the rules text is compared as 0.4.6 had it. Two declared text changes are undone before hashing: the
  // three code lines (`rules.code`, a knob 0.4.6 did not have: composed with it off, and left out of the digest below)
  // and the public wording of line 2 ("The user prefers", was "The operator prefers"; the hunter pack keeps its own).
  const k = { ...rules.rulesKnobs(rk), code: 'off' };
  const packText = k.pack === 'hunter-v2' ? core.buildRuleBlock(o.cfg) : null;
  const shaping = { bash: !!o.cfg.shape.bash.enabled, read: !!o.cfg.shape.read.enabled };
  const text046 = rules.composeRules({ knobs: k, pieces, shaping, packText }).text.replace('\n- The user prefers decide-then-act', '\n- The operator prefers decide-then-act');
  return { cell, active: res.active, knobs, text: sha256(text046) };
}

// 0.5.0 WP7 A3 (headless deferral): the 0.4.6 rule `headless-main` set `prefix.toolDiet` off for a headless main; the rule is
// gone and `base`'s `defer` holds. One declared change: a main-headless cell whose diet resolves [defer, standard:base] is
// compared as it was in 0.4.6 ([off, standard:headless-main]); under `safe` the value stays off and only its source changes
// ([off, constraint:safe] now: the constraint acts, the rule that set the same value is gone). Anything else about the diet
// still has to match 0.4.6. `declared.headless` counts the cells normalised. Listed by pack-compare as differences of
// `prefix.toolDiet`.
const declared = { headless: 0 };
//
// 0.5.0 WP7 W4: a second declared change of the same cells: STANDARD's rule `headless-lite` gives a main-headless cell the lite
// block whatever its class, so `rules.level` of such a cell is [lite, standard:headless-lite] (class r025: was
// [full, standard:r025-rules]; other classes: [lite, standard:base]) and, in STRONG, an r025 cell no other rule moves is
// [full, strong:headless-full-r025] (the same value as 0.4.6, the source was standard:r025-rules). Compared as 0.4.6 had them.
// `declared.headlessLevel` counts the cells normalised (listed by pack-compare as differences of `rules.level`).
const declaredW4 = { headlessLevel: 0 };
function evaluateDeclared(o, facts, patch = null) {
  const r = evaluate(o, facts, patch);
  const d = r.knobs['prefix.toolDiet'];
  const std = d[0] === 'defer' && d[1] === 'standard:base';
  const safe = d[0] === 'off' && d[1] === 'constraint:safe';
  if (facts.kind !== 'main-headless') return r;
  const lv = r.knobs['rules.level'];
  // STRONG shows `strong:headless-full-r025` for an r025 cell; `standard:headless-lite` there would mean that rule is gone: a difference.
  const was = lv[1] === 'standard:headless-lite' ? (r.cell.class === 'r025' ? (o.cfg.profile === 'strong' ? null : ['full', 'standard:r025-rules']) : ['lite', 'standard:base']) : lv[1] === 'strong:headless-full-r025' ? ['full', 'standard:r025-rules'] : null;
  if (!was && !(std || safe)) return r;
  const more = { ...(patch || {}) };
  if (std || safe) {
    declared.headless += 1;
    more['prefix.toolDiet'] = ['off', 'standard:headless-main'];
  }
  if (was && !(patch && patch['rules.level'])) {
    declaredW4.headlessLevel += 1;
    more['rules.level'] = was;
  }
  return evaluate(o, facts, more);
}

function golden(profile) {
  const lines = fs.readFileSync(path.join(GOLDEN, `${profile}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { cells: lines };
}

// The tool-side equality (this set against tools/pack-compare.mjs) is asserted in tools/pack-compare.test.mjs: tests of
// the plugin read nothing outside its folder (manifest.test.mjs no-external).
test('REG T9 the exclusion set kept here names knobs of the policy table (or a prefix of none), each with its reason', () => {
  for (const [p, why] of Object.entries(EXCLUDED)) {
    assert.ok(policy.KNOB_PATHS.includes(p), `${p}: a knob of this tree`);
    assert.match(why, /^WP\d/, p);
  }
  assert.deepEqual(EXCLUDED_PREFIXES, ['effort.']);
  assert.ok(!policy.KNOB_PATHS.some((p) => p.startsWith('effort.')), 'no effort knob exists');
  assert.deepEqual(SOURCE_MAP, {});
});

// The digest of tools/pack-compare.mjs (cellDigest; a copy): every knob's [value, source] outside the excluded knobs and the
// three WP3 thresholds (their exact transitions are checked by `pack-compare --compare`), plus the rules text hash.
const THRESHOLDS = new Set(ALLOWED_TRANSITIONS.flatMap((t) => t.knobs));
const digest = (knobs, text) =>
  sha256(JSON.stringify([Object.keys(knobs).filter((p) => !excluded(p) && !THRESHOLDS.has(p) && p !== 'rules.code' && p !== 'ttl.main' && p !== 'window.stepGuard' && p !== 'prefix.skillChars').sort().map((p) => [p, knobs[p][0], knobs[p][1]]), text]));

for (const profile of PROFILES) {
  test(`FF T9/T10 ${profile}: with the pack on, every 0.4.6 cell has the same activity, knob values, sources and rules text hash (outside the exclusion set)`, () => {
    const g = golden(profile);
    const o = open(profile, true);
    assert.ok(g.cells.length >= 600, 'the compact golden is there');
    const bad = [];
    // WP5 round 3 (D2): a cell with no model (class `unknown`, was the safest class r10) legitimately differs from 0.4.6:
    // the class-r10 rules no longer match it. Exactly two changes are declared, and only they are normalised away before
    // the digest comparison (fix round 3, F4): `keepalive.maxPings` keeps its value 2 but its source was
    // `standard:keepalive-r10`; and, when old = full [strong:others-full] and new = lite [standard:base], `rules.level`
    // and with it the rules text. Every other knob of such a cell must still match 0.4.6. Listed by pack-compare.
    const PINGS_NEW = new Set(['standard:keepalive', 'standard:keepalive-subagents', 'default']);
    let unknownClass = 0;
    let pingsNormalised = 0;
    let levelNormalised = 0;
    declared.headless = 0;
    declaredW4.headlessLevel = 0;
    for (const c of g.cells) {
      const r = evaluateDeclared(o, c.facts);
      if (r.active !== c.active) {
        bad.push(`${c.key}: active ${c.active} -> ${r.active}`);
      } else if (r.cell.class !== 'unknown') {
        if (digest(r.knobs, r.text) !== c.sha256) bad.push(`${c.key}: the digest of knob values, sources and text differs`);
      } else {
        unknownClass += 1;
        const pings = r.knobs['keepalive.maxPings'];
        const level = r.knobs['rules.level'];
        const tries = [];
        for (const fixPings of pings[0] === 2 && PINGS_NEW.has(pings[1]) ? [false, true] : [false]) {
          for (const fixLevel of level[0] === 'lite' && level[1] === 'standard:base' ? [false, true] : [false]) {
            tries.push({ fixPings, fixLevel, patch: { ...(fixPings ? { 'keepalive.maxPings': [2, 'standard:keepalive-r10'] } : {}), ...(fixLevel ? { 'rules.level': ['full', 'strong:others-full'] } : {}) } });
          }
        }
        const hit = tries.find((t) => { const x = Object.keys(t.patch).length ? evaluateDeclared(o, c.facts, t.patch) : r; return digest(x.knobs, x.text) === c.sha256; });
        if (!hit) bad.push(`${c.key}: differs from 0.4.6 beyond the declared maxPings source and rules.level changes`);
        else {
          if (hit.fixPings) pingsNormalised += 1;
          if (hit.fixLevel) levelNormalised += 1;
        }
      }
      if (bad.length > 8) break;
    }
    assert.ok(unknownClass > 0 && unknownClass < g.cells.length / 2, `cells of class unknown: ${unknownClass}`);
    assert.ok(pingsNormalised > 0, 'the declared maxPings source change exists in this grid');
    assert.ok(declared.headless > 0, 'the declared headless-main diet change (WP7 A3) exists in this grid');
    assert.ok(declaredW4.headlessLevel > 0, 'the declared headless-main rules.level change (WP7 W4) exists in this grid');
    if (profile === 'strong') assert.ok(levelNormalised > 0, 'the declared STRONG rules.level change exists in this grid');
    else assert.equal(levelNormalised, 0, 'STANDARD has no rules.level change');
    assert.deepEqual(bad, [], 'a cell differs from 0.4.6: run `node plugin-v5/tools/pack-compare.mjs --compare` (the 0.4.6 tree as --old, this one as --new) for the knob, the values and the sources');
  });
}

for (const profile of PROFILES) {
  test(`FF T11 ${profile}: with the pack off no knob holds hunter-v2 or names a hunter rule, the markers are SAFETY-STOP only, a Mythos 5.2 cell equals the Fable 5.2 cell, and seat names and hunterText change nothing`, () => {
    const g = golden(profile);
    const o = open(profile, false);
    assert.deepEqual(o.cfg.shape.bash.markers, ['SAFETY-STOP:']);
    const out = new Map();
    for (const c of g.cells) {
      const r = evaluate(o, c.facts);
      assert.notEqual(r.knobs['rules.pack'][0], 'hunter-v2', c.key);
      for (const [p, [, src]] of Object.entries(r.knobs)) assert.doesNotMatch(src, /hunter/, `${c.key}: ${p} source ${src}`);
      assert.deepEqual(r.knobs['shape.bash.markers'][0], ['SAFETY-STOP:'], c.key);
      out.set(c.key, { facts: c.facts, r });
    }
    const strip = (r) => JSON.stringify({ a: r.active, k: Object.fromEntries(Object.entries(r.knobs).filter(([p]) => p !== 'window.tokens')), t: r.text });
    let compared = 0;
    for (const { facts, r } of out.values()) {
      const { model, name, hunterText, typeOrName, ...rest } = facts;
      if (model === 'claude-mythos-5-2') {
        const twin = evaluate(o, { ...facts, model: 'claude-fable-5-2' });
        assert.equal(strip(twin), strip(r), `Mythos = Fable: ${JSON.stringify(facts)}`);
        compared++;
      }
      if (name !== undefined) {
        for (const alt of [{ name: 'x1-z1', hunterText: null }, { name: 'm1-z1', hunterText: true }, { name: 'zz', hunterText: false }]) {
          assert.equal(strip(evaluate(o, { ...facts, ...alt })), strip(r), `seat ${JSON.stringify(alt)} / ${JSON.stringify(facts)}`);
        }
      }
      if (typeOrName === 'hunter-finder') assert.equal(strip(evaluate(o, { ...facts, typeOrName: 'general-purpose' })), strip(r), 'a hunter-finder type is nothing special');
    }
    assert.ok(compared > 20);
  });
}

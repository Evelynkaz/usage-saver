// 0.5.0 WP5 round 7 (D11, invariant I4): no behaviour of the shipped code or policies is keyed on a model family name.
// The scan reads every code file of lib/ hooks/ scripts/ (comments stripped; the legacy plugin name is not a model name)
// and every JSON file of config/ hooks/ .claude-plugin/ (prose keys skipped). A hit is allowed only by an entry of the
// allow lists below, each with its reason; an entry that matches nothing fails too (the list stays honest). A new
// name-keyed branch is a new hit: the test fails on it until a reason is written here and the lead agrees.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from './helpers.mjs';

const NAME = /(mythos|fable|opus|sonnet|haiku)/i;
// The old plugin's name, its variables and its folders (legacy reading of old data) are not model names.
const PLUGIN_NAME = /mythos[-_ ]?saver/gi;
const PROSE_KEYS = new Set(['basis', 'description', 'note', 'notes', 'reason', 'effect', 'label', 'text', 'comment', 'summary']);

// Code: [file, a piece of the line, reason].
export const CODE_ALLOW = [
  ['lib/policy.mjs', "export const FAMILIES", 'the family labels a cell carries (`when.family` for the user\'s own rules): a label, no shipped rule reads it'],
  ['lib/policy.mjs', "!/(fable|mythos|opus|sonnet|haiku)/.test(last)", 'reading a model id out of text (the id\'s family word): resolution, not a behaviour switch'],
  ['lib/policy.mjs', "/^claude-(?:fable|mythos|opus|sonnet|haiku)-\\d/", 'recognising a model id string: resolution'],
  ['lib/policy.mjs', "const f = /(fable|mythos|opus|sonnet|haiku)/.exec(m)", 'the family label of an id: a label for the seed table and for the user\'s rules'],
  ['lib/policy.mjs', "export const ALIAS_WORDS", 'Claude Code\'s own alias words (the engine\'s vocabulary, resolved to ids)'],
  ['lib/policy.mjs', "export const ALIASES_TO_NEWEST", 'Claude Code\'s own alias words, resolved to the newest id of the seed table'],
  ['lib/policy.mjs', "export const ALIAS_AS", 'Claude Code\'s own alias words that stand for another alias'],
  ['lib/policy.mjs', "export const ALIAS_ENV", 'the variables the engine reads for each alias word (the user\'s own mapping)'],
  ['lib/policy.mjs', "export const GRID_MODELS", 'the models the table of cells prints (a report; no lever reads it)'],
  ['lib/policy.mjs', "includes('hunter') ? ['claude-mythos-5-2'", 'the optional hunter pack\'s own cells in the printed table: only while the pack is on'],
  ['hooks/mod.mjs', 'export const STUB_MODELS', 'the seed list of models whose stub answer was probed (a model not on it is never refused by name: its own probe verdict, or the user\'s stubModelsExtra, decides)'],
  ['lib/compact.mjs', 'export const STUB_PROBED_MODELS', 'the seed list of probed models (same list as the stub gate)'],
  ['lib/modelcard.mjs', 'export const STUB_SEED_IDS', 'the seed list of probed models (same list as the stub gate), the card\'s starting verdicts'],
  ['lib/compat.mjs', 'stubMythos:', 'the verdict label text of a probe run'],
  ['lib/compat.mjs', 'stubOpus48:', 'the verdict label text of a probe run'],
  ['lib/lifecycle.mjs', 'no mid-conversation system rows (verify', 'the effect text of a switch, with the models it was measured on'],
  ['scripts/stats.mjs', 'export const FAST_MODE_MODELS', 'a note of the report (fast mode is not priced); no lever reads it'],
  ['scripts/stats.mjs', 'export const FAST_MODE_NOTE', 'the text of that note'],
  ['scripts/counterfactual.mjs', "above a model's prompt-size price step (Haiku", 'a report note that names the model whose price card has a long-prompt step'],
  ['scripts/doctor.mjs', 'summary instructions', 'a doctor text'],
  ['scripts/doctor.mjs', "model: 'claude-fable-5-2', kind: 'teammate'", 'the doctor\'s example cells for the printed effect of the policy (a report; it asks the policy, it decides nothing)'],
  ['scripts/doctor.mjs', "refuseOf('claude-fable-5-2')", 'the doctor\'s example cell'],
  ['scripts/doctor.mjs', "refuseOf('claude-opus-5-5')", 'the doctor\'s example cell'],
  ['scripts/doctor.mjs', 'const refuseWord', 'the doctor\'s text for the two example cells'],
  ['scripts/doctor.mjs', "knobsOf({ model: 'claude-fable-5-2'", 'the doctor\'s example cell'],
  ['scripts/doctor.mjs', "knobsOf({ model: 'claude-opus-5-5'", 'the doctor\'s example cell'],
  ['scripts/doctor.mjs', 'interactive main ${mainOn', 'a doctor text naming the example cells'],
  ['scripts/doctor.mjs', '--model claude-haiku-5-5', 'the release checklist\'s smoke commands, run by hand on the cheapest model'],
  ['scripts/doctor.mjs', 'Smoke set for the release checklist', 'the release checklist\'s heading'],
  ['scripts/profile.mjs', "word === 'opusplan'", 'Claude Code\'s own alias word, shown in the cell report'],
  ['scripts/profile.mjs', "policy.aliasModel('opus'", 'the plan-mode model of that alias word, shown in the cell report'],
  ['scripts/profile.mjs', "plan || 'opus'", 'the same report text'],
  ['scripts/profile.mjs', 'export const PACK_DOES', 'the optional hunter pack\'s own description'],
  ['lib/advice.mjs', 'const CACHING_OFF', 'Claude Code\'s own variable names that switch the cache off for one family: names the user may have set, read by an advice row (a report); no behaviour is keyed on them'],
  ['lib/selftest.mjs', '', 'the self-test\'s fixtures (the whole file; the line patterns would only restate it)'],
];
// JSON: [file, key path prefix (dot-joined), reason]; a hit under a prose key is never a hit.
export const JSON_ALLOW = [
  ['config/defaults.json', 'models.', 'the seed table of known models (family, class, window): the starting data the user\'s own `models` entries and the learned card override'],
  ['config/defaults.json', 'stats.pricesPerMTok.', 'the seed price table: data, overridden by the learned card and by the user\'s prices'],
  ['config/defaults.json', 'rules.packs.hunter.', 'the optional hunter pack\'s own option (off by default)'],
  ['config/examples/max-measured.overlay.json', 'rules.', 'an example overlay of measured models that a user copies: the user\'s own rule, never loaded by the plugin'],
];

// Text files (commands/, config/ .md and .txt, sent to the model or shown to the user): [file, a piece of the line, reason].
// Empty: no text file of the tree names a family today. A harmless mention is allowed here, never by editing the scan.
export const TEXT_ALLOW = [];

function stripComments(line) {
  if (/^\s*(\*|\/\*|\/\/)/.test(line)) return '';
  return line.replace(/(^|\s)\/\/.*$/, '$1').replace(/\/\*.*?\*\//g, '');
}

function walk(dir, ok) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const n of fs.readdirSync(dir, { withFileTypes: true })) {
    if (n.name === 'node_modules' || n.name === 'tests') continue;
    const p = path.join(dir, n.name);
    if (n.isDirectory()) out.push(...walk(p, ok));
    else if (ok.test(n.name)) out.push(p);
  }
  return out;
}

function jsonHits(value, trail, hits) {
  if (Array.isArray(value)) return value.forEach((v, i) => jsonHits(v, `${trail}[${i}]`, hits));
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (PROSE_KEYS.has(k)) continue;
      if (NAME.test(k.replace(PLUGIN_NAME, ''))) hits.push({ trail: `${trail}${k}.`, what: k });
      jsonHits(v, `${trail}${k}.`, hits);
    }
    return undefined;
  }
  if (typeof value === 'string' && NAME.test(value.replace(PLUGIN_NAME, ''))) hits.push({ trail, what: value });
  return undefined;
}

// Every hit of a tree: { file, where, text }.
export function scan(root) {
  const hits = [];
  for (const dir of ['lib', 'hooks', 'scripts', 'packs']) {
    for (const f of walk(path.join(root, dir), /\.m?js$/)) {
      const rel = path.relative(root, f).split(path.sep).join('/');
      fs.readFileSync(f, 'utf8').split('\n').forEach((l, i) => {
        const code = stripComments(l).replace(PLUGIN_NAME, '');
        if (NAME.test(code)) hits.push({ file: rel, where: `${rel}:${i + 1}`, text: l.trim(), kind: 'code' });
      });
    }
  }
  for (const dir of ['config', 'hooks', '.claude-plugin', 'commands', 'packs']) {
    for (const f of walk(path.join(root, dir), /\.(json|txt|md)$/)) {
      const rel = path.relative(root, f).split(path.sep).join('/');
      if (f.endsWith('.json')) {
        const found = [];
        try {
          jsonHits(JSON.parse(fs.readFileSync(f, 'utf8')), '', found);
        } catch (e) {
          hits.push({ file: rel, where: rel, text: 'not parseable JSON', kind: 'json', trail: '' });
        }
        for (const h of found) hits.push({ file: rel, where: `${rel} ${h.trail}`, text: h.what, kind: 'json', trail: h.trail });
      } else {
        // rule texts and command texts are sent to the model or shown to the user: no family name may decide anything there
        fs.readFileSync(f, 'utf8').split('\n').forEach((l, i) => {
          if (NAME.test(l.replace(PLUGIN_NAME, ''))) hits.push({ file: rel, where: `${rel}:${i + 1}`, text: l.trim(), kind: 'text' });
        });
      }
    }
  }
  return hits;
}

export function unallowed(hits, lists = { code: CODE_ALLOW, json: JSON_ALLOW, text: TEXT_ALLOW }) {
  const usedCode = new Set();
  const usedJson = new Set();
  const usedText = new Set();
  const bad = [];
  for (const h of hits) {
    if (h.kind === 'code') {
      const i = lists.code.findIndex(([f, piece]) => f === h.file && h.text.includes(piece));
      if (i >= 0) usedCode.add(i);
      else bad.push(`${h.where}: ${h.text.slice(0, 140)}`);
    } else if (h.kind === 'json') {
      const i = lists.json.findIndex(([f, prefix]) => f === h.file && h.trail.startsWith(prefix));
      if (i >= 0) usedJson.add(i);
      else bad.push(`${h.where}: ${String(h.text).slice(0, 140)}`);
    } else {
      const i = lists.text.findIndex(([f, piece]) => f === h.file && h.text.includes(piece));
      if (i >= 0) usedText.add(i);
      else bad.push(`${h.where}: ${String(h.text).slice(0, 140)}`);
    }
  }
  return { bad, staleCode: lists.code.filter((_, i) => !usedCode.has(i)).map((e) => e[1]), staleJson: lists.json.filter((_, i) => !usedJson.has(i)).map((e) => `${e[0]} ${e[1]}`), staleText: lists.text.filter((_, i) => !usedText.has(i)).map((e) => e[1]) };
}

test('no behaviour of the shipped code or policies is keyed on a model family name: every hit is on the allow list with a reason', () => {
  const r = unallowed(scan(ROOT));
  assert.deepEqual(r.bad, [], 'a model family name outside the allow list (a new name-keyed branch? key it on the class or a measured fact; or add a reason to the allow list)');
});

test('the allow lists hold no stale entry, and every entry has a reason', () => {
  const r = unallowed(scan(ROOT));
  assert.deepEqual(r.staleCode, [], 'allow-list entries (code) that match no line');
  assert.deepEqual(r.staleJson, [], 'allow-list entries (JSON) that match nothing');
  for (const e of [...CODE_ALLOW, ...JSON_ALLOW]) assert.ok(typeof e[2] === 'string' && e[2].length > 10, String(e[1]));
});

test('text files (commands, config .md / .txt) have an allow list too: a harmless mention is allowed by [file, piece, reason] of its own line, another line of the file is still a hit, and an entry that matches nothing is stale', () => {
  assert.ok(Array.isArray(TEXT_ALLOW));
  const r = unallowed(scan(ROOT));
  assert.deepEqual(r.staleText, [], 'allow-list entries (text) that match no line');
  for (const e of TEXT_ALLOW) assert.ok(typeof e[2] === 'string' && e[2].length > 10, String(e[1]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-'));
  try {
    fs.mkdirSync(path.join(dir, 'commands'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'commands', 'a.md'), ['one line is fine', 'the harmless mention of Opus here', 'if the model is opus then do x', ''].join('\n'));
    const hits = scan(dir);
    assert.equal(hits.length, 2);
    assert.ok(hits.every((h) => h.kind === 'text'));
    const lists = { code: [], json: [], text: [['commands/a.md', 'harmless mention', 'a mention that decides nothing'], ['commands/a.md', 'nothing here', 'an entry that matches no line']] };
    const u = unallowed(hits, lists);
    assert.equal(u.bad.length, 1, u.bad.join('\n'));
    assert.ok(u.bad[0].startsWith('commands/a.md:3:'));
    assert.deepEqual(u.staleText, ['nothing here']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the scan catches a new name-keyed branch (a scratch copy with one added line, as a user of the guard would meet it)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-'));
  try {
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'lib', 'x.mjs'), [
      "// a comment that says opus is fine",
      "const legacy = 'MYTHOS_SAVER_DATA_DIR'; // the old plugin's variable", // legacy-0.4.6: a fixture line the scan must not count
      "export const f = (m) => (/opus/.test(m) ? 1 : 2);",
      "export const g = (model) => model === 'claude-sonnet-5-5';",
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'config', 'policy.x.json'), JSON.stringify({ rules: [{ id: 'r', basis: 'measured on Fable', when: { model: ['claude-fable-5-2'] }, set: {} }, { id: 'q', when: { family: ['haiku'] } }] }));
    const r = unallowed(scan(dir));
    assert.equal(r.bad.length, 4, r.bad.join('\n'));
    assert.ok(r.bad.some((b) => b.startsWith('lib/x.mjs:3:')) && r.bad.some((b) => b.startsWith('lib/x.mjs:4:')));
    assert.ok(r.bad.some((b) => b.includes('claude-fable-5-2')) && r.bad.some((b) => b.includes('haiku')));
    assert.ok(!r.bad.some((b) => b.startsWith('lib/x.mjs:1:') || b.startsWith('lib/x.mjs:2:')), 'a comment and the legacy plugin name are no hits');
    assert.ok(!r.bad.some((b) => b.includes('measured on Fable')), 'a prose key is no hit');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

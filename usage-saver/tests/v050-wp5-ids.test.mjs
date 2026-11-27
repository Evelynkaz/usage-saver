// 0.5.0 WP5 round 1 (SPEC-0.5.0 section 5, R5.2; WP5-PLAN D7, D7a): model ids are normalised the way Claude Code
// resolves them (gateway `vendor/` path segments, cloud prefixes, inference-profile ARNs that carry a model id, dated
// ids), the `[1m]` suffix is kept as a flag next to the id, and a spelling that merely contains a table id resolves for
// SEED lookups only. No behaviour change for a model id the plugin already knew.
// FF = fails first on the pre-round tree; REG = regression pin, passes before and after (named in the title).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as policy from '../lib/policy.mjs';
import { ROOT, DEFAULTS } from './helpers.mjs';
import { knownCells } from './policy-grid.mjs';

const T = DEFAULTS.models;
const ARN_FOUNDATION = 'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-4-5-20250929-v1:0';
const ARN_SYSTEM = 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-5-20250929-v1:0';
const ARN_APP = 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3d4e5f6';
const VERTEX = 'projects/p/locations/l/publishers/anthropic/models/claude-opus-4-5@20251101';

test('FF normalizeModelId: a gateway vendor path, a Vertex resource path, both Bedrock ARNs that carry a model id, a two-part region prefix', () => {
  const n = policy.normalizeModelId;
  assert.equal(n('anthropic/claude-opus-4-8'), 'claude-opus-4-8');
  assert.equal(n('openrouter/anthropic/claude-opus-4-8'), 'claude-opus-4-8');
  assert.equal(n(VERTEX), 'claude-opus-4-5');
  assert.equal(n(ARN_FOUNDATION), 'claude-sonnet-4-5');
  assert.equal(n(ARN_SYSTEM), 'claude-sonnet-4-5');
  assert.equal(n('us-gov.anthropic.claude-sonnet-5-5-v1:0'), 'claude-sonnet-5-5');
  assert.equal(n('eu.anthropic.claude-sonnet-4-5-20250929-v1:0'), 'claude-sonnet-4-5');
  assert.equal(n('anthropic/claude-opus-4-6[1m]'), 'claude-opus-4-6');
});

test('FF normalizeModelId: an application inference-profile ARN carries no model id, so it reduces to its profile id and stays unknown', () => {
  assert.equal(policy.normalizeModelId(ARN_APP), 'a1b2c3d4e5f6');
  const info = policy.modelInfo(ARN_APP, T);
  assert.deepEqual([info.id, info.family, info.classSource], ['a1b2c3d4e5f6', null, 'unknown-model']);
  assert.equal(info.class, policy.SAFEST_CLASS);
});

test('REG normalizeModelId: the spellings 0.4.6 knew reduce as before (case, [1m], dates, geo prefix, @date, -v1:0), junk is null', () => {
  const n = policy.normalizeModelId;
  assert.equal(n('claude-opus-5-5[1m]'), 'claude-opus-5-5');
  assert.equal(n('CLAUDE-OPUS-5-5'), 'claude-opus-5-5');
  assert.equal(n('anthropic.claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(n('us.anthropic.claude-opus-5-5-v1:0'), 'claude-opus-5-5');
  assert.equal(n('claude-opus-5-5@20261101'), 'claude-opus-5-5');
  assert.equal(n('claude-opus-5-5-20261101'), 'claude-opus-5-5');
  assert.equal(n('claude-sonnet-4-5-20250929'), 'claude-sonnet-4-5');
  for (const junk of ['', '   ', null, undefined, 42, {}]) assert.equal(n(junk), null, String(junk));
});

test('FF normalizeModelId: a path with nothing after the last slash names no model', () => {
  for (const junk of ['/', 'anthropic/', 'a/b/']) assert.equal(policy.normalizeModelId(junk), null, junk);
});

test('FF resolveModelId: a table id contained in a longer spelling resolves, a newer or unlisted version never maps onto an older one', () => {
  const r = (x) => policy.resolveModelId(x, T);
  assert.equal(r('my-claude-opus-5-5-deploy'), 'claude-opus-5-5');
  assert.equal(r('claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(r('claude-opus-5-preview'), 'claude-opus-5', 'a word after the id is not a version');
  assert.equal(r('claude-opus-5-5-preview'), 'claude-opus-5-5', 'the longest table id wins over claude-opus-5');
  assert.equal(r('anthropic/claude-opus-4-8'), 'claude-opus-4-8');
  assert.equal(r(ARN_SYSTEM), 'claude-sonnet-4-5', 'the ARN reduces first');
  for (const unknown of ['claude-opus-5-6', 'claude-opus-5-55', 'claude-sonnet-6', 'claude-newmodel-1', 'claude-haiku-9-9', 'claude-fable-5-3']) assert.equal(r(unknown), unknown, `${unknown} stays itself`);
  assert.equal(policy.modelInfo('claude-opus-5-6', T).classSource, 'unknown-model');
  assert.equal(policy.modelInfo('claude-sonnet-6', T).classSource, 'unknown-model');
  assert.equal(r(ARN_APP), 'a1b2c3d4e5f6');
  assert.equal(r(null), null);
  assert.equal(r('claude-opus-5-5', null), 'claude-opus-5-5', 'no table: the normalised id');
});

test('F4 a table id at the END of a spelling resolves like one in the middle: my-claude-opus-5-5, vendor-claude-sonnet-5-5', () => {
  const r = (x) => policy.resolveModelId(x, T);
  assert.equal(r('my-claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(r('vendor-claude-sonnet-5-5'), 'claude-sonnet-5-5');
  assert.equal(r('my-claude-opus-5-5-deploy'), 'claude-opus-5-5');
  assert.equal(policy.modelInfo('my-claude-opus-5-5', T).class, 'r05');
  assert.equal(policy.modelInfo('my-claude-opus-5-5', T).classSource, 'table');
  // a version that continues the id still never maps onto the older one, at the end or inside
  for (const unknown of ['my-claude-opus-5-55', 'my-claude-opus-5-5x', 'claude-opus-5-5x', 'xclaude-opus-5-5']) assert.equal(r(unknown), unknown, unknown);
});

test('F10 a gateway path whose last segment names no model resolves to the Claude id before it: claude-opus-5-5/latest and claude-sonnet-5-5/latest are two models', () => {
  const n = policy.normalizeModelId;
  assert.equal(n('claude-opus-5-5/latest'), 'claude-opus-5-5');
  assert.equal(n('claude-sonnet-5-5/latest'), 'claude-sonnet-5-5');
  assert.equal(n('vendor/anthropic.claude-sonnet-4-5-20250929-v1:0/stable[1m]'), 'claude-sonnet-4-5');
  assert.equal(policy.makeCell({ model: 'claude-opus-5-5/latest' }, { models: T }).class, 'r05');
  assert.equal(policy.makeCell({ model: 'claude-sonnet-5-5/latest' }, { models: T }).model, 'claude-sonnet-5-5');
  // the last segment still wins when it is a model; and for unknown names (no Claude id before) it is still the last
  assert.equal(n('anthropic/claude-opus-4-8'), 'claude-opus-4-8');
  assert.equal(n('claude-opus-5-5/my-opus-proxy'), 'my-opus-proxy');
  assert.equal(n('acme/gateway-model-3'), 'gateway-model-3');
  assert.equal(n('claude-opus-5-5/'), null);
});

test('FF Bedrock ARNs of each kind through modelInfo: foundation model and system profile -> Sonnet 4.5; a model id the table lacks is still unknown', () => {
  for (const arn of [ARN_FOUNDATION, ARN_SYSTEM]) {
    const i = policy.modelInfo(arn, { ...T, 'claude-sonnet-4-5': { family: 'sonnet', class: 'r10' } });
    assert.deepEqual([i.id, i.family, i.class, i.classSource], ['claude-sonnet-4-5', 'sonnet', 'r10', 'table'], arn);
  }
});

test('FF modelRef and the 1M flag: [1m] (and [2m]) travels beside the id, never inside it; makeCell carries it, class and price ignore it', () => {
  assert.deepEqual(policy.modelRef('claude-opus-4-6[1m]', T), { id: 'claude-opus-4-6', oneM: true });
  assert.deepEqual(policy.modelRef('claude-opus-4-6', T), { id: 'claude-opus-4-6', oneM: false });
  assert.deepEqual(policy.modelRef('Claude-Opus-4-6[2M]', T), { id: 'claude-opus-4-6', oneM: true });
  assert.deepEqual(policy.modelRef('anthropic/claude-opus-4-8[1m]', T), { id: 'claude-opus-4-8', oneM: true });
  assert.deepEqual(policy.modelRef(null, T), { id: null, oneM: false });
  const cfg = { models: T };
  const a = policy.makeCell({ model: 'claude-sonnet-4-6[1m]' }, cfg);
  const b = policy.makeCell({ model: 'claude-sonnet-4-6' }, cfg);
  assert.equal(a.oneM, true);
  assert.equal(b.oneM, false);
  assert.deepEqual([a.model, a.class, a.classSource], [b.model, b.class, b.classSource]);
  assert.equal(a.class, 'r10');
  assert.equal(policy.makeCell({ model: 'claude-sonnet-4-6', oneM: true }, cfg).oneM, true, 'facts.oneM (a flag read elsewhere) is carried');
  assert.equal(policy.makeCell({}, cfg).oneM, false);
  assert.deepEqual(Object.keys(policy.cellTag(a)).sort(), ['class', 'ctxBand', 'effort', 'family', 'kind', 'reqBand'], 'not a record field');
  // not a when-key: a rule naming it is refused
  const errors = policy.validatePolicy({ version: 1, rules: [{ id: 'x', when: { oneM: true }, set: { 'rules.level': 'full' } }] }, 'policy.json').errors;
  assert.ok(errors.length > 0, 'oneM is not a condition');
});

test('FF a gateway or cloud spelling of a known model has the class, family and knobs of the plain id', () => {
  const cfg = { models: T, profile: 'standard' };
  const plain = policy.modelInfo('claude-opus-4-8', T);
  for (const s of ['anthropic/claude-opus-4-8', 'us-gov.anthropic.claude-opus-4-8-v1:0', 'vendor/x/claude-opus-4-8[1m]']) {
    const i = policy.modelInfo(s, T);
    assert.deepEqual([i.id, i.family, i.class, i.classSource], [plain.id, plain.family, 'r10', 'table'], s);
    assert.equal(policy.makeCell({ model: s }, cfg).model, 'claude-opus-4-8');
  }
});

test('REG I8: cell.model stays the normalised spelling, so a user rule keyed on `model` matches what it matched', () => {
  const cfg = { models: T };
  assert.equal(policy.makeCell({ model: 'us.anthropic.claude-opus-4-8-v1:0' }, cfg).model, 'claude-opus-4-8');
  const r = policy.validatePolicy({ version: 1, rules: [{ id: 'by-model', when: { model: ['claude-opus-4-8[1m]'] }, set: { 'rules.level': 'full' } }] }, 'policy.json');
  assert.deepEqual(r.errors, []);
  assert.equal(policy.matchRule(r.rules[0].when, policy.makeCell({ model: 'claude-opus-4-8@20260101' }, cfg)), true);
});

test('FF a spelling that merely contains a table id keeps its own name as cell.model (a rule keyed on it still matches) but takes the contained entry\'s class', () => {
  const cfg = { models: T };
  const c = policy.makeCell({ model: 'my-claude-opus-5-5-deploy' }, cfg);
  assert.deepEqual([c.model, c.class, c.classSource], ['my-claude-opus-5-5-deploy', 'r05', 'table']);
  const r = policy.validatePolicy({ version: 1, rules: [{ id: 'by-model', when: { model: ['my-claude-opus-5-5-deploy'] }, set: { 'rules.level': 'full' } }] }, 'policy.json');
  assert.deepEqual(r.errors, []);
  assert.equal(policy.matchRule(r.rules[0].when, c), true);
});

test('FF validateModelTable refuses a key that is not its normal form, now also a gateway path (the entry names the plain id)', () => {
  const errors = [];
  const out = policy.validateModelTable({ 'anthropic/claude-x': { family: 'opus', class: 'r10' }, 'claude-y': { family: 'opus', class: 'r10' } }, errors);
  assert.deepEqual(Object.keys(out), ['claude-y']);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /anthropic\/claude-x: not a plain model id \(use claude-x\)/);
});

test('REG step 0: the effective knobs of every known-model grid cell equal tests/fixtures/v050-known-cells.json, which tools/known-cells.mjs wrote before this round changed anything', () => {
  const want = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'v050-known-cells.json'), 'utf8'));
  const got = knownCells();
  assert.deepEqual(Object.keys(got), ['standard', 'strong']);
  for (const profile of ['standard', 'strong']) {
    const keys = want[profile].map((c) => c.key);
    assert.equal(new Set(keys).size, keys.length, `${profile}: keys are unique`);
    assert.deepEqual(got[profile].map((c) => c.key), keys, `${profile}: the same cells`);
    for (const m of policy.GRID_MODELS.filter((x) => x !== 'unknown-model')) assert.ok(keys.some((k) => k.startsWith(`${m} `)), `${profile}: ${m} is listed`);
    for (let i = 0; i < keys.length; i++) assert.deepEqual(got[profile][i], want[profile][i], `${profile}: ${keys[i]}`);
  }
});

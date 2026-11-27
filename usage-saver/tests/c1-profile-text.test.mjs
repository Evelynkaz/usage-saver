// C1 built-in text (P2, shipped after the A/B): the 0.4.6 `lean-high-s` text (v2 + the schema line, byte-identical, except the plugin name in line 1 (0.5.0 R1.4), to
// the golden copy of the schema text) is still built by core.buildRuleBlock(cfg, { schema: true }) and pinned, but nothing
// selects it since the effort governor was removed: every agent the hunter pack targets gets v2.
// B2: agents the pack does not target get the level text of their cell (`builtin-<level>`); events are
// component `rules`, action `injected`.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as c from '../lib/core.mjs';
import * as h from '../lib/handlers.mjs';
import { ROOT, DEFAULTS, clone, tmpDir, rm, write, readEvents, hookInput, withHunter } from './helpers.mjs';

const V2_SHA = '1faa12b79087f42240a21b0790532772a2032a022d86aeefe1e4ae86d1a7db9b';
const V2_SCHEMA_SHA = '57f462f8ae522d5062d81ba4e3919615c1986a87cb0dc3c42f7a656dbfcb32f7';
const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
// A copy of the golden copy of the schema text (the text the A/B measured), kept inside the plugin.
const BENCH_FILE = path.join(ROOT, 'tests', 'fixtures', 'c1-v2-schema.txt');
// The effort governor is off by default (hard rule); these cases opt in to it.
const LEAN = { USAGE_SAVER_PROFILE: 'lean' };

test('pinned: built-in v2 is 2,425 chars (sha256 1faa12b7...), the lean text 2,641 chars (sha256 57f462f8...)', () => {
  const v2 = c.buildRuleBlock(DEFAULTS);
  const schema = c.buildRuleBlock(DEFAULTS, { schema: true });
  assert.equal(v2.length, 2425);
  assert.equal(sha(v2), V2_SHA);
  assert.equal(schema.length, 2641);
  assert.equal(sha(schema), V2_SCHEMA_SHA);
  // The lean text is v2 with one line before the floor, nothing else.
  const lines = schema.split('\n');
  assert.equal(lines[lines.length - 2], c.SCHEMA_LINE);
  assert.equal([...lines.slice(0, -2), lines[lines.length - 1]].join('\n'), v2);
});

test('the lean text is byte-identical, except the plugin name in line 1 (0.5.0 R1.4), to the file the A/B measured (the golden copy of the schema text, copied to tests/fixtures)', () => {
  assert.equal(c.buildRuleBlock(DEFAULTS, { schema: true }), fs.readFileSync(BENCH_FILE, 'utf8'));
});


let base;
let data;
beforeEach(() => {
  base = tmpDir();
  data = path.join(base, 'data');
});
afterEach(() => rm(base));

// 0.5.0 WP4: the hunter pack is off unless a case sets packOn (every case that runs a hook is the hunter text for a
// Mythos agent or hunter-finder: the pack is merged into the config the case passes).
let packOn = false;
afterEach(() => {
  packOn = false;
});
const ctxWith = (env = {}) => h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data, ...env, ...(packOn ? { USAGE_SAVER_CONFIG: JSON.stringify(withHunter(env.USAGE_SAVER_CONFIG ? JSON.parse(env.USAGE_SAVER_CONFIG) : null)) } : {}) }, cfgDir: path.join(base, 'cfg'), home: base });
const start = (fields, env) => h.runHook('subagent-start', hookInput({ hook_event_name: 'SubagentStart', cwd: base, ...fields }), ctxWith(env));
const own = (agentId, model, extra = {}) => write(c.agentRecordPath(data, 'sess-1', agentId), JSON.stringify(c.agentRecord({ sessionId: 'sess-1', agentId, subagentType: 'hunter-finder', model, ...extra })));
let n = 0;
const pending = (key, fields) => write(c.pendingRecordPath(data, 'sess-1', key, `toolu_${++n}`), JSON.stringify(c.agentRecord({ sessionId: 'sess-1', agentId: null, ...fields })));
const lastInject = () => readEvents(data).filter((e) => e.component === 'rules' && e.action === 'injected').at(-1);
const injected = () => readEvents(data).filter((e) => e.component === 'rules' && e.action === 'injected');
const textOf = (out) => out.hookSpecificOutput.additionalContext;

test('defaults: hunter-finder on Mythos gets v2, from a resolved record and from a pre-spawn record', () => {
  packOn = true;
  own('d1', 'claude-mythos-5-2');
  assert.equal(sha(textOf(start({ agent_id: 'd1', agent_type: 'hunter-finder' }))), V2_SHA);
  pending('hunter-finder', { subagentType: 'hunter-finder', model: 'claude-mythos-5-2', modelSource: 'definition' });
  assert.equal(sha(textOf(start({ agent_id: 'd2', agent_type: 'hunter-finder' }))), V2_SHA);
  assert.deepEqual(injected().map((e) => `${e.source}:${!!e.lean}`), ['builtin-v2:false', 'builtin-v2:false']);
});

test('the old governor spellings (PROFILE=lean, EFFORT=lean, effort.profile lean) never select the schema text: hunter-finder on Mythos gets v2', () => {
  packOn = true;

  const cfgLean = JSON.stringify({ effort: { profile: 'lean' } });
  for (const [i, env] of [LEAN, { USAGE_SAVER_EFFORT: 'lean' }, { USAGE_SAVER_CONFIG: cfgLean }].entries()) {
    own(`f${i}`, 'claude-mythos-5-2');
    const out = start({ agent_id: `f${i}`, agent_type: 'hunter-finder' }, env);
    assert.equal(sha(textOf(out)), V2_SHA, JSON.stringify(env));
    const ev = lastInject();
    assert.deepEqual([ev.source, ev.textSha256, ev.chars, ev.lean, ev.by, ev.record], ['builtin-v2', V2_SHA, 2425, undefined, 'type', 'spawn']);
  }
});

test('v2 cases: no record (model unknown), Opus, an unverified guess, disagreeing pending records, profile off', () => {
  packOn = true;
  assert.equal(sha(textOf(start({ agent_id: 'u1', agent_type: 'hunter-finder' }))), V2_SHA, 'model unknown');
  own('o1', 'claude-opus-5-5');
  assert.equal(sha(textOf(start({ agent_id: 'o1', agent_type: 'hunter-finder' }))), V2_SHA, 'Opus finder: v2');
  pending('hunter-finder', { subagentType: 'hunter-finder', model: 'claude-mythos-5-2', modelSource: 'parent-unverified' });
  assert.equal(sha(textOf(start({ agent_id: 'p1', agent_type: 'hunter-finder' }))), V2_SHA, 'unverified guess');
  pending('hunter-finder', { subagentType: 'hunter-finder', model: 'claude-mythos-5-2', modelSource: 'definition' });
  assert.equal(sha(textOf(start({ agent_id: 'p2', agent_type: 'hunter-finder' }))), V2_SHA, 'pending records disagree on the pack: v2');
  own('m1', 'claude-mythos-5-2');
  assert.equal(sha(textOf(start({ agent_id: 'm1', agent_type: 'hunter-finder' }, { USAGE_SAVER_EFFORT: 'off' }))), V2_SHA, 'the retired EFFORT variable changes nothing: v2');
  assert.deepEqual(injected().map((e) => `${e.source}:${!!e.lean}`), ['builtin-v2:false', 'builtin-v2:false', 'builtin-v2:false', 'builtin-v2:false', 'builtin-v2:false']);
  // Config v2: USAGE_SAVER_PROFILE=off is the plugin profile off, the plugin inert (governor included).
  own('m2', 'claude-mythos-5-2');
  assert.deepEqual(start({ agent_id: 'm2', agent_type: 'hunter-finder' }, { USAGE_SAVER_PROFILE: 'off' }), {}, 'profile off: nothing injected');
});

test('a named Mythos teammate (targeted by model) gets the pack text; one on Opus is not targeted at all', () => {
  packOn = true;
  own('tm1', 'claude-mythos-5-2', { subagentType: 'teammate', name: 'mythos-A', isTeammate: true });
  // B2: a teammate also carries the STANDARD long-agent lines, after the unchanged pack block.
  const text = textOf(start({ agent_id: 'tm1', agent_type: 'mythos-A' }));
  const pack = c.buildRuleBlock(DEFAULTS);
  assert.equal(sha(pack), V2_SHA);
  assert.ok(text.startsWith(pack + '\n'), 'the pack block, byte for byte, first');
  // B2 review F6: the add-on header, then the three STANDARD long-agent lines; 0.4.0 item 9: the teammate's role line.
  assert.equal(text.slice(pack.length + 1).split('\n').length, 5, 'then the header, the three STANDARD long-agent lines and the teammate line');
  assert.match(text, /\n- Each message to the lead wakes it and re-reads its context: one complete message when the part is done costs less than progress or acknowledgement messages\.$/);
  assert.match(text.slice(pack.length + 1), /^Further notes from the usage-saver plugin for this agent;/);
  assert.equal(lastInject().by, 'model');
  assert.deepEqual(lastInject().lines.longAgent, ['patch-data-files', 'save-rerun-scripts', 'no-bash-description']);
  own('tm2', 'claude-opus-5-5', { subagentType: 'teammate', name: 'opus-A', isTeammate: true });
  start({ agent_id: 'tm2', agent_type: 'opus-A' });
  assert.deepEqual([lastInject().source, lastInject().pack], ['builtin-lite', 'none'], 'Opus teammate: not the pack, the lite level');
  own('v1', 'claude-opus-5-5', { subagentType: 'hunter-verifier' });
  start({ agent_id: 'v1', agent_type: 'hunter-verifier' });
  assert.deepEqual([lastInject().source, lastInject().pack], ['builtin-lite', 'none'], 'other hunter roles are not targeted by default');
});

test('inject.textFile and inject.text still override the built-in choice', () => {
  packOn = true;
  own('f1', 'claude-mythos-5-2');
  const file = write(path.join(base, 'mine.txt'), 'my notes');
  assert.equal(textOf(start({ agent_id: 'f1' }, { USAGE_SAVER_CONFIG: JSON.stringify({ inject: { textFile: file } }) })), 'my notes');
  own('f2', 'claude-mythos-5-2');
  assert.equal(textOf(start({ agent_id: 'f2' }, { USAGE_SAVER_CONFIG: JSON.stringify({ inject: { text: 'inline' } }) })), 'inline');
  own('f3', 'claude-mythos-5-2');
  start({ agent_id: 'f3' }, { USAGE_SAVER_CONFIG: JSON.stringify({ inject: { textFile: path.join(base, 'missing.txt') } }) });
  assert.equal(readEvents(data).find((e) => e.component === 'error').fallback, 'builtin-v2', 'a broken textFile falls back to the profile built-in');
});

// Round X5, H1 and H2.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as io from '../lib/node-io.mjs';
import * as core from '../lib/core.mjs';
import * as lc from '../lib/lifecycle.mjs';
import * as tel from '../lib/telemetry.mjs';

test('H1: the spill-size error quotes its file, so the scrubbed text holds only the base name, also for a path with a space', () => {
  const file = '/home/ann smith/My Docs/spill dir/out 1.txt';
  const fake = { mkdirp() {}, writeText() {}, stat: () => ({ size: 3 }) };
  let err = null;
  try {
    io.writeVerified(file, 'abcdef', fake);
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'the copy was short');
  assert.match(err.message, /^spill file '.*out 1\.txt' has 3 bytes, expected 6$/);
  const s = core.scrubPaths(err.message);
  assert.equal(s, "spill file 'out 1.txt' has 3 bytes, expected 6");
  assert.doesNotMatch(s, /ann|Docs|spill dir/);
});

test('H2: the heartbeat keeps the model by the rule telemetry uses: <id>/v2 keeps the model, an ARN and a projects path keep no account or project part', () => {
  const hbModel = (m) => lc.makeHeartbeat({ plan: { decisions: [], model: m, sessionId: 's', outcome: 'applied' }, nowMs: 0 }).model;
  const cases = [
    ['claude-haiku-5-5/v2', 'claude-haiku-5-5'], // (the model, not the word `v2`; the version suffix is normalised away as telemetry does)
    ['arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-haiku-5-5-v1:0', 'us.anthropic.claude-haiku-5-5-v1:0'],
    ['projects/my-proj-42/locations/eu/publishers/anthropic/models/claude-opus-5-5', 'claude-opus-5-5'],
    ['claude-opus-5-5', 'claude-opus-5-5'],
  ];
  for (const [input, want] of cases) {
    const kept = tel.modelStr(input, 80);
    assert.equal(hbModel(input), kept, `heartbeat and telemetry agree on ${input}`);
    assert.equal(hbModel(input), want, input);
    assert.doesNotMatch(String(hbModel(input)), /123456789012|my-proj-42|locations/);
  }
  assert.equal(hbModel(null), null);
  // the "model changed" check compares the models, not the word `v2`
  const prior = (model) => ({ session: 's1', model, switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: { action: 'set', value: '125000', result: 'set', rule: 'window.stepGuard' } } });
  const run = (pm, model) => lc.decideSwitches({ desired: [{ name: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', value: '333000', rule: 'strong:r10-window' }], env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '125000' }, settings: {}, prior: prior(pm), sessionId: 's2', model }).find((x) => x.name === 'CLAUDE_CODE_AUTO_COMPACT_WINDOW');
  assert.equal(run('claude-haiku-5-5/v2', 'claude-haiku-5-5/v2').action, 'kept', 'the same model');
  assert.equal(run('claude-haiku-5-5/v2', 'claude-opus-5-5/v2').action, 're-set', 'a different model behind the same last word');
});

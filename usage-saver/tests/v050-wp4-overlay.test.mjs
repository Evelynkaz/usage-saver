// 0.5.0 WP4 (SPEC-0.5.0 I8, R4.7; review B3; plan T12-T14): every policy and config that was valid on 0.4.6 stays valid with
// the hunter pack off and on; `rules.pack: "hunter-v2"` written by a user still delivers the text with the pack off; the
// when-keys pack, packEnabled and hunterEvidence validate and, with the pack off, match nothing.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as core from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import * as h from '../lib/handlers.mjs';
import { ROOT, DEFAULTS, HUNTER_ON, tmpDir, rm, write, readEvents, hookInput } from './helpers.mjs';
import { shippedPolicies } from './policy-grid.mjs';

const read = (f) => fs.readFileSync(f, 'utf8');
const dirOf = (d) => fs.readdirSync(d).filter((f) => f.endsWith('.json')).map((f) => path.join(d, f));
const EXAMPLES = [...dirOf(path.join(ROOT, 'tests', 'fixtures', 'v046', 'examples')), ...dirOf(path.join(ROOT, 'config', 'examples'))];
const SHIPPED = shippedPolicies();
const cfgOf = (on, profile = 'standard') => core.resolveConfig({ defaults: DEFAULTS, fileText: on ? JSON.stringify(HUNTER_ON) : undefined, env: { USAGE_SAVER_PROFILE: profile } });

let base;
beforeEach(() => (base = tmpDir()));
afterEach(() => rm(base));

test('REG T12 every file of the 0.4.6 examples and of config/examples validates with 0 errors and the same rules, the pack off and on', () => {
  assert.ok(EXAMPLES.length >= 7, EXAMPLES.join(', '));
  for (const file of EXAMPLES) {
    const value = JSON.parse(read(file));
    const name = path.basename(file);
    if (/overlay/.test(name)) {
      const v = policy.validatePolicy(value, 'policy.json');
      assert.deepEqual(v.errors, [], name);
      assert.equal(v.rejected, false, name);
      for (const profile of ['standard', 'strong']) {
        const seen = [];
        for (const on of [false, true]) {
          const r = cfgOf(on, profile);
          const cell = policy.makeCell({ model: 'claude-mythos-5-2', kind: 'teammate', name: 'm1-z1', agentType: 'teammate', hunterText: true }, r.config);
          const res = policy.resolveCell({ cell, cfg: r.config, defaults: r.defaults, explicit: r.explicit, shipped: SHIPPED, overlay: v });
          assert.deepEqual(res.errors, [], `${name} ${profile} pack ${on ? 'on' : 'off'}`);
          seen.push(v.rules.map((x) => x.id));
        }
        assert.deepEqual(seen[0], seen[1], `${name}: the same rules`);
      }
    } else {
      // a config example: no error with the pack off, none with it on (the config is layered over the on switch)
      for (const on of [false, true]) {
        const r = core.resolveConfig({ defaults: DEFAULTS, fileText: JSON.stringify(on ? { ...value, rules: { ...(value.rules || {}), packs: { hunter: { enabled: true } } } } : value), env: {} });
        assert.deepEqual(r.errors, [], `${name} pack ${on ? 'on' : 'off'}`);
      }
    }
  }
  // the shipped grid policies themselves
  for (const profile of ['standard', 'strong']) for (const on of [false, true]) assert.deepEqual(core.resolveConfig({ defaults: DEFAULTS, fileText: on ? JSON.stringify(HUNTER_ON) : undefined, env: { USAGE_SAVER_PROFILE: profile } }).errors, []);
});

test('REG T13 a user rule that sets rules.pack hunter-v2 for seat names: with the pack off it validates, the cell gets the pack from policy.json:<id>, and the teammate through the hooks gets the v2 text, pinned', () => {
  const rule = { id: 'my-seats', when: { kind: ['teammate'], name: '^m[1-5]-' }, set: { 'rules.pack': 'hunter-v2' }, grade: 'D', basis: 'my own seats' };
  const v = policy.validatePolicy({ version: 1, rules: [rule] }, 'policy.json');
  assert.deepEqual(v.errors, []);
  const r = cfgOf(false);
  const cell = policy.makeCell({ model: 'claude-opus-5-5', kind: 'teammate', name: 'm2-z1', agentType: 'teammate' }, r.config);
  assert.deepEqual(cell.packs, []);
  const res = policy.resolveCell({ cell, cfg: r.config, defaults: r.defaults, explicit: r.explicit, shipped: SHIPPED, overlay: v });
  assert.equal(res.knobs['rules.pack'].value, 'hunter-v2');
  assert.equal(res.knobs['rules.pack'].source, 'policy.json:my-seats');
  // through the hooks (a data folder holding only the policy)
  const data = path.join(base, 'data');
  write(path.join(data, 'policy.json'), JSON.stringify({ version: 1, rules: [rule] }));
  write(core.agentRecordPath(data, 'sess-1', 'tm1'), JSON.stringify(core.agentRecord({ sessionId: 'sess-1', agentId: 'tm1', subagentType: 'teammate', name: 'm2-z1', model: 'claude-opus-5-5', isTeammate: true, kind: 'teammate' })));
  const ctx = h.makeContext({ env: { USAGE_SAVER_DATA_DIR: data }, cfgDir: path.join(base, 'cfg'), home: base });
  const out = h.runHook('subagent-start', hookInput({ hook_event_name: 'SubagentStart', cwd: base, agent_id: 'tm1', agent_type: 'm2-z1' }), ctx);
  const text = out.hookSpecificOutput.additionalContext;
  assert.ok(text.startsWith(core.buildRuleBlock(cfgOf(false).config)), 'the hunter-v2 block, byte for byte');
  const ev = readEvents(data).filter((e) => e.component === 'rules' && e.action === 'injected').at(-1);
  assert.deepEqual([ev.source, ev.pack, ev.pinned], ['builtin-v2', 'hunter-v2', true]);
  assert.equal(readEvents(data).filter((e) => e.component === 'error').length, 0);
});

test('FF T14 when.pack, when.packEnabled and when.hunterEvidence validate; with the pack off they match no cell, with it on they match', () => {
  const mk = (when) => policy.validatePolicy({ version: 1, rules: [{ id: 'probe', when, set: { 'compaction.keepRecentRequests': 7 }, grade: 'D', basis: 'probe' }] }, 'policy.json');
  const facts = [
    { model: 'claude-mythos-5-2', kind: 'subagent-oneshot', agentType: 'hunter-finder' },
    { model: 'claude-opus-5-5', kind: 'teammate', name: 'm1-z1', agentType: 'teammate', hunterText: true },
    { model: 'claude-fable-5-2', kind: 'subagent-oneshot', agentType: 'general-purpose', hunterText: true },
  ];
  for (const when of [{ pack: ['hunter'] }, { packEnabled: ['hunter'] }, { hunterEvidence: true }, { packEnabled: ['hunter'], hunterEvidence: true }]) {
    const v = mk(when);
    assert.deepEqual(v.errors, [], JSON.stringify(when));
    const hits = (on) => {
      const r = cfgOf(on);
      return facts.map((f) => {
        const cell = policy.makeCell(f, r.config);
        return policy.resolveCell({ cell, cfg: r.config, defaults: r.defaults, explicit: r.explicit, shipped: SHIPPED, overlay: v }).knobs['compaction.keepRecentRequests'].value === 7;
      });
    };
    assert.deepEqual(hits(false), [false, false, false], `${JSON.stringify(when)}: off matches nothing`);
    assert.ok(hits(true).some(Boolean), `${JSON.stringify(when)}: on matches`);
  }
  // the knob value and PACKS stay valid whatever the switch says (B3, I8)
  assert.deepEqual(policy.PACKS, ['hunter']);
  assert.equal(policy.checkKnobValue('rules.pack', 'hunter-v2'), null);
});

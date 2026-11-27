// The golden grid (PLAN T7): the effective table of a shipped profile on the shipped defaults, as text.
// Shared by tests/policy.test.mjs (compares with tests/fixtures/policy-grid.<profile>.txt) and the
// build tool plugin-v3/tools/policy-grid.mjs (writes those files).
import fs from 'node:fs';
import path from 'node:path';
import * as core from '../lib/core.mjs';
import * as policy from '../lib/policy.mjs';
import { ROOT, DEFAULTS } from './helpers.mjs';

export function shippedPolicies() {
  const out = {};
  for (const [name, file] of Object.entries(policy.POLICY_FILES)) out[name] = policy.validatePolicy(JSON.parse(fs.readFileSync(path.join(ROOT, 'config', file), 'utf8')), name);
  return out;
}

// 0.5.0 WP4: `hunter: true` is the grid with the hunter pack on (snapshots policy-grid.<profile>+hunter.txt, the 0.4.6
// grid); the default is the pack off. The knob base is resolveConfig's effective `defaults`, not the raw file.
export function gridText(profile, { hunter = false } = {}) {
  const r = core.resolveConfig({ defaults: DEFAULTS, fileText: hunter ? JSON.stringify({ version: 2, rules: { packs: { hunter: { enabled: true } } } }) : undefined, env: { USAGE_SAVER_PROFILE: profile } });
  return policy.formatGrid({ cfg: r.config, defaults: r.defaults, explicit: r.explicit, shipped: shippedPolicies(), overlay: null }) + '\n';
}

// 0.5.0 WP5 round 1: the effective knobs of every grid cell of a KNOWN model (classSource 'table'), per shipped
// profile, hunter pack off. plugin-v5/tools/known-cells.mjs writes it to tests/fixtures/v050-known-cells.json
// before the round's change; tests/v050-wp5-ids.test.mjs compares the tree with that file.
export function knownCells() {
  const out = {};
  for (const profile of ['standard', 'strong']) {
    const r = core.resolveConfig({ defaults: DEFAULTS, env: { USAGE_SAVER_PROFILE: profile } });
    const shipped = shippedPolicies();
    const list = [];
    for (const cell of policy.gridCells(r.config)) {
      if (cell.classSource !== 'table') continue;
      const res = policy.resolveCell({ cell, cfg: r.config, defaults: r.defaults, explicit: r.explicit, shipped, overlay: null });
      const key = [cell.model, cell.kind, cell.effort || 'effort?', cell.ctx ? `ctx ${cell.ctx}` : '', cell.teams === true ? 'teams' : ''].filter(Boolean).join(' ');
      const knobs = {};
      for (const p of policy.KNOB_PATHS) knobs[p] = res.knobs[p].value;
      list.push({ key, active: res.active, knobs });
    }
    out[profile] = list;
  }
  return out;
}

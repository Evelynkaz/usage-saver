// WP6 review fixes: F2 (saving share inside its range, no division by zero), F3 (no config text in a JSON error),
// F4 (the doctor's config hint by the error's prefix).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as cf from '../scripts/counterfactual.mjs';
import * as io from '../lib/node-io.mjs';
import * as doctor from '../scripts/doctor.mjs';
import { ROOT, DEFAULTS, tmpDir, rm, write, readEvents, isolatedEnv } from './helpers.mjs';

const PRICES = DEFAULTS.stats.pricesPerMTok;
const T0 = Date.UTC(2026, 10, 26, 12, 0, 0);
const applied = (session, w) => ({ ts: new Date(T0 - 1000).toISOString(), session, agent: null, component: 'lifecycle', action: 'applied', switches: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(w) } });

// public copy: test removed (it needs tests/fixtures/b5-smoke, a real transcript that is not published)

test('F2: a bill that rounds to zero prints no NaN or Infinity, and the share stays inside its range', () => {
  const requests = [0, 1].map((i) => ({ session: 's1', agent: null, ts: T0 + i * 60000, model: 'claude-opus-5-5', in: 1, cr: i ? 10 : 0, cw: i ? 1 : 10, cw5: 0, cw1: i ? 1 : 10, out: 1, think: 0, compact: null }));
  const input = cf.inputsFrom({ requests, events: [applied('s1', 433000)], prices: PRICES, hiddenUsd: 0 });
  const sc = cf.scenario(input, cf.CENTRAL);
  const v = cf.counterfactual(input, { actualUsd: sc.usd });
  assert.equal(v.notEstimated, null);
  assert.equal(v.off.central, 0, 'the fixture rounds to zero dollars');
  const text = cf.formatCounterfactual(v).join('\n');
  assert.doesNotMatch(text, /NaN|Infinity/);
  if (v.savingShare !== null) assert.ok(v.savingShareRange[0] <= v.savingShare && v.savingShare <= v.savingShareRange[1], JSON.stringify([v.savingShare, v.savingShareRange]));
});

test('F3: a broken config.json puts none of its text into an error, an event or the doctor', () => {
  const base = tmpDir('ms-wp6f3-');
  try {
    const data = path.join(base, 'data');
    write(path.join(data, 'config.json'), '{"a": ZZSECRET }');
    const r = io.loadConfig({ dataDir: data, env: {} });
    assert.ok(!JSON.stringify([r.errors, r.readErrors, r.notes]).includes('ZZSECRET'), JSON.stringify(r.errors));
    assert.ok(r.readErrors.some((e) => /^config\.json: not valid JSON/.test(e)), r.readErrors.join('|'));
    const d = doctor.diagnose({ args: doctor.parseArgs(['--data', data]), env: { HOME: '/nonexistent-home' } });
    assert.ok(!JSON.stringify(d).includes('ZZSECRET'));
    const hook = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hook.mjs'), 'session-start'], { input: JSON.stringify({ session_id: 's', hook_event_name: 'SessionStart', source: 'startup', cwd: base }), encoding: 'utf8', env: isolatedEnv(base, { USAGE_SAVER_DATA_DIR: data }), timeout: 20000 });
    assert.equal(hook.status, 0);
    assert.ok(!JSON.stringify(readEvents(data)).includes('ZZSECRET'));
  } finally {
    rm(base);
  }
});

test('F4: the doctor hint names USAGE_SAVER_CONFIG for its error and the config.json hint carries no folder path', () => {
  const base = tmpDir('ms-wp6f4-');
  try {
    const data = path.join(base, 'zz-data-folder');
    write(path.join(data, 'x'), '');
    const e = doctor.diagnose({ args: doctor.parseArgs(['--data', data]), env: { HOME: '/nonexistent-home', USAGE_SAVER_CONFIG: '{broken' } });
    const row = e.rows.find((x) => x.check === 'config');
    assert.match(row.fix, /USAGE_SAVER_CONFIG/);
    assert.doesNotMatch(row.fix, /config\.json/);
    write(path.join(data, 'config.json'), '{broken');
    const f = doctor.diagnose({ args: doctor.parseArgs(['--data', data]), env: { HOME: '/nonexistent-home' } });
    const fix = f.rows.find((x) => x.check === 'config').fix;
    assert.match(fix, /config\.json/);
    assert.ok(!fix.includes('zz-data-folder') && !fix.includes(base), fix);
  } finally {
    rm(base);
  }
});

// 0.5.0 WP4 (plan D5, T20): the power-on self-test must not assume the hunter pack is on. The pack checks seed their own
// config; a machine with the pack off (the default) trips nothing; a new generic check covers the pack-off text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as selftest from '../lib/selftest.mjs';

test('FF L3 the `switches` check does not depend on any shipped model row: a table without Haiku 5.5 (models and prices) still passes it', () => {
  const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'selftest-l3-'));
  try {
    fs.cpSync(src, dir, { recursive: true, filter: (p) => path.relative(src, p).split(path.sep)[0] !== 'tests' });
    const f = path.join(dir, 'config', 'defaults.json');
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.ok(d.models['claude-haiku-5-5'], 'the shipped table has the row this test removes');
    delete d.models['claude-haiku-5-5'];
    delete d.stats.pricesPerMTok['claude-haiku-5-5'];
    fs.writeFileSync(f, JSON.stringify(d));
    const r = selftest.runSelfTest({ root: dir });
    const sw = r.checks.find((c) => c.id === 'switches');
    assert.deepEqual(sw, { id: 'switches', component: 'switches', ok: true, code: null });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FF T20 the self-test on the shipped tree with an empty data folder (the pack off): every check passes, rules-generic and rules-pack included', () => {
  const r = selftest.runSelfTest();
  assert.deepEqual(r.checks.filter((c) => !c.ok), []);
  assert.deepEqual(r.failed, []);
  const ids = r.checks.map((c) => c.id);
  for (const id of ['rules-main', 'rules-pack', 'rules-generic', 'spawn-guard']) assert.ok(ids.includes(id), id);
  assert.equal(selftest.SELFTEST_CHECKS.find((c) => c.id === 'rules-generic').component, 'rules');
});

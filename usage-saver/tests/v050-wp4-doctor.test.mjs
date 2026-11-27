// 0.5.0 WP4 (plan D6, T24-T28): the doctor's hunter pack rows are notes (never a warning); the TTL fix text is generic.
// FF = fails first on the tree as WP3 left it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as doctor from '../scripts/doctor.mjs';
import { tmpDir, rm, write, HUNTER_ON } from './helpers.mjs';

const diag = (base, env = {}) => doctor.diagnose({ args: doctor.parseArgs(['--data', path.join(base, 'data'), '--engine-version', '2.1.330']), env: { HOME: path.join(base, 'home'), ...env } });
const rowsOf = (d) => d.rows.filter((r) => /^hunter pack/.test(r.check));
const withBase = (fn) => {
  const base = tmpDir('ms-doc-w4-');
  fs.mkdirSync(path.join(base, 'data'), { mode: 0o700 });
  try {
    return fn(base);
  } finally {
    rm(base);
  }
};

test('FF T24 pack off by default: one note row "off"; nothing found, no fix line; the overall stays GREEN', () => {
  withBase((base) => {
    const d = diag(base);
    assert.deepEqual(rowsOf(d).map((r) => [r.level, r.check, r.detail]), [['note', 'hunter pack', 'off']]);
    assert.equal(d.overall, 'GREEN');
  });
});

test('FF T25 pack off with a hunter skill / agents at user level and at project level: the note lists the paths and the command', () => {
  withBase((base) => {
    write(path.join(base, 'home', '.claude', 'skills', 'hunter', 'SKILL.md'), '# h');
    write(path.join(base, 'home', '.claude', 'agents', 'hunter-finder.md'), '# f');
    write(path.join(base, 'proj', '.claude', 'agents', 'hunter-critic.md'), '# c');
    const d = diag(base, { CLAUDE_PROJECT_DIR: path.join(base, 'proj') });
    const [row] = rowsOf(d);
    assert.equal(row.level, 'note');
    assert.match(row.detail, /^off; found /);
    for (const p of ['skills/hunter/SKILL.md', 'agents/hunter-finder.md', 'proj/.claude/agents/hunter-critic.md']) assert.ok(row.detail.includes(p), p);
    assert.equal(row.fix, '/usage-saver:profile pack hunter on');
    assert.equal(d.overall, 'GREEN');
  });
});

test('FF T26 pack on: an ok row naming where the switch comes from', () => {
  withBase((base) => {
    write(path.join(base, 'data', 'config.json'), JSON.stringify(HUNTER_ON));
    const d = diag(base);
    assert.deepEqual(rowsOf(d).map((r) => [r.level, r.detail]), [['ok', 'on (config.json)']]);
    const viaEnv = diag(base, { USAGE_SAVER_CONFIG: JSON.stringify(HUNTER_ON) });
    assert.deepEqual(rowsOf(viaEnv).map((r) => r.detail), ['on (USAGE_SAVER_CONFIG)']);
  });
});

test('FF T27 an explicit false: a note that it is the user\'s choice, even with a skill found; a policy.json rule with rules.pack hunter-v2 while off adds a second note naming the count', () => {
  withBase((base) => {
    write(path.join(base, 'home', '.claude', 'skills', 'hunter', 'SKILL.md'), '# h');
    write(path.join(base, 'data', 'config.json'), JSON.stringify({ version: 2, rules: { packs: { hunter: { enabled: false } } } }));
    const d = diag(base);
    assert.deepEqual(rowsOf(d).map((r) => [r.level, r.detail]), [['note', 'off (your config.json sets it false)']]);
    write(path.join(base, 'data', 'policy.json'), JSON.stringify({ version: 1, rules: [
      { id: 'my-seats', when: { kind: ['teammate'], name: '^m[1-5]-' }, set: { 'rules.pack': 'hunter-v2' }, grade: 'D', basis: 'mine' },
      { id: 'my-other', when: { kind: ['teammate'], name: '^q-' }, set: { 'rules.pack': 'hunter-v2' }, grade: 'D', basis: 'mine' },
    ] }));
    const e = diag(base);
    const rows = rowsOf(e);
    assert.equal(rows.length, 2);
    assert.equal(rows[1].level, 'note');
    assert.match(rows[1].detail, /^policy\.json sets rules\.pack hunter-v2 in 2 rule\(s\) while the hunter pack is off: those cells get the text \(your rule\); the pack's own rules, markers, src-latest and the guard do not act$/);
    assert.equal(e.overall, 'GREEN');
    // with the pack on the second note is gone
    write(path.join(base, 'data', 'config.json'), JSON.stringify(HUNTER_ON));
    assert.equal(rowsOf(diag(base)).length, 1);
  });
});

test('FF T28 the teammate cache TTL warning names no agent and carries no dollar figure', () => {
  const row = doctor.teammateTtlRow({ count: 3, types: { 'hunter-finder': 3 }, sessions: new Set(['s1']), last: Date.now() }, 'settings env (user)');
  assert.equal(row.level, 'warn');
  const text = `${row.check} ${row.detail}\n${row.fix}`;
  assert.doesNotMatch(row.fix, /hunter/i);
  assert.doesNotMatch(row.detail.replace(/\(hunter-finder 3\)/, ''), /hunter/i, 'only the logged type counts may name a type');
  assert.doesNotMatch(text, /\$\d/);
});

test('F8 the mod row names the spawn guard as idle while no name pattern is set; with the pack on it is a plain "spawn guard"', () => {
  withBase((base) => {
    const row = (d) => d.rows.find((r) => r.check === 'mod');
    const off = row(diag(base, { CLAUDE_PID: '1' }));
    assert.ok(off, 'a mod row');
    assert.match(off.detail, /Running: rules, Bash spill, spawn guard \(idle: no name pattern\)/);
    write(path.join(base, 'data', 'config.json'), JSON.stringify(HUNTER_ON));
    const on = row(diag(base, { CLAUDE_PID: '1' }));
    assert.match(on.detail, /Running: rules, Bash spill, spawn guard[,.]/);
    assert.doesNotMatch(on.detail, /idle: no name pattern/);
  });
});

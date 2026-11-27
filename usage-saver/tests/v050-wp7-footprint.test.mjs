// WP7 W1 (A1 own footprint): `agents` is no longer listed for the model, `handoff` stays listed with a
// description of at most 60 characters; nothing else about the two command files changes; the model-facing
// advice lines still name the handoff command (and never lead the model to the unlisted agents command).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as L from '../lib/ledger.mjs';
import { ROOT } from './helpers.mjs';

const DIR = path.join(ROOT, 'commands');
const read = (f) => fs.readFileSync(path.join(DIR, f), 'utf8');
const front = (f) => {
  const m = read(f).match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(m, `${f} front matter`);
  return Object.fromEntries(m[1].split('\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]));
};
const modelInvocable = (f) => front(f)['disable-model-invocation'] !== 'true';

test('agents is for the person (not listed for the model); handoff and only handoff stays model-invocable', () => {
  assert.equal(front('agents.md')['disable-model-invocation'], 'true');
  assert.equal(front('handoff.md')['disable-model-invocation'], undefined);
  for (const f of ['audit.md', 'doctor.md', 'profile.md', 'stats.md']) assert.equal(front(f)['disable-model-invocation'], 'true', f);
  assert.deepEqual(fs.readdirSync(DIR).filter((f) => f.endsWith('.md') && modelInvocable(f)), ['handoff.md']);
});

test('handoff: description at most 60 chars, no path; argument-hint, allowed-tools and the ! line byte-unchanged', () => {
  const fm = front('handoff.md');
  assert.equal(fm.description, 'Successor spawn prompt for an agent of this session');
  assert.ok(fm.description.length <= 60);
  assert.doesNotMatch(fm.description, /[\\/]|\.mjs|\.md/);
  assert.equal(fm['argument-hint'], '"<agent name or id> - typed as is (no shell)"');
  assert.equal(fm['allowed-tools'], 'Bash(node:*)');
  assert.match(read('handoff.md'), /^!`node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/agents\.mjs" handoff --plugin-data "\$\{CLAUDE_PLUGIN_DATA\}" --session "\$\{CLAUDE_SESSION_ID\}" --fallback`$/m);
});

test('agents: description, argument-hint, allowed-tools and the ! line byte-unchanged (only one line added)', () => {
  const fm = front('agents.md');
  assert.match(fm.description, /^The agents of this session - context size, idle time/);
  assert.equal(fm['argument-hint'], '"[--json] - typed as is (no shell)"');
  assert.equal(fm['allowed-tools'], 'Bash(node:*)');
  assert.match(read('agents.md'), /^allowed-tools: Bash\(node:\*\)\ndisable-model-invocation: true\n---\n/m);
  assert.match(read('agents.md'), /^!`node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/agents\.mjs" --plugin-data "\$\{CLAUDE_PLUGIN_DATA\}" --session "\$\{CLAUDE_SESSION_ID\}" --fallback`$/m);
});

test('the listing text of the model-invocable commands is at most 60 chars in total', () => {
  const total = fs.readdirSync(DIR).filter((f) => f.endsWith('.md') && modelInvocable(f)).reduce((n, f) => n + front(f).description.length, 0);
  assert.ok(total <= 60, `listing chars ${total}`);
});

test('model-facing advice lines still name /usage-saver:handoff and never the unlisted agents command', () => {
  const H = 3600000;
  const M = 60000;
  const T0 = Date.UTC(2026, 10, 27, 10, 0, 0);
  const PRICES = { 'claude-mythos-5-2': { input: 10, output: 50, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1 } };
  const rec = { ...L.emptyRecord('t'), name: 'm1-z1', kind: 'teammate', model: 'claude-mythos-5-2', ctx: 575000, requests: 80, lastAt: T0, ttl: '1h', status: 'idle', handoff: { path: 'team/lanes/m1.md', note: null } };
  const f = L.staleWakeDecision({ rec, now: T0 + 3 * H, knobs: { adviceMin: 1, refuseOnce: true, refuseMin: 1 }, running: false, interactive: true, prices: PRICES }).facts;
  const lines = {
    stale: L.staleWakeLine(rec, f),
    refuse: L.refuseText(rec, f),
    warm: L.warmAdviceLine(rec, f),
    before: L.beforeLapseLine(rec, L.cacheState(rec, T0 + 52 * M)),
    rotate: L.rotateLine(rec, { byCtx: 400000, byReq: null }),
  };
  for (const [k, t] of Object.entries(lines)) {
    assert.match(t, /\/usage-saver:handoff /, k);
    assert.doesNotMatch(t, /usage-saver:agents/, k);
  }
});

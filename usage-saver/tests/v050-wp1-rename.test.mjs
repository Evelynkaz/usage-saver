// 0.5.0 WP1 part 3b: the plugin is named usage-saver. Names, the six command constants, the five texts that carry the
// name (with their pins), the state key, the heartbeat and a static scan for the old name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as mod from '../hooks/mod.mjs';
import * as lifecycle from '../lib/lifecycle.mjs';
import * as core from '../lib/core.mjs';
import { ROOT } from './helpers.mjs';

const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
// The old name is built from pieces so the rename script (and the scan) never see it written out in this file.
const OLD_STEM = ['my', 'thos'].join('');
const OLD = `${OLD_STEM}-saver`;
const MARK ="the usage-saver plugin";

test('plugin.json is named usage-saver', () => {
  assert.equal(JSON.parse(read('.claude-plugin', 'plugin.json')).name, 'usage-saver');
});

test('the six command constants use the new name', () => {
  assert.deepEqual(
    [mod.PROFILE_COMMAND, mod.STATS_COMMAND, mod.DOCTOR_COMMAND, mod.AGENTS_COMMAND, mod.HANDOFF_COMMAND, mod.AUDIT_COMMAND],
    ['usage-saver:profile', 'usage-saver:stats', 'usage-saver:doctor', 'usage-saver:agents', 'usage-saver:handoff', 'usage-saver:audit'],
  );
});

test('the five texts hold "the usage-saver plugin"; the three renamed file texts and the compaction text carry the new pins', () => {
  const pins = {
    'config/rules/lite.txt': '76fe089b1d1a850b6ffc1186a300e43317cbf955891250d81c0b253dcb82d487',
    'config/rules/full.txt': '8ed416e32c29ac2bc2dd5bbc4ddfbfb851457b85912bcc2b57ac14de0f1d43bf',
    'config/rules/add-on-header.txt': '2bd16fedebf8b0a6d0e796bb59b6b6bfc1e0d139cd26348f338058db3fed9894',
    'config/compact/instructions.txt': '0b747ca1aa37bd4e8dec8186117debee6bf32b22a05924bfc0961cc201d7c8c8',
  };
  for (const [f, h] of Object.entries(pins)) {
    const t = read(...f.split('/'));
    assert.ok(t.includes(MARK), `${f} holds the new phrase`);
    assert.equal(sha(t), h, `${f} pin`);
  }
  const pack = core.buildRuleBlock(JSON.parse(read('config', 'defaults.json')), {});
  assert.ok(pack.startsWith("Working notes from the usage-saver plugin for this agent."), 'the hunter pack names the plugin');
  assert.ok(!/operator's/.test(pack.split('\n')[0]));
});

test('the five name-free texts keep their 0.4.6 pins', () => {
  const pins = {
    'saved-output.txt': '50e438bb140c69fc48f1c4b71294b50566a750fa401b171b381949f63ea6f3d7',
    'outline.txt': '515ec8899e0362affa7de0d35c2a1888c137c69f256266e9dd74525cc8bff9b1',
    'strong.txt': 'dea43829180e137c5b7bd921985193e046a0df2699dc5b61ef52de1fc4ea0a61',
    'strong-tools-middle.txt': '1c744120868642af54f96166dc6e361b47a7e05a2e2bcdbcdb8deae9a2e3be70',
    'long-agent.txt': '8e2eb33af71302159703f1d1977ce5858c95e45579224bc4a38b2c5dd2dd3a71',
  };
  for (const [f, h] of Object.entries(pins)) assert.equal(sha(read('config', 'rules', f)), h, f);
});

test('the mod keeps its state under usage-saver and the heartbeat says so', () => {
  const src = read('hooks', 'mod.mjs');
  assert.ok(/\$\.state\.get\(\{ plugin: 'usage-saver', key: 'refuseOnce' \}\)/.test(src));
  assert.ok(!src.includes(`plugin: '${OLD}'`));
  const hb = lifecycle.makeHeartbeat({ plan: { decisions: [], sessionId: 's' }, nowMs: 1 });
  assert.equal(hb.plugin, 'usage-saver');
});

test('static: no old name in hooks lib scripts config commands types .claude-plugin NOTICE outside legacy-0.4.6 lines', () => {
  const re = new RegExp(`${OLD_STEM}[-_ ]?saver|${OLD_STEM}Saver`, 'gi');
  const hits = [];
  const walk = (p) => {
    const st = fs.statSync(p);
    if (st.isDirectory()) return fs.readdirSync(p).forEach((n) => walk(path.join(p, n)));
    fs.readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
      if (line.includes('legacy-0.4.6')) return;
      const rest = line.replace(new RegExp(`${OLD}-build`, 'gi'), '');
      if (re.test(rest)) hits.push(`${path.relative(ROOT, p)}:${i + 1}`);
      re.lastIndex = 0;
    });
  };
  for (const d of ['hooks', 'lib', 'scripts', 'config', 'commands', 'types', '.claude-plugin', 'NOTICE']) walk(path.join(ROOT, d));
  assert.deepEqual(hits, []);
});

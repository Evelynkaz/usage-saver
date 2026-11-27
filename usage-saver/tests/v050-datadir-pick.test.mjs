// 0.5.0: among several new-prefix data folders the installed plugin's own (usage-saver-usage-saver) is picked
// without a prompt or error; without it several others still stop; an explicit --data wins; legacy order is unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as profile from '../scripts/profile.mjs';
import { tmpDir, rm } from './helpers.mjs';

const OLDN = `mythos${'-'}saver`; // the old plugin name, from pieces
const MAIN = 'usage-saver-usage-saver';

function makeCfg(names) {
  const cfg = tmpDir();
  const base = path.join(cfg, 'plugins', 'data');
  for (const n of names) fs.mkdirSync(path.join(base, n), { recursive: true });
  return { cfg, base };
}

test('pickDataDir: the main folder wins over other new-prefix folders, whatever the listing order', () => {
  const { cfg, base } = makeCfg(['usage-saver-inline', MAIN, 'usage-saver-zzz']);
  try {
    assert.deepEqual(profile.pickDataDir(null, { CLAUDE_CONFIG_DIR: cfg }, null), { dir: path.join(base, MAIN) });
  } finally {
    rm(cfg);
  }
});

test('pickDataDir: two other new-prefix folders and no main one still stop with "several data folders"', () => {
  const { cfg } = makeCfg(['usage-saver-inline', 'usage-saver-other']);
  try {
    const r = profile.pickDataDir(null, { CLAUDE_CONFIG_DIR: cfg }, null);
    assert.match(r.error, /several data folders/);
    assert.equal(r.dir, undefined);
  } finally {
    rm(cfg);
  }
});

test('pickDataDir: an explicit --data wins over the main folder; old folders do not count against a main one', () => {
  const { cfg, base } = makeCfg([MAIN, 'usage-saver-inline', `${OLDN}-${OLDN}-local`, `${OLDN}-inline`]);
  try {
    const env = { CLAUDE_CONFIG_DIR: cfg };
    const explicit = path.join(base, 'usage-saver-inline');
    assert.deepEqual(profile.pickDataDir(explicit, env, null), { dir: explicit });
    assert.deepEqual(profile.pickDataDir(null, env, null), { dir: path.join(base, MAIN) });
  } finally {
    rm(cfg);
  }
});

test('pickDataDir: legacy fallback is unchanged: old folders only when no new one; two old ones pick the local one', () => {
  const { cfg, base } = makeCfg([`${OLDN}-inline`, `${OLDN}-${OLDN}-local`]);
  try {
    const r = profile.pickDataDir(null, { CLAUDE_CONFIG_DIR: cfg }, null);
    assert.equal(r.dir, path.join(base, `${OLDN}-${OLDN}-local`));
    assert.equal(r.legacy, true);
    fs.mkdirSync(path.join(base, 'usage-saver-a'));
    fs.mkdirSync(path.join(base, 'usage-saver-b'));
    assert.match(profile.pickDataDir(null, { CLAUDE_CONFIG_DIR: cfg }, null).error, /several data folders/);
  } finally {
    rm(cfg);
  }
});

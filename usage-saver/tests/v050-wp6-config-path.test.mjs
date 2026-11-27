// WP6 item 4: an unreadable config file never puts its path (or any folder name) into an error, an event or a
// doctor line; the error names the variable by its canonical label USAGE_SAVER_CONFIG whichever spelling was read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as io from '../lib/node-io.mjs';
import { ROOT, tmpDir, rm, write, readEvents, isolatedEnv } from './helpers.mjs';

const SECRET = '/nonexistent/zz-secret-dir/cfg.json';

test('loadConfig: an unreadable USAGE_SAVER_CONFIG file is named by the variable, never by its path', () => {
  const r = io.loadConfig({ env: { USAGE_SAVER_CONFIG: SECRET } });
  const all = JSON.stringify([r.errors, r.readErrors]);
  assert.ok(!all.includes('zz-secret-dir') && !all.includes('/nonexistent'), all);
  assert.equal(r.readErrors.filter((e) => /^USAGE_SAVER_CONFIG: .*cannot be read.*; ignored$/.test(e)).length, 1, all);
});

test('loadConfig: the legacy spelling is read, and the error still names the canonical label', () => {
  const r = io.loadConfig({ env: { MYTHOS_SAVER_CONFIG: SECRET } }); // legacy-0.4.6: the old variable name is still read
  const all = JSON.stringify([r.errors, r.readErrors]);
  assert.ok(!all.includes('zz-secret-dir') && !all.includes('/nonexistent'), all);
  assert.equal(r.readErrors.filter((e) => /^USAGE_SAVER_CONFIG: .*cannot be read.*; ignored$/.test(e)).length, 1, all);
  assert.ok(!all.includes('MYTHOS_SAVER'), all); // legacy-0.4.6: the old label is not printed
});

test('session-start: the events file holds neither the path nor a folder of it', () => {
  const base = tmpDir('ms-wp6-');
  try {
    const data = path.join(base, 'data');
    fs.mkdirSync(data, { recursive: true });
    for (const name of ['USAGE_SAVER_CONFIG', 'MYTHOS_SAVER_CONFIG']) { // legacy-0.4.6: the old variable name is still read
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hook.mjs'), 'session-start'], { input: JSON.stringify({ session_id: 's', hook_event_name: 'SessionStart', source: 'startup', cwd: base }), encoding: 'utf8', env: isolatedEnv(base, { USAGE_SAVER_DATA_DIR: data, [name]: SECRET }), timeout: 20000 });
      assert.equal(r.status, 0, name);
      const text = fs.readFileSync(path.join(data, 'events.jsonl'), 'utf8');
      assert.ok(!text.includes('zz-secret-dir') && !text.includes('/nonexistent'), name);
      assert.ok(readEvents(data).some((e) => e.component === 'error' && e.action === 'config' && /^USAGE_SAVER_CONFIG: /.test(e.message)), `${name}: the config error names the canonical label`);
      fs.rmSync(path.join(data, 'events.jsonl'), { force: true });
    }
  } finally {
    rm(base);
  }
});

test('loadConfig: an unreadable config.json is named with its code, not its folder', { skip: typeof process.getuid === 'function' && process.getuid() === 0 }, () => {
  const base = tmpDir('ms-wp6-');
  try {
    const data = path.join(base, 'zz-folder-name');
    write(path.join(data, 'config.json'), '{}');
    fs.chmodSync(path.join(data, 'config.json'), 0o000);
    const r = io.loadConfig({ dataDir: data, env: {} });
    const all = JSON.stringify([r.errors, r.readErrors]);
    assert.ok(!all.includes('zz-folder-name') && !all.includes(base), all);
    assert.equal(r.readErrors.filter((e) => /^config\.json: cannot be read \(EACCES\); ignored$/.test(e)).length, 1, all);
  } finally {
    try {
      fs.chmodSync(path.join(base, 'zz-folder-name', 'config.json'), 0o600);
    } catch (e) {
      // gone
    }
    rm(base);
  }
});

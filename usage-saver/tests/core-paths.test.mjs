import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as c from '../lib/core.mjs';

test('normPath: Windows paths use forward slashes, lower case, no dot segments', () => {
  assert.equal(c.normPath('C:\\Users\\Admin\\.claude\\skills\\hunter\\SKILL.md', 'win32'), 'c:/users/admin/.claude/skills/hunter/skill.md');
  assert.equal(c.normPath('C:\\a\\.\\b\\..\\c\\', 'win32'), 'c:/a/c');
  assert.equal(c.normPath('C:\\', 'win32'), 'c:/');
  assert.equal(c.normPath('C:\\a\\..', 'win32'), 'c:/');
  assert.equal(c.normPath('C:/a//b', 'win32'), 'c:/a/b');
  assert.equal(c.normPath('\\\\server\\share\\x.md', 'win32'), '//server/share/x.md');
});

test('normPath: POSIX paths keep case and resolve dot segments', () => {
  assert.equal(c.normPath('/hm/u/Work/./a/../B.md', 'posix'), '/hm/u/Work/B.md');
  assert.equal(c.normPath('/', 'posix'), '/');
  assert.equal(c.normPath('/..', 'posix'), '/');
  assert.equal(c.normPath('a/b/', 'posix'), 'a/b');
  assert.equal(c.normPath('', 'posix'), '');
  assert.equal(c.normPath(undefined, 'posix'), '');
});

test('isWindowsPath, isAbsolutePath, baseName, joinPath', () => {
  assert.equal(c.isWindowsPath('C:\\x'), true);
  assert.equal(c.isWindowsPath('c:/x'), true);
  assert.equal(c.isWindowsPath('\\\\srv\\share'), true);
  assert.equal(c.isWindowsPath('/hm/x'), false);
  assert.equal(c.isAbsolutePath('/x'), true);
  assert.equal(c.isAbsolutePath('D:\\x'), true);
  assert.equal(c.isAbsolutePath('agents/a/scratch'), false);
  assert.equal(c.baseName('C:\\a\\b\\report-schema.json'), 'report-schema.json');
  assert.equal(c.baseName('/a/b/c.md'), 'c.md');
  assert.equal(c.joinPath('C:\\data\\', 'spill', 'x.txt'), 'C:\\data/spill/x.txt');
  assert.equal(c.joinPath('/data', '/spill/', 'x.txt'), '/data/spill/x.txt');
  assert.equal(c.joinPath('/', 'x'), '/x');
});

test('globToRegExp: **, *, ?, braces, escapes', () => {
  const r = c.globToRegExp('/w/**/*.md');
  assert.ok(r.test('/w/a.md'));
  assert.ok(r.test('/w/x/y/a.md'));
  assert.ok(!r.test('/w/x/a.mdx'));
  assert.ok(!r.test('/v/a.md'));
  const any = c.globToRegExp('**/report-schema.json');
  assert.ok(any.test('c:/x/skill/report-schema.json'));
  assert.ok(any.test('/report-schema.json'));
  assert.ok(any.test('report-schema.json'));
  assert.ok(!any.test('/x/report-schema.json.bak'));
  const br = c.globToRegExp('**/{findings,coverage-ledger}.json');
  assert.ok(br.test('/h/findings.json'));
  assert.ok(br.test('/h/coverage-ledger.json'));
  assert.ok(!br.test('/h/other.json'));
  assert.ok(c.globToRegExp('/a/?.md').test('/a/b.md'));
  assert.ok(!c.globToRegExp('/a/?.md').test('/a/bb.md'));
  assert.ok(c.globToRegExp('/a\\{b\\}/x.md').test('/a{b}/x.md'));
  assert.ok(c.globToRegExp('/A/x.md', true).test('/a/X.MD'));
  assert.throws(() => c.globToRegExp('/a/{b,c.md'));
});

test('expandPattern: tokens and ~ are expanded and escaped; missing token gives null', () => {
  const ctx = { home: 'C:\\Users\\Admin', configDir: 'C:\\Users\\Admin\\.claude', workspace: 'D:\\work\\x{1}' };
  assert.equal(c.expandPattern('{configDir}/skills/**/*.md', ctx, 'win32'), 'c:/users/admin/.claude/skills/**/*.md');
  assert.equal(c.expandPattern('~/notes/*.md', ctx, 'win32'), 'c:/users/admin/notes/*.md');
  assert.equal(c.expandPattern('{workspace}/**/*.md', ctx, 'win32'), 'd:/work/x\\{1\\}/**/*.md');
  assert.equal(c.expandPattern('{workspace}/*.md', { home: '/h' }, 'posix'), null);
});

test('matchesAnyGlob: default include globs on Windows', () => {
  const ctx = { home: 'C:\\Users\\Admin', configDir: 'C:\\Users\\Admin\\.claude', workspace: 'D:\\work\\mocked' };
  const include = ['{configDir}/skills/**/*.md', '{workspace}/**/*.md', '**/report-schema.json'];
  assert.equal(c.matchesAnyGlob('C:\\Users\\Admin\\.claude\\skills\\hunter\\HUNTING.md', include, ctx, 'win32'), include[0]);
  assert.equal(c.matchesAnyGlob('D:\\work\\mocked\\prompts\\brief.md', include, ctx, 'win32'), include[1]);
  assert.equal(c.matchesAnyGlob('C:\\Users\\Admin\\.claude\\skills\\hunter\\report-schema.json', include, ctx, 'win32'), include[2]);
  assert.equal(c.matchesAnyGlob('E:\\elsewhere\\notes.md', include, ctx, 'win32'), null);
  assert.equal(c.matchesAnyGlob('D:\\work\\mocked\\src\\main.c', include, ctx, 'win32'), null);
});

test('matchesAnyGlob: default include globs on POSIX are case-sensitive', () => {
  const ctx = { home: '/hm/u', configDir: '/hm/u/.claude', workspace: '/srv/hunt' };
  const include = ['{configDir}/skills/**/*.md', '{workspace}/**/*.md', '**/findings.json'];
  assert.equal(c.matchesAnyGlob('/hm/u/.claude/skills/hunter/SKILL.md', include, ctx, 'posix'), include[0]);
  assert.equal(c.matchesAnyGlob('/srv/hunt/agents/a1/brief.md', include, ctx, 'posix'), include[1]);
  assert.equal(c.matchesAnyGlob('/SRV/hunt/brief.md', include, ctx, 'posix'), null);
  assert.equal(c.matchesAnyGlob('/tmp/findings.json', include, ctx, 'posix'), include[2]);
  assert.equal(c.matchesAnyGlob('/tmp/x.md', ['{bad/glob'], ctx, 'posix'), null);
});

test('isExcludedPath: source folders under audit are never outlined', () => {
  const ex = ['src', 'src-latest', 're', 'bin'];
  assert.equal(c.isExcludedPath('D:\\work\\x\\src\\README.md', ex, 'win32'), true);
  assert.equal(c.isExcludedPath('D:\\work\\x\\SRC\\README.md', ex, 'win32'), true);
  assert.equal(c.isExcludedPath('/srv/h/src-latest/docs/a.md', ex, 'posix'), true);
  assert.equal(c.isExcludedPath('/srv/h/re/fn_1234.md', ex, 'posix'), true);
  assert.equal(c.isExcludedPath('/srv/h/bin/notes.md', ex, 'posix'), true);
  assert.equal(c.isExcludedPath('/srv/h/prompts/src.md', ex, 'posix'), false);
  assert.equal(c.isExcludedPath('/srv/h/sources/a.md', ex, 'posix'), false);
  assert.equal(c.isExcludedPath('/srv/h/SRC/a.md', ex, 'posix'), false);
});

test('compileRegex and agentMatches', () => {
  assert.equal(c.compileRegex('('), null);
  assert.equal(c.compileRegex(''), null);
  assert.ok(c.agentMatches('hunter-finder', '^hunter-'));
  assert.ok(c.agentMatches('hunter-verifier', '^hunter-'));
  assert.ok(!c.agentMatches('general-purpose', '^hunter-'));
  assert.ok(!c.agentMatches('', '^hunter-'));
  assert.ok(!c.agentMatches(undefined, '^hunter-'));
  assert.ok(!c.agentMatches('hunter-finder', '('));
  assert.ok(c.agentMatches('usage-saver:hunter-finder', 'hunter-finder$'));
});

test('projectSlug, homeFromEnv, configDirFromEnv, dataDirFromEnv', () => {
  assert.equal(c.projectSlug('C:\\Users\\Admin\\work'), 'C--Users-Admin-work');
  assert.equal(c.projectSlug('/hm/u/my.proj'), '-hm-u-my-proj');
  assert.equal(c.homeFromEnv({ USERPROFILE: 'C:\\Users\\A', HOME: '/c/Users/A' }, 'win32'), 'C:\\Users\\A');
  assert.equal(c.homeFromEnv({ USERPROFILE: 'C:\\Users\\A', HOME: '/hm/a' }, 'posix'), '/hm/a');
  assert.equal(c.configDirFromEnv({ HOME: '/hm/a' }, 'posix'), '/hm/a/.claude');
  assert.equal(c.configDirFromEnv({ HOME: '/hm/a', CLAUDE_CONFIG_DIR: '/cfg' }, 'posix'), '/cfg');
  assert.equal(c.configDirFromEnv({}, 'posix'), null);
  assert.equal(c.dataDirFromEnv({ CLAUDE_PLUGIN_DATA: '/d1', USAGE_SAVER_DATA_DIR: '/d2' }), '/d2');
  assert.equal(c.dataDirFromEnv({ CLAUDE_PLUGIN_DATA: '/d1' }), '/d1');
  assert.equal(c.dataDirFromEnv({ CLAUDE_PLUGIN_DATA: '  ' }), null);
});

test('preferredDataDir: --data, USAGE_SAVER_DATA_DIR, --plugin-data, CLAUDE_PLUGIN_DATA; placeholders ignored', () => {
  const env = { USAGE_SAVER_DATA_DIR: '/m', CLAUDE_PLUGIN_DATA: '/c' };
  assert.equal(c.preferredDataDir({ arg: '/a', pluginData: '/p', env }), '/a');
  assert.equal(c.preferredDataDir({ arg: null, pluginData: '/p', env }), '/m');
  assert.equal(c.preferredDataDir({ arg: '${CLAUDE_PLUGIN_DATA}', pluginData: '/p', env: { CLAUDE_PLUGIN_DATA: '/c' } }), '/p');
  assert.equal(c.preferredDataDir({ pluginData: '${CLAUDE_PLUGIN_DATA}', env: { CLAUDE_PLUGIN_DATA: '/c' } }), '/c');
  assert.equal(c.preferredDataDir({ env: {} }), null);
});

test('hashKey is stable and distinguishes inputs; shortId sanitizes', () => {
  assert.equal(c.hashKey('abc'), c.hashKey('abc'));
  assert.notEqual(c.hashKey('abc'), c.hashKey('abd'));
  assert.match(c.hashKey('x'), /^[0-9a-f]{16}$/);
  assert.equal(c.shortId('a/b\\c:d'), 'abcd');
  assert.equal(c.shortId(null), 'none');
});

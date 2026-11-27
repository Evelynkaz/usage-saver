// B8 reliability kit, pure part (lib/compat.mjs): the compat table, component states and their precedence,
// records and their expiry, the breaker thresholds, notices.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as compat from '../lib/compat.mjs';
import { ROOT } from './helpers.mjs';

const NOW = Date.parse('2026-11-24T12:00:00Z');

test('compat table: the reference 2.1.330 lists every component as known good; 2.1.331 (newer, diffed) lists none, so it verifies on first use', () => {
  assert.equal(compat.REFERENCE_VERSION, '2.1.330');
  // B7's components (built after the reference smokes) are on no version's list yet: verified on first use.
  assert.deepEqual([...compat.KNOWN['2.1.330'].components].sort(), compat.COMPONENT_IDS.filter((id) => !compat.UNLISTED.includes(id)).sort());
  assert.deepEqual([...compat.UNLISTED].sort(), ['advice', 'agent-note', 'cold-cut', 'compaction-instructions', 'compaction-stub', 'connector-drop', 'foreground', 'foreground-bash', 'keepalive', 'refuse-once', 'window-skip']); // B9 adds three, B9b / B9c two, 0.4.0 one, 0.4.1 one
  assert.deepEqual(compat.KNOWN['2.1.331'].components, []);
  assert.match(compat.KNOWN['2.1.331'].evidence, /tool\.offer/);
  assert.equal(compat.KNOWN['2.1.331'].facts.toolOfferFor, true);
  assert.equal(compat.KNOWN['2.1.330'].facts.toolOfferFor, false);
  // 0.4.0 item 11: 2.1.332 is listed with what verify measured as the same as 2.1.331; known good only on the reference.
  assert.deepEqual(Object.keys(compat.KNOWN), ['2.1.330', '2.1.331', '2.1.332']);
  assert.deepEqual(compat.KNOWN['2.1.332'].components, []);
  assert.equal(compat.KNOWN['2.1.332'].facts.sameAs, '2.1.331');
  for (const [v, k] of Object.entries(compat.KNOWN)) {
    assert.equal(compat.versionKey(v), v);
    assert.ok(Array.isArray(k.components) && typeof k.evidence === 'string' && k.facts && typeof k.facts === 'object', v);
    for (const id of k.components) assert.ok(compat.COMPONENTS[id] && !compat.UNLISTED.includes(id), `${v}: ${id}`);
  }
  for (const id of compat.COMPONENT_IDS) {
    const c = compat.COMPONENTS[id];
    assert.ok(['A', 'B'].includes(c.class), id);
    assert.ok(Array.isArray(c.mechanisms) && c.mechanisms.length, `${id}: its mechanisms are named`);
    assert.ok(['trip', 'report'].includes(c.onFail), id);
    if (c.class === 'B') assert.equal(c.onFail, 'trip', `${id}: a class B check that fails switches it off`);
  }
  // PLAN §9 R1: the classes.
  assert.deepEqual([...compat.CLASS_B].sort(), ['advice', 'agent-note', 'cold-cut', 'compaction-instructions', 'compaction-stub', 'connector-drop', 'foreground', 'foreground-bash', 'keepalive', 'read-fallback', 'refuse-once', 'skill-listing', 'spawn-guard', 'tool-defer', 'tool-remove', 'window-skip']); // B9: R1 puts lifecycle advice in class B; B9b keep-alive pings (they spend tokens) and the B9c cut too; 0.4.0 the foreground rewrites (they change a tool argument); 0.4.1 the connector drop (what an agent can call and see)
  assert.deepEqual(compat.THRESHOLD, { A: 3, B: 2 });
});

test('versions: a release or a dev build is a folder name, anything else unknown; /proc/<pid>/exe names the binary', () => {
  assert.equal(compat.versionKey('2.1.331'), '2.1.331');
  assert.equal(compat.versionKey('2.1.280-dev.20260920.t101500.sha1a2b3c4'), '2.1.280-dev.20260920.t101500.sha1a2b3c4');
  for (const bad of ['', null, 7, '../x', '2.1', 'a.b.c', '2.1.330/../../etc', '2.1.330 ']) assert.equal(compat.versionKey(bad), bad === '2.1.330 ' ? '2.1.330' : 'unknown', String(bad));
  assert.equal(compat.versionFromExe('/hm/u/.local/share/claude/versions/2.1.331'), '2.1.331');
  assert.equal(compat.versionFromExe('/hm/u/.local/share/claude/versions/2.1.331 (deleted)'), '2.1.331');
  assert.equal(compat.versionFromExe('/usr/bin/node'), null);
  assert.equal(compat.versionFromExe(null), null);
  assert.equal(compat.compatDir('/d', '../../x'), '/d/compat/unknown', 'never a path outside compat/');
});

test('component state: safe > breaker > version trip > hooks-only > known good > not-effective > verified > trusted > unverified', () => {
  const trip = compat.makeVerdict({ id: 'tool-remove', version: '2.1.331', verdict: 'tripped', nowMs: NOW, check: 'removed-tool-called' });
  const brk = compat.makeBreakerTrip({ id: 'tool-remove', session: 's1', nowMs: NOW, errors: 2, reason: 'EACCES' });
  const ver = compat.makeVerdict({ id: 'tool-remove', version: '2.1.331', verdict: 'verified', nowMs: NOW });
  const st = (o) => compat.componentState({ id: 'tool-remove', version: '2.1.331', nowMs: NOW + 1000, ...o });
  assert.equal(st({ safe: true, breaker: { tripped: brk } }).status, 'safe');
  assert.equal(st({ breaker: { tripped: brk }, verdicts: { tripped: trip } }).status, 'breaker');
  assert.equal(st({ verdicts: { tripped: trip, verified: ver } }).status, 'tripped');
  assert.equal(st({ hooksOnly: true }).status, 'hooks-only');
  assert.equal(st({ verdicts: { verified: ver } }).status, 'verified');
  assert.equal(st({ trustNew: true }).status, 'trusted');
  assert.equal(st({}).status, 'unverified');
  assert.equal(st({}).on, true, 'an unverified component acts (verify on first use)');
  for (const s of ['safe', 'breaker', 'tripped', 'hooks-only']) assert.equal(st({ safe: s === 'safe', breaker: s === 'breaker' ? { tripped: brk } : null, verdicts: s === 'tripped' ? { tripped: trip } : {}, hooksOnly: s === 'hooks-only' }).on, false, s);
  // A class A component is not touched by safe mode; a known-good version needs no verdict.
  assert.equal(compat.componentState({ id: 'spill', version: '2.1.330', safe: true }).status, 'known-good');
  assert.equal(compat.componentState({ id: 'spill', version: '2.1.330', verdicts: { 'not-effective': compat.makeVerdict({ id: 'spill', version: '2.1.330', verdict: 'not-effective', nowMs: NOW }) } }).status, 'known-good');
  assert.equal(compat.componentState({ id: 'spill', version: '2.1.331', verdicts: { 'not-effective': compat.makeVerdict({ id: 'spill', version: '2.1.331', verdict: 'not-effective', nowMs: NOW }) } }).status, 'not-effective');
  assert.equal(compat.componentState({ id: 'spill', version: '2.1.331', verdicts: { 'not-effective': compat.makeVerdict({ id: 'spill', version: '2.1.331', verdict: 'not-effective', nowMs: NOW }) } }).on, true, 'class A inert on failure: reported, not switched off');
  assert.equal(compat.componentState({ id: 'nope' }).on, false);
  assert.equal(compat.needsVerdict(st({})), true);
  assert.equal(compat.needsVerdict(compat.componentState({ id: 'spill', version: '2.1.330' })), false);
});

test('records: expiry (session 24 h, version 14 days), a future-dated trip does not hold, broken or foreign records are absent', () => {
  const brk = compat.makeBreakerTrip({ id: 'spill', session: 's', nowMs: NOW, errors: 3, reason: 'ENOSPC' });
  assert.equal(brk.untilMs - NOW, compat.SESSION_TRIP_MS);
  assert.equal(compat.tripHolds(brk, NOW + 1), true);
  assert.equal(compat.tripHolds(brk, NOW + compat.SESSION_TRIP_MS + 1), false, 'expired');
  assert.equal(compat.tripHolds(brk, NOW - 3600 * 1000), false, 'a clock that jumped back (record from the future) does not keep it off');
  const vt = compat.makeVerdict({ id: 'read', version: '2.1.331', verdict: 'tripped', nowMs: NOW });
  assert.equal(vt.untilMs - NOW, compat.VERSION_TRIP_MS);
  assert.equal(compat.tripHolds({ ...vt, untilMs: undefined }, NOW), false, 'no expiry: not a trip');
  assert.equal(compat.parseRecord(JSON.stringify(vt), 'read').verdict, 'tripped');
  for (const bad of [null, '', '{', '[]', '"x"', '{"v":2,"atMs":1}', '{"v":1}', JSON.stringify({ ...vt, atMs: 'x' })]) assert.equal(compat.parseRecord(bad), null, String(bad));
  assert.equal(compat.parseRecord(JSON.stringify(vt), 'spill'), null, 'another component');
  // Codes only: a message, a path or an odd string never reaches a record.
  assert.equal(compat.errorCode(Object.assign(new Error('EACCES: permission denied, open /secret/path'), { code: 'EACCES' })), 'EACCES');
  assert.equal(compat.errorCode(new Error('timed out after 2000 ms; x')), 'timeout');
  assert.equal(compat.errorCode(new Error('/hm/x/secret token=abc')), 'error');
  assert.equal(compat.errorCode({ code: 'write-failed' }), 'write-failed');
  assert.equal(compat.codeOf('a b /c'), 'error');
  assert.equal(compat.makeVerdict({ id: 'read', version: 'x', verdict: 'verified', nowMs: NOW, check: '/etc/passwd' }).check, 'error');
});

test('breaker: two failures switch class B off, three class A; a failed invariant at once', () => {
  assert.deepEqual(compat.breakerAfter('tool-remove', 0), { errors: 1, trip: false });
  assert.deepEqual(compat.breakerAfter('tool-remove', 1), { errors: 2, trip: true });
  assert.deepEqual(compat.breakerAfter('spill', 1), { errors: 2, trip: false });
  assert.deepEqual(compat.breakerAfter('spill', 2), { errors: 3, trip: true });
  assert.deepEqual(compat.breakerAfter('spill', 0, true), { errors: 1, trip: true });
  assert.ok(compat.isErrorFile(compat.errorFileName(NOW, 'abc123')));
  assert.equal(compat.isErrorFile('tripped.json'), false);
  assert.equal(compat.errorFileName(NOW, '../../x'), `err-${NOW}-x.json`);
});

test('verdict listing and the notice line (one line, components and reasons, never a path or a message)', () => {
  const names = compat.verdictNames([{ name: 'read.verified.json' }, { name: 'read.tripped.json' }, 'spill.not-effective.json', 'seen.json', 'evil.verified.json', 'read.bogus.json']);
  assert.deepEqual(names, { read: { verified: 'read.verified.json', tripped: 'read.tripped.json' }, spill: { 'not-effective': 'spill.not-effective.json' } });
  const line = compat.noticeLine([compat.makeNotice({ id: 'tool-remove', scope: 'version', version: '2.1.331', reason: 'removed-tool-called', nowMs: NOW }), compat.makeNotice({ id: 'spill', scope: 'session', session: 's1', reason: 'ENOSPC', nowMs: NOW }), { component: 'nope' }]);
  assert.match(line, /^usage-saver: switched off after a failed check: tool-remove \(on Claude Code 2\.1\.331: removed-tool-called\), spill \(in an earlier session: ENOSPC\)\. The session is unaffected; \/usage-saver:doctor/);
  assert.equal(line.split('\n').length, 1);
  assert.equal(compat.noticeLine([]), null);
  assert.equal(compat.makeNotice({ id: 'spill', scope: 'session', reason: 'see /hm/x', nowMs: NOW }).reason, 'error');
});

test('static: compat.mjs is pure (core only), names no effort, model or thinking setting it could write', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'compat.mjs'), 'utf8');
  assert.deepEqual([...src.matchAll(/^import[^;]*from '([^']+)';/gm)].map((m) => m[1]), ['./core.mjs']);
  // (The mechanism descriptions name $ calls in strings; the code makes none: nothing async, no Node, no process.)
  assert.doesNotMatch(src, /\bprocess\.|from 'node:|\bawait\b|\basync\b/);
  assert.doesNotMatch(src, /\beffort\s*:/);
});

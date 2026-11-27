import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as c from '../lib/core.mjs';
import { DEFAULTS, bigMarkdown, bigJson } from './helpers.mjs';

const O = DEFAULTS.shape.read;

test('isWholeFileRead: only reads without offset, limit or pages', () => {
  assert.equal(c.isWholeFileRead({ file_path: '/a.md' }), true);
  assert.equal(c.isWholeFileRead({ file_path: '/a.md', offset: null, limit: null }), true);
  assert.equal(c.isWholeFileRead({ file_path: '/a.md', offset: 10 }), false);
  assert.equal(c.isWholeFileRead({ file_path: '/a.md', limit: 50 }), false);
  assert.equal(c.isWholeFileRead({ file_path: '/a.pdf', pages: '1-3' }), false);
  assert.equal(c.isWholeFileRead({}), false);
  assert.equal(c.isWholeFileRead(null), false);
});

test('documentKind and isLargeText', () => {
  assert.equal(c.documentKind('C:\\x\\HUNTING.md'), 'markdown');
  assert.equal(c.documentKind('/x/report-schema.json'), 'json');
  assert.equal(c.documentKind('/x/main.c'), null);
  assert.equal(c.documentKind('/x/notes.MDX'), 'markdown');
  assert.equal(c.isLargeText('a\n'.repeat(401), O), true);
  assert.equal(c.isLargeText('a\n'.repeat(400), O), false);
  assert.equal(c.isLargeText('x'.repeat(24001), O), true);
  assert.equal(c.isLargeText('x'.repeat(24000), O), false);
});

test('markdownOutline: ATX headings with line ranges, fenced code ignored', () => {
  const md = ['# Title', 'text', '## A', 'a', '```', '# not heading', '```', '### A.1', 'x', '## B', 'b', '#hashtag', '#### deep ###', ''].join('\n');
  const h = c.markdownOutline(md);
  assert.deepEqual(
    h.map((x) => [x.line, x.end, x.level, x.title]),
    [
      [1, 13, 1, 'Title'],
      [3, 9, 2, 'A'],
      [8, 9, 3, 'A.1'],
      [10, 13, 2, 'B'],
      [13, 13, 4, 'deep'],
    ],
  );
});

test('markdownOutline: tilde fences and longer closing fences', () => {
  const md = ['~~~~', '# no', '~~~~~', '# yes', '````js', '## no', '```', '## still no', '````', '## yes too'].join('\n');
  assert.deepEqual(c.markdownOutline(md).map((x) => x.title), ['yes', 'yes too']);
});

test('jsonOutline: top-level keys and second-level keys with line ranges', () => {
  const text = JSON.stringify({ a: 1, b: { x: [1, 2], y: 'z' }, c: [{ k: 1 }, { k: 2 }] }, null, 2);
  const o = c.jsonOutline(text, 2);
  const top = o.entries.filter((e) => e.depth === 1);
  assert.deepEqual(top.map((e) => [e.key, e.line, e.end, e.type]), [
    ['a', 2, 2, 'number'],
    ['b', 3, 9, 'object(2 keys)'],
    ['c', 10, 17, 'array(2)'],
  ]);
  const lines = text.split('\n');
  assert.match(lines[2], /"b"/);
  assert.match(lines[8], /^\s+\},?$/);
  const second = o.entries.filter((e) => e.depth === 2);
  assert.deepEqual(second.map((e) => [e.key, e.line, e.type]), [
    ['x', 4, 'array(2)'],
    ['y', 8, 'string(1)'],
    [0, 11, 'object(1 keys)'],
    [1, 14, 'object(1 keys)'],
  ]);
  assert.equal(o.rootType, 'object(3 keys)');
});

test('jsonOutline: strings with escapes, braces and newlines inside do not confuse the scanner', () => {
  const text = '{\n  "k\\"ey": "va}l{ue\\n",\n  "next": [\n    "]", 1\n  ]\n}\n';
  const o = c.jsonOutline(text, 2);
  assert.deepEqual(o.entries.filter((e) => e.depth === 1).map((e) => [e.key, e.line, e.end]), [
    ['k"ey', 2, 2],
    ['next', 3, 5],
  ]);
});

test('jsonOutline: invalid JSON and scalars give null', () => {
  assert.equal(c.jsonOutline('{"a":', 2), null);
  assert.equal(c.jsonOutline('42', 2), null);
  assert.equal(c.jsonOutline('// c\n{}', 2), null);
});

test('jsonOutline: top-level array lists element ranges', () => {
  const text = JSON.stringify([{ id: 1 }, { id: 2 }, { id: 3 }], null, 2);
  const o = c.jsonOutline(text, 1);
  assert.deepEqual(o.entries.map((e) => [e.key, e.line, e.end]), [
    [0, 2, 4],
    [1, 5, 7],
    [2, 8, 10],
  ]);
});

test('buildOutline (Markdown): message names the file, size, how to get ranges and the escape', () => {
  const md = bigMarkdown();
  const o = c.buildOutline('/w/HUNTING.md', md, O);
  assert.equal(o.kind, 'markdown');
  assert.ok(o.message.includes('File: /w/HUNTING.md'));
  assert.ok(o.message.includes(`${o.lines} lines`));
  assert.ok(o.message.includes('offset'));
  assert.ok(o.message.includes('Repeating this exact Read once returns the whole file.'));
  assert.ok(/^5-\d+  ## Section 1$/m.test(o.message));
  assert.ok(!o.message.includes('not a heading'));
  assert.ok(o.message.length < md.length / 4);
});

test('buildOutline (Markdown): heading levels are dropped to fit maxEntries', () => {
  const md = bigMarkdown(80, 2);
  const o = c.buildOutline('/w/a.md', md, { ...O, maxEntries: 100 });
  assert.ok(!o.message.includes('### Detail'));
  assert.ok(o.message.includes('## Section 80'));
});

test('buildOutline (JSON): keys with types; big objects get their children', () => {
  const j = bigJson();
  const o = c.buildOutline('/w/report-schema.json', j, O);
  assert.equal(o.kind, 'json');
  assert.ok(o.message.includes('root: object(4 keys)'));
  assert.ok(/^\d+-\d+  "properties": object\(80 keys\)$/m.test(o.message));
  assert.ok(/^ {4}\d+-\d+  "properties"\."field0": object\(3 keys\)$/m.test(o.message));
  assert.ok(o.message.includes('more'));
  assert.ok(o.message.length < j.length / 3);
});

test('buildOutline: no structure or unsupported kind gives null', () => {
  assert.equal(c.buildOutline('/w/a.md', 'plain\n'.repeat(500), O), null);
  assert.equal(c.buildOutline('/w/a.json', '{oops', O), null);
  assert.equal(c.buildOutline('/w/a.txt', '# x\n'.repeat(500), O), null);
});

test('markdownOutline: headings inside text/markdown fences are listed and marked; code-fence lines are not headings', () => {
  const doc = [
    '# Guide', // 1
    '## Prompt to paste', // 2
    '```text', // 3
    '## Vulnerability-finding method', // 4
    'Find bugs.', // 5
    '### Step 1', // 6
    'Read code.', // 7
    '## Candidate gate', // 8
    'Gate text.', // 9
    '```', // 10
    '```bash', // 11
    '# a shell comment', // 12
    '```', // 13
    '~~~markdown', // 14
    '# Inner title', // 15
    '~~~', // 16
    '## After', // 17
    'tail', // 18
  ].join('\n');
  const heads = c.markdownOutline(doc).map((x) => `${x.line}-${x.end} ${'#'.repeat(x.level)} ${x.title}${x.inTextBlock ? ' [block]' : ''}`);
  assert.deepEqual(heads, [
    '1-18 # Guide',
    '2-16 ## Prompt to paste',
    '4-7 ## Vulnerability-finding method [block]',
    '6-7 ### Step 1 [block]',
    '8-9 ## Candidate gate [block]',
    '15-15 # Inner title [block]',
    '17-18 ## After',
  ]);
  const big = doc + '\n' + 'filler line for size\n'.repeat(500);
  const o = c.buildOutline('/x/guide.md', big, O);
  assert.match(o.message, /^4-7 {2}## Vulnerability-finding method {2}\(inside a text block\)$/m);
  assert.ok(!o.message.includes('shell comment'));
});

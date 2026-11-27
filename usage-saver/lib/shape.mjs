// usage-saver entry shaping (B3, PLAN K6): pure functions, no I/O. Imports only core.mjs.
//
// Bash output (the PostToolUse command hook, every agent kind): above the cell's threshold the whole
// output goes to a file and the result keeps its head, its marker lines (G5), its other evidence lines,
// the head and tail of its stderr and its tail, with the file's line numbers; noise (ANSI codes, carriage-
// return progress frames, runs of identical lines, runs of progress lines) is folded, with every folded
// range named by its lines in that file. Nothing is lost: the file holds the output byte for byte and the
// result says where it is and how to search it. Source views never reach this module (core
// isSourceViewCommand), failed commands never reach the hook (PostToolUse runs for successes only).
//
// Read of a large document (the mod's `tool.call`): the first lines and an outline of the whole file in
// one round trip; a ranged Read is never touched and the same whole-file Read again returns the file.
import { splitLines, clip, snippet, extractEvidence, evidenceOfLine, lineFrames, FRAME_JOIN, documentKind, buildOutline, isSourceFile, MARKER_CAP } from './core.mjs';

// B3 review F1: every text this module hands back is well-formed UTF-16 (no lone surrogate).
const wf = (t) => (typeof t === 'string' ? t.toWellFormed() : t);

export const BASH = Object.freeze({
  // Nothing acts on an output of at most this many characters (no fold or spill can pay for its note).
  floor: 2000,
  // A spill keeps out at least max(minGainChars, minGainShare x size) (0.2.x values), else nothing is cut.
  minGainChars: 4000,
  minGainShare: 0.4,
  // shape.bash.tight (STRONG S4, agents): the threshold is at most 4k and a smaller gain suffices.
  tightMinChars: 4000,
  tightMinGainChars: 2000,
  // A fold alone (nothing cut but noise) must keep out this much.
  foldMinGainChars: 2000,
  foldMinGainShare: 0.25,
  // The head and the tail each get a quarter of the threshold, between these bounds.
  partMinChars: 1000,
  partMaxChars: 4000,
  // stderr lines not shown elsewhere: its first and last lines, up to these caps each.
  stderrLines: 10,
  stderrChars: 1500,
  // A run of identical lines is folded from this many lines; a run of progress lines from this many.
  repeatMin: 3,
  progressMin: 4,
  // B8 review F9: above this many characters the output is written whole and shown as head, evidence and
  // tail without noise folding (a 10 MB, 5M-line output took 3.8 s with it; the hook's own work stays
  // under R6's 2 s).
  bigChars: 2 * 1024 * 1024,
});

export const READ = Object.freeze({
  // A head + outline answer keeps out at least max(minGainChars, minGainShare x size), else the Read runs whole.
  minGainChars: 4000,
  minGainShare: 0.3,
});

// ---------------------------------------------------------------- noise

// CSI (colours, cursor moves), OSC (titles, links) and two-character escapes. Linear: no nested quantifier.
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

// One line as a terminal would leave it: escape sequences removed, and of the frames a carriage return
// overwrote only the last one with text. Counts what went.
export function cleanLine(line) {
  let text = typeof line === 'string' ? line : '';
  let ansi = 0;
  if (text.includes('\x1b')) {
    text = text.replace(ANSI_RE, () => {
      ansi++;
      return '';
    });
  }
  let frames = 0;
  if (text.includes('\r')) {
    const parts = text.split('\r').filter((p) => p !== '');
    frames = Math.max(0, parts.length - 1);
    text = parts.length ? parts[parts.length - 1] : '';
  }
  return { text, ansi, frames };
}

// A progress indicator: a bar, a percentage at the start or before a rate/ETA, a byte ratio, a spinner frame.
const PROGRESS_RES = [
  /\[[=#>\-.\s]{6,}\]/,
  /[█-▏░-▓■□▰▱━]{4,}/,
  /^\s*\d{1,3}(?:\.\d+)?\s?%/,
  /\d{1,3}(?:\.\d+)?\s?%.{0,40}(?:\bETA\b|\d\s?(?:it|B|kB|KB|MB|GB|KiB|MiB|GiB)\/s)/,
  /\b\d+(?:\.\d+)?\s?[kKMGT]i?B\s?\/\s?\d+(?:\.\d+)?\s?[kKMGT]i?B\b/,
  /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+\S/,
];

export function isProgressLine(text) {
  if (typeof text !== 'string' || text === '' || text.length > 400) return false;
  return PROGRESS_RES.some((re) => re.test(text));
}

// The shape of a progress line: digits and bar characters masked, so frames of one bar compare equal
// and a table of different rows does not.
function skeleton(text) {
  return text.replace(/\d+(?:\.\d+)?/g, '#').replace(/[=#>\-.\s█-▏░-▓■□▰▱━]{2,}/g, '~');
}

// Folds noise in `lines` (an output split into lines). `keep[i]` true: line i is never folded (a marker
// or evidence line). Returns { entries, stats }: each entry is a line { n (1-based line of the output),
// text (cleaned) } or a fold { fold: { kind: 'repeat' | 'progress', from, to, count, like } }; the lines
// kept plus every fold's count equal the output's line count (tested: it expands back).
export function foldNoise(lines, keep = []) {
  const n = lines.length;
  const clean = new Array(n);
  const stats = { ansi: 0, frames: 0, repeatRuns: 0, repeatLines: 0, progressRuns: 0, progressLines: 0, cleanedLines: 0 };
  for (let i = 0; i < n; i++) {
    const c = cleanLine(lines[i]);
    clean[i] = c.text;
    stats.ansi += c.ansi;
    stats.frames += c.frames;
    if (c.ansi || c.frames) stats.cleanedLines++;
  }
  const entries = [];
  let i = 0;
  while (i < n) {
    if (keep[i]) {
      // B3 review F4: a kept (marker or evidence) line shows every frame a carriage return overwrote.
      const fr = lineFrames(typeof lines[i] === 'string' ? lines[i].replace(ANSI_RE, '') : '');
      entries.push({ n: i + 1, text: fr ? fr.join(FRAME_JOIN) : clean[i] });
      i++;
      continue;
    }
    let j = i + 1;
    while (j < n && !keep[j] && clean[j] === clean[i]) j++;
    if (j - i >= BASH.repeatMin) {
      entries.push({ n: i + 1, text: clean[i] });
      entries.push({ fold: { kind: 'repeat', from: i + 2, to: j, count: j - i - 1, like: i + 1 } });
      stats.repeatRuns++;
      stats.repeatLines += j - i - 1;
      i = j;
      continue;
    }
    if (isProgressLine(clean[i])) {
      const sk = skeleton(clean[i]);
      let k = i + 1;
      while (k < n && !keep[k] && isProgressLine(clean[k]) && skeleton(clean[k]) === sk) k++;
      if (k - i >= BASH.progressMin) {
        entries.push({ n: i + 1, text: clean[i] });
        entries.push({ fold: { kind: 'progress', from: i + 2, to: k - 1, count: k - i - 2, like: i + 1 } });
        entries.push({ n: k, text: clean[k - 1] });
        stats.progressRuns++;
        stats.progressLines += k - i - 2;
        i = k;
        continue;
      }
    }
    entries.push({ n: i + 1, text: clean[i] });
    i++;
  }
  return { entries, stats };
}

export function foldNote(f) {
  return f.kind === 'repeat'
    ? `[usage-saver: lines ${f.from}-${f.to} folded: ${f.count} more line${f.count === 1 ? '' : 's'} identical to line ${f.like}]`
    : `[usage-saver: lines ${f.from}-${f.to} folded: ${f.count} progress line${f.count === 1 ? '' : 's'} like lines ${f.like} and ${f.to + 1}]`;
}

const entryText = (e) => (e.fold ? foldNote(e.fold) : e.text);
const entryEnd = (e) => (e.fold ? e.fold.to : e.n);
const entryStart = (e) => (e.fold ? e.fold.from : e.n);

// What the noise fold did, in words (only the parts that happened).
export function foldWords(stats) {
  const p = [];
  if (stats.ansi) p.push(`${stats.ansi} ANSI escape code${stats.ansi === 1 ? '' : 's'} removed`);
  if (stats.frames) p.push(`${stats.frames} overwritten progress frame${stats.frames === 1 ? '' : 's'} (carriage returns) dropped`);
  if (stats.repeatLines) p.push(`${stats.repeatLines} repeated line${stats.repeatLines === 1 ? '' : 's'} folded`);
  if (stats.progressLines) p.push(`${stats.progressLines} progress line${stats.progressLines === 1 ? '' : 's'} folded`);
  return p.join(', ');
}

export const foldChanged = (stats) => !!(stats && (stats.ansi || stats.frames || stats.repeatLines || stats.progressLines));

// ---------------------------------------------------------------- Bash output

const fmt = (x) => Number(x).toLocaleString('en-US');

// The effective threshold of a cell: shape.bash.minChars, at most BASH.tightMinChars when tight.
export function bashThreshold(minChars, tight) {
  const m = Number.isFinite(minChars) && minChars > 0 ? minChars : 12000;
  return tight ? Math.min(m, BASH.tightMinChars) : m;
}

export function partBudget(threshold) {
  return Math.max(BASH.partMinChars, Math.min(BASH.partMaxChars, Math.floor(threshold / 4)));
}

// The view of a long or noisy Bash output. `text`: the output as the model would read it (stdout, then
// `--- stderr ---` and stderr, core.combineOutput); `o`: { path (the file that will hold `text`),
// minChars, tight, noise, markerRe (RegExp), headLines, tailLines, maxLineChars, maxEvidenceLines,
// maxEvidenceChars, maxMarkerLines, maxMarkerChars, stderrLine (1-based first stderr line, or null) }.
// Returns { action: 'spill' | 'fold' | null, reason, view, lines, threshold, folded, evidence, shown,
// savedChars }. `shown` lists the line numbers whose text the view carries (head, tail, evidence, stderr).
export function shapeBash(text, o) {
  const lines = splitLines(text);
  const n = lines.length;
  const threshold = bashThreshold(o.minChars, o.tight);
  const base = { action: null, view: null, lines: n, threshold, folded: null, evidence: null, shown: null, savedChars: 0 };
  if (typeof text !== 'string' || text.length <= BASH.floor) return { ...base, reason: 'below-floor' };
  // B8 review F9: the evidence marks only feed the noise fold (no fold: not computed), and with nothing
  // folded the entries are the lines, made on demand (`at`), not one object per line.
  const fold = o.noise ? foldNoise(lines, lines.map((l) => !!evidenceOfLine(l, o.markerRe))) : null;
  const changed = fold && foldChanged(fold.stats);
  const entries = fold ? fold.entries : { length: n, at: (k) => (k >= 0 && k < n ? { n: k + 1, text: lines[k] } : undefined) };
  const foldOnly = () => {
    if (!changed) return null;
    const view = foldView(text, n, o.path, fold);
    const saved = text.length - view.length;
    if (saved < Math.max(BASH.foldMinGainChars, BASH.foldMinGainShare * text.length)) return null;
    return { ...base, action: 'fold', reason: 'noise', view: wf(view), folded: fold.stats, savedChars: saved, shown: entries.filter((e) => !e.fold).map((e) => e.n) };
  };
  if (text.length <= threshold) return foldOnly() || { ...base, reason: changed ? 'fold-no-gain' : 'below-threshold', folded: fold ? fold.stats : null };
  // Over the threshold: the fold alone when the folded output fits under it, else the spill view.
  const fv = foldOnly();
  if (fv && fv.view.length <= threshold) return fv;
  const sv = spillView(text, lines, entries, o, threshold, fold ? fold.stats : null);
  const saved = text.length - sv.view.length;
  const minGain = Math.max(o.tight ? BASH.tightMinGainChars : BASH.minGainChars, BASH.minGainShare * text.length);
  if (saved >= minGain && sv.cut) return { ...base, action: 'spill', reason: 'over-threshold', view: wf(sv.view), folded: fold ? fold.stats : null, evidence: sv.evidence, shown: sv.shown, savedChars: saved };
  return fv || { ...base, reason: 'no-gain', folded: fold ? fold.stats : null };
}

function foldView(text, n, file, fold) {
  const head = `[usage-saver] Noise folded in this output of ${fmt(text.length)} characters in ${fmt(n)} lines: ${foldWords(fold.stats)}. The original is saved whole in ${file}; line numbers in the notes below are that file's.`;
  return [head, ...fold.entries.map(entryText)].join('\n');
}

function spillView(text, lines, entries, o, threshold, stats) {
  const n = lines.length;
  const lineMax = o.maxLineChars > 0 ? o.maxLineChars : 400;
  const budget = partBudget(threshold);
  // Head: entries from the start, up to headLines entries and the part budget (at least one line).
  const head = [];
  let used = 0;
  for (let k = 0; k < entries.length && head.length < o.headLines; k++) {
    const t = clip(entryText(entries.at(k)), lineMax);
    if (head.length > 0 && used + t.length + 1 > budget) break;
    head.push(k);
    used += t.length + 1;
  }
  const headEnd = head.length; // entries [0, headEnd)
  const tail = [];
  used = 0;
  for (let k = entries.length - 1; k >= headEnd && tail.length < o.tailLines; k--) {
    const t = clip(entryText(entries.at(k)), lineMax);
    if (tail.length > 0 && used + t.length + 1 > budget) break;
    tail.unshift(k);
    used += t.length + 1;
  }
  const tailFrom = tail.length ? tail[0] : entries.length;
  const cut = tailFrom > headEnd; // some entries are neither head nor tail
  const shownSet = new Set();
  for (const k of [...head, ...tail]) {
    const e = entries.at(k);
    // B3 review F4: a line with overwritten frames counts as shown only when nothing of it was hidden.
    if (!e.fold && lines[e.n - 1].length <= lineMax && !lineFrames(lines[e.n - 1])) shownSet.add(e.n - 1);
  }
  const ev = extractEvidence(lines, {
    // B8 review F9: above BASH.bigChars the lines worth the exact test come from one scan of the whole text.
    text: text.length > BASH.bigChars ? text : undefined,
    maxLineChars: lineMax,
    maxEvidenceLines: o.maxEvidenceLines,
    maxEvidenceChars: o.maxEvidenceChars,
    maxMarkerLines: o.maxMarkerLines > 0 ? o.maxMarkerLines : MARKER_CAP.lines,
    maxMarkerChars: o.maxMarkerChars > 0 ? o.maxMarkerChars : MARKER_CAP.chars,
    markerRe: o.markerRe,
    skip: (i) => shownSet.has(i),
  });
  const markers = ev.items.filter((x) => x.kind === 'marker');
  const others = ev.items.filter((x) => x.kind !== 'marker');
  const shownLines = new Set([...shownSet, ...ev.items.map((x) => x.n - 1)]);
  // stderr: its first and last lines that nothing above shows (the error the agent may need to act on).
  const errHead = [];
  const errTail = [];
  if (Number.isInteger(o.stderrLine) && o.stderrLine >= 1 && o.stderrLine <= n) {
    const from = o.stderrLine - 1;
    const pick = (order, out) => {
      let chars = 0;
      for (const i of order) {
        if (out.length >= BASH.stderrLines) break;
        if (shownLines.has(i) || errHead.includes(i)) continue;
        const t = snippet(cleanLine(lines[i]).text, 0, lineMax);
        if (out.length > 0 && chars + t.length > BASH.stderrChars) break;
        out.push(i);
        chars += t.length + 1;
      }
    };
    pick(range(from, n), errHead);
    pick(range(from, n).reverse(), errTail);
    errTail.reverse();
    for (const i of [...errHead, ...errTail]) shownLines.add(i);
  }
  const span = (ks) => (ks.length ? `${entryStart(entries.at(ks[0]))}-${entryEnd(entries.at(ks[ks.length - 1]))}` : null);
  const shownWords = [];
  if (head.length) shownWords.push(`lines ${span(head)}`);
  if (tail.length) shownWords.push(`lines ${span(tail)}`);
  const evCut = ev.considered > ev.items.length;
  const evWords = `${markers.length} marker line${markers.length === 1 ? '' : 's'} and ${others.length} other evidence line${others.length === 1 ? '' : 's'}${
    evCut ? ` (of ${ev.considered}: marker lines ${ev.markers.shown} of ${ev.markers.considered}, other ${ev.other.shown} of ${ev.other.considered}; search the file for the rest)` : ''
  }`;
  const errAll = [...errHead, ...errTail].map((i) => i + 1);
  const errWords = errAll.length ? `, ${errAll.length} stderr line${errAll.length === 1 ? '' : 's'} (the first and last of lines ${o.stderrLine}-${n} not shown elsewhere)` : '';
  const P = [];
  P.push(`[usage-saver] This output had ${fmt(text.length)} characters in ${fmt(n)} lines. The full text is saved in ${o.path} (line numbers below match that file).`);
  P.push(
    `Shown: ${shownWords.join(' and ') || 'no head or tail'}, plus ${evWords}${errWords}${stats && foldChanged(stats) ? `; noise in the lines shown: ${foldWords(stats)}` : ''}. Search the saved file (grep -n) or Read a range of it instead of re-running the command.`,
  );
  if (markers.length) {
    P.push('--- marker lines (line: text) ---');
    for (const it of markers) P.push(`${it.n}: ${it.text}`);
  }
  if (head.length) {
    P.push(`--- lines ${span(head)} ---`);
    for (const k of head) P.push(clip(entryText(entries.at(k)), lineMax));
  }
  if (others.length) {
    P.push('--- evidence lines (line: text) ---');
    for (const it of others) P.push(`${it.n}: ${it.text}`);
  }
  if (errHead.length || errTail.length) {
    P.push(`--- stderr: first and last lines not shown elsewhere (line: text) ---`);
    for (const i of errHead) P.push(`${i + 1}: ${snippet(cleanLine(lines[i]).text, 0, lineMax)}`);
    if (errTail.length && errHead.length && errTail[0] > errHead[errHead.length - 1] + 1) P.push('...');
    for (const i of errTail) P.push(`${i + 1}: ${snippet(cleanLine(lines[i]).text, 0, lineMax)}`);
  }
  if (tail.length) {
    P.push(`--- lines ${span(tail)} ---`);
    for (const k of tail) P.push(clip(entryText(entries.at(k)), lineMax));
  }
  return {
    view: P.join('\n'),
    cut,
    shown: [...shownLines].map((i) => i + 1).sort((a, b) => a - b),
    evidence: { kinds: ev.kinds, shown: ev.items.length, considered: ev.considered, markers: ev.markers, other: ev.other, items: ev.items },
  };
}

function range(a, b) {
  const out = [];
  for (let i = a; i < b; i++) out.push(i);
  return out;
}

// The 1-based line where stderr starts in core.combineOutput(stdout, stderr), or null when there is none.
export function stderrStartLine(stdout, stderr) {
  const out = typeof stdout === 'string' ? stdout : '';
  const err = typeof stderr === 'string' ? stderr : '';
  if (err === '') return null;
  if (out === '') return 1;
  // stdout lines, then the `--- stderr ---` line, then stderr.
  return splitLines(out.endsWith('\n') ? out : out + '\n').length + 2;
}

// ---------------------------------------------------------------- Read: head + outline

// Definitions a code outline lists (opt-in shape.read.code): functions, classes, types, modules.
const CODE_DEF_RES = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b\*?\s*[\w$]+/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+[\w$]+/,
  /^\s*(?:export\s+)?(?:interface|type|enum|namespace|module)\s+[\w$]+/,
  /^\s*(?:export\s+)?const\s+[\w$]+\s*=\s*(?:async\s+)?(?:\([^)]{0,200}\)|[\w$]+)\s*=>/,
  /^\s*(?:async\s+)?def\s+\w+|^\s*class\s+\w+/,
  /^\s*(?:pub(?:\([\w:]+\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod)\b/,
  /^\s*func\s+(?:\([^)]{0,200}\)\s*)?\w+|^\s*type\s+\w+\s+(?:struct|interface)\b/,
  /^\s*(?:public|private|protected|internal|static|final|abstract|override|virtual|sealed|\s)*(?:class|interface|record|struct|enum)\s+\w+/,
  /^\s*(?:contract|library|interface|function|modifier|event|struct)\s+\w+/,
  /^[A-Za-z_][\w\s*&:<>,]{0,120}\b[A-Za-z_]\w*\s*\([^;]{0,200}\)\s*\{?\s*$/,
];

export function codeOutline(text, max = 120) {
  const lines = splitLines(text);
  const defs = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.length > 300 || /^\s*(?:\/\/|#|\*|\/\*)/.test(l)) continue;
    if (CODE_DEF_RES.some((re) => re.test(l))) defs.push({ line: i + 1, title: clip(l.trim(), 160) });
  }
  if (defs.length === 0) return null;
  const listed = defs.slice(0, max);
  const listing = ['Definitions (line: first line of the definition):', ...listed.map((d) => `${d.line}  ${d.title}`)];
  if (defs.length > listed.length) listing.push(`(${defs.length - listed.length} more definitions not listed; use grep -n on the file to find them.)`);
  return { kind: 'code', entries: defs.length, listed: listed.length, listing };
}

// The kind of a file Read shaping may answer for: 'markdown', 'json', 'code' (only with `code` on), or
// null. Source files are never documents (B3: a source view is never trimmed).
export function readKind(filePath, code) {
  const doc = documentKind(filePath);
  if (doc && !isSourceFile(filePath)) return doc;
  if (code && isSourceFile(filePath)) return 'code';
  return null;
}

// The head + outline plan for a whole-file Read of `text` (the file at `filePath`), or { skip: reason }.
// `o`: { minChars, minLines, headLines, maxEntries, code }. The plan: { kind, lines, chars, headLines,
// headChars, entries, listed, message (the context line the model reads after the head), savedChars }.
export function readPlan(filePath, text, o) {
  const kind = readKind(filePath, !!o.code);
  if (!kind) return { skip: 'not-a-document' };
  if (typeof text !== 'string') return { skip: 'unreadable' };
  const all = splitLines(text);
  const lines = all.length;
  if (!(lines > o.minLines || text.length > o.minChars)) return { skip: 'small' };
  const headLines = Math.max(1, Math.floor(o.headLines) || 80);
  if (lines <= headLines) return { skip: 'few-lines' };
  let headChars = 0;
  for (let i = 0; i < headLines; i++) headChars += all[i].length + 1;
  let outline;
  if (kind === 'code') outline = codeOutline(text, o.maxEntries || 120);
  else {
    const b = buildOutline(filePath, text, { minLines: o.minLines, minChars: o.minChars, maxEntries: o.maxEntries || 120 });
    outline = b ? { kind: b.kind, entries: b.entries, listed: b.listed, listing: b.listing } : null;
  }
  if (!outline) return { skip: 'no-structure', lines, chars: text.length };
  const message = [
    `usage-saver: this whole-file Read returned lines 1-${headLines} of ${fmt(lines)} (the file has ${fmt(text.length)} characters); the outline below covers the whole file. Read the ranges you need with offset (first line) and limit (line count); repeating this exact Read once returns the whole file.`,
    `File: ${filePath}`,
    ...outline.listing,
  ].join('\n');
  const savedChars = text.length - headChars - message.length;
  if (savedChars < Math.max(READ.minGainChars, READ.minGainShare * text.length)) return { skip: 'no-gain', lines, chars: text.length };
  return { kind, lines, chars: text.length, headLines, headChars, entries: outline.entries, listed: outline.listed, message: wf(message), savedChars };
}

// The Read call that asks for the head only: the model's call with a line limit and nothing else changed.
export function headCall(e, plan) {
  return { ...e, limit: plan.headLines };
}

// Whether a Read call asks for the whole file (no offset, limit or pages; not allow_large).
export function wholeFileRead(e) {
  if (!e || typeof e !== 'object' || typeof e.file_path !== 'string' || e.file_path === '') return false;
  const has = (k) => e[k] !== undefined && e[k] !== null && e[k] !== '';
  return !has('offset') && !has('limit') && !has('pages') && e.allow_large !== true;
}


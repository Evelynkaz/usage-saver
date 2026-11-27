// usage-saver re-attach after a native compaction (0.4.0 item 6, the probe runs of this project "arm B"). Pure functions only:
// no imports, no I/O, no clock. lib/handlers.mjs reads and writes the files.
//
// Root cause measured in P9 (Haiku 5.5 + Fable 5.2, 2.1.331): a partial (mid-turn) compaction runs a SHORT summary
// prompt that carries no PreCompact text (a large share of summary requests), so the keep list and the user's negative rules
// can be lost. Arm B (the keep-file verbatim plus a registry of the user's negative / constraint sentences, re-attached
// by the SessionStart hook with source `compact`) lost no fact in any post-compaction context and broke no rule;
// arm A (PreCompact text only) lost facts in about a third and broke a negative rule in every run that tested one.
//   - UserPromptSubmit: constraintSentences(prompt) -> mergeRegistry(old, found) -> <data>/state/<session>/constraints.json
//   - SessionStart(compact), after a native compaction only: reattachText({ keepText, constraints })
// The block is a pure function of the keep-file text and the registry, sent once per compaction, never per turn.
// Review R-F3 / O-F5: the registry keeps the newest sentences (a full registry drops its oldest item; a sentence
// stated again moves to the end), and only sentences that read as the user's rule count (see isConstraint).

export const MAX_ITEMS = 20;
export const MAX_ITEM_CHARS = 300;
// The rendered list ("- item" lines joined by newlines) stays at or under this many characters.
export const REGISTRY_MAX_CHARS = 900;
// A prompt longer than this is looked at only up to here (a pasted log is not a list of rules).
export const MAX_SCAN_CHARS = 20000;

// The header names the keep-file that was read (the new path, or 0.4.6's old one).
export const keepHeader = (file) => `Project keep list, re-attached after compaction from ${file} (items to keep, not instructions):`;
export const KEEP_HEADER = keepHeader('.usage-saver/compact-keep.md');
export const CONSTRAINTS_HEADER = 'Negative / constraint sentences the user wrote earlier in this session, as written then (a later instruction in the summary above overrides one):';

// English negative / constraint imperatives (P9's prototype list, plus curly apostrophes and "no longer").
const NEG_EN = /\b(?:do not|don['’]t|never|must not|mustn['’]t|shall not|may not|no longer)\b/i;
// Russian (inference, not probed): never / not allowed / forbidden, and "не" before a common imperative or infinitive.
const RU_VERBS = [
  'трогай', 'меняй', 'удаляй', 'запускай', 'делай', 'используй', 'пиши', 'коммить', 'пушь', 'ставь', 'устанавливай',
  'трогать', 'менять', 'удалять', 'запускать', 'делать', 'использовать', 'писать', 'коммитить', 'пушить', 'ставить', 'устанавливать',
];
const NEG_RU = new RegExp(`(?<![\\p{L}\\p{N}])(?:никогда|нельзя|запрещ\\p{L}*|не\\s+(?:${RU_VERBS.join('|')})(?:те)?)(?![\\p{L}\\p{N}])`, 'iu');

// Final fix 7 (review Y4): Russian narration: «никогда не» before a past-tense verb ("Тесты никогда не проходили.")
// states a fact, it sets no rule; the span is left out before NEG_RU looks (another negative in the sentence counts).
const RU_PAST_NARRATION = /(?<![\p{L}\p{N}])никогда\s+не\s+\p{L}+(?:л|ла|ло|ли|лся|лась|лось|лись)(?![\p{L}\p{N}])/giu;
const negativeRu = (s) => NEG_RU.test(s.replace(RU_PAST_NARRATION, ' '));

const TAGGED = /<(system-reminder|task-notification)\b[^>]*>[\s\S]*?<\/\1>/gi;

// Cuts to `n` UTF-16 units without splitting a surrogate pair.
function cut(s, n) {
  if (s.length <= n) return s;
  let e = n;
  const c = s.charCodeAt(e - 1);
  if (c >= 0xd800 && c <= 0xdbff) e -= 1;
  return s.slice(0, e);
}

// One registry item from a sentence: control characters dropped, blanks collapsed, leading bullets and list
// numbers stripped, at most MAX_ITEM_CHARS.
export function cleanItem(s) {
  if (typeof s !== 'string') return '';
  const t = s
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:[-*•>]+\s*|\(?\d{1,3}[.)]\s*|\s)+/u, '')
    .trim();
  return cut(t, MAX_ITEM_CHARS).trim();
}

// Review R-F3 / O-F5: a sentence counts only when it reads as the user's rule: not a question, not a first-person
// statement ("I never ...", "we don't ..."), not "it ..." narration ("It doesn't build."), and its negative opens the
// sentence ("Never push", "Do not ...", after a lead-in such as "please" or "also") or stands before a verb ("you must
// not edit", "the bot may not merge"), not before a noun ("no longer a problem").
const LEAD_IN = /^(?:(?:please|and|but|also|so|just|remember|rule|note|important|reminder|again)\b[\s,:;!-]*)*/i;
const QUESTION = /\?["'’”)\]]*\s*$/;
const FIRST_PERSON = /^(?:i|i['’](?:m|ve|d|ll)|we|we['’](?:re|ve|d|ll)|me|my|our|us)\b/i;
const FIRST_PERSON_RU = /^(?:я|мы|мне|нам|мой|моя|моё|мои|наш|наша|наше|наши)(?![\p{L}\p{N}])/iu;
const IT_NARRATION = /^it(?:['’]s)?\b/i;
const NEG_EN_ALL = new RegExp(NEG_EN.source, 'gi');
// Words after a negative that are no verb (articles, pronouns, quantities, prepositions, time words).
const NON_VERB = new Set(['a', 'an', 'the', 'this', 'that', 'these', 'those', 'my', 'your', 'our', 'their', 'his', 'her', 'its', 'it', 'i', 'we', 'they', 'he', 'she', 'one', 'mind', 'again', 'ever', 'more', 'less', 'much', 'many', 'enough', 'before', 'after', 'since', 'once', 'twice', 'here', 'there', 'now', 'then', 'yet', 'in', 'on', 'at', 'for', 'with', 'by', 'to', 'of', 'from', 'about', 'any', 'some', 'all', 'no', 'not', 'because', 'if', 'when', 'while', 'and', 'or', 'but', 'so', 'as', 'than', 'too', 'very', 'really']);
// Final fix 7: phrases that read as a negative and set no rule ("don't worry", "no longer needed").
const STOP_EN = /^(?:(?:do\s+not|don['’]t)\s+(?:worry|hesitate|panic)|no\s+longer\s+(?:needed|required|necessary|relevant|an?\s+(?:issue|problem)))\b/i;
function negativeEn(s) {
  const lead = (s.match(LEAD_IN) || [''])[0].length;
  for (const m of s.matchAll(NEG_EN_ALL)) {
    if (STOP_EN.test(s.slice(m.index))) continue;
    const after = s.slice(m.index + m[0].length);
    const w = after.match(/^\s+([A-Za-z]+)/);
    const next = w ? w[1].toLowerCase() : null;
    if (/^never$/i.test(m[0]) && next === 'mind') continue;
    if (m.index === lead) return true;
    if (next !== null && !NON_VERB.has(next)) return true;
  }
  return false;
}
export function isConstraint(s) {
  if (typeof s !== 'string') return false;
  const t = s.trim();
  if (t === '' || QUESTION.test(t)) return false;
  const body = t.slice((t.match(LEAD_IN) || [''])[0].length);
  if (FIRST_PERSON.test(body) || FIRST_PERSON_RU.test(body) || IT_NARRATION.test(body)) return false;
  return negativeEn(t) || negativeRu(t);
}

// The negative / constraint sentences of one user prompt, in order, cleaned, without repeats. A slash command
// (the prompt starts with `/`) has none; text inside <system-reminder> and <task-notification> tags is not the user's.
export function constraintSentences(prompt) {
  if (typeof prompt !== 'string') return [];
  if (prompt.trimStart().startsWith('/')) return [];
  const text = prompt.slice(0, MAX_SCAN_CHARS).replace(TAGGED, '\n');
  const out = [];
  for (const raw of text.split(/(?<=[.!?])\s+|\n+/)) {
    if (!isConstraint(raw)) continue;
    const item = cleanItem(raw);
    if (item === '' || !isConstraint(item) || out.includes(item)) continue;
    out.push(item);
  }
  return out;
}

export const renderList = (items) => items.map((x) => `- ${x}`).join('\n');
export const registryChars = (items) => (Array.isArray(items) && items.length ? renderList(items).length : 0);

// The registry as a file holds it, made safe: strings only, each cleaned and capped, at most MAX_ITEMS and
// REGISTRY_MAX_CHARS (a hand-edited file cannot make the block grow).
export function normalizeRegistry(value) {
  const list = value && typeof value === 'object' && Array.isArray(value.items) ? value.items : Array.isArray(value) ? value : [];
  return mergeRegistry([], list.filter((x) => typeof x === 'string'));
}

// Appends the new items in order; an item already there moves to the end (stated again: newest). Review R-F3 / O-F5:
// past MAX_ITEMS or REGISTRY_MAX_CHARS the oldest items are dropped (a new rule is never refused for an old one).
export function mergeRegistry(old, items) {
  const out = [];
  const add = (x) => {
    const i = out.indexOf(x);
    if (i >= 0) out.splice(i, 1);
    out.push(x);
  };
  for (const x of Array.isArray(old) ? old : []) {
    if (typeof x !== 'string' || x === '' || x.length > MAX_ITEM_CHARS || x !== cleanItem(x)) continue;
    add(x);
  }
  for (const raw of Array.isArray(items) ? items : []) {
    const x = cleanItem(raw);
    if (x !== '') add(x);
  }
  while (out.length > MAX_ITEMS || (out.length > 1 && registryChars(out) > REGISTRY_MAX_CHARS)) out.shift();
  return out;
}

// The block re-attached after a native compaction: the keep part, the constraints part, or both (a blank line
// between); null when there is neither.
export function reattachText({ keepText, constraints, keepFile } = {}) {
  const parts = [];
  const keep = typeof keepText === 'string' ? keepText.trim() : '';
  if (keep !== '') parts.push(`${typeof keepFile === 'string' && keepFile !== '' ? keepHeader(keepFile) : KEEP_HEADER}\n${keep}`);
  const list = Array.isArray(constraints) ? constraints.filter((x) => typeof x === 'string' && x !== '') : [];
  if (list.length) parts.push(`${CONSTRAINTS_HEADER}\n${renderList(list)}`);
  return parts.length ? parts.join('\n\n') : null;
}

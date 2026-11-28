// usage-saver core: pure functions shared by the Node hook scripts, the mod and the CLI scripts.
// No Node built-ins here: the mod imports this file, and a mod runs without Node. The only import is
// the pure policy engine.
import * as policy from './policy.mjs';

export { PROFILES, DEFAULT_PROFILE } from './policy.mjs';
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Profiles that existed once and are refused with a reason.
export const REMOVED_PROFILES = {
  balanced: 'it was removed: on Claude Code 2.1.328 a subagent keeps the effort of its first request, so a per-step switch would be logged but never sent; the plugin never changes effort',
};
// 0.5.0 removed the effort governor. The settings that used to switch it on are read and ignored; each gives one
// note (never an error), saying which kind of setting it was and never quoting its value.
// 0.5.0 R1.2: the mark every built-in rules text carries (line 1), and 0.4.6's. A transcript or a kept message that
// holds either has the plugin's rules text in context.
// 0.5.0 WP7 W5: the hints the plugin knows (lib/hints.mjs re-exports this list; the config check of `hints.off` reads it).
export const HINT_IDS = Object.freeze(['price-step', 'cold-return']);
export const RULES_MARK = 'from the usage-saver plugin';
export const RULES_MARKS = Object.freeze([RULES_MARK, "from the operator's mythos-saver plugin"]); // legacy-0.4.6: the old text's mark
export const hasRulesMark = (s) => typeof s === 'string' && RULES_MARKS.some((m) => s.includes(m));
export const RETIRED_EFFORT_NOTE = '0.5.0 has no effort governor: the plugin never changes effort';
export const RETIRED_EFFORT_ACTION = 'the effort governor was removed in 0.5.0; the plugin never changes effort';

export function removedProfileMessage(name) {
  const k = typeof name === 'string' ? name.trim().toLowerCase() : '';
  return Object.prototype.hasOwnProperty.call(REMOVED_PROFILES, k) ? `effort profile "${k}": ${REMOVED_PROFILES[k]}` : null;
}

// The actions of scripts/profile.mjs that write config.json or policy.json (the script's own WRITES).
export const PROFILE_WRITE_ACTIONS = Object.freeze(['off', 'standard', 'strong', 'safe', 'enable', 'disable', 'set', 'unset', 'set-cell', 'reset', 'pack']);
// 0.4.6 fix 1 (RR F1): whether a served command's arguments ask for a change of files (a profile write action,
// doctor reset). A run of one cut by an interrupt may or may not have written, so it is never run again. Errs on the
// side of a write: any word (any case; quotes dropped or taken as separators) that names a write action counts.
export function commandWrites(which, args) {
  const s = typeof args === 'string' ? args.toLowerCase() : '';
  const words = new Set([...s.replace(/["'\\]/g, '').split(/\s+/), ...s.replace(/["'\\]/g, ' ').split(/\s+/)].filter(Boolean));
  if (which === 'profile') return PROFILE_WRITE_ACTIONS.some((w) => words.has(w));
  if (which === 'doctor') return words.has('reset');
  return false;
}

// The plugin's levers act (0.2.x components C1-C3 and C5 today; every policy lever from B2 on) only
// when the plugin is enabled and the profile is not `off`.
export function leversOn(cfg) {
  return !!cfg && !cfg.disabled && cfg.profile !== 'off';
}

// Safe mode (B8, PLAN §9 R2): profile `safe` (or USAGE_SAVER_SAFE=1 over standard/strong): only the
// class A components act (inert on failure); every class B component is off: the knobs by
// policy.SAFE_CONSTRAINTS, and here the spawn guard and the hooks-only Read refusal.
export function safeMode(cfg) {
  return leversOn(cfg) && cfg.profile === 'safe';
}

// ---------------------------------------------------------------- paths

export function toPosix(p) {
  return typeof p === 'string' ? p.replace(/\\/g, '/') : '';
}

export function isWindowsPath(p) {
  return typeof p === 'string' && (/^[A-Za-z]:([\\/]|$)/.test(p) || /^[\\/]{2}[^\\/]/.test(p));
}

// Normalizes a path for comparison: forward slashes, no `.`/`..`/duplicate slashes, no trailing
// slash (except a root), lower case on win32 (case-insensitive file systems).
export function normPath(p, platform) {
  if (typeof p !== 'string' || p === '') return '';
  let s = toPosix(p);
  const unc = /^\/\/[^/]/.test(s);
  s = s.replace(/\/+/g, '/');
  const parts = s.split('/');
  const out = [];
  for (const part of parts) {
    if (part === '.') continue;
    if (part === '..') {
      const last = out[out.length - 1];
      const isRoot = out.length === 1 && (last === '' || /^[A-Za-z]:$/.test(last));
      if (out.length > 0 && !isRoot && last !== '..') out.pop();
      else if (out.length === 0) out.push('..');
      continue;
    }
    out.push(part);
  }
  while (out.length > 1 && out[out.length - 1] === '') out.pop();
  let r = out.join('/');
  if (r === '') r = s.startsWith('/') ? '/' : '';
  if (/^[A-Za-z]:$/.test(r)) r += '/';
  if (unc) r = '/' + r;
  if (platform === 'win32') r = r.toLowerCase();
  return r;
}

export function pathSegments(p, platform) {
  return normPath(p, platform).split('/').filter((x) => x !== '');
}

export function baseName(p) {
  const s = toPosix(p);
  const i = s.lastIndexOf('/');
  return i < 0 ? s : s.slice(i + 1);
}

export function joinPath(...parts) {
  const items = parts.filter((x) => typeof x === 'string' && x !== '');
  if (items.length === 0) return '';
  let s = items[0].replace(/[\\/]+$/, '');
  if (s === '') s = '/';
  for (const p of items.slice(1)) {
    const t = p.replace(/^[\\/]+/, '').replace(/[\\/]+$/, '');
    if (t === '') continue;
    s = s.endsWith('/') ? s + t : s + '/' + t;
  }
  return s;
}

export function isAbsolutePath(p) {
  return typeof p === 'string' && (p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(p));
}

// A directory is excluded when any directory segment of the path equals one of `excludeDirs`.
export function isExcludedPath(p, excludeDirs, platform) {
  const segs = pathSegments(p, platform);
  segs.pop();
  const set = new Set((excludeDirs || []).map((d) => (platform === 'win32' ? String(d).toLowerCase() : String(d))));
  return segs.some((s) => set.has(s));
}

// ---------------------------------------------------------------- globs

function escapeGlobLiteral(s) {
  return s.replace(/[\\*?{},[\]]/g, '\\$&');
}

// Glob to RegExp over forward-slash paths. Supports `**/`, `**`, `*`, `?`, `{a,b}` and `\x` escapes.
export function globToRegExp(glob, nocase) {
  let re = '';
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '\\' && i + 1 < glob.length) {
      re += glob[i + 1].replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
      i++;
      continue;
    }
    if (c === '*') {
      if (glob[i + 1] === '*') {
        const atStart = i === 0 || glob[i - 1] === '/';
        if (atStart && glob[i + 2] === '/') {
          re += '(?:[^/]*/)*';
          i += 2;
          continue;
        }
        re += '.*';
        i += 1;
        continue;
      }
      re += '[^/]*';
      continue;
    }
    if (c === '?') {
      re += '[^/]';
      continue;
    }
    if (c === '{') {
      depth++;
      re += '(?:';
      continue;
    }
    if (c === '}' && depth > 0) {
      depth--;
      re += ')';
      continue;
    }
    if (c === ',' && depth > 0) {
      re += '|';
      continue;
    }
    re += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  if (depth !== 0) throw new Error(`unbalanced braces in glob: ${glob}`);
  return new RegExp('^' + re + '$', nocase ? 'i' : '');
}

// Expands {home}, {configDir}, {workspace} and a leading ~/ in a glob pattern.
export function expandPattern(pattern, ctx, platform) {
  const tok = (v) => escapeGlobLiteral(normPath(v || '', platform));
  let p = String(pattern);
  if (p.startsWith('~/')) p = '{home}/' + p.slice(2);
  const missing = [];
  p = p.replace(/\{(home|configDir|workspace)\}/g, (m, name) => {
    const v = ctx && ctx[name];
    if (!v) missing.push(name);
    return tok(v);
  });
  if (missing.length) return null;
  return platform === 'win32' ? p.toLowerCase() : p;
}

export function matchesAnyGlob(filePath, patterns, ctx, platform) {
  const p = normPath(filePath, platform);
  for (const pat of patterns || []) {
    let exp;
    try {
      exp = expandPattern(pat, ctx, platform);
      if (exp === null) continue;
      if (globToRegExp(exp, platform === 'win32').test(p)) return pat;
    } catch (e) {
      // a bad pattern matches nothing
    }
  }
  return null;
}

// ---------------------------------------------------------------- regex targeting

// B3 review F6: a user pattern is valid when it is in the safe subset (policy.compilePattern); it is
// never compiled as a JS RegExp. Returns the compiled pattern or null.
export function compileRegex(src) {
  if (typeof src !== 'string' || src === '') return null;
  const c = policy.compilePattern(src);
  return c.error ? null : c;
}

export function agentMatches(agentType, regexSrc) {
  if (typeof agentType !== 'string' || agentType === '') return false;
  return policy.regexTest(regexSrc, agentType);
}

// The hunter pack's targeting, shared by C1-C4 (config rules.packs.hunter; 0.2.x agentRegex and
// targetModelRegex): an agent is targeted when one of its names (the hook's agent_type; in the mod also
// the spawn's subagentType and name) matches `agentRegex`, a name known to be the agent's NAME matches
// `nameRegex` (G6; a hook agent_type of unknown role counts), or its model matches `modelRegex` (an
// empty pattern turns a route off). Returns 'type', 'name', 'model' or null.
export function targetMatch({ agentType, name, model }, cfg) {
  const pack = cfg && cfg.rules && cfg.rules.packs && cfg.rules.packs.hunter;
  if (!pack || pack.enabled === false) return null;
  const list = (v) => (Array.isArray(v) ? v : [v]).filter((x) => typeof x === 'string' && x !== '');
  if (list(agentType).some((n) => agentMatches(n, pack.agentRegex))) return 'type';
  if (list(name).some((n) => agentMatches(n, pack.nameRegex))) return 'name';
  const src = pack.modelRegex;
  if (typeof src === 'string' && src !== '' && typeof model === 'string' && model !== '' && policy.regexTest(src, model)) return 'model';
  return null;
}


// ---------------------------------------------------------------- config (version 2)

function kindOf(v) {
  if (Array.isArray(v)) return 'array';
  if (v === null) return 'null';
  return typeof v;
}

// Maps whose entries are free-form: replaced as a whole (0.2.x semantics).
const FREE_MAPS = new Set(['rules.byModel']);
// Maps merged entry by entry: an entry adds or replaces one, `null` removes one. 0.4.5 FL2 / OP1(b): the price table
// too (before, one added entry replaced the whole table: every other model unpriced, keep-alive stopped).
const KEYED_MAPS = new Set(['models', 'stats.pricesPerMTok']);
// 0.4.5: a model id as a map key or list item: normalizeModelId's form (a date suffix, [1m], a Bedrock / Vertex spelling
// reach the plain id), not a bare family name; null when it is none.
export function modelIdKey(x) {
  const id = typeof x === 'string' ? policy.normalizeModelId(x) : null;
  return id && /^[a-z0-9][a-z0-9._-]{0,79}$/.test(id) && !policy.FAMILIES.includes(id) ? id : null;
}
export const PRICE_FIELDS = Object.freeze(['input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead']);
// The entry checks of the keyed maps: { key } to store under (with `value` when it is rebuilt), or { error } (the
// entry is then ignored and the base entry stays).
const ENTRY_CHECKS = {
  'stats.pricesPerMTok': (ek, ev) => {
    const id = modelIdKey(ek);
    if (!id) return { error: 'not a model id' };
    if (ev === null) return { key: id };
    if (!isPlainObject(ev)) return { error: 'expected an object of USD per million tokens' };
    const bad = PRICE_FIELDS.filter((f) => !(typeof ev[f] === 'number' && Number.isFinite(ev[f]) && ev[f] >= 0 && ev[f] <= 10000));
    if (bad.length) return { error: `${bad.join(', ')}: must be numbers 0..10000 (USD per million tokens; all five: ${PRICE_FIELDS.join(', ')})` };
    const value = Object.fromEntries(PRICE_FIELDS.map((f) => [f, ev[f]]));
    const extra = Object.keys(ev).filter((f) => !PRICE_FIELDS.includes(f) && f !== 'longPrompt');
    // 0.5.0 WP5 D4: the optional prompt-size card; the user's entry replaces the whole entry, so no card here means none.
    if (ev.longPrompt !== undefined) {
      const lp = ev.longPrompt;
      if (!isPlainObject(lp)) return { error: 'longPrompt: expected an object { abovePromptTokens, input, output, cacheWrite5m, cacheWrite1h, cacheRead }' };
      if (!(Number.isInteger(lp.abovePromptTokens) && lp.abovePromptTokens > 0)) return { error: 'longPrompt.abovePromptTokens: must be a positive integer (prompt tokens: input + cache read + cache write)' };
      const badLong = PRICE_FIELDS.filter((f) => !(typeof lp[f] === 'number' && Number.isFinite(lp[f]) && lp[f] >= 0 && lp[f] <= 10000));
      if (badLong.length) return { error: `longPrompt.${badLong.join(', longPrompt.')}: must be numbers 0..10000 (USD per million tokens for a request above abovePromptTokens)` };
      for (const f of Object.keys(lp)) if (f !== 'abovePromptTokens' && !PRICE_FIELDS.includes(f)) extra.push(`longPrompt.${f}`);
      value.longPrompt = { abovePromptTokens: lp.abovePromptTokens, ...Object.fromEntries(PRICE_FIELDS.map((f) => [f, lp[f]])) };
    }
    return { key: id, value, extra };
  },
};
const isPlainObject = (v) => kindOf(v) === 'object';

// Merges `override` over `base` (both plain JSON). Known keys must keep the default's type (knobs:
// any valid value of the knob, see policy.mjs); arrays replace; unknown keys are dropped. Problems are
// pushed to `errors`; every key taken is recorded in `explicit` (path -> `source`).
export function mergeConfig(base, override, errors, prefix, explicit, source) {
  const out = clone(base);
  mergeInto(out, base, override, errors, prefix, explicit, source);
  return out;
}

// mergeConfig's work on `out`, a copy of `base` already made (one copy per merge, not one per level).
function mergeInto(out, base, override, errors, prefix, explicit, source) {
  if (override === undefined || override === null) return;
  if (kindOf(override) !== 'object') {
    errors && errors.push(`${prefix || 'config'}: expected an object`);
    return;
  }
  const mark = (p) => {
    if (explicit) explicit[p] = source || 'config';
  };
  for (const [k, v] of Object.entries(override)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (!(k in base)) {
      errors && errors.push(`${path}: unknown key ignored`);
      continue;
    }
    // 0.5.0 WP4: the hunter pack's own values are shipped data, never a user's key.
    if (path === 'rules.packs.hunter.defaults') {
      errors && errors.push(`${path}: the pack's own values; set the key itself (for example shape.neverTrim.dirs); ignored`);
      continue;
    }
    if (policy.KNOBS[path]) {
      const why = policy.checkKnobValue(path, v);
      if (why) {
        errors && errors.push(`${path}: ${why}; default kept`);
        continue;
      }
      out[k] = clone(v);
      mark(path);
      continue;
    }
    // 0.5.0 WP7 W5 (review F3): the two likely slips of the `hints` section say what it wants; `hints: false` plainly means off.
    if (path === 'hints' && kindOf(v) !== 'object') {
      if (v === false) {
        out.hints.enabled = false;
        mark('hints.enabled');
        errors && errors.push('hints: must be an object (write {"enabled": false} to turn hints off); hints turned off');
      } else errors && errors.push('hints: must be an object; defaults kept');
      continue;
    }
    if (path === 'hints.off' && kindOf(v) !== 'array') {
      errors && errors.push('hints.off: must be a list of hint ids; default kept');
      continue;
    }
    const want = kindOf(base[k]);
    const got = kindOf(v);
    if (want !== got) {
      errors && errors.push(`${path}: expected ${want}, got ${got}; default kept`);
      continue;
    }
    if (KEYED_MAPS.has(path)) {
      const check = ENTRY_CHECKS[path];
      for (const [ek, ev] of Object.entries(v)) {
        let key = ek;
        let val = ev;
        if (check) {
          const r = check(ek, ev);
          if (r.error) {
            errors && errors.push(`${path}.${ek}: ${r.error}; entry ignored`);
            continue;
          }
          if (r.extra && r.extra.length) errors && errors.push(`${path}.${ek}: unknown field(s) ${r.extra.join(', ')} ignored`);
          key = r.key;
          if (r.value !== undefined) val = r.value;
        }
        if (val === null) delete out[k][key];
        else out[k][key] = clone(val);
        mark(`${path}.${key}`);
      }
    } else if (want === 'object' && !FREE_MAPS.has(path)) mergeInto(out[k], base[k], v, errors, path, explicit, source);
    else {
      out[k] = clone(v);
      mark(path);
    }
  }
}

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

export function parseJsonText(text) {
  if (typeof text !== 'string') return { value: undefined, error: 'no text' };
  try {
    return { value: JSON.parse(text.replace(/^﻿/, '')), error: null };
  } catch (e) {
    return { value: undefined, error: String(e && e.message ? e.message : e) };
  }
}

// ---------------------------------------------------------------- v1 -> v2 migration

// Every 0.2.x (config version 1) key that moved, with its version 2 place. Keys not listed keep their
// place (disabled, spawnGuard.*, stats.*). Nothing is added, dropped or changed in value here; a v1 `effort`
// section is carried along and dropped, with a note, when the config is merged (dropRetiredEffort).
export const V1_MOVES = {
  agentRegex: 'rules.packs.hunter.agentRegex',
  targetModelRegex: 'rules.packs.hunter.modelRegex',
  'inject.enabled': 'rules.enabled',
  'inject.oncePerAgent': 'rules.oncePerAgent',
  'inject.text': 'rules.text',
  'inject.textFile': 'rules.textFile',
  'outline.enabled': 'shape.read.enabled',
  'outline.minLines': 'shape.read.minLines',
  'outline.minChars': 'shape.read.minChars',
  'outline.maxFileBytes': 'shape.read.maxFileBytes',
  'outline.maxEntries': 'shape.read.maxEntries',
  'outline.include': 'shape.read.include',
  'outline.excludeDirs': 'shape.neverTrim.dirs',
  'spill.*': 'shape.bash.*',
};
const V1_SECTIONS = ['inject', 'outline', 'spill'];
const V1_TOP = ['agentRegex', 'targetModelRegex'];

// True when a parsed config object is (or holds) version 1 keys.
export function isV1Config(obj) {
  return isPlainObject(obj) && (obj.version === 1 || V1_TOP.some((k) => k in obj) || V1_SECTIONS.some((k) => k in obj));
}

// A parsed config object in version 2 shape, plus what the migration did. Lossless: each v1 key is
// moved to its v2 place unchanged (wrong types are left for mergeConfig to report under the v2 name,
// unknown v1 keys are reported under their v1 name). A v2 key that is also given in its v1 spelling
// keeps the v2 value.
export function migrateConfig(obj, label = 'config') {
  const notes = [];
  const errors = [];
  if (!isPlainObject(obj) || !isV1Config(obj)) return { value: obj, migrated: false, notes, errors };
  const out = {};
  const moved = [];
  for (const [k, v] of Object.entries(obj)) if (k !== 'version' && !V1_TOP.includes(k) && !V1_SECTIONS.includes(k)) out[k] = clone(v);
  const put = (from, to, value) => {
    if (policy.getPath(out, to) !== undefined) {
      notes.push(`${label}: ${from} (version 1) and ${to} (version 2) both given; ${to} kept`);
      return;
    }
    policy.setPath(out, to, clone(value));
    moved.push(from);
  };
  for (const k of V1_TOP) if (k in obj) put(k, V1_MOVES[k], obj[k]);
  for (const sec of V1_SECTIONS) {
    if (!(sec in obj)) continue;
    const v = obj[sec];
    if (!isPlainObject(v)) {
      errors.push(`${label}: ${sec}: expected object, got ${kindOf(v)}; default kept`);
      continue;
    }
    for (const [k, x] of Object.entries(v)) {
      const from = `${sec}.${k}`;
      const to = sec === 'spill' ? `shape.bash.${k}` : V1_MOVES[from];
      if (!to) errors.push(`${label}: ${from}: unknown key ignored`);
      else put(from, to, x);
    }
  }
  out.version = 2;
  const was = obj.version === 1 ? 'a version 1 file' : `version 1 keys (${[...V1_TOP, ...V1_SECTIONS].filter((k) => k in obj).join(', ')})`;
  notes.push(`${label}: ${was} read as version 2 in memory (${moved.length} keys moved); /usage-saver:profile rewrites the file as version 2 on its next change`);
  return { value: out, migrated: true, notes, errors };
}

// ---------------------------------------------------------------- validation

// Semantic checks after merging; invalid values fall back to the defaults (and lose their explicit mark).
// `inPlace` (resolveConfig, on its own copy) skips the defensive copy.
export const STUB_EXTRA_MAX = 20;
// 0.4.5 OP1(a): the validated extra stub-gate ids of a config (an empty list when none).
export function stubModelsExtra(cfg) {
  const l = cfg && cfg.compaction && Array.isArray(cfg.compaction.stubModelsExtra) ? cfg.compaction.stubModelsExtra : [];
  return l.filter((x) => typeof x === 'string' && modelIdKey(x) === x);
}
// 0.4.5 FL1: the spill / log / telemetry retention in days (1..3650); anything else is not a retention.
export function validRetentionDays(d) {
  return typeof d === 'number' && Number.isFinite(d) && d >= 1 && d <= 3650;
}
// The retention as milliseconds, or null (then nothing is pruned by age).
export function retentionMs(cfg) {
  const d = cfg && cfg.shape && cfg.shape.bash ? cfg.shape.bash.retentionDays : undefined;
  return validRetentionDays(d) ? d * 24 * 3600 * 1000 : null;
}

export function validateConfig(cfg, defaults, errors, explicit, inPlace = false) {
  const c = inPlace ? cfg : clone(cfg);
  const reset = (path, why) => {
    errors.push(why);
    policy.setPath(c, path, clone(policy.getPath(defaults, path)));
    if (explicit) delete explicit[path];
  };
  if (c.version !== 2) reset('version', `version: ${JSON.stringify(c.version)} is not 2; read as version 2`);
  // A profile name the plugin does not know turns the plugin off (inert), never on with defaults: the
  // user asked for something, and off is the side that cannot surprise.
  if (!policy.PROFILES.includes(c.profile)) {
    const inert = 'off';
    const why = removedProfileMessage(c.profile) || `not one of ${policy.PROFILES.join(', ')}`;
    errors.push(`profile: "${c.profile}" ${why}; using "${inert}" (the plugin is inert)`);
    c.profile = inert;
  }
  // B3 review F6: 0.2.x's default name pattern, which the safe subset cannot hold, is read as its equivalent.
  if (c.spawnGuard.agentNameRegex === 'hunter-[a-z][a-z0-9-]*') c.spawnGuard.agentNameRegex = 'hunter-[a-z].*';
  // B6 review F3/F11: a whole-pattern alternation group is read as its alternation.
  if (typeof c.spawnGuard.agentNameRegex === 'string') {
    const rw = policy.rewriteAlternationGroup(c.spawnGuard.agentNameRegex);
    if (rw !== c.spawnGuard.agentNameRegex && compileRegex(rw) !== null) c.spawnGuard.agentNameRegex = rw;
  }
  // 0.5.0 WP4: an empty pattern is "no name matches" (the guard is off unless the hunter pack or the user sets one), not an error.
  if (c.spawnGuard.agentNameRegex !== '' && compileRegex(c.spawnGuard.agentNameRegex) === null) errors.push(`spawnGuard.agentNameRegex: "${clip(String(c.spawnGuard.agentNameRegex), 80)}" is not a pattern the plugin runs (${policy.checkSafeRegex(c.spawnGuard.agentNameRegex, 200, { allowEmptyMatch: true }) || 'empty'}); the component that uses it stays inactive`);
  // Optional regexes: empty means "no route" (packs, exclude). Each is matched synchronously in the mod's
  // request path, so a pattern that is invalid or can backtrack without bound (policy.checkSafeRegex) is
  // reported and made to match nothing: '' for a route or an exclusion.
  const optional = [
    ['exclude.agentRegex', ''],
    ['exclude.modelRegex', ''],
  ];
  for (const [pack, p] of Object.entries(c.rules.packs)) {
    if (!isPlainObject(p)) continue;
    for (const k of ['agentRegex', 'nameRegex', 'modelRegex']) optional.push([`rules.packs.${pack}.${k}`, '']);
  }
  for (const [path, nothing] of optional) {
    let src = policy.getPath(c, path);
    if (typeof src !== 'string' || src === '') continue;
    // B6 review F3/F11: `^(a|b)$` (0.2.x spelled roles this way) is read as `^a$|^b$` first.
    const rewritten = policy.rewriteAlternationGroup(src);
    if (rewritten !== src && !policy.checkSafeRegex(rewritten, 200, { allowEmptyMatch: true })) {
      policy.setPath(c, path, rewritten);
      src = rewritten;
    }
    const why = policy.checkSafeRegex(src, 200, { allowEmptyMatch: true });
    if (!why) continue;
    if (path.startsWith('exclude.')) {
      // B6 review F3: an exclusion that cannot run must not include what it meant to exclude: everything is
      // excluded (the levers act on nothing) until it is fixed.
      errors.push(`${path}: "${clip(src, 80)}" is not a pattern the plugin runs (${why}); every agent and model is excluded until it is fixed`);
      policy.setPath(c, path, '');
      c.exclude.all = true;
      continue;
    }
    errors.push(`${path}: "${clip(src, 80)}" is not a pattern the plugin runs (${why}); it matches nothing`);
    policy.setPath(c, path, nothing);
  }
  if (c.rules.textFile !== '' && !isAbsolutePath(c.rules.textFile)) {
    errors.push(`rules.textFile: "${c.rules.textFile}" is not an absolute path; the built-in text is used`);
  }
  const positive = (sec, keys) => {
    for (const k of keys) if (!(policy.getPath(c, `${sec}.${k}`) > 0)) reset(`${sec}.${k}`, `${sec}.${k}: must be > 0; default kept`);
  };
  positive('shape.read', ['minLines', 'maxFileBytes', 'maxEntries', 'headLines']);
  positive('shape.bash', ['headLines', 'tailLines', 'maxLineChars', 'maxEvidenceLines', 'maxEvidenceChars', 'maxMarkerLines', 'maxMarkerChars']);
  positive('shape.bash.persisted', ['headLines', 'tailLines', 'maxLineChars', 'maxEvidenceLines', 'maxEvidenceChars', 'maxMarkerLines', 'maxMarkerChars', 'maxFileBytes']);
  // 0.4.5 FL1: the age the SessionStart housekeeping prunes the spill folders, the rotated logs and the telemetry
  // folders at. 0 or below (or not a number) would prune them all at every start: reset with an error.
  if (!validRetentionDays(c.shape.bash.retentionDays)) reset('shape.bash.retentionDays', 'shape.bash.retentionDays: must be a number of days 1..3650; default kept');
  // 0.4.5 OP1(a): model ids added to the stub answer's model gate (hooks/mod.mjs STUB_MODELS). Each one is a model id
  // (modelIdKey); a bad one is dropped with an error; stored normalized, once, at most STUB_EXTRA_MAX.
  if (c.compaction && Array.isArray(c.compaction.stubModelsExtra)) {
    const keep = [];
    for (const x of c.compaction.stubModelsExtra) {
      const id = modelIdKey(x);
      if (!id) errors.push(`compaction.stubModelsExtra: ${JSON.stringify(x).slice(0, 80)} is not a model id; dropped`);
      else if (keep.length >= STUB_EXTRA_MAX) errors.push(`compaction.stubModelsExtra: more than ${STUB_EXTRA_MAX} ids; ${id} dropped`);
      else if (!keep.includes(id)) keep.push(id);
    }
    c.compaction.stubModelsExtra = keep;
  }
  if (!(c.keepalive.stopAtUsagePercent >= 1 && c.keepalive.stopAtUsagePercent <= 100)) reset('keepalive.stopAtUsagePercent', 'keepalive.stopAtUsagePercent: must be 1..100; default kept');
  // B9b: the keep-alive budget per session and the cost gate per ping (a ping at most this share of the re-write).
  if (!(Number.isInteger(c.keepalive.maxPingsPerSession) && c.keepalive.maxPingsPerSession >= 0 && c.keepalive.maxPingsPerSession <= 200)) reset('keepalive.maxPingsPerSession', 'keepalive.maxPingsPerSession: must be a whole number 0..200; default kept');
  if (!(c.keepalive.maxPingShare > 0 && c.keepalive.maxPingShare <= 1)) reset('keepalive.maxPingShare', 'keepalive.maxPingShare: must be above 0 and at most 1; default kept');
  // B9b review: the data folder's daily ping cap (every session and process together) and how old the
  // rate-limit figures may be (fresh: up to stopAtUsagePercent; up to 65 min: at most that minus the margin).
  if (!(Number.isInteger(c.keepalive.maxPingsPerDay) && c.keepalive.maxPingsPerDay >= 0 && c.keepalive.maxPingsPerDay <= 1000)) reset('keepalive.maxPingsPerDay', 'keepalive.maxPingsPerDay: must be a whole number 0..1000; default kept');
  if (!(c.keepalive.usageFreshMinutes >= 1 && c.keepalive.usageFreshMinutes <= 65)) reset('keepalive.usageFreshMinutes', 'keepalive.usageFreshMinutes: must be 1..65 (minutes); default kept');
  if (!(c.keepalive.usageStaleMarginPct >= 0 && c.keepalive.usageStaleMarginPct <= 100)) reset('keepalive.usageStaleMarginPct', 'keepalive.usageStaleMarginPct: must be 0..100 (percentage points); default kept');
  // 0.5.0 WP7 W5: the hints (lib/hints.mjs): a bad value keeps its default and the message names the key, never the value; an
  // id in `off` that is no hint is dropped (its text, clipped, is named).
  if (isPlainObject(c.hints) && isPlainObject(defaults.hints)) {
    const h = c.hints;
    if (typeof h.enabled !== 'boolean') reset('hints.enabled', 'hints.enabled: must be true or false; default kept');
    if (!(typeof h.minUsd === 'number' && h.minUsd >= 0 && h.minUsd <= 100)) reset('hints.minUsd', 'hints.minUsd: must be a number of dollars 0..100; default kept');
    if (!(typeof h.minShare === 'number' && h.minShare >= 0 && h.minShare <= 1)) reset('hints.minShare', 'hints.minShare: must be 0..1; default kept');
    if (!(Number.isInteger(h.ignoreLimit) && h.ignoreLimit >= 1 && h.ignoreLimit <= 20)) reset('hints.ignoreLimit', 'hints.ignoreLimit: must be a whole number 1..20; default kept');
    if (!(Number.isInteger(h.sleepDays) && h.sleepDays >= 1 && h.sleepDays <= 365)) reset('hints.sleepDays', 'hints.sleepDays: must be a whole number of days 1..365; default kept');
    const keep = [];
    for (const x of Array.isArray(h.off) ? h.off : []) {
      if (typeof x === 'string' && HINT_IDS.includes(x)) {
        if (!keep.includes(x)) keep.push(x);
      } else errors.push(`hints.off: ${clip(typeof x === 'string' ? x : JSON.stringify(x) || String(x), 40)} is not a hint id (${HINT_IDS.join(', ')}); dropped`);
    }
    h.off = keep;
  }
  if (!(c.telemetry.holdoutShare >= 0 && c.telemetry.holdoutShare <= 1)) reset('telemetry.holdoutShare', 'telemetry.holdoutShare: must be 0..1; default kept');
  const table = policy.validateModelTable(c.models, errors);
  c.models = table || clone(defaults.models);
  for (const [key, level] of Object.entries(c.rules.byModel)) {
    const why = policy.checkKnobValue('rules.level', level);
    if (why) {
      errors.push(`rules.byModel.${key}: ${why}; entry ignored`);
      delete c.rules.byModel[key];
    } else if (!policy.FAMILIES.includes(key) && !policy.normalizeModelId(key)) {
      errors.push(`rules.byModel.${key}: not a family (${policy.FAMILIES.join(', ')}) or a model id; entry ignored`);
      delete c.rules.byModel[key];
    }
  }
  // B7 review F4: tools beyond the shipped allowlist whose results a stub answer may clear (exact names; an
  // MCP tool, Agent, Task, TaskOutput, SendMessage, WebFetch and WebSearch are refused here and again where
  // the stub is planned, lib/compact.mjs stubToolAllowed).
  if (c.compaction && c.compaction.extraStubTools !== undefined) {
    const list = Array.isArray(c.compaction.extraStubTools) ? c.compaction.extraStubTools : [];
    const never = ['Agent', 'Task', 'TaskOutput', 'SendMessage', 'WebFetch', 'WebSearch'];
    const bad = list.filter((x) => typeof x !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(x) || x.startsWith('mcp__') || never.includes(x));
    if (!Array.isArray(c.compaction.extraStubTools) || bad.length) {
      errors.push(`compaction.extraStubTools: ${Array.isArray(c.compaction.extraStubTools) ? `${bad.length} entr${bad.length === 1 ? 'y is' : 'ies are'} not an allowed tool name (exact names; never an mcp__ tool, Agent, Task, TaskOutput, SendMessage, WebFetch or WebSearch)` : 'not a list'}; ignored`);
      c.compaction.extraStubTools = list.filter((x) => !bad.includes(x));
    }
  }
  // B6: tools the user keeps in every agent's pool (a name, or a prefix ending in `*`).
  if (c.prefix && Array.isArray(c.prefix.keepTools)) {
    const bad = c.prefix.keepTools.filter((x) => typeof x !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}\*?$/.test(x));
    if (bad.length) {
      errors.push(`prefix.keepTools: ${bad.length} entr${bad.length === 1 ? 'y is' : 'ies are'} not a tool name (letters, digits, _ . : -, an optional trailing *); ignored`);
      c.prefix.keepTools = c.prefix.keepTools.filter((x) => !bad.includes(x));
    }
  }
  return c;
}

// 0.5.0 R1.2: the environment variables of the plugin, in both spellings. The new name (USAGE_SAVER_<X>) wins; the
// 0.4.6 name is read when the new one is unset (absent, not a string, or empty after trim). The label of a variable
// is always its new name, whichever spelling was read. Pure: reads the object it is given, never `$`.
export const SAVER_ENV = Object.freeze(['DISABLE', 'PROFILE', 'SAFE', 'CONFIG', 'DATA_DIR']);
export const ENV_PREFIX = 'USAGE_SAVER_';
export const LEGACY_ENV_PREFIX = 'MYTHOS_SAVER_'; // legacy-0.4.6: the old variable names, read for one version
const envSet = (v) => typeof v === 'string' && v.trim() !== '';
export function saverEnv(env, suffix) {
  const e = env || {};
  const fresh = e[ENV_PREFIX + suffix];
  if (envSet(fresh)) return fresh;
  const old = e[LEGACY_ENV_PREFIX + suffix];
  return envSet(old) ? old : fresh;
}
// Which old names were used (their value read because the new twin was unset) and which variables are set to
// different values under both names. Names only, never a value.
export function legacyEnvUse(env, suffixes = SAVER_ENV) {
  const e = env || {};
  const read = [];
  const both = [];
  for (const s of suffixes) {
    const fresh = e[ENV_PREFIX + s];
    const old = e[LEGACY_ENV_PREFIX + s];
    if (envSet(old) && !envSet(fresh)) read.push(LEGACY_ENV_PREFIX + s);
    else if (envSet(old) && envSet(fresh) && old.trim() !== fresh.trim()) both.push(s);
  }
  return { read, both };
}

// A model id as the plugin writes it into an event or a heartbeat: a cloud resource name (an ARN, a `projects/...`
// path) carries an account or project identifier, so only its last path segment is kept, clipped to 80 characters. A last
// segment with no digit (`<model id>/latest`) is not the model: the segment before it is kept too, but only where it is non-empty
// and holds no `:` (the segment before an ARN's resource is its whole account prefix); no model name is consulted. Not a string: null.
export function reduceModelId(v, max = 80) {
  if (typeof v !== 'string' || v === '') return null;
  const segs = v.split('/');
  const last = segs[segs.length - 1];
  const prev = segs.length > 1 ? segs[segs.length - 2] : '';
  const kept = !/\d/.test(last) && prev !== '' && !prev.includes(':') ? `${prev}/${last}` : last;
  return kept.slice(0, max);
}

// The model id as telemetry and the heartbeat keep it (one rule for both): a plain id as it is; an id with a '/' (a cloud ARN, a
// `projects/<id>/...` name) reduced to its model part, and only when the reduced form names the same model as the whole id
// (`<model>/v2` reduces to `v2`, which is not the model): else the normalised id of the whole. Never an account or project part.
// null when there is none or it holds a character outside the id alphabet or is over `max`.
const MODEL_ID_RE = /^[A-Za-z0-9_.:@/[\]+ -]+$/;
export function keptModelId(v, max = 80) {
  const ok = (s) => (typeof s === 'string' && s !== '' && s.length <= max && MODEL_ID_RE.test(s) ? s : null);
  if (!(typeof v === 'string' && (/^arn:/i.test(v) || v.includes('/')))) return ok(v);
  const reduced = reduceModelId(v, max);
  const whole = policy.normalizeModelId(v);
  if (reduced !== null && policy.normalizeModelId(reduced) === whole) return ok(reduced);
  return ok(whole);
}

// An error's text with every path-like substring (an absolute POSIX path, a Windows drive path, a `~/` path) replaced by its
// base name: a file-system error carries the path ("... open '/hm/u/state/x.json'"), and no path goes into an event (I7).
// A QUOTED path is replaced whole (it may hold spaces); the bare pass takes a path of two or more parts whose first slash does
// not follow a letter, digit, `_`, `.`, `:`, `/` or `-` (so a URL, a date, a model id and a lone `/compact` stay).
export function scrubPaths(text) {
  if (typeof text !== 'string') return '';
  const base = (m) => {
    const parts = m.split(/[\\/]/).filter((x) => x !== '');
    return parts.length ? parts[parts.length - 1] : m;
  };
  const q = text.replace(/(['"`])((?:[A-Za-z]:[\\/]|~[\\/])[^'"`\r\n]+|[\\/][^'"`\r\n]*[\\/][^'"`\r\n]*)\1/g, (m, quote, body) => {
    const b = base(body);
    return b === body ? m : `${quote}${b}${quote}`;
  });
  return q.replace(/(?<![A-Za-z0-9_.-])(?:[A-Za-z]:[\\/]|~[\\/])[^\s'"`<>|:*?]+|(?<![A-Za-z0-9_.:/\\-])[\\/][^\s'"`<>|:*?\\/]+[\\/][^\s'"`<>|:*?]+/g, base);
}

// "Agent teams on" as Claude Code reads its variable: 1, true, yes or on in any case (after trimming). A string
// that is not one of these is false; anything that is not a string (variable not set) is undefined.
export function teamsOn(value) {
  return typeof value === 'string' ? /^(1|true|yes|on)$/i.test(value.trim()) : undefined;
}

function truthyEnv(v) {
  return typeof v === 'string' && /^(1|true|yes|on)$/i.test(v.trim());
}

const envWord = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim().toLowerCase() : null);

// 0.4.6 fix 3 (CB N1): whether an environment value is a word this plugin knows (a profile, a removed profile
// name, an effort level), so an error may quote it; any other text is never quoted.
export function knownEnvWord(v) {
  const k = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return policy.PROFILES.includes(k) || k === 'lean' || EFFORT_LEVELS.includes(k) || removedProfileMessage(k) !== null;
}

// 0.5.0: a top-level `effort` key of a config file or of the inline config is the retired governor's section.
// It is dropped before the merge so it is never an "unknown key" error: `{profile: "off"}` silently (that was the
// shipped default), any other value as one note that never quotes it. Returns the value to merge.
function dropRetiredEffort(value, label, notes) {
  if (!isPlainObject(value) || !('effort' in value)) return value;
  const { effort, ...rest } = value;
  const silent = isPlainObject(effort) && Object.keys(effort).length === 1 && effort.profile === 'off';
  if (!silent) notes.push(`${label}: effort.* is ignored, ${RETIRED_EFFORT_NOTE}`);
  return rest;
}

// 0.4.6 fix 3 (CB N1): a JSON parse error without the quoted text (its kind and position only).
export function jsonErrorWithoutText(msg) {
  const m = String(msg);
  const pos = m.match(/at position \d+(?: \(line \d+ column \d+\))?/);
  const kind = /^Unexpected end/.test(m) ? 'unexpected end of the text' : /^Unexpected token/.test(m) ? 'unexpected token' : /^Unexpected non-whitespace/.test(m) ? 'text after the JSON' : 'not JSON';
  return `not valid JSON (${kind}${pos ? ` ${pos[0]}` : ''}; the text is not shown)`;
}

// Builds the effective config: defaults <- data-dir config.json <- USAGE_SAVER_CONFIG <- env switches.
// Version 1 text is migrated in memory first. `env` holds USAGE_SAVER_DISABLE, USAGE_SAVER_PROFILE,
// USAGE_SAVER_SAFE (already read; the mod does not read the retired USAGE_SAVER_EFFORT). Returns { config, errors, notes, sources, explicit } where
// `explicit` maps every key the user set (file, env JSON or switch) to where it came from.
export function resolveConfig({ defaults, fileText, envConfigText, env, otherSaver = null }) {
  const errors = [];
  const notes = [];
  const sources = ['defaults'];
  const explicit = {};
  // 0.5.0 WP4 (D3): each layer is parsed and migrated first, then merged. The hunter pack's switch is read from the
  // parsed layers (reading it from the merged config would be circular); when it is on, the pack's own values go into
  // `base` before any user layer merges, so every user value wins over a pack default (I5) and `explicit` never holds a
  // pack value. `base` is also the schema of the merge, the reset target of validateConfig, and the knob base the
  // callers hand to policy.resolveCell (returned as `defaults`).
  const layers = [];
  const readLayer = (text, label) => {
    if (typeof text !== 'string' || text.trim() === '') return;
    const own = { label, errors: [], notes: [], value: undefined };
    const { value, error } = parseJsonText(text);
    if (error) {
      // 0.4.6 fix 3 (CB N1): an environment variable's text never reaches a logged error (V8's JSON message quotes it);
      // 0.5.0 WP6: nor does the text of config.json.
      own.errors.push(`${label}: ${jsonErrorWithoutText(error)}; ignored`);
      layers.push(own);
      return;
    }
    const m = migrateConfig(value, label);
    own.notes.push(...m.notes);
    own.errors.push(...m.errors);
    own.value = dropRetiredEffort(m.value, label, own.notes);
    layers.push(own);
  };
  readLayer(fileText, 'config.json');
  readLayer(envConfigText, 'USAGE_SAVER_CONFIG');
  let packOn = packSwitchDefault(defaults);
  for (const l of layers) {
    const p = l.value && isPlainObject(l.value.rules) && isPlainObject(l.value.rules.packs) && isPlainObject(l.value.rules.packs.hunter) ? l.value.rules.packs.hunter.enabled : undefined;
    if (typeof p === 'boolean') packOn = p;
  }
  const base = clone(defaults);
  const packErrors = [];
  if (packOn) {
    const block = policy.getPath(defaults, 'rules.packs.hunter.defaults');
    for (const [p, v] of Object.entries(isPlainObject(block) ? block : {})) {
      if (HUNTER_PACK_PATHS.includes(p)) {
        // A value of another kind than the generic default, or one the config validator rejects, is skipped with one
        // error line: a half-written block never breaks the rest of the plugin.
        const want = kindOf(policy.getPath(defaults, p));
        let why = kindOf(v) !== want ? `expected ${want}, got ${kindOf(v)}` : null;
        if (why === null && policy.KNOB_PATHS.includes(p)) why = policy.checkKnobValue(p, v);
        if (why === null) {
          const trial = clone(base);
          policy.setPath(trial, p, clone(v));
          const seen = [];
          validateConfig(base, base, seen);
          const found = [];
          validateConfig(trial, base, found);
          const fresh = found.filter((e) => !seen.includes(e));
          if (fresh.length) why = fresh[0];
        }
        if (why === null) policy.setPath(base, p, clone(v));
        else packErrors.push(`rules.packs.hunter.defaults.${p}: ${why}; skipped`);
      } else packErrors.push(`rules.packs.hunter.defaults.${p}: not a path the hunter pack sets; skipped`);
    }
    sources.push('pack:hunter');
  }
  // cfg is this call's own copy: merge into it, with `base` as the schema.
  let cfg = clone(base);
  for (const l of layers) {
    errors.push(...l.errors);
    notes.push(...l.notes);
    if (l.value === undefined) continue;
    mergeInto(cfg, base, l.value, errors, '', explicit, l.label);
    sources.push(l.label);
  }
  errors.push(...packErrors);
  defaults = base;
  const e = env || {};
  // USAGE_SAVER_PROFILE: the plugin profile for one session. `off` is the plugin inert; `lean` was the 0.2.x
  // spelling of the effort governor's switch: it is a note now and the profile stays as configured; any other
  // word turns the plugin off (inert) for the session, with an error.
  const prof = envWord(saverEnv(e, 'PROFILE'));
  if (prof) {
    if (policy.PROFILES.includes(prof)) {
      cfg.profile = prof;
      explicit.profile = 'USAGE_SAVER_PROFILE';
      sources.push('USAGE_SAVER_PROFILE');
    } else if (prof === 'lean') {
      notes.push(`USAGE_SAVER_PROFILE=lean is ignored, ${RETIRED_EFFORT_NOTE}; the plugin profile stays as configured`);
    } else {
      const inert = 'off';
      cfg.profile = inert;
      explicit.profile = 'USAGE_SAVER_PROFILE';
      sources.push('USAGE_SAVER_PROFILE');
      // 0.4.6 fix 3 (CB N1): a word this plugin knows is named; any other text is not (it may be anything).
      const why = removedProfileMessage(prof) || `not one of ${policy.PROFILES.join(', ')}`;
      errors.push(`USAGE_SAVER_PROFILE: ${knownEnvWord(prof) ? `"${prof}" is` : 'the value set is'} ${why}; using "${inert}" (the plugin is inert)`);
    }
  }
  // USAGE_SAVER_EFFORT switched the effort governor for one session: whatever it holds, it is a note now.
  if (envWord(saverEnv(e, 'EFFORT'))) notes.push(`USAGE_SAVER_EFFORT is ignored, ${RETIRED_EFFORT_NOTE}`);
  // USAGE_SAVER_SAFE: the class B kill switch for one session (PLAN §9 R2): standard or strong become
  // `safe`; off stays off (more inert than safe).
  if (truthyEnv(saverEnv(e, 'SAFE'))) {
    if (cfg.profile === 'standard' || cfg.profile === 'strong') {
      notes.push(`USAGE_SAVER_SAFE=1: profile ${cfg.profile} runs as safe for this session (class B components off)`);
      cfg.profile = 'safe';
      explicit.profile = 'USAGE_SAVER_SAFE';
    }
    sources.push('USAGE_SAVER_SAFE');
  }
  if (truthyEnv(saverEnv(e, 'DISABLE'))) {
    cfg.disabled = true;
    explicit.disabled = 'USAGE_SAVER_DISABLE';
    sources.push('USAGE_SAVER_DISABLE');
  }
  // 0.5.0 R1.5 (D9): another saver is loaded in this session (`otherSaver` is { id, via }, plain data). Disabled, not
  // `off`: under `off` the telemetry would record the other saver's treatment as the untreated baseline.
  if (otherSaver && typeof otherSaver === 'object') {
    cfg.disabled = true;
    explicit.disabled = 'two-savers';
    sources.push('two-savers');
    notes.push(`${otherSaver.id} is on too (${otherSaver.via}): usage-saver stays off (disabled, fully inert) in a session that loads both`);
  }
  cfg = validateConfig(cfg, defaults, errors, explicit, true);
  return { config: cfg, errors, notes, sources, explicit, defaults };
}

// The shipped value of the hunter pack's switch (false), the fallback when no layer sets a boolean.
function packSwitchDefault(defaults) {
  const v = policy.getPath(defaults, 'rules.packs.hunter.enabled');
  return typeof v === 'boolean' ? v : false;
}

// 0.5.0 WP4 (R4.1, D3): the config paths the hunter pack sets while it is on, the only paths of the block
// `rules.packs.hunter.defaults` in config/defaults.json that resolveConfig applies (a path outside this list is
// skipped with an error). Users never write the block.
export const HUNTER_PACK_PATHS = Object.freeze(['rules.packs.hunter.agentRegex', 'rules.packs.hunter.modelRegex', 'shape.bash.markers', 'shape.neverTrim.dirs', 'spawnGuard.agentNameRegex']);

// ---------------------------------------------------------------- two savers (0.5.0 R1.5, D9)
// The decision is pure: the readers (lib/node-io.mjs `otherSaverInputs` for the hooks, hooks/mod.mjs for the mod) hand
// it plain data, and every read behind that data fails open (a missing or unreadable input is "no other saver").

export const OLD_PLUGIN_RE = /^mythos-saver@/; // legacy-0.4.6: R1.5, the old plugin's id in enabledPlugins and the registry
export const OLD_PLUGIN_NAME = 'mythos-saver'; // legacy-0.4.6: R1.5, the name in the old plugin's manifest and heartbeat

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// One settings file as a layer: { label, enabledPlugins } when it holds an `enabledPlugins` object, else null.
export function settingsLayerOf(label, text) {
  const p = parseJsonText(text);
  return isPlain(p.value) && isPlain(p.value.enabledPlugins) ? { label, enabledPlugins: p.value.enabledPlugins } : null;
}

// The plugin ids the registry (installed_plugins.json) lists with at least one install, or null when it cannot be read.
export function registryKeys(text) {
  const p = parseJsonText(text);
  if (!isPlain(p.value) || !isPlain(p.value.plugins)) return null;
  return Object.entries(p.value.plugins)
    .filter(([, v]) => !(Array.isArray(v) && v.length === 0))
    .map(([k]) => k);
}

// Every value of a repeated command-line flag (`--flag value` and `--flag=value`) in a /proc/<pid>/cmdline text.
export function flagValues(cmdlineText, name) {
  if (typeof cmdlineText !== 'string' || cmdlineText === '') return [];
  const argv = cmdlineText.split('\0');
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name && i + 1 < argv.length) out.push(argv[i + 1]);
    else if (argv[i].startsWith(name + '=')) out.push(argv[i].slice(name.length + 1));
  }
  return out;
}

// The `name` of a plugin manifest text, or null.
export function manifestNameOf(text) {
  const p = parseJsonText(text);
  return isPlain(p.value) && typeof p.value.name === 'string' ? p.value.name : null;
}

// Whether a heartbeat text is one of the old plugin's for THIS process: the same pid and the same process start time.
// A start time that is unknown on either side does not match (a reused pid, or an earlier process of a resumed
// session, must not count); our own heartbeat does not count either.
export function heartbeatIsOtherSaverOfThisProcess(text, { pid, procStart }) {
  if (!pid || procStart === null || procStart === undefined) return false;
  const p = parseJsonText(text);
  const hb = p.value;
  if (!isPlain(hb) || hb.plugin === 'usage-saver') return false;
  if (hb.pid === null || hb.pid === undefined || String(hb.pid) !== String(pid)) return false;
  if (hb.procStart === null || hb.procStart === undefined) return false;
  return String(hb.procStart) === String(procStart);
}

// Claude Code's managed settings files for an OS ('win32', 'darwin', 'linux'; anything else: both POSIX places).
export function managedSettingsPaths(osPlatform) {
  const win = 'C:/Program Files/ClaudeCode/managed-settings.json';
  const mac = '/Library/Application Support/ClaudeCode/managed-settings.json';
  const linux = '/etc/claude-code/managed-settings.json';
  if (osPlatform === 'win32') return [win];
  if (osPlatform === 'darwin') return [mac];
  if (osPlatform === 'linux') return [linux];
  return [linux, mac];
}

// Whether the old plugin is loaded in this session: { id, via } or null.
//   layers          [{ label, enabledPlugins }], highest precedence first; per key the first layer that names it decides
//   installed       the registry's plugin ids, or null when it cannot be read (the settings alone decide)
//   pluginDirNames  the manifest names of the session's --plugin-dir folders
//   heartbeat       true when the old plugin's heartbeat for this very process exists
export function otherSaverOf({ layers = [], installed = null, pluginDirNames = [], heartbeat = false } = {}) {
  const list = (Array.isArray(layers) ? layers : []).filter((l) => isPlain(l) && isPlain(l.enabledPlugins));
  const keys = [...new Set(list.flatMap((l) => Object.keys(l.enabledPlugins)))].filter((k) => OLD_PLUGIN_RE.test(k)).sort();
  for (const key of keys) {
    const named = list.find((l) => Object.prototype.hasOwnProperty.call(l.enabledPlugins, key));
    if (named.enabledPlugins[key] !== true) continue;
    if (Array.isArray(installed) && !installed.includes(key)) continue;
    return { id: key, via: String(named.label || 'settings') };
  }
  if (Array.isArray(pluginDirNames) && pluginDirNames.includes(OLD_PLUGIN_NAME)) return { id: OLD_PLUGIN_NAME, via: '--plugin-dir' };
  if (heartbeat === true) return { id: OLD_PLUGIN_NAME, via: 'heartbeat' };
  return null;
}

// ---------------------------------------------------------------- C1 rule block

// The line the measured `lean` variant adds before the floor (bench variant lean-high-s): with it,
// the built-in text is byte-identical to the golden copy of the schema text except the plugin name in line 1 (0.5.0 R1.4).
export const SCHEMA_LINE =
  '- The result file follows report-schema.json; that schema (its outline and the ranges for the result shape) is read before the result file is written, together with the HUNTING.md section "Structured hunter result".';

// The C1 block. `opts.schema` adds SCHEMA_LINE (the text measured with effort `high`).
export function buildRuleBlock(cfg, opts) {
  const outline = !!(cfg && cfg.shape && cfg.shape.read && cfg.shape.read.enabled);
  const spill = !!(cfg && cfg.shape && cfg.shape.bash && cfg.shape.bash.enabled);
  // Factual statements about the environment and the user's preferences, not commands: the
  // hooks docs warn that command-style injected text can trip prompt-injection defenses.
  const L = [];
  L.push("Working notes from the usage-saver plugin for this agent. They remove waste, not work.");
  L.push('- Where these notes differ from the spawn prompt or the floor at the end, the spawn prompt and the floor apply. The notes never mean fewer hypotheses, a skipped sibling, error or batch path, an unfinished disposition, or a PoC without its control run.');
  L.push('- The operator prefers decide-then-act: once the evidence supports the next step, it is taken. Code, payloads and long plans are written once, into the file, not drafted in thinking first.');
  L.push('- Routine tool calls need no text between them; one short line when the phase changes is enough.');
  L.push('- The Read tool with offset and limit, or Grep -n, costs less context than cat, head, tail or sed in Bash.');
  L.push('- Reference documents (skill docs, briefs, schemas, ledgers) are read by the section needed; the code under audit is read at the depth the assignment needs.');
  if (outline) L.push('- A whole-file Read of a large reference document returns its outline with line numbers; Read with the needed ranges, or the same whole-file Read repeated once, returns the content.');
  if (spill) L.push('- Very long successful command output is saved to a file. The result keeps the head, the tail, evidence lines up to a cap (it says when the file holds more) and the file path, so Grep or Read ranges of that file replace re-running the command.');
  L.push('- A failing command arrives cut to about 10k characters with its middle removed, so a run that may print more works best sent to a file in the scratch folder and searched with Grep.');
  L.push(`- Attack and control runs print their own marker lines starting \`POC:\` and \`CONTROL:\`, so one grep shows both results${spill ? ', and spill summaries keep those lines' : ''}.`);
  L.push('- Large files are written in parts of about 20k characters, and one response stays under about 20k output tokens. A JSON result file is written in one Write call.');
  L.push('- A path:line citation stands in for content already in a file.');
  L.push('- After two failed attempts at the same fix or reproduction, the evidence and assumptions get re-checked before the next attempt.');
  L.push('- A flag, option, API or function is confirmed to exist in the installed version before it is relied on.');
  L.push('- The final reply is the result path and a compact fixed-field summary; long evidence stays in files and is cited.');
  if (opts && opts.schema) L.push(SCHEMA_LINE);
  L.push('The floor that is never cut: reading the assigned code, the sandbox run, the path check, the control, the evidence files, and every program rule. Every candidate is reported with its confidence.');
  return L.join('\n');
}

// ---------------------------------------------------------------- text helpers

export function splitLines(text) {
  if (typeof text !== 'string' || text === '') return [];
  // B8 review F9: split on the newline and take the CR of a CRLF off (the same lines as /\r?\n/, about twice
  // as fast on millions of lines); the last piece has no newline after it, so its CR stays.
  const lines = text.split('\n');
  for (let i = 0; i < lines.length - 1; i++) {
    const l = lines[i];
    if (l.length && l.charCodeAt(l.length - 1) === 13) lines[i] = l.slice(0, -1);
  }
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// B3 review F1: a cut never falls inside a UTF-16 surrogate pair (half an emoji is malformed text for the API).
const isHigh = (c) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c) => c >= 0xdc00 && c <= 0xdfff;
// The end index `n` moved back off a split pair.
export function safeEnd(s, n) {
  return n > 0 && n < s.length && isHigh(s.charCodeAt(n - 1)) && isLow(s.charCodeAt(n)) ? n - 1 : n;
}
// The start index `n` moved forward off a split pair.
export function safeStart(s, n) {
  return n > 0 && n < s.length && isLow(s.charCodeAt(n)) && isHigh(s.charCodeAt(n - 1)) ? n + 1 : n;
}

export function clip(s, max) {
  if (typeof s !== 'string') return '';
  if (s.length <= max) return s;
  const end = safeEnd(s, Math.max(0, max - 15));
  return s.slice(0, end) + ` [+${s.length - end} chars]`;
}

// ---------------------------------------------------------------- C2 outline

export function isWholeFileRead(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return false;
  const has = (k) => toolInput[k] !== undefined && toolInput[k] !== null && toolInput[k] !== '';
  return typeof toolInput.file_path === 'string' && !has('offset') && !has('limit') && !has('pages');
}

export function documentKind(filePath) {
  const n = baseName(filePath).toLowerCase();
  if (/\.(md|markdown|mdx)$/.test(n)) return 'markdown';
  if (/\.json$/.test(n)) return 'json';
  return null;
}

export function isLargeText(text, cfg) {
  return splitLines(text).length > cfg.minLines || text.length > cfg.minChars;
}

// Fences whose text is prose (a prompt, Markdown): their headings are real sections a reader asks
// for by name (the hunter skill keeps "Vulnerability-finding method" and "Candidate gate" inside
// ```text blocks), unlike `# comment` lines in a code fence.
const PROSE_FENCES = new Set(['text', 'txt', 'markdown', 'md', 'plaintext', 'prompt']);

export function markdownOutline(text) {
  const lines = splitLines(text);
  const heads = [];
  let fence = null;
  const fences = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const f = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/.exec(l);
    if (f) {
      const ch = f[1][0];
      const len = f[1].length;
      if (fence === null) {
        fence = { ch, len, prose: PROSE_FENCES.has(f[2].toLowerCase()), open: i + 1, close: lines.length + 1 };
        fences.push(fence);
      } else if (ch === fence.ch && len >= fence.len && /^ {0,3}(`+|~+)\s*$/.test(l)) {
        fence.close = i + 1;
        fence = null;
      }
      continue;
    }
    if (fence && !fence.prose) continue;
    const h = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(l);
    if (h && h[2] !== '') heads.push({ line: i + 1, level: h[1].length, title: h[2], fence: fence || null });
  }
  for (let k = 0; k < heads.length; k++) {
    const hk = heads[k];
    // A heading in a prose fence ends at the next one of its level in that fence, or the fence's
    // last line; headings in fences never end a section outside them.
    let end = hk.fence ? hk.fence.close - 1 : lines.length;
    for (let j = k + 1; j < heads.length; j++) {
      if (heads[j].fence !== hk.fence) continue;
      if (heads[j].level <= hk.level) {
        end = heads[j].line - 1;
        break;
      }
    }
    hk.end = Math.max(hk.line, Math.min(end, lines.length));
  }
  return heads.map((x) => ({ line: x.line, level: x.level, title: x.title, end: x.end, ...(x.fence ? { inTextBlock: true } : {}) }));
}

// Scans JSON text for the line ranges of keys/elements down to `maxDepth`. Returns null for
// invalid JSON or a scalar document.
export function jsonOutline(text, maxDepth) {
  const md = maxDepth || 2;
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^﻿/, ''));
  } catch (e) {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const entries = [];
  const stack = [];
  let line = 1;
  const beginValue = (top, depth, ln) => {
    if (top && top.kind === 'arr') {
      const idx = top.index++;
      if (depth <= md) {
        top.entry = { depth, key: idx, isIndex: true, line: ln, end: ln, parent: top.ownerEntry };
        entries.push(top.entry);
      } else top.entry = null;
    }
  };
  const endValue = (top, ln) => {
    if (top && top.entry) top.entry.end = ln;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\n') {
      line++;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r' || c === '﻿') continue;
    const top = stack[stack.length - 1];
    const depth = stack.length;
    if (c === '"') {
      const startLine = line;
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\') j++;
        else if (text[j] === '\n') line++;
        j++;
      }
      const raw = text.slice(i, j + 1);
      i = j;
      if (top && top.kind === 'obj' && top.state === 'key') {
        let key;
        try {
          key = JSON.parse(raw);
        } catch (e) {
          key = raw;
        }
        top.state = 'colon';
        if (depth <= md) {
          top.entry = { depth, key, isIndex: false, line: startLine, end: startLine, parent: top.ownerEntry };
          entries.push(top.entry);
        } else top.entry = null;
        continue;
      }
      beginValue(top, depth, startLine);
      endValue(top, line);
      continue;
    }
    if (c === ':') {
      if (top) top.state = 'value';
      continue;
    }
    if (c === ',') {
      if (top) top.state = top.kind === 'obj' ? 'key' : 'value';
      continue;
    }
    if (c === '{' || c === '[') {
      beginValue(top, depth, line);
      stack.push({ kind: c === '{' ? 'obj' : 'arr', state: c === '{' ? 'key' : 'value', index: 0, entry: null, ownerEntry: top ? top.entry : null });
      continue;
    }
    if (c === '}' || c === ']') {
      stack.pop();
      endValue(stack[stack.length - 1], line);
      continue;
    }
    let j = i;
    while (j + 1 < text.length && !/[\s,\]}]/.test(text[j + 1])) j++;
    beginValue(top, depth, line);
    endValue(top, line);
    i = j;
  }
  // attach a type summary from the parsed value
  const valueOf = (entry) => {
    const chain = [];
    for (let e = entry; e; e = e.parent) chain.unshift(e.key);
    let v = parsed;
    for (const k of chain) {
      if (v === null || typeof v !== 'object') return undefined;
      v = v[k];
    }
    return v;
  };
  for (const e of entries) e.type = typeSummary(valueOf(e));
  return { rootType: typeSummary(parsed), totalLines: splitLines(text).length, entries };
}

function typeSummary(v) {
  if (Array.isArray(v)) return `array(${v.length})`;
  if (v === null) return 'null';
  if (typeof v === 'object') return `object(${Object.keys(v).length} keys)`;
  if (typeof v === 'string') return `string(${v.length})`;
  return typeof v;
}

function entryLabel(e) {
  const parts = [];
  for (let x = e; x; x = x.parent) parts.unshift(x.isIndex ? `[${x.key}]` : JSON.stringify(x.key));
  return parts.join('.').replace(/\.\[/g, '[');
}

// Builds the outline message for a document, or null when no useful structure was found.
export function buildOutline(filePath, text, ocfg) {
  const kind = documentKind(filePath);
  const lines = splitLines(text).length;
  const max = ocfg.maxEntries || 120;
  const out = [];
  let kept = 0;
  let total = 0;
  if (kind === 'markdown') {
    let heads = markdownOutline(text);
    total = heads.length;
    if (total === 0) return null;
    for (const cap of [6, 3, 2, 1]) {
      const h = heads.filter((x) => x.level <= cap);
      if (h.length <= max || cap === 1) {
        heads = h;
        break;
      }
    }
    for (const h of heads.slice(0, max)) out.push(`${h.line}-${h.end}  ${'#'.repeat(h.level)} ${clip(h.title, 160)}${h.inTextBlock ? '  (inside a text block)' : ''}`);
    kept = Math.min(heads.length, max);
  } else if (kind === 'json') {
    const o = jsonOutline(text, 2);
    if (!o || o.entries.length === 0) return null;
    total = o.entries.length;
    const top = o.entries.filter((e) => e.depth === 1);
    const children = (p) => o.entries.filter((e) => e.parent === p);
    const listTop = top.length > 40 && top[0].isIndex ? [...top.slice(0, 25), null, ...top.slice(-5)] : top;
    for (const e of listTop) {
      if (out.length >= max) break;
      if (e === null) {
        out.push(`... ${top.length - 30} more elements`);
        continue;
      }
      out.push(`${e.line}-${e.end}  ${entryLabel(e)}: ${e.type}`);
      kept++;
      if (e.end - e.line + 1 > 60) {
        const ch = children(e);
        const shown = ch.length > 30 ? [...ch.slice(0, 25), null, ...ch.slice(-3)] : ch;
        for (const c of shown) {
          if (out.length >= max) break;
          if (c === null) {
            out.push(`    ... ${ch.length - 28} more`);
            continue;
          }
          out.push(`    ${c.line}-${c.end}  ${entryLabel(c)}: ${c.type}`);
          kept++;
        }
      }
    }
    out.unshift(`root: ${o.rootType}`);
  } else return null;
  const head = [
    `usage-saver outline: this whole-file Read was not run, so the file content is not in context yet.`,
    `File: ${filePath}`,
    `Size: ${lines} lines, ${text.length} characters (whole-file reads of reference documents over ${ocfg.minLines} lines or ${ocfg.minChars} characters get this outline).`,
    `Read the ranges you need with offset (first line) and limit (line count). Repeating this exact Read once returns the whole file.`,
    kind === 'markdown' ? 'Headings (lines, heading):' : 'Keys (lines, key: type):',
  ];
  const tail = kept < total ? [`(${total - kept} more entries not listed; use Grep -n on the file to find them.)`] : [];
  // `listing`: the entries with their kind line, for a caller that writes its own header (B3 head + outline).
  const listing = [head[head.length - 1], ...out, ...tail];
  return { kind, lines, chars: text.length, entries: total, listed: kept, message: [...head, ...out, ...tail].join('\n'), listing };
}

// ---------------------------------------------------------------- C3 spill

export const EVIDENCE_PATTERNS = [
  // The PoC marker convention of the C1 notes: attack and control runs print these lines.
  ['marker', /^\s*(POC|CONTROL):/],
  ['sanitizer', /\b(Address|Leak|Thread|Memory|UndefinedBehavior|HWAddress|Kernel(Address)?)Sanitizer\b|SUMMARY: \w*Sanitizer|\.\w+:\d+(:\d+)?: runtime error: /],
  ['memory-bug', /heap-buffer-overflow|stack-buffer-overflow|global-buffer-overflow|stack-overflow|use-after-free|heap-use-after-free|double-free|attempting double-free|use-after-poison|null pointer dereference|SEGV on unknown address/i],
  ['valgrind', /^==\d+==\s+(Invalid (read|write|free)|Conditional jump|Use of uninitialised|Syscall param|Mismatched free|Source and destination overlap|Process terminating|HEAP SUMMARY|LEAK SUMMARY|ERROR SUMMARY|.*definitely lost|.*indirectly lost|.*possibly lost)/],
  ['frame', /^\s*#\d+\s+0x[0-9a-fA-F]+|^\s*#\d+\s+\S+\s+in\s+\S+|^(==\d+==)?\s*(at|by) 0x[0-9A-Fa-f]+: /],
  ['signal', /Program received signal|Program terminated with signal|\bSIG(SEGV|ABRT|BUS|ILL|FPE|TRAP|KILL)\b|Segmentation fault|core dumped|Aborted \(core/],
  ['panic', /panicked at|^panic: |^goroutine \d+ \[|^fatal error: |^thread '.*' panicked/],
  ['traceback', /Traceback \(most recent call last\)|^\s+File ".*", line \d+|^[A-Za-z_.]*(Error|Exception)(: |$)/],
  ['fail', /\bFAIL(ED|URE|ING)?\b|\bERROR\b|\bError: |\bFATAL\b|\bfatal: |\bCRASH(ED)?\b|\*\*\* .*Error \d+/],
  ['assert', /[Aa]ssertion( `.*'| .*)? failed|\bassert(ion)? failed|AssertionError|\bassert\(.*\) failed|Assertion `/],
  ['exit', /\bexit(ed)?( with)?( code| status)\b|\bexit code\b|\bExit status\b|\bkilled by signal\b|\breturn(ed)? code [1-9]/i],
  ['tests', /\b\d+ (passed|failed|errors?)\b|^test result: |^Ran \d+ tests? in|^(OK|FAILED) \(|^Tests?: +\d+/],
  // B3 review F5: compiler diagnostics (gcc/clang `file:line:col: error:`, rustc `error[E0308]:` and its
  // `--> file:line:col`), pytest's `E   ` lines, the jest/vitest crosses, Go's `--- FAIL:`.
  ['compiler', /^\S+:\d+:\d+: (fatal )?error: |^error(\[E\d+\])?: |^\s+--> \S+:\d+:\d+|^E\s{2,}\S|\u2715|\u2717|^--- FAIL: /],
];

// `markerRe` (G5, knob shape.bash.markers: a prefix matcher from prefixMatcher, B3 review F6) replaces the built-in `marker` pattern: a line
// it matches is a marker line, kept under the marker cap; without it the 0.2.x `POC:` / `CONTROL:` rule.
// B8 review F9: one test per line says whether ANY pattern can match: the union of the patterns, one regex
// per flag set (an alternation matches exactly where one of its parts does). Only lines it lets through
// go through the patterns one by one, so the result is the same (differential test) at a fraction of the
// cost on long outputs (a 5M-line output: 2.8 s -> 0.5 s).
// The source of a pattern for a scan of the whole text: `\s` becomes "white space but no line break", so a
// match never runs over a line end (a run of blank lines cannot make it quadratic) and still covers every
// match inside one line. null when the pattern has a part that may match a line break (`\W`, `\D`, a
// negated class, `\s` in a class): then no whole-text scan.
function wholeTextSource(src) {
  let out = '';
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') {
      const d = src[i + 1];
      if (d === 'W' || d === 'D' || (inClass && d === 's')) return null;
      out += d === 's' ? '[^\\S\\n\\r]' : c + (d === undefined ? '' : d);
      i++;
      continue;
    }
    if (!inClass && c === '[') {
      if (src[i + 1] === '^') return null;
      inClass = true;
    } else if (inClass && c === ']') inClass = false;
    out += c;
  }
  return out;
}

const EVIDENCE_UNIONS = (() => {
  const byFlags = new Map();
  for (const [, re] of EVIDENCE_PATTERNS) {
    if (!byFlags.has(re.flags)) byFlags.set(re.flags, []);
    byFlags.get(re.flags).push(re.source);
  }
  return [...byFlags].map(([flags, parts]) => {
    const whole = parts.map(wholeTextSource);
    return { source: parts.map((x) => `(?:${x})`).join('|'), whole: whole.every((x) => x !== null) ? whole.map((x) => `(?:${x})`).join('|') : null, flags: flags.replace(/[gmy]/g, '') };
  });
})();
const EVIDENCE_ANY = EVIDENCE_UNIONS.map((u) => new RegExp(u.source, u.flags));

export function evidenceMatch(line, markerRe) {
  if (typeof line !== 'string' || line === '') return null;
  const custom = !!(markerRe && typeof markerRe.exec === 'function');
  if (custom) {
    markerRe.lastIndex = 0;
    const m = markerRe.exec(line.length > MARKER_SUBJECT_MAX ? line.slice(0, MARKER_SUBJECT_MAX) : line);
    if (m) return { kind: 'marker', index: m.index };
  }
  if (!EVIDENCE_ANY.some((re) => re.test(line))) return null;
  for (const [kind, re] of EVIDENCE_PATTERNS) {
    if (kind === 'marker' && custom) continue;
    const m = re.exec(line);
    if (m) return { kind, index: m.index };
  }
  return null;
}

// B3 review F6: the cell's marker prefixes (knob shape.bash.markers) as a matcher with RegExp's `exec`: a
// line whose text after leading blanks starts with one of them is a marker line. null for no list.
export function prefixMatcher(prefixes) {
  const list = Array.isArray(prefixes) ? prefixes.filter((p) => typeof p === 'string' && p !== '') : [];
  if (!list.length) return null;
  return {
    prefixes: list,
    lastIndex: 0,
    exec(line) {
      const s = String(line);
      let i = 0;
      while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
      for (const p of list) if (s.startsWith(p, i)) return { index: i };
      return null;
    },
  };
}

// A marker pattern runs on at most this many leading characters of a line (markers start a line): the same
// bound as every user pattern (B5 review F2, policy.SUBJECT_MAX).
export const MARKER_SUBJECT_MAX = policy.SUBJECT_MAX;

export function evidenceKind(line, markerRe) {
  const m = evidenceMatch(line, markerRe);
  return m ? m.kind : null;
}

// A window of a long line around the match, so the evidence survives clipping.
export function snippet(line, index, max) {
  if (line.length <= max) return line;
  const start = safeStart(line, Math.max(0, Math.min(index - Math.floor(max / 4), line.length - max)));
  const end = safeEnd(line, Math.min(line.length, start + max));
  return (start > 0 ? '...' : '') + line.slice(start, end) + (end < line.length ? '...' : '');
}

// B3 review F4: a line whose carriage returns overwrote earlier frames (a progress bar over a marker or an
// error) shows its frames joined with FRAME_JOIN, so nothing printed before the last frame is hidden.
export const FRAME_JOIN = ' \u23ce ';
export function lineFrames(line) {
  if (typeof line !== 'string' || !line.includes('\r')) return null;
  const parts = line.split('\r').filter((p) => p !== '');
  return parts.length > 1 ? parts : null;
}

// The evidence a line holds, looked for in every frame: { hit, text, index } (text = the line, or its frames
// joined; index = where the evidence starts in it; a marker in any frame wins), or null.
export function evidenceOfLine(line, markerRe) {
  const fr = lineFrames(line);
  if (!fr) {
    const hit = evidenceMatch(line, markerRe);
    return hit ? { hit, text: line, index: hit.index } : null;
  }
  let best = null;
  let offset = 0;
  for (const f of fr) {
    const h = evidenceMatch(f, markerRe);
    if (h && (!best || (h.kind === 'marker' && best.hit.kind !== 'marker'))) best = { hit: h, index: offset + h.index };
    offset += f.length + FRAME_JOIN.length;
  }
  return best ? { hit: best.hit, text: fr.join(FRAME_JOIN), index: best.index } : null;
}

// Default cap of the marker pass when the caller names none.
export const MARKER_CAP = { lines: 100, chars: 6000 };

// Evidence lines in two passes: first the POC:/CONTROL: marker lines under their own cap
// (maxMarkerLines/maxMarkerChars), so a deep backtrace cannot push the control result out, then
// every other evidence line under the shared cap (maxEvidenceLines/maxEvidenceChars). Items come
// back in line order, or markers first with opts.markersFirst. `considered` counts both kinds.
// `opts.text`: the text `lines` was split from (splitLines): the lines worth the exact test are then found
// by one scan of the whole text (evidenceCandidates, B8 review F9), with the same result.
export function extractEvidence(lines, opts) {
  const lineMax = opts.maxLineChars;
  const skip = opts.skip || (() => false);
  const kinds = {};
  const hits = [];
  const cand = Array.isArray(opts.candidates) ? opts.candidates : typeof opts.text === 'string' ? evidenceCandidates(opts.text, lines, opts.markerRe) : null;
  const count = cand ? cand.length : lines.length;
  for (let j = 0; j < count; j++) {
    const i = cand ? cand[j] : j;
    const ev = evidenceOfLine(lines[i], opts.markerRe);
    if (!ev) continue;
    const hit = ev.hit;
    kinds[hit.kind] = (kinds[hit.kind] || 0) + 1;
    if (skip(i)) continue;
    hits.push({ i, hit, text: ev.text, index: ev.index });
  }
  const take = (list, maxLines, maxChars) => {
    const out = [];
    let chars = 0;
    for (const { i, hit, text, index } of list) {
      // Full: nothing after this can be taken (B8 review F9: no snippet for each of a million hits).
      if (out.length >= maxLines) break;
      const t = snippet(text, index, lineMax);
      if (out.length < maxLines && chars + t.length <= maxChars) {
        out.push({ n: i + 1, kind: hit.kind, text: t });
        chars += t.length + 8;
      }
    }
    return out;
  };
  const markerHits = hits.filter((h) => h.hit.kind === 'marker');
  const otherHits = hits.filter((h) => h.hit.kind !== 'marker');
  const markerItems = take(markerHits, opts.maxMarkerLines > 0 ? opts.maxMarkerLines : MARKER_CAP.lines, opts.maxMarkerChars > 0 ? opts.maxMarkerChars : MARKER_CAP.chars);
  const otherItems = take(otherHits, opts.maxEvidenceLines, opts.maxEvidenceChars);
  const items = opts.markersFirst ? [...markerItems, ...otherItems] : [...markerItems, ...otherItems].sort((a, b) => a.n - b.n);
  return {
    items,
    considered: hits.length,
    kinds,
    markers: { shown: markerItems.length, considered: markerHits.length },
    other: { shown: otherItems.length, considered: otherHits.length },
  };
}

// The lines of `text` (split as splitLines splits it into `lines`) where an evidence pattern or a marker
// prefix may match, as sorted indices: a superset of the lines evidenceOfLine finds, from one native scan of
// the whole text per pattern union with the m flag. An alternation matches where one of its parts does; with
// m, ^ and $ match at every line end, CR included, so a match in a line or in a frame of it is a match of the
// whole text at the same place, or lies inside a reported match that spans lines (every line of a match is
// taken). A marker prefix is looked for anywhere (indexOf). Returns null when it cannot (a marker matcher
// without a prefix list, or text and lines that do not agree): then every line is tested.
export function evidenceCandidates(text, lines, markerRe) {
  if (typeof text !== 'string' || !Array.isArray(lines)) return null;
  const custom = !!(markerRe && typeof markerRe.exec === 'function');
  const prefixes = custom ? (Array.isArray(markerRe.prefixes) ? markerRe.prefixes.filter((p) => typeof p === 'string' && p !== '') : null) : [];
  if (prefixes === null || EVIDENCE_UNIONS.some((u) => u.whole === null)) return null;
  const n = lines.length;
  const starts = new Float64Array(n + 1);
  let pos = 0;
  for (let i = 0; i < n; i++) {
    starts[i] = pos;
    const l = lines[i];
    if (typeof l !== 'string') return null;
    pos += l.length;
    pos += text.charCodeAt(pos) === 13 && text.charCodeAt(pos + 1) === 10 ? 2 : 1;
  }
  starts[n] = pos;
  if (pos !== text.length && pos !== text.length + 1) return null;
  const lineOf = (p) => {
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= p) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const hit = new Uint8Array(n);
  const mark = (from, to) => {
    const last = lineOf(Math.max(from, to - 1));
    for (let i = lineOf(from); i <= last; i++) hit[i] = 1;
  };
  for (const u of EVIDENCE_UNIONS) {
    const re = new RegExp(u.whole, `${u.flags}gm`);
    let m;
    while ((m = re.exec(text)) !== null) {
      mark(m.index, m.index + m[0].length);
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  for (const p of prefixes) {
    for (let k = text.indexOf(p); k >= 0; k = text.indexOf(p, k + 1)) mark(k, k + p.length);
  }
  const out = [];
  for (let i = 0; i < n; i++) if (hit[i]) out.push(i);
  return out;
}

export function combineOutput(stdout, stderr) {
  const out = typeof stdout === 'string' ? stdout : '';
  const err = typeof stderr === 'string' ? stderr : '';
  if (err === '') return out;
  if (out === '') return err;
  return out + (out.endsWith('\n') ? '' : '\n') + '--- stderr ---\n' + err;
}

// Whether a Bash tool_response is a candidate for spilling.
export function spillCandidate(resp, scfg) {
  if (!resp || typeof resp !== 'object') return { act: false, reason: 'no-response' };
  if (typeof resp.stdout !== 'string') return { act: false, reason: 'no-stdout' };
  if (resp.isImage) return { act: false, reason: 'image' };
  if (resp.backgroundTaskId) return { act: false, reason: 'background' };
  const size = resp.stdout.length + (typeof resp.stderr === 'string' ? resp.stderr.length : 0);
  if (resp.persistedOutputPath || resp.stdoutHoldsOutputEnd) return { act: false, reason: 'already-persisted', size };
  if (size <= scfg.minChars) return { act: false, reason: 'below-threshold', size };
  return { act: true, reason: 'over-threshold', size };
}

// Head + evidence + tail view of a long output. Line numbers refer to the spill file.
// opts.headBudget caps the head in characters (no line beyond it, not even the first);
// opts.evidenceFirst puts evidence before the head; opts.compact uses a short header.
// `opts.lines` / `opts.candidates`: the text's lines and evidence candidates computed once by a caller that
// builds two summaries of one large text.
export function buildSpillSummary(text, spillPath, scfg, opts) {
  const lines = opts && Array.isArray(opts.lines) ? opts.lines : splitLines(text);
  const n = lines.length;
  const lineMax = scfg.maxLineChars;
  const budget = 4000;
  const headBudget = opts && Number.isFinite(opts.headBudget) ? Math.max(0, opts.headBudget) : null;
  const head = [];
  let used = 0;
  for (let i = 0; i < Math.min(scfg.headLines, n); i++) {
    const t = clip(lines[i], lineMax);
    if (headBudget !== null ? used + t.length + 1 > headBudget : head.length > 0 && used + t.length > budget) break;
    head.push(t);
    used += t.length + 1;
  }
  const headEnd = head.length;
  const tail = [];
  used = 0;
  for (let i = n - 1; i >= Math.max(headEnd, n - scfg.tailLines); i--) {
    const t = clip(lines[i], lineMax);
    if (tail.length > 0 && used + t.length > budget) break;
    tail.unshift(t);
    used += t.length + 1;
  }
  const tailFrom = n - tail.length;
  const shownWhole = (i) => (i < headEnd || i >= tailFrom) && lines[i].length <= lineMax;
  const ev = extractEvidence(lines, { ...scfg, skip: shownWhole, markersFirst: !!(opts && opts.evidenceFirst), candidates: opts && Array.isArray(opts.candidates) ? opts.candidates : undefined });
  const shown = [];
  if (headEnd > 0) shown.push(`lines 1-${headEnd}`);
  if (tail.length) shown.push(`lines ${tailFrom + 1}-${n}`);
  if (shown.length === 0) shown.push('no other lines');
  // Markers have their own cap, so the note names both counts when either is cut.
  const cut = ev.considered > ev.items.length;
  const more = !cut
    ? ''
    : ev.markers.considered > 0
      ? ` of ${ev.considered} (marker lines ${ev.markers.shown} of ${ev.markers.considered}, other ${ev.other.shown} of ${ev.other.considered}); Grep the file for the rest`
      : ` of ${ev.considered}; Grep the file for the rest`;
  const parts = [];
  if (opts && opts.compact) {
    // For a preview Claude Code itself cuts to about 2 KB: short header, the path is shown above it.
    parts.push(`[usage-saver] ${text.length} characters, ${n} lines, saved in full in the file named above (line numbers match it). Below: ${ev.items.length} evidence lines${more}, then ${shown.join(' and ')}. Grep or Read ranges of that file instead of re-running the command.`);
  } else {
    parts.push(`[usage-saver] This output had ${text.length} characters in ${n} lines. The full text is saved in ${spillPath} (line numbers below match that file).`);
    parts.push(`Shown: ${shown.join(' and ')}, plus ${ev.items.length} evidence lines${more} (POC:/CONTROL: markers, sanitizer, valgrind, frames, signals, panics, tracebacks, FAIL/ERROR, assertions, exit codes, test counts). Grep the saved file or Read ranges of it instead of re-running the command.`);
  }
  const evidence = () => {
    if (!ev.items.length) return;
    parts.push('--- evidence lines (line: text) ---');
    for (const it of ev.items) parts.push(`${it.n}: ${it.text}`);
  };
  // evidenceFirst keeps the evidence near the top when a consumer may shorten the text.
  if (opts && opts.evidenceFirst) evidence();
  if (headEnd > 0) {
    parts.push(`--- lines 1-${headEnd} ---`);
    parts.push(...head);
  }
  if (!(opts && opts.evidenceFirst)) evidence();
  if (tail.length) {
    parts.push(`--- lines ${tailFrom + 1}-${n} ---`);
    parts.push(...tail);
  }
  return { summary: parts.join('\n'), lines: n, headEnd, tailFrom, evidence: ev };
}

// Finds an agent scratch directory named in a command: `--work <dir>` (audit-sandbox) or an
// `agents/<id>/scratch` path. Returns the path as written (may be relative), or null.
export function detectScratchDir(command) {
  if (typeof command !== 'string') return null;
  const isScratch = (p) => /(^|[\\/])agents[\\/][A-Za-z0-9._-]+[\\/]scratch[\\/]*$/.test(p) && !/(^|[\\/])\.\.([\\/]|$)/.test(p);
  const w = /--work(?:=|\s+)("([^"]+)"|'([^']+)'|([^\s;|&]+))/.exec(command);
  if (w) {
    const p = w[2] || w[3] || w[4];
    return isScratch(p) ? p.replace(/[\\/]+$/, '') : null;
  }
  // B8 (found by the fuzz-input suite): the former single regex `[^\s"';|&]*agents...` backtracked
  // quadratically on a long token without a scratch path (a 70,000-char word took 4.5 s in the PostToolUse
  // hook). Same result, linear: each `agents/<id>/scratch` occurrence, the token it is in found by one walk
  // back; the first token holding one wins, and within it the last occurrence (as the greedy class did).
  const re = /agents[\\/][A-Za-z0-9._-]+[\\/]scratch(?=[\\/\s"';|&]|$)/g;
  const delim = (ch) => ch === ' ' || ch === '"' || ch === "'" || ch === ';' || ch === '|' || ch === '&' || /\s/.test(ch);
  let found = null;
  let tokenStart = -1;
  let scanned = 0;
  for (let m = re.exec(command); m; m = re.exec(command)) {
    let s = m.index;
    // Walk back at most to the previous occurrence (each char is looked at once in all).
    while (s > scanned && !delim(command[s - 1])) s--;
    if (tokenStart >= 0) {
      if (s > scanned) break; // a delimiter since the previous occurrence: a later token
      s = tokenStart; // the same token: its start is known
    }
    tokenStart = s;
    found = command.slice(s, m.index + m[0].length);
    scanned = m.index;
  }
  if (found !== null && isScratch(found)) return found;
  return null;
}

// The directory of a leading `cd <dir> &&` or `cd <dir>;` in a command (quoted or bare), as
// written, or null. Relative paths in the rest of the command are relative to it.
export function leadingCdDir(command) {
  if (typeof command !== 'string') return null;
  const m = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|"']+))\s*(?:&&|;)/.exec(command);
  return m ? m[1] || m[2] || m[3] : null;
}

// Resolves a directory named in a command to an absolute path: `~` and `~/` against home, MSYS
// drive paths (the /c/... form) on win32, relative paths against base. Returns forward slashes.
export function resolveCommandDir(dir, { base, home, platform }) {
  if (typeof dir !== 'string' || dir === '') return null;
  let d = dir;
  if (d === '~' || d.startsWith('~/') || d.startsWith('~\\')) {
    if (!home) return null;
    d = joinPath(home, d.slice(2));
  }
  if (platform === 'win32') {
    const msys = /^\/([A-Za-z])(\/|$)/.exec(d);
    if (msys) d = `${msys[1].toUpperCase()}:/${d.slice(3)}`;
  }
  if (!isAbsolutePath(d)) {
    if (!base) return null;
    d = joinPath(base, d);
  }
  const n = normPath(d, 'posix');
  return n;
}

// B3 review F3: + bat, batcat, tac, pygmentize, highlight (syntax-highlighting and reversed viewers).
const VIEWERS = new Set(['cat', 'head', 'tail', 'sed', 'awk', 'nl', 'less', 'more', 'type', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'xxd', 'hexdump', 'od', 'strings', 'objdump', 'readelf', 'nm', 'bat', 'batcat', 'tac', 'pygmentize', 'highlight']);
// B3 review F3: other version-control and review tools whose diff output is code: `gh pr diff`, `svn diff`, `hg diff`.
// (final fix 9: a Map: a first word such as `constructor` or `__proto__` is no key)
const VCS_DIFF = new Map([['gh', ['pr', 'diff']], ['svn', ['diff']], ['hg', ['diff']]]);
// The shells whose `-c <command>` is looked into (depth <= 2).
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const GIT_VIEWERS = new Set(['grep', 'show', 'diff', 'blame']);
// git subcommands whose output is code: never spilled, whatever paths they name.
const GIT_ALWAYS = new Set(['diff', 'show', 'blame', 'annotate', 'range-diff', 'difftool']);

// The index of git's subcommand in its arguments, past the global options (`-C <dir>`, `-c <k=v>`,
// `--git-dir <d>`, `--no-pager` ...), or -1.
function gitViewIndex(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree' || a === '--namespace' || a === '--exec-path') {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    return i;
  }
  return -1;
}

// git subcommands that show code only with a flag: log/whatchanged/reflog -p|--patch|-u, stash show -p,
// format-patch --stdout, cat-file -p.
function gitPatchFlag(sub, rest) {
  // B3 review F3: `-U<n>` and `--unified[=<n>]` are patch flags too.
  // B6 review F10: `-L<range>:<file>` / `-L <range>` (line history) prints the code of those lines too.
  const patch = rest.some((a) => a === '-p' || a === '--patch' || a === '-u' || a.startsWith('--patch-with') || /^-U\d*$/.test(a) || a.startsWith('--unified') || a.startsWith('-L'));
  if ((sub === 'log' || sub === 'whatchanged' || sub === 'reflog') && patch) return true;
  if (sub === 'stash' && rest[0] === 'show' && patch) return true;
  if (sub === 'format-patch' && rest.includes('--stdout')) return true;
  if (sub === 'cat-file' && rest.includes('-p')) return true;
  return false;
}
const SEARCHERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack']);

// Words of a shell segment; an unquoted word loses a leading `(` or `{` and a trailing `)`, `;` or `}`
// (subshells, groups, `done;`), B3 review F3. Quoted words keep their text.
function shellWords(segment) {
  const words = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(segment)) !== null) {
    if (m[3] !== undefined) {
      const w = m[3].replace(/^[({]+/, '').replace(/[);}]+$/, '');
      if (w !== '') words.push(w);
    } else words.push(m[1] !== undefined ? m[1].replace(/\\(["\\$`])/g, '$1') : m[2]);
  }
  return words;
}

// Disassemblers: their output is a view of the code under audit wherever it runs.
const DISASSEMBLERS = new Set(['r2', 'radare2', 'rizin', 'ndisasm']);
const OBJDUMPS = new Set(['objdump', 'llvm-objdump']);
// Disassembly listings (`*.dis`, `*.asm`, `*.s`, `*.S`) are code views wherever they live.
const DISASSEMBLY_FILE = /\.(dis|asm|s)$/i;
// Source files: a copy of them under an agent's scratch folder is still the code under audit.
// B3 adds web, shader, hardware, build and config sources and patch files (a view of code changes).
// B3 review F3: + xml, ini, conf, cfg, properties, plist, jsonc (configuration sources).
const SOURCE_FILE = /\.(c|cc|cpp|cxx|c\+\+|h|hh|hpp|hxx|inc|ipp|m|mm|rs|go|java|kt|kts|scala|swift|cs|fs|vb|py|pyw|pyi|rb|php|pl|pm|lua|js|mjs|cjs|jsx|ts|tsx|mts|cts|sol|vy|move|cairo|clar|tz|mligo|zig|nim|d|ex|exs|erl|hrl|hs|ml|mli|sh|bash|zsh|fish|ps1|psm1|bat|cmd|sql|proto|thrift|wasm|wat|ll|smali|dex|dis|asm|s|html|htm|css|scss|sass|less|vue|svelte|astro|dart|r|jl|groovy|gradle|clj|cljs|cljc|edn|elm|el|lisp|scm|rkt|v|sv|svh|vhd|vhdl|cu|cuh|cl|glsl|hlsl|metal|wgsl|f|f90|f95|for|pas|adb|ads|cob|cbl|tf|hcl|nix|cmake|mk|bzl|star|graphql|gql|prisma|yaml|yml|toml|patch|diff|xml|ini|conf|cfg|properties|plist|jsonc)$/i;
// Build and project files known by name, without an extension.
const SOURCE_NAMES = new Set(['makefile', 'gnumakefile', 'dockerfile', 'containerfile', 'cmakelists.txt', 'build.bazel', 'gemfile', 'rakefile', 'vagrantfile', 'jenkinsfile', 'justfile', 'meson.build', 'podfile', 'brewfile', 'procfile']);

// Whether a path names a source file (code, build or config source, a patch), by its name alone.
export function isSourceFile(p) {
  const n = baseName(typeof p === 'string' ? p : '').toLowerCase();
  return n !== '' && (SOURCE_FILE.test(n) || SOURCE_NAMES.has(n));
}

function toolName(word) {
  return baseName(word).replace(/\.exe$/i, '').toLowerCase();
}

const WRAPPERS = new Set(['sudo', 'env', 'nice', 'nohup', 'time', 'stdbuf', 'exec', 'xargs', 'command', 'timeout', 'setarch', 'taskset', 'unbuffer']);
// B6 review F10: the wrapper options whose value is the next word.
const WRAPPER_VALUE_OPTS = { sudo: ['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U'], timeout: ['-s', '-k'], nice: ['-n'], env: ['-u', '-C', '-S'], stdbuf: ['-i', '-o', '-e'] };
// (xargs keeps the earlier rule: its `-I {}` value loses its braces in shellWords, and a count after `-n`
// is a number the loop skips anyway.)
// B8 review F8: their long forms (`--user root`; `--user=root` holds its value), and a cluster of short
// options read as getopt reads it: letters until one takes a value, which takes the rest of the cluster
// (`-uroot`) or, when it is the last letter, the next word (`sudo -iu root`, `sudo -nu root`).
const WRAPPER_VALUE_LONG = { sudo: ['--user', '--group', '--host', '--prompt', '--close-from', '--chdir', '--role', '--type', '--other-user', '--command-timeout'], timeout: ['--signal', '--kill-after'], nice: ['--adjustment'], env: ['--unset', '--chdir', '--split-string'], stdbuf: ['--input', '--output', '--error'] };
function wrapperOptionTakesNext(wrapper, opt) {
  // (final fix 9: own keys only, as VCS_DIFF)
  const own = (o) => (Object.prototype.hasOwnProperty.call(o, wrapper) ? o[wrapper] : []);
  const short = own(WRAPPER_VALUE_OPTS);
  if (opt.startsWith('--')) return own(WRAPPER_VALUE_LONG).includes(opt);
  if (short.includes(opt)) return true;
  if (!/^-[A-Za-z]{2,}$/.test(opt)) return false;
  for (let k = 1; k < opt.length; k++) if (short.includes(`-${opt[k]}`)) return k === opt.length - 1;
  return false;
}

// Whether words[i] stands where a command does: first, after `--` (the sandbox's separator), after
// a wrapper (sudo, timeout 60, env X=1, ...) or after a variable assignment.
function inCommandPosition(words, i) {
  if (i === 0) return true;
  const prev = words[i - 1];
  if (['--', '&&', '||', ';', '|'].includes(prev) || WRAPPERS.has(toolName(prev)) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(prev)) return true;
  return i >= 2 && /^\d+(\.\d+)?[smhd]?$/.test(prev) && toolName(words[i - 2]) === 'timeout';
}

// True when a shell segment runs a disassembler: objdump -d/-D/-S/--disassemble*, r2, radare2,
// rizin, ndisasm, or gdb with disassemble/disas or x/<n>i. Wrappers (sudo, timeout, the sandbox)
// in front of it do not matter; a quoted inner command (`sh -c '...'`) is checked too.
function runsDisassembler(words, depth = 0) {
  for (let i = 0; i < words.length; i++) {
    if (depth < 2 && /\s/.test(words[i]) && runsDisassembler(shellWords(words[i]), depth + 1)) return true;
    if (!inCommandPosition(words, i)) continue;
    const t = toolName(words[i]);
    if (DISASSEMBLERS.has(t)) return true;
    if (OBJDUMPS.has(t) && words.slice(i + 1).some((w) => /^--disassemble/.test(w) || /^-[A-Za-z]*[dDS][A-Za-z]*$/.test(w))) return true;
    if (t === 'gdb' || t === 'gdb-multiarch') {
      const rest = words.slice(i + 1).join(' ');
      if (/\bdisas(semble)?\b/.test(rest) || /\bx\/\d*i\b/.test(rest)) return true;
    }
  }
  return false;
}

// B7 review F7: the inner commands of every substitution of a command (`$(…)`, backticks, `<(…)`, `>(…)`),
// outside single quotes, in one linear pass with a stack of open substitutions; `$((…))` arithmetic is none.
// Returns { inners: [text, ...], unparsable } (an unclosed one, or more than 50, is unparsable).
export function substitutionsOf(command) {
  const out = { inners: [], unparsable: false };
  if (typeof command !== 'string') return out;
  const stack = [];
  let q = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (q === "'") {
      if (c === "'") q = null;
      continue;
    }
    if (c === '\\') {
      i++;
      continue;
    }
    if (q === '"' && c === '"') {
      q = null;
      continue;
    }
    if (q === null && (c === "'" || c === '"')) {
      q = c;
      continue;
    }
    if (c === '`') {
      const top = stack[stack.length - 1];
      if (top && top.kind === '`') {
        stack.pop();
        out.inners.push(command.slice(top.start, i));
      } else stack.push({ kind: '`', start: i + 1 });
      continue;
    }
    if (c === '$' && command[i + 1] === '(' && command[i + 2] !== '(') {
      stack.push({ kind: '(', start: i + 2, depth: 0 });
      i++;
      continue;
    }
    if (q === null && (c === '<' || c === '>') && command[i + 1] === '(') {
      stack.push({ kind: '(', start: i + 2, depth: 0 });
      i++;
      continue;
    }
    const top = stack[stack.length - 1];
    if (top && top.kind === '(') {
      if (c === '(') top.depth++;
      else if (c === ')') {
        if (top.depth > 0) top.depth--;
        else {
          stack.pop();
          out.inners.push(command.slice(top.start, i));
        }
      }
    }
    if (out.inners.length > 50) {
      out.unparsable = true;
      return out;
    }
  }
  if (stack.length) out.unparsable = true;
  return out;
}

// B7 review F7: whether a command's substitutions make it a source view (never trimmed): an unparsable one; an
// inner text that is itself a source view or starts with a viewer (`echo $(cat a.c)`, `diff <(cat a) b`); a
// `$(<file)` (a read of the file); or a segment whose own command is a viewer fed by a substitution
// (`cat $(git ls-files)`, `grep x $(find …)`). `make -j$(nproc)` is none of these: its output is a build's.
function substitutionViews(command, excludeDirs, platform, depth) {
  const s = substitutionsOf(command);
  if (s.unparsable) return true;
  if (!s.inners.length) return false;
  if (depth >= 2) return true;
  for (const inner of s.inners) {
    const t = inner.trim();
    if (t.startsWith('<')) return true;
    const w = stripWrappers(shellWords(t)).words;
    if (w.length && (VIEWERS.has(toolName(w[0])) || DISASSEMBLERS.has(toolName(w[0])))) return true;
    if (isSourceViewCommand(t, excludeDirs, platform, depth + 1)) return true;
  }
  for (const seg of command.split(/&&|\|\||;|\||&|\n/)) {
    if (!/\$\(|`|<\(|>\(/.test(seg)) continue;
    const w = stripWrappers(shellWords(seg)).words;
    const tool = w.length ? toolName(w[0]) : '';
    if (VIEWERS.has(tool) || DISASSEMBLERS.has(tool) || tool === 'diff' || tool === 'colordiff') return true;
    if (tool === 'git' && w.slice(1).some((a) => GIT_VIEWERS.has(a) || GIT_ALWAYS.has(a))) return true;
  }
  return false;
}

// True when the command views code under audit, so its output is never spilled:
// - a viewer (`cat`, `grep`, `sed`, `git show`, ...) on a path under a source folder
//   (excludeDirs: src, src-latest, re, bin), e.g. `grep -rn memcpy src/` or `cat src/parse.c`;
// - a disassembler run (`objdump -d`, `r2`, `gdb ... disassemble`, ...), in or out of the sandbox;
// - a viewer on a disassembly listing (`*.dis`, `*.asm`, `*.s`) or any source file, anywhere;
// - a search tool (grep, rg, ...) over a path with a `scratch` segment.
// Other sandbox runs (audit-sandbox.sh) never count.
// Leading words that only wrap the real command: variable assignments, sudo/env/nice/timeout/xargs
// and the like with their flags and a numeric argument (`timeout 60`, `nice -n 10`). Returns the
// command words and whether xargs feeds it its file names (then the files are unknown).
// B3 review F3: shell keywords that start a command list (`for ...; do cat x.c; done`, `if ...; then ...`,
// `{ ...; }`, `( ... )`, `! cmd`) are looked through too.
const SHELL_KEYWORDS = new Set(['do', 'then', 'else', 'elif', '{', '(', '!']);
function stripWrappers(words) {
  const w = [...words];
  let viaXargs = false;
  for (;;) {
    if (w.length && SHELL_KEYWORDS.has(w[0])) {
      w.shift();
      continue;
    }
    if (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) {
      w.shift();
      continue;
    }
    if (w.length && WRAPPERS.has(toolName(w[0]))) {
      const wrapper = toolName(w[0]);
      if (wrapper === 'xargs') viaXargs = true;
      w.shift();
      // B6 review F10: an option of THIS wrapper that takes a value (`sudo -u root`, `sudo -g wheel`,
      // `timeout -s KILL`, `timeout -k 5`, `nice -n 10`, `env -u NAME`) takes its value with it (`sudo -n`,
      // `sudo -s`, `sudo -k` take none); then a duration (`timeout 60`).
      while (w.length && (w[0].startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(w[0]))) {
        const opt = w.shift();
        if (wrapperOptionTakesNext(wrapper, opt) && w.length) w.shift();
      }
      continue;
    }
    return { words: w, viaXargs };
  }
}

// A file the plugin or Claude Code saved a long output in: searching it is not searching source.
function isSavedOutput(segs) {
  return segs.includes('usage-saver-spill') || segs.includes('mythos-saver-spill') /* legacy-0.4.6: the old spill folder name */ || segs.includes('tool-results') || (segs.length >= 3 && segs[segs.length - 3] === 'spill' && /^bash-\d{8}-\d{6}-.*\.txt$/.test(segs[segs.length - 1]));
}

// Whether a searcher segment recurses: grep/egrep/fgrep with -r/-R/--recursive (or a flag cluster
// holding r or R); rg, ag, ack and git grep always do.
function recursiveSearch(tool, args) {
  if (tool === 'rg' || tool === 'ag' || tool === 'ack' || tool === 'git-grep') return true;
  return args.some((a) => a === '--recursive' || a === '--dereference-recursive' || /^-[A-Za-z]*[rR][A-Za-z]*$/.test(a));
}

// Whether a shell command holds a command substitution where the shell runs it: `$(...)` (not `$((`
// arithmetic), a backtick, a process substitution `<(...)` / `>(...)`; outside single quotes and not
// escaped (inside double quotes it runs). One linear pass.
export function hasCommandSubstitution(command) {
  if (typeof command !== 'string') return false;
  let q = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (q === "'") {
      if (c === "'") q = null;
      continue;
    }
    if (c === '\\') {
      i++;
      continue;
    }
    if (q === '"') {
      if (c === '"') {
        q = null;
        continue;
      }
    } else if (c === "'" || c === '"') {
      q = c;
      continue;
    }
    if (c === '`') return true;
    if (c === '$' && command[i + 1] === '(' && command[i + 2] !== '(') return true;
    if (q === null && (c === '<' || c === '>') && command[i + 1] === '(') return true;
  }
  return false;
}

// True when the command views code under audit, so its output is never spilled:
// - a viewer (`cat`, `grep`, `sed`, `git show`, ...) on a path under a source folder
//   (excludeDirs: src, src-latest, re, bin), e.g. `grep -rn memcpy src/` or `cat src/parse.c`,
//   or any viewer after a `cd` into such a folder (`cd /work/target/src && grep -rn x .`);
// - a disassembler run (`objdump -d`, `r2`, `gdb ... disassemble`, ...), in or out of the sandbox;
// - a viewer on a disassembly listing (`*.dis`, `*.asm`, `*.s`) or any source file, anywhere;
// - a search tool (grep, rg, ...) over a path with a `scratch` segment;
// - a recursive search (`grep -r`, `rg`, `ag`, `ack`, `git grep`) unless every path it names is a
//   saved output (a spill file or a Claude Code tool-results file);
// - a viewer or search fed its files by xargs (`find . -name '*.c' | xargs grep -n x`).
// Wrappers in front (sudo, timeout 60, env, nice, xargs ...) are looked through. Other sandbox runs
// (audit-sandbox.sh) never count.
// General rule: when the classifier cannot tell whether the output shows source, it is a
// source view (never trimmed): a viewer whose file arguments hold an unexpanded glob or expansion
// (`* ? { $` or a backtick: the files are unknown), a viewer fed by xargs or `find -exec`, and a shell's
// `-c` command (looked into, depth <= 2), and any command substitution.
const UNKNOWN_FILES = /[*?{$`]/;
export function isSourceViewCommand(command, excludeDirs, platform, depth = 0) {
  if (typeof command !== 'string' || command.trim() === '') return false;
  const fold = (s) => (platform === 'win32' ? s.toLowerCase() : s);
  const ex = new Set((excludeDirs || []).map((d) => fold(String(d))));
  const inSourceFolder = (p) => p.split(/[\\/:]+/).filter(Boolean).map(fold).some((s) => ex.has(s));
  // B6 review F1: a newline or a lone `&` ends a command too (a multi-line Bash call was classified by its
  // first line only, so `cd repo\ngrep -rn x .` was trimmed).
  const segments = command.split(/&&|\|\||;|\||&|\n/).map(shellWords);
  // Split segments, and the whole command once more so a quoted inner command keeps its pipes.
  const whole = shellWords(command);
  if (segments.some((w) => runsDisassembler(w)) || runsDisassembler(whole)) return true;
  if (/audit-sandbox\.sh/.test(command)) return false;
  // B8 review F8 / B7 review F7: a command substitution's output becomes words of the command (`echo $(cat a.c)`
  // prints the file): a source view when what it runs or feeds is a viewer (substitutionViews); a build's
  // `make -j$(nproc)` stays a build.
  if (substitutionViews(command, excludeDirs, platform, depth)) return true;
  // `sh -c '<command>'` (and bash, zsh, dash, ksh, also behind wrappers): the inner command decides, looked
  // into twice at most; a shell nested deeper than that cannot be classified: unsure, so not trimmed.
  // B8 (fuzz-input): linear. The next `-c` flag at or after each word is known from one pass from the right
  // (findIndex from the start for every shell word was quadratic: 28,000 nested `sh -c` took 3.4 s), and each
  // inner command is looked into once, however many shell words share its `-c`.
  const nextC = new Array(whole.length + 1).fill(-1);
  for (let k = whole.length - 1; k >= 0; k--) nextC[k] = /^-[A-Za-z]*c[A-Za-z]*$/.test(whole[k]) ? k : nextC[k + 1];
  let lookedInto = -1;
  for (let i = 0; i + 1 < whole.length; i++) {
    if (!SHELLS.has(toolName(whole[i]))) continue;
    const j = nextC[i + 1];
    if (!(j > i && j + 1 < whole.length)) continue;
    if (depth >= 2) return true;
    if (j === lookedInto) continue;
    lookedInto = j;
    if (isSourceViewCommand(whole[j + 1], excludeDirs, platform, depth + 1)) return true;
  }
  let cdIntoSource = false;
  for (const raw of segments) {
    const { words, viaXargs } = stripWrappers(raw);
    if (words.length === 0) continue;
    let tool = toolName(words[0]);
    let args = words.slice(1);
    // `find ... -exec <viewer> {} ;` / `-execdir` / `-ok`: a viewer fed found files (unknown files).
    if (tool === 'find') {
      const x = args.findIndex((a) => a === '-exec' || a === '-execdir' || a === '-ok' || a === '-okdir');
      if (x >= 0 && x + 1 < args.length) {
        const inner = stripWrappers(args.slice(x + 1)).words;
        const t = inner.length ? toolName(inner[0]) : '';
        if (VIEWERS.has(t) || t === 'git' || t === 'diff' || DISASSEMBLERS.has(t)) return true;
      }
      continue;
    }
    if (VCS_DIFF.has(tool)) {
      const sub = args.filter((a) => !a.startsWith('-'));
      if (VCS_DIFF.get(tool).every((w, k) => sub[k] === w)) return true;
      continue;
    }
    if (tool === 'cd' || tool === 'pushd') {
      const dir = args.find((a) => !a.startsWith('-'));
      if (dir && inSourceFolder(dir)) cdIntoSource = true;
      continue;
    }
    if (tool === 'git') {
      // B3: git output that shows code is a source view whatever its paths: diff, show, blame, annotate,
      // grep, range-diff, cat-file -p, log/whatchanged with a patch, stash show -p, format-patch --stdout.
      const gi = gitViewIndex(args);
      if (gi < 0) continue;
      const sub = args[gi];
      if (GIT_ALWAYS.has(sub) || gitPatchFlag(sub, args.slice(gi + 1))) return true;
      if (!GIT_VIEWERS.has(sub)) continue;
      args = args.slice(gi + 1);
      tool = 'git-' + sub;
    } else if (tool === 'diff' || tool === 'colordiff') {
      // A diff of two files or trees: a source view when it recurses or names source.
      if (args.some((a) => a === '-r' || a === '--recursive' || /^-[A-Za-z]*r[A-Za-z]*$/.test(a))) return true;
      if (args.some((a) => !a.startsWith('-') && (isSourceFile(a) || inSourceFolder(a)))) return true;
      continue;
    } else if (!VIEWERS.has(tool)) continue;
    if (cdIntoSource || viaXargs) return true;
    const search = SEARCHERS.has(tool) || tool === 'git-grep';
    const paths = [];
    // A searcher's first plain word is its pattern (unless -e/-f gave it): only the rest are files.
    const patternFirst = search && !args.some((a) => /^(-e|-f|--regexp|--file)(=|$)/.test(a));
    let plain = 0;
    for (const arg of args) {
      if (arg.startsWith('-')) continue;
      plain++;
      // Unknown files (an unexpanded glob or expansion): the safe side is no trim.
      if (!(patternFirst && plain === 1) && UNKNOWN_FILES.test(arg)) return true;
      const segs = arg.split(/[\\/:]+/).filter(Boolean).map(fold);
      if (segs.some((s) => ex.has(s))) return true;
      const file = segs.length ? segs[segs.length - 1] : '';
      if (DISASSEMBLY_FILE.test(file)) return true;
      // Any source file, wherever it lives (a copy in scratch, `cd scratch && cat parse.c`,
      // `cat ./parse.c`): erring toward no spill is the safe side.
      if (SOURCE_FILE.test(file) || SOURCE_NAMES.has(file.toLowerCase())) return true;
      // A search over a scratch folder may run over copied source (a saved output there is not).
      if (search && segs.includes('scratch') && !isSavedOutput(segs)) return true;
      paths.push(segs);
    }
    if (search && recursiveSearch(tool, args)) {
      // The first plain word is the pattern (unless -e/-f/--regexp gave it); the rest are paths.
      const patternGiven = args.some((a) => /^(-e|-f|--regexp|--file)(=|$)/.test(a));
      const pathArgs = patternGiven ? paths : paths.slice(1);
      if (pathArgs.length === 0 || !pathArgs.every(isSavedOutput)) return true;
    }
  }
  return false;
}

// Pre-release M3: with `shape.neverTrim.sourceViews: false` the source-view exemption is off, but a command
// that names a path under `shape.neverTrim.dirs` (an argument, a `cd` target, inside a quoted inner command)
// is still never trimmed. Errs toward no trim: any word whose path segments hold a listed folder counts.
export function namesNeverTrimDir(command, excludeDirs, platform) {
  if (typeof command !== 'string' || command.trim() === '' || !Array.isArray(excludeDirs) || excludeDirs.length === 0) return false;
  const fold = (x) => (platform === 'win32' ? x.toLowerCase() : x);
  const ex = new Set(excludeDirs.map((d) => fold(String(d))));
  const words = [...shellWords(command), ...command.split(/\s+/)];
  return words.some((w) => typeof w === 'string' && w.split(/[\\/:'"=]+/).filter(Boolean).map(fold).some((x) => ex.has(x)));
}

// 0.4.5 FL3 (fix round 2, NL1): whether a command LISTS a folder of `excludeDirs`: the folder is a non-option argument
// of a listing verb (tree, ls, find, du, wc, stat, file) or the value of -C / --directory (make -C src, git -C src
// ...). A cd / pushd argument, the command position (./bin/run.sh) and any other command's argument (pytest
// src/tests, cargo test after cd src) do not count: their output is a run's, not the folder's. A word with ':' is a
// mount or copy spec (src:/src), not a path.
const LIST_VERBS = new Set(['tree', 'ls', 'find', 'du', 'wc', 'stat', 'file']);
export function namesNeverTrimPath(command, excludeDirs, platform) {
  if (typeof command !== 'string' || command.trim() === '' || !Array.isArray(excludeDirs) || excludeDirs.length === 0) return false;
  const fold = (x) => (platform === 'win32' ? x.toLowerCase() : x);
  const ex = new Set(excludeDirs.map((d) => fold(String(d))));
  const namesDir = (w) => {
    if (typeof w !== 'string' || w === '') return false;
    const rest = w.replace(/^[A-Za-z]:(?=[\\/])/, '');
    if (rest.includes(':')) return false;
    return rest.split(/[\\/]+/).filter(Boolean).map(fold).some((x) => ex.has(x));
  };
  for (const raw of command.split(/&&|\|\||;|\||&|\n/).map(shellWords)) {
    const { words } = stripWrappers(raw);
    if (!words.length) continue;
    const tool = toolName(words[0]);
    if (tool === 'cd' || tool === 'pushd') continue;
    const args = words.slice(1);
    if (LIST_VERBS.has(tool) && args.some((a) => !a.startsWith('-') && namesDir(a))) return true;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if ((a === '-C' || a === '--directory') && namesDir(args[i + 1])) return true;
      const m = /^(?:-C|--directory=)(.+)$/.exec(a);
      if (m && namesDir(m[1])) return true;
    }
  }
  return false;
}

export function spillFileName(nowMs, toolUseId) {
  const d = new Date(nowMs);
  const pad = (x) => String(x).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  const id = String(toolUseId || 'call').replace(/[^A-Za-z0-9_-]/g, '').slice(-16) || 'call';
  return `bash-${stamp}-${id}.txt`;
}

// ---------------------------------------------------------------- C5 spawn guard

// B3 review F6: the user's name pattern is never part of a RegExp. Fixed patterns find candidate agent
// names (a name token: letters, digits, `_`, `-`); each candidate is tested whole against the pattern with the
// safe matcher (policy.regexTest, full match, lower case).
const NAME_TOKEN = '([A-Za-z0-9][A-Za-z0-9_-]{0,63})';
const Q = '[`"\'*]?';
const MAINT_VERBS = '(?:review|edit|diff|update|rewrite|fix|audit|lint|compare|critique|improve|refactor|rename|validate)\\w*';
const GUARD_MAINTENANCE = [
  new RegExp(`\\b${MAINT_VERBS}\\s+(?:the\\s+|this\\s+)?${Q}[^\\s\`"'*]*agents[\\\\/]${NAME_TOKEN}\\.md`, 'gi'),
  new RegExp(`\\b${MAINT_VERBS}\\s+(?:the\\s+|this\\s+)?${Q}${NAME_TOKEN}${Q}\\s+(?:agent\\s+|subagent\\s+)?(?:definition|instructions|agent file|role|prompt)`, 'gi'),
];
// 0.4.4: these run on the prompt's OPENING only (promptOpening), so the guard fires when the prompt is written
// for the agent (its role line, an instruction to follow its definition) and not when a study or a brief
// merely names the definition further down (a false positive: "... from one definition
// (~/.claude/agents/hunter-finder.md)" on line 16 of a general-purpose prompt). A path counts only after an
// instruction verb ("Follow ~/.claude/agents/hunter-finder.md"), not as a bare mention.
// 0.4.5 FA2: `read` is not an instruction to BE the agent ("Read ~/.claude/agents/hunter-finder.md and report its
// cacheTtl." is a task about the file): follow / use / apply / load / per remain.
const DIRECTIVE = '(?:follow(?:ing)?|use|using|apply|load|per|under|according to|as defined in|as described in)';
// 0.4.5 FA5: a name followed by one of these nouns is a topic, not a role ("You are a reviewer, a hunter-finder guard
// analyst"; "act as a hunter-finder definition editor").
const NOT_ROLE = '(?!\\s+(?:guard|analyst|reviewer|auditor|expert|specialist|maintainer|editor|author|designer|definition|prompt|spec|file)\\b)';
const GUARD_PATTERNS = [
  new RegExp(`\\b${DIRECTIVE}\\s+(?:the\\s+)?${Q}[^\\s\`"'*]*agents[\\\\/]${NAME_TOKEN}\\.md`, 'gi'),
  new RegExp(`\\b${DIRECTIVE}\\s+(?:the\\s+)?${Q}${NAME_TOKEN}${Q}\\s+(?:agent\\s+|subagent\\s+)?(?:definition|instructions|agent file|role)`, 'gi'),
  new RegExp(`\\byou are (?:the |a |an )?${Q}${NAME_TOKEN}${Q}(?=[\\s.,;:)]|$)${NOT_ROLE}`, 'gi'),
  // the prompt style T1: "You are member m1 (agent a1), a hunter-finder on ..." (the role after an apposition).
  new RegExp(`\\byou are [^.;:!?\\n]{1,80}?, (?:the |a |an )${Q}${NAME_TOKEN}${Q}(?=[\\s.,;:)]|$)${NOT_ROLE}`, 'gi'),
  new RegExp(`\\b(?:act|work|operate|run) as (?:the |a |an )?${Q}${NAME_TOKEN}${Q}(?=[\\s.,;:)]|$)${NOT_ROLE}`, 'gi'),
];
const GUARD_SCAN_MAX = 200000;
const GUARD_MATCH_MAX = 200;
// The opening: the first OPENING_LINES non-blank lines (after a leading <documents> block, which the prompt style
// puts before <role>), at most OPENING_CHARS; a <role> block that starts there counts whole (ROLE_CHARS).
// 0.4.5 FA1: so does a <role> block that STARTS A LINE within the first ROLE_WITHIN chars after at most
// ROLE_AFTER_LINES header lines ("Handoff file: ...", "Use model ...", "Round R2."), unless the line before it ends
// with ':' (a quote's introduction: "Quoted spawn prompt:") or it is inside a fenced block. A <role> inside a sentence
// further down stays a mention.
const OPENING_LINES = 3;
const OPENING_CHARS = 800;
const ROLE_CHARS = 1200;
const ROLE_WITHIN = 1500;
const ROLE_AFTER_LINES = 8;
// A definition's opening sentence must be at least this long (normalized) to count as its signature.
const DEF_SIG_MIN = 24;
const DEF_SIG_MAX = 200;

// The part of a spawn prompt that says whom it is written for (0.4.4).
export function promptOpening(prompt) {
  if (typeof prompt !== 'string' || prompt === '') return '';
  let t = prompt.length > GUARD_SCAN_MAX ? prompt.slice(0, GUARD_SCAN_MAX) : prompt;
  const lead = t.replace(/^\s+/, '');
  if (lead.slice(0, 11).toLowerCase() === '<documents>') {
    const end = lead.toLowerCase().indexOf('</documents>');
    // 0.4.5 FA3: an unclosed block is not skipped (the guard still reads the prompt's opening).
    t = end >= 0 ? lead.slice(end + '</documents>'.length) : lead;
  }
  // One walk over the lines. Fix round 2 (NL2): a fenced block (``` or ~~~, open to its closing line or the end) is
  // quoted text: none of its lines is read, on either path; so is a <role> block whose line follows a line ending with
  // ':' (a quote's introduction: "Quoted spawn prompt:"), in the opening lines too.
  const lines = [];
  let at = 0;
  let used = 0;
  let inFence = false;
  let skipRole = false;
  let prevNonBlank = '';
  let nonBlankBefore = 0;
  let roleStart = -1;
  while (at <= t.length) {
    const nl = t.indexOf('\n', at);
    const line = t.slice(at, nl < 0 ? t.length : nl);
    const trimmed = line.trim();
    if (/^(?:```|~~~)/.test(trimmed)) inFence = !inFence;
    else if (inFence) {
      // quoted
    } else if (skipRole) {
      if (/<\/role>/i.test(line)) skipRole = false;
    } else if (trimmed !== '') {
      const roleAt = line.toLowerCase().indexOf('<role>');
      const roleLine = /^<role>/i.test(trimmed);
      if (roleLine && /:\s*$/.test(prevNonBlank)) {
        if (!/<\/role>/i.test(line)) skipRole = true;
      } else {
        const inHead = lines.length < OPENING_LINES && used < OPENING_CHARS;
        if (inHead) {
          lines.push(line);
          used += line.length + 1;
        }
        // a <role> in the opening lines counts whole; so does one that starts a line within ROLE_WITHIN chars after
        // at most ROLE_AFTER_LINES header lines (0.4.5 FA1)
        if (roleStart < 0 && roleAt >= 0 && (inHead || (roleLine && at < ROLE_WITHIN && nonBlankBefore <= ROLE_AFTER_LINES))) roleStart = at + roleAt;
      }
    }
    if (trimmed !== '') {
      prevNonBlank = line;
      nonBlankBefore++;
    }
    if (nl < 0) break;
    at = nl + 1;
    if ((lines.length >= OPENING_LINES || used >= OPENING_CHARS) && (roleStart >= 0 || at >= ROLE_WITHIN)) break;
  }
  let head = lines.join('\n').slice(0, OPENING_CHARS);
  if (roleStart >= 0) {
    const body = t.slice(roleStart + '<role>'.length, roleStart + '<role>'.length + ROLE_CHARS);
    const end = body.toLowerCase().indexOf('</role>');
    head = head + '\n' + (end >= 0 ? body.slice(0, end) : body);
  }
  return head;
}

const flatText = (s) => String(s).toLowerCase().replace(/<\/?[a-z_]{1,40}>/g, ' ').replace(/[`*_>#]/g, '').replace(/\s+/g, ' ').trim();

// A definition's signature: the first sentence of its body (after the frontmatter), normalized; null when
// it is too short to tell one prompt from another (0.4.4).
export function definitionSignature(defText) {
  if (typeof defText !== 'string' || defText === '') return null;
  let body = defText.replace(/^﻿/, '');
  const fm = /^---[ \t]*\r?\n/.exec(body);
  if (fm) {
    const close = body.slice(fm[0].length).search(/^---[ \t]*\r?$/m);
    body = close >= 0 ? body.slice(fm[0].length + close).replace(/^---[ \t]*\r?\n?/, '') : '';
  }
  const first = body.split('\n').find((l) => l.trim() !== '' && !/^\s*#/.test(l));
  if (!first) return null;
  const flat = flatText(first);
  const dot = flat.search(/[.!?](?:\s|$)/);
  const sentence = (dot >= 0 ? flat.slice(0, dot + 1) : flat).slice(0, DEF_SIG_MAX);
  return sentence.length >= DEF_SIG_MIN ? sentence : null;
}

function guardNames(re, text) {
  const out = [];
  re.lastIndex = 0;
  let m;
  while (out.length < GUARD_MATCH_MAX && (m = re.exec(text)) !== null) {
    out.push(m[1].toLowerCase().replace(/-+$/, ''));
    if (m[0] === '') re.lastIndex++;
  }
  return out;
}

// `definitionTexts` (optional, 0.4.4): () => [{ name, text }] of the agent definitions on disk, read only when
// no role line or instruction in the opening names an agent; a definition whose opening sentence
// (definitionSignature) is in the prompt's opening is the agent the prompt was written for.
export function detectHunterAgent(prompt, nameRegexSrc, definitionTexts) {
  if (typeof prompt !== 'string' || prompt === '' || compileRegex(nameRegexSrc) === null) return null;
  const text = prompt.length > GUARD_SCAN_MAX ? prompt.slice(0, GUARD_SCAN_MAX) : prompt;
  const named = (n) => policy.regexTest(nameRegexSrc, n, { full: true });
  // Work on the definition itself (review, edit, diff it...) is maintenance, not a hunt: allowed.
  if (GUARD_MAINTENANCE.some((re) => guardNames(re, text).some(named))) return null;
  const head = promptOpening(text);
  if (head === '') return null;
  for (const re of GUARD_PATTERNS) {
    const hit = guardNames(re, head).find(named);
    if (hit) return hit;
  }
  if (typeof definitionTexts === 'function') {
    let defs = [];
    try {
      defs = definitionTexts() || [];
    } catch (e) {
      defs = [];
    }
    const flatHead = flatText(head);
    for (const d of Array.isArray(defs) ? defs : []) {
      const name = d && typeof d.name === 'string' ? d.name.toLowerCase() : '';
      if (name === '' || !named(name)) continue;
      const sig = definitionSignature(d.text);
      if (sig && flatHead.includes(sig)) return name;
    }
  }
  return null;
}

export function spawnGuardDecision(toolInput, gcfg, definitionExists, definitionTexts) {
  if (!toolInput || typeof toolInput !== 'object') return { deny: false, reason: 'no-input' };
  const type = typeof toolInput.subagent_type === 'string' ? toolInput.subagent_type.trim().toLowerCase() : '';
  if (!gcfg.genericTypes.map((x) => String(x).toLowerCase()).includes(type)) return { deny: false, reason: 'specific-type' };
  const name = detectHunterAgent(toolInput.prompt, gcfg.agentNameRegex, definitionTexts);
  if (!name) return { deny: false, reason: 'no-hunter-definition' };
  if (gcfg.requireDefinitionFile && !definitionExists(name)) return { deny: false, reason: 'definition-missing', agent: name };
  const shown = type === '' ? 'the default general-purpose type' : `subagent_type "${type}"`;
  const message =
    `usage-saver: this prompt follows the ${name} agent definition, but the call uses ${shown}. ` +
    `A general-purpose agent starts with about 36.8k tokens of context; ${name} starts with about 11k and carries its own tools, model and hooks. ` +
    `Call the Agent tool again with subagent_type "${name}" and the same prompt. ` +
    `Only when ${name} lacks a tool this task needs (for example Agent), repeat this exact general-purpose call; the repeat passes.`;
  return { deny: true, reason: 'generic-type-for-hunter', agent: name, message };
}

// ---------------------------------------------------------------- misc

// 64-bit FNV-1a as 16 hex chars (two 32-bit lanes); for marker file names, not security.
export function hashKey(str) {
  const s = String(str);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ 0x9e3779b9;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c ^ (i & 0xff), 0x01000193) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

export function shortId(s) {
  return String(s || 'none').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'none';
}

// Where the mod records what it knows about a spawned agent (its model, name, teammate flag) for
// the hooks, which do not see the model: <data>/state/<session>/agents/<agent>.json.
export function agentRecordPath(dataDir, sessionId, agentId) {
  return joinPath(dataDir, 'state', shortId(sessionId), 'agents', shortId(agentId) + '.json');
}


// The record the mod writes for one spawn: plain JSON, read back by the hooks.
// `kind` is the agent's policy kind (teammate, subagent-oneshot / -resumed / -background) and `effort` the
// effort of its parent loop's latest request when it was spawned (PLAN K7: the agent's own is not known
// before its first request); both are facts read for the rules text, never sent anywhere. 0.4.1 review (Opus
// F7): `hunter` whether the spawn showed hunter evidence (policy.hunterTextEvidence or a hunter-* type), never the text.
export function agentRecord({ sessionId, agentId, subagentType, name, model, modelSource, isTeammate, teammateId, resume, background, kind, effort, hunter, at }) {
  return {
    session: sessionId || null,
    agentId: agentId || null,
    subagentType: typeof subagentType === 'string' ? subagentType : null,
    name: typeof name === 'string' ? name : null,
    model: typeof model === 'string' ? model : null,
    modelSource: modelSource || 'resolved',
    isTeammate: isTeammate === true,
    teammateId: typeof teammateId === 'string' ? teammateId : null,
    resume: resume === true,
    background: background === true,
    kind: typeof kind === 'string' ? kind : null,
    effort: typeof effort === 'string' ? effort : null,
    hunter: typeof hunter === 'boolean' ? hunter : null,
    at: at || new Date().toISOString(),
  };
}

// The agent_type the hooks will see for a spawn: a teammate's name, else its subagent type.
export function hookAgentKey({ isTeammate, name, subagentType }) {
  if (isTeammate === true && typeof name === 'string' && name !== '') return name;
  return typeof subagentType === 'string' ? subagentType : '';
}

// SubagentStart and agent.spawn's next() race on 2.1.328, so the mod also writes a record BEFORE the
// spawn, keyed by the agent_type the hooks will see, one file per spawn (parallel spawns of one key
// do not overwrite each other): <data>/state/<session>/pending/<key>/<spawn id>.json. Once the
// spawn resolves, the mod overwrites that file with { resolved: <agentId> }.
export function pendingDirPath(dataDir, sessionId, key) {
  return joinPath(dataDir, 'state', shortId(sessionId), 'pending', shortId(key));
}

export function pendingRecordPath(dataDir, sessionId, key, spawnId) {
  return joinPath(pendingDirPath(dataDir, sessionId, key), shortId(spawnId || 'spawn') + '.json');
}

// The keys to look up for a hook agent_type: itself, then, for a teammate Claude Code renamed
// because the name was taken (`scout` -> `scout-2`), the base name the call used.
export function pendingKeys(agentType) {
  if (typeof agentType !== 'string' || agentType === '') return [];
  const m = /^(.+)-\d+$/.exec(agentType);
  return m ? [agentType, m[1]] : [agentType];
}

// How long a pending record stands in for the agent's own record.
export const PENDING_MAX_AGE_MS = 120000;

// Built-in types that run on the parent's model unless the call names one.
const INHERITING_TYPES = new Set(['general-purpose', 'Explore', 'Plan', 'teammate']);

// The model a spawn will most likely run on, before Claude Code resolves it, in Claude Code's own
// order: CLAUDE_CODE_SUBAGENT_MODEL with _FORCE, the call's model, the definition's frontmatter
// model, CLAUDE_CODE_SUBAGENT_MODEL, the parent's model. The last two are marked `-unverified`
// when no definition file was read and the type is not a built-in that inherits (a built-in or
// plugin agent may pin its own model); the hooks then do not target by that guess.
// Returns { model, source }.
export function guessSpawnModel({ envModel, envForce, callModel, definitionModel, definitionRead, subagentType, provider, parentModel }) {
  const ok = (v) => typeof v === 'string' && v.trim() !== '' && v.trim() !== 'inherit';
  if (ok(envModel) && truthyEnv(envForce)) return { model: envModel.trim(), source: 'env-forced' };
  if (ok(callModel)) return { model: callModel.trim(), source: 'call' };
  if (ok(definitionModel)) return { model: definitionModel.trim(), source: 'definition' };
  const engine = !provider || typeof provider !== 'object' || provider.plugin === 'engine';
  const inherits = definitionRead === true || (INHERITING_TYPES.has(subagentType) && engine);
  const tag = (s) => (inherits ? s : `${s}-unverified`);
  if (ok(envModel)) return { model: envModel.trim(), source: tag('env-default') };
  if (ok(parentModel)) return { model: parentModel.trim(), source: tag('parent') };
  return { model: null, source: 'unknown' };
}

export function isUnverifiedModel(source) {
  return typeof source === 'string' && source.endsWith('-unverified');
}

// The `model:` of an agent definition's YAML frontmatter, or null.
export function frontmatterModel(text) {
  if (typeof text !== 'string') return null;
  const fm = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!fm) return null;
  const m = /^model:\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/m.exec(fm[1]);
  return m ? m[1] : null;
}

// The `autoCompactWindow:` of an agent definition's YAML frontmatter (the user's own window for that agent), read as
// Claude Code reads it there: a plain number (digits, digit groups joined by `_`, an optional fraction, an exponent
// form, a hex form, a leading `+`, a quoted value with spaces round it, digit groups joined by `_`, `,`, a space, a no-break
// or a narrow no-break space), at least 100000, no maximum (where it is used it is capped by the loop's own model window).
// A `k` / `M` suffix is not read there as a window; anything else is null.
const FM_WINDOW_KEY = /^autoCompactWindow:[ \t]*(.*?)[ \t]*$/m;
function frontmatterOf(text) {
  if (typeof text !== 'string') return null;
  const fm = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  return fm ? fm[1] : null;
}
export function frontmatterWindow(text) {
  const fm = frontmatterOf(text);
  if (fm === null) return null;
  const k = FM_WINDOW_KEY.exec(fm);
  if (!k) return null;
  // the value as Claude Code reads it: the scalar without its comment; quotes make it a string
  const body = k[1].replace(/\s+#.*$/, '').trim();
  const q = /^(["'])(.*)\1$/.exec(body);
  // a quoted value is trimmed (spaces round the number), and one leading `+` is a sign (as a number's own reading takes it)
  const written = q ? q[2].trim() : body;
  const val = written.replace(/^\+(?=\d)/, ''); // the `+` is stripped for the decimal forms only
  let n = null;
  if (!q && /^\d+(?:\.\d+)?$/.test(val)) n = Number(val); // a YAML number: an integer counts
  else if (/^\d+(?:\.\d+)?[eE][+-]?\d+$/.test(val)) n = Number(val); // an exponent form
  else if (!q && /^0[xX][0-9a-fA-F]+$/.test(written)) n = Number(written); // an unquoted hex form (a YAML number), no sign: a quoted one or `+0x...` reads as ignored
  else if (/^\d{1,3}([ _,  ])\d{3}(?:\1\d{3})*$/.test(val)) n = Number(val.replace(/[ _,  ]/g, '')); // groups of three, one separator kind
  else {
    const p = /^\d+/.exec(val); // else the leading integer prefix (`600k` reads as 600)
    if (p) n = Number(p[0]);
  }
  return Number.isFinite(n) && Number.isInteger(n) && n >= 100000 ? n : null;
}
// Whether the frontmatter has an `autoCompactWindow:` key at all, whatever its value.
export function frontmatterHasWindowKey(text) {
  const fm = frontmatterOf(text);
  return fm !== null && FM_WINDOW_KEY.test(fm);
}

// The `cacheTtl:` of the nested `experimental:` block of an agent definition's frontmatter (the agent's own cache
// lifetime), as the written text without quotes or comment; null when there is no block, the block is not a block
// (a scalar after the colon, a tab indent), or the key has no value. Only its presence is used by the mod.
export function frontmatterCacheTtl(text) {
  const fm = frontmatterOf(text);
  if (fm === null) return null;
  const lines = fm.split(/\r?\n/);
  const at = lines.findIndex((l) => /^experimental:[ \t]*(?:#.*)?$/.test(l));
  if (at < 0) return null;
  let indent = -1; // the indent of the block's first key: the key is only taken at that indent
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === '' || /^[ ]+#/.test(l)) continue;
    if (!/^ +\S/.test(l)) return null; // the block ended (or a tab indent): no more keys of it
    const n = /^ */.exec(l)[0].length;
    if (indent < 0) indent = n;
    if (n !== indent) continue; // a key of another key (deeper), or a malformed shallower one: not this block's
    const k = /^ +cacheTtl:[ \t]*(.*?)[ \t]*$/.exec(l);
    if (!k) continue;
    const body = k[1].replace(/\s+#.*$/, '').trim();
    const q = /^(["'])(.*)\1$/.exec(body);
    const v = (q ? q[2] : body).trim();
    return v === '' || v.startsWith('#') ? null : v;
  }
  return null;
}

export function makeEvent(input, component, action, fields) {
  return {
    ts: new Date().toISOString(),
    session: (input && input.session_id) || null,
    agent: (input && input.agent_id) || null,
    agentType: (input && input.agent_type) || null,
    component,
    action,
    ...(fields || {}),
  };
}

// 0.5.0 R1.2: the plugin's data folders under <config>/plugins/data. Folders named for this plugin come first; the
// 0.4.6 plugin's folders (the old prefix) only when there is no new one, or with `legacy` (after the new ones).
export const DATA_PREFIX = 'usage-saver';
export const LEGACY_DATA_PREFIX = 'mythos-saver'; // legacy-0.4.6: the old plugin's data folder prefix, read for one version
export function ourDataFolders(names, { legacy = false } = {}) {
  const list = Array.isArray(names) ? names.filter((n) => typeof n === 'string') : [];
  const fresh = list.filter((n) => n.startsWith(DATA_PREFIX));
  const old = list.filter((n) => n.startsWith(LEGACY_DATA_PREFIX));
  return legacy || fresh.length === 0 ? [...fresh, ...old] : fresh;
}

// The candidate data directory named by env, or null. USAGE_SAVER_DATA_DIR wins over CLAUDE_PLUGIN_DATA.
export function dataDirFromEnv(env) {
  const e = env || {};
  const dd = saverEnv(e, 'DATA_DIR');
  if (typeof dd === 'string' && dd.trim() !== '') return dd.trim();
  if (typeof e.CLAUDE_PLUGIN_DATA === 'string' && e.CLAUDE_PLUGIN_DATA.trim() !== '') return e.CLAUDE_PLUGIN_DATA.trim();
  return null;
}

// For the CLI scripts: --data, then USAGE_SAVER_DATA_DIR, then --plugin-data (what a command passes
// as ${CLAUDE_PLUGIN_DATA}), then CLAUDE_PLUGIN_DATA. Unsubstituted ${...} placeholders count as unset.
export function preferredDataDir({ arg, pluginData, env }) {
  const ok = (v) => typeof v === 'string' && v.trim() !== '' && !/\$\{[^}]*\}/.test(v);
  const e = env || {};
  for (const v of [arg, saverEnv(e, 'DATA_DIR'), pluginData, e.CLAUDE_PLUGIN_DATA]) if (ok(v)) return v.trim();
  return null;
}

export function configDirFromEnv(env, platform) {
  const e = env || {};
  if (typeof e.CLAUDE_CONFIG_DIR === 'string' && e.CLAUDE_CONFIG_DIR.trim() !== '') return e.CLAUDE_CONFIG_DIR.trim();
  const home = homeFromEnv(e, platform);
  return home ? joinPath(home, '.claude') : null;
}

export function homeFromEnv(env, platform) {
  const e = env || {};
  if (platform === 'win32') return e.USERPROFILE || (e.HOMEDRIVE && e.HOMEPATH ? e.HOMEDRIVE + e.HOMEPATH : null) || e.HOME || null;
  return e.HOME || e.USERPROFILE || null;
}

// Transcript directory name for a project path, as Claude Code spells it.
export function projectSlug(dir) {
  return String(dir || '').replace(/[^A-Za-z0-9]/g, '-');
}

// A fake engine interface (`$`) for driving the real mod handlers (hooks/mod.mjs) in tests, plus a
// way to break any one of its methods (throw, reject, hang, garbage) for the chaos suite.
import fs from 'node:fs';
import path from 'node:path';
import * as mod from '../hooks/mod.mjs';
import { DEFAULTS, ROOT } from './helpers.mjs';

// The shipped policy files, as the mod reads them from <root>/config.
export const SHIPPED_POLICIES = Object.fromEntries(['policy.standard.json', 'policy.strong.json'].map((f) => [f, fs.readFileSync(path.join(ROOT, 'config', f), 'utf8')]));

const P = (p) => String(p).replace(/\\/g, '/');

// The `$` methods hooks/mod.mjs calls (as `claude plugin validate` lists them) and the one property.
// (B3: fs.stat, the Read shaping's size check.)
// (B9: state.get / state.set, the refuse-once marker; session.append, the note to a running agent.)
// (B9b: model.fork, the main loop's keep-alive ping; agent.spawn, a subagent's.)
export const MOD_METHODS = ['env.get', 'env.set', 'fs.read', 'fs.write', 'fs.list', 'fs.stat', 'agent.list', 'process.hookEnv', 'settings.read', 'session.id', 'session.messages', 'session.root', 'session.cwd', 'session.model', 'session.usage', 'session.version', 'session.info', 'session.compact', 'session.append', 'state.get', 'state.set', 'fs.exists', 'clock.after', 'model.fork', 'agent.spawn', 'ui.status'];

// Engine timers in tests run 200 times faster than asked (a 2 s deadline fires after 10 ms).
export const CLOCK_SCALE = 200;

// `env` is the process environment (`env.set` changes it; `sets` records every call); `settings` what
// `$.settings.read()` answers; `model` the main loop's model; `hookEnv` what `$.process.hookEnv()`
// answers; `deny` { NAME: reason } makes `env.set` answer `{ deny }`; `windowSource` the context
// breakdown's autocompactSource while the window variable is unset (default: settings
// `autoCompactWindow` -> 'settings', else 'model-default'); `existing` folders that exist while empty.
// The Messages API form of SessionMessage rows: an assistant row's text and tool calls; a user row's tool results
// then its own text (as the engine stores a row with nothing after it).
export function rowsToApi(rows) {
  return (rows || []).map((m) => {
    if (m.role === 'assistant') return { role: 'assistant', content: [...(m.text ? [{ type: 'text', text: m.text }] : []), ...(m.toolUses || []).map((u) => ({ type: 'tool_use', id: u.tool_use_id, name: u.tool, input: u.input || {} }))] };
    const results = (m.toolResults || []).map((r) => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: r.text, ...(r.isError ? { is_error: true } : {}) }));
    return { role: 'user', content: [...results, ...(m.text ? [{ type: 'text', text: m.text }] : [])] };
  });
}
// The transcript rows of SessionMessage rows (a user row with tool results is one JSON line; `attachments`
// { tool_use_id: [types] } adds attachment rows after a result row).
export function rowsToTranscript(rows, attachments = {}) {
  const lines = [];
  for (const m of rows || []) {
    if (m.role === 'assistant') lines.push(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: (m.toolUses || []).map((u) => ({ type: 'tool_use', id: u.tool_use_id, name: u.tool, input: {} })) } }));
    else {
      const res = (m.toolResults || []).map((r) => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: 'x' }));
      lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: res.length ? res : m.text || '' } }));
      for (const r of m.toolResults || []) for (const t of attachments[r.tool_use_id] || []) lines.push(JSON.stringify({ type: 'attachment', attachment: { type: t } }));
    }
  }
  return lines.join('\n') + '\n';
}
export function apiFor($, e, attachments = {}) {
  if ($ && $._apiRows && e && Array.isArray(e.messages)) {
    const loop = typeof e.agentId === 'string' && e.agentId ? e.agentId : 'main';
    $._apiRows[loop] = e.messages;
    const tp = $._info && $._info.transcriptPath;
    if ($._put && typeof tp === 'string') $._put(loop === 'main' ? tp : `${tp.slice(0, tp.lastIndexOf('/'))}/sess-1/subagents/agent-${loop}.jsonl`, rowsToTranscript(e.messages, attachments));
  }
  return e;
}

// B9b: `forkImpl(request)` answers $.model.fork (default: a full cache read of `forkCtx` tokens, 4 output tokens, the
// effort `forkEffort`); `spawnImpl(args)` answers $.agent.spawn (default: a deny); `rateLimits` what $.session.usage()
// reports; `manualTimers`: a $.clock.after wait longer than 10 s is not run by itself, it is listed in `timers` for the
// test to fire (shorter ones, the hooks' deadlines, run as before).
export function fake({ root = '/plugin', env = {}, files = {}, dirs = {}, agents = [], rows = {}, defaults = DEFAULTS, policies = SHIPPED_POLICIES, settings = {}, model = 'claude-haiku-5-5', hookEnv = { CLAUDE_PID: '4242' }, deny = {}, windowSource = null, existing = ['/data'], info = { transcriptPath: '/proj/sess-1.jsonl' }, compactImpl = null, state = new Map(), appendImpl = null, cwd = null, apiImpl = null, forkImpl = null, forkCtx = 60000, forkEffort = 'medium', spawnImpl = null, rateLimits = [], manualTimers = false, ctxWindow = 1000000, threshold = undefined, modelLabel = undefined, autoOn = undefined, cost = undefined, ui = false, breakdownExtra = null } = {}) {
  // WP7 W6: every argument `$.session.usage` was called with (a test asks for the breakdown kind asked), and extra fields of the breakdown.
  const usageArgs = [];
  const store = { [P(`${root}/config/defaults.json`)]: JSON.stringify(defaults), [P(`${root}/.claude-plugin/plugin.json`)]: JSON.stringify({ name: 'usage-saver', version: '0.2.1' }) };
  for (const [f, text] of Object.entries(policies || {})) store[P(`${root}/config/${f}`)] = text;
  for (const [k, v] of Object.entries(files)) store[P(k)] = v;
  // 0.5.0 WP5 round 7: the command line of the process, which the mod reads for a `--autocompact` flag: a plain `claude`
  // by default (for the pid `hookEnv` names); a test overrides the file, or removes it with `null`.
  if (hookEnv && typeof hookEnv.CLAUDE_PID === 'string' && !(`/proc/${hookEnv.CLAUDE_PID}/cmdline` in files)) store[P(`/proc/${hookEnv.CLAUDE_PID}/cmdline`)] = 'claude\0';
  for (const [k, v] of Object.entries(files)) if (v === null) delete store[P(k)];
  const dirMap = Object.fromEntries(Object.entries(dirs).map(([k, v]) => [P(k), v]));
  const written = {};
  const calls = {};
  // 0.5.0 WP5: every path `$.fs.read` was asked for, in order (a test checks what was never read).
  const reads = [];
  // The process environment: the caller's object, read live (a test may change it later), with what the
  // mod sets or unsets layered on top. `envState` is that merged view (deleting from it unsets).
  const DELETED = Symbol('deleted');
  const local = {};
  const envGet = (n) => (n in local ? (local[n] === DELETED ? undefined : local[n]) : env[n]);
  const envState = new Proxy(
    {},
    {
      get: (t, n) => envGet(n),
      has: (t, n) => envGet(n) !== undefined,
      set: (t, n, v) => ((local[n] = v), true),
      deleteProperty: (t, n) => ((local[n] = DELETED), true),
      ownKeys: () => [...new Set([...Object.keys(env), ...Object.keys(local)])].filter((n) => envGet(n) !== undefined),
      getOwnPropertyDescriptor: (t, n) => (envGet(n) === undefined ? undefined : { value: envGet(n), enumerable: true, configurable: true, writable: true }),
    },
  );
  const sets = [];
  const count = (name) => (calls[name] = (calls[name] || 0) + 1);
  // A folder lists the files under it (shipped, written) and the folders they are in.
  const listOf = (k) => {
    const names = new Map();
    for (const f of [...Object.keys(store), ...Object.keys(written)]) {
      if (!f.startsWith(k + '/')) continue;
      const rest = f.slice(k.length + 1).split('/');
      names.set(rest[0], rest.length > 1 ? 'dir' : 'file');
    }
    if (names.size === 0 && !existing.includes(k)) return null;
    return [...names].map(([name, kind]) => ({ name, kind }));
  };
  // B9: $.state as the host keeps it (a value and its version per key; survives a "reload" when a test hands
  // the same Map to the next fake) and $.session.append (appendImpl decides; default: stored).
  const appended = [];
  // B7 review F1: what `$.session.messages({ as: 'api' })` answers: the API form of the rows a test hands in
  // (`apiFor($, e)` before driving session.compact), or `apiImpl(agentId)`.
  const apiRows = {};
  const forks = [];
  const spawns = [];
  const timers = [];
  const $ = {
    _apiRows: apiRows,
    // B7 review F1: a test writes the transcript the compaction reads (apiFor does).
    _put: (p, t) => {
      store[P(p)] = t;
    },
    _info: info,
    plugin: { name: 'usage-saver', root },
    state: {
      get: async (ref) => {
        count('state.get');
        const k = `${ref && ref.plugin}|${ref && ref.key}`;
        const v = state.get(k);
        return v ? { value: JSON.parse(JSON.stringify(v.value)), version: v.version } : { version: 0 };
      },
      set: async (ref, value, opts = {}) => {
        count('state.set');
        const k = `${ref && ref.plugin}|${ref && ref.key}`;
        const cur = state.get(k);
        const version = cur ? cur.version : 0;
        if (opts && typeof opts.ifVersion === 'number' && opts.ifVersion !== version) return { isSet: false, version };
        state.set(k, { value: JSON.parse(JSON.stringify(value)), version: version + 1 });
        return { isSet: true, version: version + 1 };
      },
    },
    env: {
      get: (n) => (count('env.get'), Promise.resolve(envGet(n))),
      set: (n, v) => {
        count('env.set');
        sets.push([n, v]);
        if (deny[n]) return Promise.resolve({ deny: deny[n] });
        local[n] = v === undefined ? DELETED : v;
        return Promise.resolve({});
      },
    },
    process: { hookEnv: async () => (count('process.hookEnv'), { ...hookEnv }) },
    settings: {
      read: async (a) => {
        count('settings.read');
        const copy = JSON.parse(JSON.stringify(settings));
        return a && a.key ? copy[a.key] : copy;
      },
    },
    fs: {
      read: async (p, opts) => {
        count('fs.read');
        const k = P(p);
        reads.push(k);
        const t = k in written ? written[k] : k in store ? store[k] : undefined;
        if (t === undefined) throw Object.assign(new Error('ENOENT ' + k), { code: 'ENOENT' });
        if (opts && typeof opts === 'object' && (opts.offset !== undefined || opts.length !== undefined)) {
          const b = Buffer.from(t, 'utf8');
          const off = Math.max(0, opts.offset || 0);
          return b.subarray(off, opts.length === undefined ? b.length : off + opts.length).toString('utf8');
        }
        return t;
      },
      write: async (p, t) => {
        count('fs.write');
        written[P(p)] = t;
      },
      exists: async (p) => {
        count('fs.exists');
        const k = P(p);
        return k in written || k in store || k in dirMap || !!listOf(k);
      },
      stat: async (p) => {
        count('fs.stat');
        const k = P(p);
        const text = k in written ? written[k] : k in store ? store[k] : undefined;
        if (typeof text === 'string') return { kind: 'file', size: Buffer.byteLength(text, 'utf8'), mtimeMs: 0, isLink: false };
        if (k in dirMap || listOf(k)) return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false };
        throw Object.assign(new Error('ENOENT ' + k), { code: 'ENOENT' });
      },
      list: async (p) => {
        count('fs.list');
        const k = P(p);
        if (k in dirMap) return dirMap[k];
        const l = listOf(k);
        if (!l) throw Object.assign(new Error('ENOENT ' + k), { code: 'ENOENT' });
        return l;
      },
    },
    agent: { list: async () => (count('agent.list'), agents) },
    session: {
      id: async () => (count('session.id'), 'sess-1'),
      messages: async ({ agentId, last, as } = {}) => {
        count('session.messages');
        if (as === 'api') return apiImpl ? apiImpl(agentId) : rowsToApi(apiRows[agentId || 'main'] || []);
        const r = rows[agentId] || [{ role: 'user', text: 'p', toolUses: [] }];
        return last ? r.slice(-last) : r;
      },
      root: async () => (count('session.root'), null),
      cwd: async () => (count('session.cwd'), cwd),
      append: async (a) => {
        count('session.append');
        appended.push(a);
        return appendImpl ? appendImpl(a) : { stored: true, uuid: `row-${appended.length}` };
      },
      model: async () => (count('session.model'), typeof model === 'function' ? model() : model),
      usage: async (a) => {
        count('session.usage');
        usageArgs.push(a === undefined ? null : a);
        const w = envGet('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
        const src = w !== undefined ? 'env' : windowSource || (settings.autoCompactWindow !== undefined ? 'settings' : 'model-default');
        const raw = w !== undefined ? Math.min(Number(w), ctxWindow) : src === 'settings' && settings.autoCompactWindow ? settings.autoCompactWindow : ctxWindow;
        // 0.5.0 WP3: the start observation's figures; absent unless a test gives them (`threshold`: the engine's
        // autoCompactThreshold, `autoOn`: isAutoCompactEnabled, `modelLabel`: absent for a model it has no name for,
        // `cost`: a number (usd) or a function returning { usd }).
        const breakdown = { rawMaxTokens: raw, autocompactSource: src, ...(threshold !== undefined ? { autoCompactThreshold: threshold } : {}), ...(autoOn !== undefined ? { isAutoCompactEnabled: autoOn } : {}), ...(modelLabel !== undefined ? { modelLabel } : {}), ...(breakdownExtra && typeof breakdownExtra === 'object' ? breakdownExtra : {}) };
        const c = typeof cost === 'function' ? cost() : cost;
        return { context: { window: ctxWindow, breakdown }, ...(c !== undefined ? { cost: typeof c === 'number' ? { usd: c } : c } : {}), rateLimits: typeof rateLimits === 'function' ? rateLimits() : rateLimits };
      },
      version: async () => (count('session.version'), { version: '2.1.330', base: '2.1.330', builtAt: '2026-11-20T17:34:37Z' }),
      // B7: the transcript and scratchpad paths; `$.session.compact()` runs `compactImpl` (a test hands in a
      // function that drives the mod's own session.compact hook, as the engine does).
      info: async () => (count('session.info'), info),
      compact: async (a) => (count('session.compact'), compactImpl ? compactImpl(a) : { skip: 'no compaction in this fake' }),
    },
    clock: {
      after: (ms, fn) => {
        count('clock.after');
        // The keep-alive ping's own deadline (3 min) runs like the other deadlines: only the long waits are manual.
        if (manualTimers && ms > 10000 && ms !== 180000) {
          const t = { ms, fn, cancelled: false, fired: false };
          timers.push(t);
          return { cancel: () => (t.cancelled = true) };
        }
        const t = setTimeout(fn, Math.max(1, Math.round(ms / CLOCK_SCALE)));
        return { cancel: () => clearTimeout(t) };
      },
      now: async () => Date.now(),
    },
    model: {
      fork: async (req) => {
        count('model.fork');
        forks.push(req);
        if (forkImpl) return forkImpl(req);
        return { isAnswered: true, text: 'OK', effort: forkEffort, usage: { input_tokens: 40, output_tokens: 4, cache_read_input_tokens: forkCtx, cache_creation_input_tokens: 10 } };
      },
    },
  };
  $.agent = {
    list: $.agent.list,
    spawn: async (args) => {
      count('agent.spawn');
      spawns.push(args);
      return spawnImpl ? spawnImpl(args) : { deny: 'no spawn in this fake' };
    },
  };
  // 0.5.0 WP7 W5: `ui: true` adds `$.ui.status(text)` (an older Claude Code has no `$.ui`: the default); every text it was
  // given is in `statuses`, in order (`undefined` = the line was cleared). `ui: { status }` runs that function too.
  const statuses = [];
  if (ui) {
    $.ui = {
      status: (t) => {
        count('ui.status');
        statuses.push(t);
        return ui && typeof ui.status === 'function' ? ui.status(t) : undefined;
      },
    };
  }
  // The live keep-alive timers (not cancelled, not fired); `fire()` runs the next one.
  const liveTimers = () => timers.filter((t) => !t.cancelled && !t.fired);
  const fire = async (pick) => {
    const t = (pick ? liveTimers().filter(pick) : liveTimers())[0];
    if (!t) return null;
    t.fired = true;
    await t.fn();
    return t;
  };
  return { $, written, calls, reads, env: envState, sets, state, appended, forks, spawns, timers, liveTimers, fire, statuses, usageArgs };
}

const never = () => new Promise(() => {});

// A copy of `$` whose method `name` ('fs.read') fails in `mode`:
//   throw    throws synchronously            reject   returns a rejected promise
//   hang     returns a promise that never settles (clock.after: a timer that never fires)
//   eacces   rejects with an EACCES error (an unreadable or unwritable file)
//   garbage  resolves a value of the wrong kind: invalid JSON text for fs.read, junk for the rest
export function breakMethod($, name, mode) {
  const [noun, method] = name.split('.');
  let broken;
  if (mode === 'throw') broken = () => {
    throw new Error(`chaos: ${name} throws`);
  };
  else if (mode === 'reject') broken = () => Promise.reject(new Error(`chaos: ${name} rejects`));
  else if (mode === 'hang') broken = name === 'clock.after' ? () => ({ cancel() {} }) : never;
  else if (mode === 'eacces') broken = () => Promise.reject(Object.assign(new Error(`EACCES: permission denied (${name})`), { code: 'EACCES' }));
  else if (mode === 'garbage') {
    const junk = { 'fs.exists': 'maybe', 'state.get': 'not-a-state', 'state.set': 'nope', 'session.append': 'nope', 'fs.read': '{"not json', 'fs.stat': 'not-a-stat', 'fs.list': 'not-a-list', 'agent.list': { 0: 'x' }, 'session.messages': 'rows', 'session.id': 42, 'session.root': 7, 'session.cwd': [], 'env.get': { not: 'a string' }, 'fs.write': 'ok?', 'env.set': 'ok?', 'process.hookEnv': 'nope', 'settings.read': 'nope', 'session.model': 42, 'session.usage': 'nope', 'session.version': 7 };
    broken = name === 'clock.after' ? () => 'not-a-timer' : () => Promise.resolve(junk[name]);
  } else throw new Error('unknown mode ' + mode);
  if (name === 'clock.after' && (mode === 'reject' || mode === 'eacces')) {
    // A timer call is synchronous: here it hands back a rejected promise instead of a timer.
    const make = broken;
    broken = () => {
      const p = make();
      p.catch(() => {});
      return p;
    };
  }
  return { ...$, [noun]: { ...$[noun], [method]: broken } };
}

export const MODES = ['throw', 'reject', 'hang', 'eacces', 'garbage'];

export function capture() {
  const hooks = {};
  const registrations = [];
  mod.register((event, hook) => {
    hooks[event] = hook;
    registrations.push(event);
    return { catch: () => {} };
  });
  return { hooks, registrations };
}

// Drives turn.step like the engine: the hook's `next` streams two chunks and resolves a result.
// Returns what `next` was sent, the chunks the hook yielded, and what it returned.
export async function runStep(hooks, $, e, { usage = { input_tokens: 1, output_tokens: 2 } } = {}) {
  const sent = [];
  const chunks = [{ kind: 'text', text: 'a' }, { kind: 'text', text: 'b' }];
  const result = { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage };
  const next = async function* (x) {
    sent.push(x);
    for (const c of chunks) yield c;
    return result;
  };
  const yielded = [];
  const g = hooks['turn.step']($, e, next);
  let r;
  for (;;) {
    r = await g.next();
    if (r.done) break;
    yielded.push(r.value);
  }
  return { sent, chunks, yielded, result, returned: r.value };
}

// Drives session.start like the engine: `next` echoes `{ cwd }`. Returns what `next` was sent and
// what the hook returned.
export async function runStart(hooks, $, e = Object.freeze({ cwd: '/work', surface: null, isInteractive: false })) {
  const sent = [];
  const result = { cwd: e.cwd };
  const returned = await hooks['session.start']($, e, async (x) => {
    sent.push(x);
    return result;
  });
  return { e, sent, result, returned };
}

// Drives agent.spawn: `next` records what it was sent and resolves `result`.
export async function runSpawn(hooks, $, e, result = { agentId: 'a1', model: 'claude-mythos-5-2' }) {
  const sent = [];
  const returned = await hooks['agent.spawn']($, e, async (x) => {
    sent.push(x);
    return result;
  });
  return { sent, result, returned };
}

// Drives tool.call like the engine: `next` records what it was sent and resolves `answer(x)` (default: a Read
// result of the lines asked for, as core shapes it). Returns what `next` was sent and what the hook returned.
export function readResult(x, totalLines = 1000) {
  const n = typeof x.limit === 'number' ? Math.min(x.limit, totalLines) : totalLines;
  return { ref: 7, text: 'lines', result: { type: 'text', file: { filePath: x.file_path, content: 'x\n'.repeat(n), numLines: n, startLine: 1, totalLines } } };
}

// B3 review F2: `next.origin` says who made the call; the model's own calls carry the engine's origin.
export const ENGINE_ORIGIN = Object.freeze({ plugin: 'engine', tier: 'core' });
export function withOrigin(fn, origin = ENGINE_ORIGIN) {
  Object.defineProperty(fn, 'origin', { value: origin });
  return fn;
}

export async function runTool(hooks, $, e, answer = readResult, origin = ENGINE_ORIGIN) {
  const sent = [];
  const results = [];
  const returned = await hooks['tool.call']($, e, withOrigin(async (x) => {
    sent.push(x);
    const r = answer(x);
    results.push(r);
    return r;
  }, origin));
  return { sent, results, result: results[0], returned };
}

export function modLines(st, written) {
  const fromFiles = Object.keys(written || {})
    .filter((k) => k.includes('events-mod-'))
    .flatMap((k) => written[k].split('\n').filter(Boolean));
  return [...new Set([...st.lines, ...fromFiles])].map((l) => JSON.parse(l));
}

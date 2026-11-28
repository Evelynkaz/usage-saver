#!/usr/bin/env node
// /usage-saver:audit (B9; PLAN A4, K8, K10, §7 S2/S6, §8 D.2): the audit of a session, finished or running,
// from what the plugin recorded and the transcripts: the prefix each kind of loop started with, the window
// and cache lifetime in force, a replay of the session's agents at a 5-minute and a 1-hour cache, the lifecycle
// counters (lapsed wakes, the advice given and what followed, notes, handoff files), and advice, each with the
// data line behind it. Counts, sizes, ids and list-price estimates only; it changes no setting (the plugin
// never does: a TTL or window advice names the setting for the person to change).
//
// Served by the mod as /usage-saver:audit (no shell: the arguments arrive verbatim on stdin).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as acc from '../lib/accounting.mjs';
import * as ledger from '../lib/ledger.mjs';
import * as stats from './stats.mjs';
import { splitArgs } from './profile.mjs';

export const USAGE = `usage: node audit.mjs [--session <id>] [--json] [--project <dir>] [--transcript <main.jsonl>] [--data <dir>] [--legacy]
  The audit of one session (default: this session when run as /usage-saver:audit, else
  $CLAUDE_CODE_SESSION_ID, else the newest session of the project): prefix composition, window and cache
  lifetime in force, a 5m vs 1h replay of its agents, lifecycle counters, and advice with its data line.
  Estimates at list prices (config stats.pricesPerMTok); the plugin changes no setting.`;

const VALUE_FLAGS = { '--session': 'session', '--project': 'project', '--transcript': 'transcript', '--data': 'data', '--plugin-data': 'pluginData', '--current-session': 'currentSession' };

export function parseArgs(argv) {
  const a = { session: null, currentSession: null, project: null, transcript: null, data: null, pluginData: null, legacy: false, json: false, help: false, argsStdin: false, fallback: false, errors: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--json') a.json = true;
    else if (k === '--help' || k === '-h' || k === 'help') a.help = true;
    else if (k === '--args-stdin') a.argsStdin = true;
    else if (k === '--legacy') a.legacy = true;
    else if (k === '--fallback') a.fallback = true;
    else if (VALUE_FLAGS[k]) {
      const v = argv[i + 1];
      if (v === undefined) a.errors.push(`${k} needs a value`);
      else a[VALUE_FLAGS[k]] = v;
      i++;
    } else a.errors.push(`unknown argument ${k}`);
  }
  return a;
}

const num = (n) => (n === null || n === undefined ? 'n/a' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 1 }));
const usd = (n) => (n === null || n === undefined || !Number.isFinite(n) ? 'n/a' : '$' + Math.abs(n).toFixed(Math.abs(n) >= 100 ? 2 : 4));
const pct = (x) => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const median = (a) => {
  const s = a.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : null;
};

// The audit model from a stats report built with `keepRequests`.
export function buildAudit(rep, prices) {
  const requests = Array.isArray(rep.requests) ? rep.requests : [];
  const events = Array.isArray(rep.selectedEvents) ? rep.selectedEvents : [];
  const agents = new Map((rep.agents || []).map((a) => [`${a.session}|${a.agent}`, a]));
  const per = acc.byAgentRequests(requests);
  // Prefix: the first request of each loop, by kind.
  const firsts = {};
  for (const [k, list] of per) {
    const a = agents.get(k) || {};
    const kind = k.endsWith('|main') ? a.kind || 'main' : a.kind || 'agent';
    (firsts[kind] = firsts[kind] || []).push(acc.ctx(list[0]));
  }
  const prefix = Object.fromEntries(Object.entries(firsts).map(([kind, v]) => [kind, { loops: v.length, median: median(v), max: Math.max(...v) }]));
  const diet = events.filter((e) => e.component === 'prefix' && e.action === 'diet');
  const dietSum = { loops: diet.length, deferred: [...new Set(diet.flatMap((e) => (e.pool && Array.isArray(e.pool.deferred) ? e.pool.deferred : [])))], removed: [...new Set(diet.flatMap((e) => (e.pool && Array.isArray(e.pool.removed) ? e.pool.removed : [])))], namesOnly: diet.filter((e) => e.listing && e.listing.action === 'names-only').length, estSavedTokens: diet.reduce((s, e) => s + (Number(e.estSavedTokens) || 0), 0) };
  // Window and TTL in force: the mod's session-start decisions; the TTL the agents' writes show.
  const applied = events.filter((e) => e.component === 'lifecycle' && e.action === 'applied');
  const last = applied.length ? applied[applied.length - 1] : null;
  const respected = events.filter((e) => e.component === 'lifecycle' && e.action === 'respected-user-value').map((e) => ({ name: e.name, value: e.value, source: e.source }));
  const switches = last && last.switches && typeof last.switches === 'object' ? last.switches : {};
  const window = last && last.window ? last.window : null;
  // 0.5.0: the window Claude Code used at the start when the plugin set none ({ tokens, source }; the user's or its own).
  const windowSeen = last && last.windowSeen && typeof last.windowSeen === 'object' && Number.isFinite(last.windowSeen.tokens) ? { tokens: last.windowSeen.tokens, source: typeof last.windowSeen.source === 'string' ? last.windowSeen.source : null } : null;
  const agentReqs = requests.filter((r) => r.agent !== 'main');
  const ttlSeen = { '5m': agentReqs.filter((r) => (r.cw5 || 0) > 0).length, '1h': agentReqs.filter((r) => (r.cw1 || 0) > 0).length };
  // Replay: every agent (main is not the plugin's choice: its TTL is the engine's).
  const replay = { '5m': 0, '1h': 0, misses: { '5m': 0, '1h': 0 }, agents: 0, unpriced: 0, rows: [] };
  for (const [k, list] of per) {
    if (k.endsWith('|main')) continue;
    const r = acc.ttlReplay(list, prices);
    replay['5m'] += r['5m'];
    replay['1h'] += r['1h'];
    replay.misses['5m'] += r.misses['5m'];
    replay.misses['1h'] += r.misses['1h'];
    replay.unpriced += r.unpriced;
    replay.agents++;
    const a = agents.get(k) || {};
    replay.rows.push({ agent: k.split('|')[1], kind: a.kind || null, name: a.name || a.agentType || null, requests: list.length, usd5m: r['5m'], usd1h: r['1h'], misses5m: r.misses['5m'], misses1h: r.misses['1h'] });
  }
  replay.rows.sort((x, y) => Math.abs(y.usd5m - y.usd1h) - Math.abs(x.usd5m - x.usd1h));
  const kinds = new Set([...agents.values()].filter((a) => a.agent !== 'main').map((a) => a.kind));
  const longKinds = ['teammate', 'subagent-resumed'].filter((k) => kinds.has(k));
  const lc = rep.lifecycle || {};
  const ad = rep.advice || acc.adviceCounters(events);
  // Advice, each with its data line.
  const advice = [];
  const cheaper = replay['5m'] < replay['1h'] ? '5m' : '1h';
  const gap = Math.abs(replay['5m'] - replay['1h']);
  const base = Math.max(replay['5m'], replay['1h']);
  if (replay.agents && gap > 0.005 && base > 0 && gap / base > 0.05) {
    const heuristic = longKinds.length ? '1h' : '5m';
    advice.push({
      topic: 'ttl',
      text: `subagent cache lifetime ${cheaper} would have cost less for this session's agents${cheaper !== heuristic ? ` (note: ${longKinds.length ? `with ${longKinds.join(' and ')} agents` : 'with no teammates or resumed subagents'} the rule of thumb is ${heuristic}; decide on more than one session)` : ''}; set it yourself (settings subagentPromptCacheTtl, or CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL) - the plugin sets it only where a rule asks for it (ttl.session: the standard profile's rule with agent teams on; ttl.main) and never over a value you set`,
      data: `replay of ${replay.agents} agent${replay.agents === 1 ? '' : 's'}: all-5m ${usd(replay['5m'])} (${replay.misses['5m']} misses) vs all-1h ${usd(replay['1h'])} (${replay.misses['1h']} misses) for cache reads and writes; writes seen: 5m ${ttlSeen['5m']}, 1h ${ttlSeen['1h']} requests`,
    });
  }
  const lp = lc.lapses || null;
  if (lp && lp.wakes > 0 && lp.wakeUsd !== null && lp.successorUsd !== null && lp.wakeUsd > lp.successorUsd) {
    advice.push({
      topic: 'lapse',
      text: 'wakes of idle agents whose cache had lapsed cost more than successors started from a handoff would have: declare a handoff file in spawn prompts ("Handoff file: <path>"), follow the stale-wake lines, or turn refuse-once on (/usage-saver:profile set resume.refuseOnce true)',
      data: `${lp.wakes} lapsed wakes wrote ${num(lp.wakeRewritten)} tokens again, ${usd(lp.wakeUsd)} over a cache hit, vs ${usd(lp.successorUsd)} for successors (80k each); the mod gave ${ad.staleWake} stale-wake lines and ${ad.refused} refusals`,
    });
  }
  const above = lc.ctxBands ? lc.ctxBands.above400kShare : null;
  if (typeof above === 'number' && above > 0.1) {
    advice.push({
      topic: 'rotate',
      text: 'many requests ran above 400k tokens of context: start the next unit of work of a long agent in a successor at a turn boundary (rotate.adviceAtContext gives a line for it; the 433k window is the backstop)',
      data: `${pct(above)} of requests above 400k`,
    });
  }
  if (prefix.main && prefix.main.median > 40000 && !dietSum.deferred.length) {
    advice.push({ topic: 'prefix', text: 'the main session started with a large prefix and no tool deferral (tool search off, the safe profile or your own prefix.toolDiet)', data: `main first request ${num(prefix.main.median)} tokens` });
  }
  return { session: rep.sessionId, sessions: rep.sessions, source: rep.source, totals: rep.totals, prefix, diet: dietSum, window, windowSeen, switches, respected, ttlSeen, replay, lifecycle: { lapses: lp, above400kShare: above, compactions: lc.compactions ? { transcript: lc.compactions.transcript, byTrigger: lc.compactions.byTrigger } : null }, advice: ad, recommendations: advice, notes: rep.notes || [], ...(rep.opportunity ? { opportunity: rep.opportunity } : {}) };
}

// The sections of what could still be recovered (never a saving; estimates with their range, n/a where a model has no price): each
// only where its facts have data, each with a `data:` line of counts.
export function opportunitySections(opp) {
  if (!opp || !opp.facts) return [];
  const f = opp.facts;
  const out = [];
  const byCheck = (list, check) => (list || []).find((r) => r.check === check);
  const section = (title, rows, data) => {
    out.push('', `${title}:`);
    for (const r of rows) {
      out.push(`  ${r.detail}`);
      if (r.fix) out.push(`    to change: ${r.fix}`);
    }
    out.push(`  data: ${data}`);
  };
  if (f.idle && f.idle.qualifying > 0) section('Idle compaction', [byCheck(opp.rows, 'idle compaction')].filter(Boolean), `${f.idle.qualifying} long breaks, ${f.idle.fired} with a compaction, ${f.idle.unfired} without, ${f.idle.unpriced} without a price; minimum context ${num(f.idle.minTokens)} tokens`);
  if (f.ttl && (f.ttl.count > 0 || f.ttl.longToolCalls.count > 0)) {
    const r = byCheck(opp.rows, 'cache lifetime');
    const tool = f.ttl.longToolCalls.count > 0 ? [{ detail: `${f.ttl.longToolCalls.count} request${f.ttl.longToolCalls.count === 1 ? '' : 's'} came back after a tool call longer than the cache lifetime in force${f.ttl.longToolCalls.rewriteUsd !== null ? ` and wrote the context again (about ${usd(f.ttl.longToolCalls.rewriteUsd)}, estimate)` : ''}` }] : [];
    section('Cache lifetime and long tool calls', [...(r ? [r] : []), ...tool], `${f.ttl.requests5m} main-loop requests on a 5-minute cache, ${f.ttl.count} came back after more than 5 minutes, ${f.ttl.longToolCalls.count} after a long tool call`);
  }
  const settings = (opp.rows || []).filter((r) => ['tool search', 'prompt caching', 'auto-compaction', 'output caps'].includes(r.check));
  if (settings.length) section('Settings that cost money', settings, `${settings.length} setting${settings.length === 1 ? '' : 's'}: ${settings.map((r) => r.check).join(', ')}`);
  if (f.start && f.start.sessions > 0) section('Start prefix', [byCheck(opp.info, 'start prefix')].filter(Boolean), `${f.start.sessions} main sessions, median ${num(f.start.medianTokens)} tokens, largest ${num(f.start.maxTokens)}`);
  if (f.cold && f.cold.returns > 0) section('Cold returns', [byCheck(opp.info, 'cold returns')].filter(Boolean), `${f.cold.returns} returns after the cache lapsed, ${f.cold.cheaperAtOnce} where compacting first was cheaper, ${f.cold.unpriced} without a price`);
  if (f.sessionLength) section('Session length', [{ detail: f.sessionLength }], `largest context ${num(f.start && f.start.maxContext)} tokens`);
  if (f.headless && f.headless.withPrevious > 0) section('Headless runs', [byCheck(opp.info, 'headless runs')].filter(Boolean), `${f.headless.runs} runs, ${f.headless.under4} under 4 minutes after the previous one, ${f.headless.from4to60} from 4 to 60, ${f.headless.over60} over 60`);
  return out;
}

export function formatAudit(a) {
  const L = [];
  const t = a.totals || {};
  L.push(`usage-saver audit: session ${a.session || (a.sessions || []).join(', ')} (${Object.values(a.source || {}).join(', ') || 'no source'}) - ${num(t.requests)} requests, est. ${usd(t.usd)}`);
  L.push('');
  L.push('Prefix (first request of each loop, tokens):');
  for (const [kind, p] of Object.entries(a.prefix)) L.push(`  ${kind}: ${p.loops} loop${p.loops === 1 ? '' : 's'}, median ${num(p.median)}, largest ${num(p.max)}`);
  if (!Object.keys(a.prefix).length) L.push('  no requests');
  L.push(`  tool-pool diet: ${a.diet.loops} loops decided; deferred ${a.diet.deferred.join(', ') || 'none'}; removed ${a.diet.removed.join(', ') || 'none'}; listing names-only for ${a.diet.namesOnly}; about ${num(a.diet.estSavedTokens)} tokens kept out of first requests (estimate)`);
  L.push('');
  L.push('Window and cache lifetime in force:');
  const sw = Object.entries(a.switches || {});
  L.push(`  set by the plugin at session start: ${sw.length ? sw.map(([k, v]) => `${k}=${v}`).join(', ') : 'nothing recorded'}${a.window ? `; window read back ${num(a.window.tokens)} (${a.window.source || '?'})` : ''}`);
  if (!a.window && a.windowSeen) L.push(`  compaction window: not set by the plugin; Claude Code's: ${num(a.windowSeen.tokens)} (${a.windowSeen.source || '?'})`);
  if (a.respected.length) L.push(`  yours, left alone: ${a.respected.map((r) => `${r.name}${r.value !== undefined && r.value !== null ? `=${r.value}` : ''} (${r.source || '?'})`).join(', ')}`);
  L.push(`  agent requests writing at 5m: ${a.ttlSeen['5m']}, at 1h: ${a.ttlSeen['1h']}`);
  const r = a.replay;
  L.push(`  replay of ${r.agents} agent${r.agents === 1 ? '' : 's'} (cache reads and writes only): all-5m ${usd(r['5m'])}, ${r.misses['5m']} misses · all-1h ${usd(r['1h'])}, ${r.misses['1h']} misses${r.unpriced ? ` · ${r.unpriced} unpriced requests left out` : ''}`);
  for (const x of r.rows.slice(0, 8)) L.push(`    ${String(x.name || x.agent).slice(0, 24)} (${x.kind || '?'}, ${x.requests} req): 5m ${usd(x.usd5m)} / 1h ${usd(x.usd1h)}`);
  L.push('');
  L.push('Lifecycle:');
  const lp = a.lifecycle.lapses;
  if (lp) L.push(`  cache lapses ${lp.count} (wakes of an idle agent ${lp.wakes}${lp.returns > 0 ? `, your returns after the cache lapsed ${lp.returns}` : ''}): ${num(lp.rewritten)} tokens written again, ${usd(lp.usd)} over a hit${lp.wakes > 0 ? `; the wakes ${usd(lp.wakeUsd)} vs ${usd(lp.successorUsd)} for successors` : ''}${lp.returns > 0 ? `; your returns ${usd(lp.returnUsd)}` : ''}`);
  L.push(`  requests above 400k: ${pct(a.lifecycle.above400kShare)}${a.lifecycle.compactions ? ` · compactions ${a.lifecycle.compactions.transcript}` : ''}`);
  const ad = a.advice;
  L.push(`  advice given: stale-wake ${ad.staleWake} · refusals ${ad.refused} (then: ${Object.entries(ad.followups).map(([k, v]) => `${k} ${v}`).join(', ') || '-'}) · notes ${ad.notesQueued}/${ad.notes} · before-lapse ${ad.beforeLapse} · rotate ${ad.rotate} · spawn-size ${ad.spawnSize} · handoff files ${ad.handoffDeclared}, successor prompts printed ${ad.handoffCommand}`);
  L.push(...opportunitySections(a.opportunity));
  L.push('');
  L.push('Advice:');
  if (!a.recommendations.length) L.push('  none: nothing in this session crosses an advice threshold');
  for (const x of a.recommendations) {
    L.push(`  - ${x.text}`);
    L.push(`    data: ${x.data}`);
  }
  for (const n of a.notes) L.push(`note: ${n}`);
  return L.join('\n');
}

export async function main(argv = process.argv.slice(2), env = process.env, readStdinText = () => fs.readFileSync(0, 'utf8')) {
  let args = parseArgs(argv);
  if (args.argsStdin && !args.errors.length) {
    let words;
    try {
      words = splitArgs(readStdinText().replace(/\r?\n$/, ''));
    } catch (e) {
      console.error(`usage-saver audit: ${e.message}\n${USAGE}`);
      return 1;
    }
    args = parseArgs([...argv.filter((x) => x !== '--args-stdin'), ...words]);
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  if (args.errors.length) {
    console.error(args.errors.join('\n') + '\n' + USAGE);
    return 1;
  }
  const rep = await stats.buildReport({ ...stats.parseArgs([]), ...args, keepRequests: true }, env);
  if (rep.error) {
    console.error(`usage-saver audit: ${rep.error}`);
    return 1;
  }
  let prices = null;
  try {
    const io = await import('../lib/node-io.mjs');
    const lc = io.loadConfig({ dataDir: rep.eventDirs[0], env });
    // WP5 round 6a: the effective table (the user's entries and the data folder's validated cards over the shipped one)
    const mc = await import('../lib/modelcard.mjs');
    prices = mc.withCards(lc.config, lc.explicit || {}, stats.cardsOf(rep.eventDirs[0]), { now: Date.now(), ccVersion: null }).stats.pricesPerMTok;
  } catch (e) {
    prices = null;
  }
  const a = buildAudit(rep, prices);
  let text = args.json ? JSON.stringify(a, null, 2) : formatAudit(a);
  if (args.fallback && !args.json) text += `\nnote: the fallback of /usage-saver:audit (the mod is not loaded): this session's audit only. In a terminal: node ${path.join(path.dirname(fileURLToPath(import.meta.url)), 'audit.mjs')} --help`;
  console.log(text);
  return 0;
}

// The TTL advice of a ledger view, for the agents table (same rule as the audit's heuristic).
export const ttlAdviceOfRows = ledger.ttlAdvice;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => (process.exitCode = code));
}

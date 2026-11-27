// Shared driver of the two WP7 W5 test files (v050-wp7-hints, v050-wp7-price-step): the real mod with the fake engine, an
// interactive Haiku 5.5 session whose requests are sized by their prompt. The clock is injected (`T.now`): nothing races
// real time. Haiku 5.5's seed price: 0.1 USD per million input tokens up to 100,000 prompt tokens, 0.5 above (five times).
import * as mod from '../hooks/mod.mjs';
import * as mc from '../lib/modelcard.mjs';
import { fake, capture, runStart, modLines } from './mod-fake.mjs';

export const T0 = Date.parse('2026-11-24T10:00:00Z');
export const DAY = 86400000;
export const HAIKU = 'claude-haiku-5-5';
export const STATE_FILE = '/data/hints/state.json';
export const ENV = { USAGE_SAVER_DATA_DIR: '/data', HOME: '/hm/u' };
export const INTERACTIVE = Object.freeze({ cwd: '/w', surface: 'terminal', isInteractive: true });
export const HEADLESS = Object.freeze({ cwd: '/w', surface: null, isInteractive: false });
export const settle = () => new Promise((r) => setTimeout(r, 25));

// A small figure budget, so a request of a few tens of thousands of tokens can show the line (the default is 0.50 USD).
export const LOW = { hints: { minUsd: 0.01 } };

export function setup({ model = HAIKU, config = null, files = {}, ui = true, env = {}, ...rest } = {}) {
  const T = { now: T0 };
  const st = mod.resetForTest(() => T.now);
  const { hooks } = capture();
  const all = { ...files };
  if (config) all['/data/config.json'] = JSON.stringify({ version: 2, ...config });
  const f = fake({ model, files: all, ui, env: { ...ENV, ...env }, ...rest });
  return { st, hooks, f, T, model };
}
export const start = (s, e = INTERACTIVE) => runStart(s.hooks, s.f.$, e);

// One main-loop request whose prompt is `prompt` tokens (all of it plain input) and whose answer has no output.
export async function request(s, { prompt, model = s.model, agentId, usage = null } = {}) {
  const e = Object.freeze({ turnId: `t${s.T.now}`, index: 0, model, effort: 'medium', messageCount: 3, ...(agentId ? { agentId } : {}) });
  const result = { stopReason: 'end_turn', usage: usage || { input_tokens: prompt, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, toolUses: [] };
  const g = s.hooks['turn.step'](s.f.$, e, async function* (x) {
    return result;
  });
  let r;
  do r = await g.next();
  while (!r.done);
  await settle();
  return { sent: result, returned: r.value };
}
export const submit = async (s, text = 'next') => {
  const e = Object.freeze({ text });
  const returned = await s.hooks['prompt.submit'](s.f.$, e, async (x) => x);
  await settle();
  return returned;
};
export const compactManual = async (s, trigger = 'manual') => {
  const returned = await s.hooks['session.compact'](s.f.$, Object.freeze({ messages: [], trigger }), async () => ({ messages: [] }));
  await settle();
  return returned;
};
export const endSession = async (s, reason = 'exit') => {
  await s.hooks['session.end'](s.f.$, Object.freeze({ sessionId: 'sess-1', reason }), async (x) => x);
  await settle();
};

export const hintEvents = (s, action) => modLines(s.st, s.f.written).filter((x) => x.component === 'hint' && (action === undefined || x.action === action));
export const stateOf = (s) => (s.f.written[STATE_FILE] === undefined ? null : JSON.parse(s.f.written[STATE_FILE]));
export const shownLines = (s) => s.f.statuses.filter((t) => typeof t === 'string');

// A validated learned card of Haiku 5.5 with a learned step: prices equal to the seed's, step in [95,000, 105,000] at 5x.
export function learnedStepCard(key = HAIKU) {
  const ctx = { now: T0, ccVersion: '2.1.330' };
  const prices = { in: 0.1, w5: 0.125, w1: 0.2, cr: 0.01, out: 0.5 };
  const c = mc.emptyCard(key, ctx);
  c.card = { ...prices, fit: 'tied', status: 'validated', source: 'cc-cost', n: 5, maxResidual: 1e-15, inferred: ['w5'], validatedAt: T0, ccVersion: '2.1.330', fitMaxPrompt: 40000 };
  c.class = { value: mc.classOf(prices.cr / prices.in), readShare: prices.cr / prices.in, at: T0 };
  c.ccKnows = { window: true, price: true, label: true };
  c.step = { lo: 95000, hi: 105000, factor: 5, n: 2 };
  return { [`/data/models/${mc.cardFileName(key)}`]: mc.serializeCard(c) };
}

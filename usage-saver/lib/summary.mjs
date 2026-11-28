// The cost model of a native compaction summary: ONE place, used by the counterfactual replay (`stats --vs-off`) and by the
// advice rows (what an idle compaction or a compaction at a cold return would cost), so the two cannot disagree. Pure.
//
// A native summary request sends the context (read from the cache) plus about 7,300 uncached input tokens and writes the
// summary. Its size was fitted offline on 317 compaction boundaries: 127 real ones (long sessions) and 190 synthetic test
// runs (small contexts, small summaries). The CENTRAL uses the fit on the 127 real boundaries alone, at 2.64 characters per
// token, times 2 for thinking tokens (a thinking-heavy model bills them as output). The cheap end of the range is the fit on
// all 317 (it mixes in the synthetic runs) at 3.0 characters per token with no thinking: it agrees with a live measurement
// on a model at a medium effort level. The dear end is 19,250 output tokens at any size (one billed figure of a real
// compaction on a thinking-heavy session), and never below the central at that size (above about 920,000 tokens of
// context the central is the larger). Characters = a x pre^b.
export const SUMMARY_IN = 7300;
export const REAL_BOUNDARIES = 127; // the real compaction boundaries the central fit rests on
export const SUMMARY_DEAR = 19250; // the dear end of the range, output tokens (at any size where the central is smaller)
export const SUMMARY_FIT_REAL = Object.freeze({ a: 160.292, b: 0.369 });
export const SUMMARY_FIT_MIXED = Object.freeze({ a: 9.701, b: 0.572 });

// The summary parameters of the central and of the two ends of the range (the parts of a replay parameter set `P` that
// `summaryOutAt` reads).
export const SUMMARY_CENTRAL = Object.freeze({ sumFit: SUMMARY_FIT_REAL, sumCpt: 2.64, sumThink: 2, summaryFixed: null });
export const SUMMARY_CHEAP = Object.freeze({ sumFit: SUMMARY_FIT_MIXED, sumCpt: 3.0, sumThink: 1, summaryFixed: null });
export const SUMMARY_DEAR_END = Object.freeze({ ...SUMMARY_CENTRAL, summaryFixed: SUMMARY_DEAR });

const fitOut = (pre, P) => Math.round(((P.sumFit.a * Math.pow(Math.max(0, pre), P.sumFit.b)) / P.sumCpt) * P.sumThink);

// Output tokens of the summary of a context of `pre` tokens under the parameters `P`. A fixed figure (the dear end) is never
// below the central's figure at that size.
export function summaryOutAt(pre, P) {
  if (Number.isFinite(P.summaryFixed)) return Math.max(P.summaryFixed, fitOut(pre, SUMMARY_CENTRAL));
  return fitOut(pre, P);
}

// The three figures at one size: { cheap, central, dear }.
export function summaryOutRange(pre) {
  return { cheap: summaryOutAt(pre, SUMMARY_CHEAP), central: summaryOutAt(pre, SUMMARY_CENTRAL), dear: summaryOutAt(pre, SUMMARY_DEAR_END) };
}

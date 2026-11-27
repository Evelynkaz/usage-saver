// 0.5.0 WP4: the knobs that legitimately differ from 0.4.6 (each with its work package), the exact threshold transitions
// WP3 made, and the source-name map; the golden comparison in v050-wp4-grid.test.mjs reads them from here.
// tools/pack-compare.test.mjs asserts they equal the comparison tool's own EXCLUDED, EXCLUDED_PREFIXES, SOURCE_MAP and
// ALLOWED_TRANSITIONS (the tool lives outside the plugin folder).
export const EXCLUDED = {
  'window.tokens': 'WP3 R3.1',
  'prefix.agentConnectors': 'WP2 R2.2',
};
export const EXCLUDED_PREFIXES = ['effort.'];
export const SOURCE_MAP = {};
const THRESHOLDS = ['resume.warmAdviceMinContext', 'rotate.adviceAtContext', 'rotate.noteAtContext'];
export const ALLOWED_TRANSITIONS = [
  { knobs: THRESHOLDS, from: { values: [400000, [400000]], sources: ['standard:v040-levers', 'standard:rotate-long-agents'] }, to: { values: [null], sources: ['default', 'standard:base'] }, why: 'WP3 thresholds left STANDARD' },
  { knobs: THRESHOLDS, from: { values: [null], sources: ['constraint:safe'] }, to: { values: [null], sources: ['default', 'standard:base'] }, why: 'WP3 thresholds left STANDARD (safe)' },
];

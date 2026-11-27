// hard-rule, F1: a leftover decision file saying `high` (saved by the removed effort governor, 0.4.6 or earlier, or
// 0.2.1 whose default was lean) changes nothing: every shipped configuration passes every request through by
// identity. Matrix: hard-rule-matrix.mjs.
import { test } from 'node:test';
import { PRESETS, driveMatrix } from './hard-rule-matrix.mjs';

for (const preset of PRESETS) {
  test(`turn.step and agent.spawn pass every request through by identity: ${preset.name}, with a decision file saying high`, async () => {
    await driveMatrix(preset, 'decision file');
  });
}

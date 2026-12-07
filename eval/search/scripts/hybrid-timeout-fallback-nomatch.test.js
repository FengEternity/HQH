'use strict';

const assert = require('assert');
const { classifyRun, pairLists } = require('./hybrid-timeout-fallback-nomatch');

const cards = [
  { query: '导线', executed: true, cards: [{ id: 'a' }, { id: 'b' }] },
  { query: '测量', executed: true, cards: [{ id: 'c' }] },
];
const timeout = {
  reason: 'TIMEOUT',
  stages: [{ phase: 'model_request', turn: 2, outcome: 'TIMEOUT' }],
  tool_calls: cards,
  traces: [],
  acceptedIds: [],
  status: 'FAILED',
  rankedBy: '',
};
assert.strictEqual(classifyRun(timeout).trigger, 'timeout');
const timed = pairLists(timeout, [], []);
assert.deepStrictEqual(timed.experiment_top15, ['a', 'c', 'b']);
assert.strictEqual(timed.empty_to_nonempty, true);
assert.deepStrictEqual(timed.added_to_nonempty, []);

const fragment = {
  reason: 'TOOL_ERROR',
  stages: [{ phase: 'model_request', turn: 2, outcome: 'OK' }],
  tool_calls: cards,
  traces: [{ content: '<tool_call:1>find_videos' }],
  acceptedIds: [],
  status: 'FAILED',
  rankedBy: '',
};
assert.strictEqual(classifyRun(fragment).trigger, 'tool_fragment');

const legalEmpty = {
  reason: 'OK_EMPTY',
  stages: [{ phase: 'model_request', turn: 2, outcome: 'OK' }],
  tool_calls: [{ query: '导线', executed: true, cards: [] }],
  traces: [{ content: '[]' }],
  acceptedIds: [],
  status: 'OK',
  rankedBy: '',
};
assert.strictEqual(classifyRun(legalEmpty).apply, false);
const kept = pairLists(legalEmpty, [{ video_id: 'z', rank: 1 }], []);
assert.deepStrictEqual(kept.control_top15, ['z']);
assert.deepStrictEqual(kept.experiment_top15, ['z']);
assert.strictEqual(kept.first_changed, false);

console.log('ok');

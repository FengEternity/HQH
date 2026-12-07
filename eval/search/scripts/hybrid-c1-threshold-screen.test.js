'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { groupPlateaus, idealMetrics, recoverLlmExtra } = require('./hybrid-c1-threshold-screen');

test('短融合列表可以确定新增候选，满列表且另有卡片则不能', () => {
  const short = recoverLlmExtra({
    reason: 'OK_NONEMPTY',
    triggered: false,
    shadow_top15: ['a', 'new'],
    calls: [{ executed: true, video_ids: ['a', 'new', 'hidden'] }],
  }, ['a'], ['b']);
  assert.equal(short.ok, true);
  assert.deepEqual(short.extra, ['new']);
  const full = recoverLlmExtra({
    reason: 'OK_NONEMPTY',
    triggered: false,
    shadow_top15: Array.from({ length: 15 }, (_, index) => `v${index}`),
    calls: [{ executed: true, video_ids: ['v0', 'hidden'] }],
  }, [], []);
  assert.equal(full.ok, false);
  assert.deepEqual(full.possible, ['hidden']);
  const fallback = recoverLlmExtra({
    triggered: true,
    fallback_ids: ['a', 'c'],
  }, ['a'], ['b']);
  assert.deepEqual(fallback.extra, ['c']);
});

test('相同候选池的断点合成一个区间，变化点归下一档', () => {
  const rows = [
    { threshold: 0.6, same_pool_as_previous: false, signature: 'a', metrics: {}, pools: [] },
    { threshold: 0.55, same_pool_as_previous: true, signature: 'a', metrics: {}, pools: [] },
    { threshold: 0.52, same_pool_as_previous: false, signature: 'b', metrics: {}, pools: [] },
  ];
  const grouped = groupPlateaus(rows);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].high, 0.6);
  assert.equal(grouped[0].low, 0.52);
  assert.equal(grouped[0].closed_low, false);
  assert.equal(grouped[1].high, 0.52);
  assert.equal(grouped[1].closed_low, true);
});

test('理想上限按相关视频在前、返回长度不变计算', () => {
  const metrics = idealMetrics([
    {
      expected_match: 'Yes',
      pool: ['u', 'r', 's'],
      goldRows: [{ video_id: 'r', final_grade: 3 }],
    },
    {
      expected_match: 'No',
      pool: ['x'],
      goldRows: [],
    },
  ]);
  assert.equal(metrics.recall, 1);
  assert.equal(metrics.precision, 1 / 3);
  assert.equal(metrics.nomatch_nonempty, 1);
});

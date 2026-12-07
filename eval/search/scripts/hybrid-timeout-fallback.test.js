'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { fallbackCandidates } = require('./hybrid-timeout-fallback');

test('轮流取卡，跳过空查询和重复编号，最多三个', () => {
  const picked = fallbackCandidates([
    { executed: false, video_ids: ['skip'] },
    { executed: true, video_ids: [] },
    { executed: true, video_ids: ['a', 'b', 'c'] },
    { executed: true, video_ids: ['b', 'd'] },
  ], 3);
  assert.deepEqual(picked, ['a', 'b', 'd']);
});

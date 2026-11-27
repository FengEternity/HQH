'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { llmExtra, samePermutation } = require('./hybrid-c1-pair-precheck');

test('方案一不带入回退卡片，方案二使用已保存的回退', () => {
  const run = {
    triggered: true,
    reason: 'TIMEOUT',
    fallback_ids: ['z'],
    calls: [{ executed: true, video_ids: ['z'] }],
  };
  assert.deepEqual(llmExtra(run, [], [], false).extra, []);
  assert.deepEqual(llmExtra(run, [], [], true).extra, ['z']);
  assert.equal(samePermutation(['b', 'a'], ['a', 'b']), true);
  assert.equal(samePermutation(['a'], ['a', 'b']), false);
});

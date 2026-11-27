'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  GOAL_HEX,
  auditSavedHashes,
  bucketOf,
  estimateTokens,
  fitLine,
  goalThreshold,
  idealOrder,
  requestClass,
  schemaCovers,
} = require('./hybrid-threshold-pool-precheck');

test('达标档是保存的 float64', () => {
  assert.equal(Buffer.from(GOAL_HEX, 'hex').readDoubleBE(0), goalThreshold());
  assert.equal(goalThreshold().toFixed(6), '0.518092');
});

test('理想排序把高等级放在前面且不删除候选', () => {
  const gold = [
    { video_id: 'b', final_grade: 2 },
    { video_id: 'a', final_grade: 3 },
  ];
  assert.deepEqual(idealOrder(['c', 'b', 'a'], gold), ['a', 'b', 'c']);
});

test('只有池子或顺序变化才需要新请求', () => {
  assert.equal(requestClass({
    ids: [], historicalIds: [], rebuiltHash: '', historicalHash: '', promptOk: true, schemaOk: true, metadataOk: true,
  }), 'skip_empty');
  assert.equal(requestClass({
    ids: ['a'], historicalIds: ['a'], rebuiltHash: 'h', historicalHash: 'h', promptOk: true, schemaOk: true, metadataOk: true,
  }), 'reuse');
  assert.equal(requestClass({
    ids: ['a', 'b'], historicalIds: ['a'], rebuiltHash: 'n', historicalHash: 'h', promptOk: true, schemaOk: true, metadataOk: true,
  }), 'new');
  assert.equal(requestClass({
    ids: ['a'], historicalIds: ['a'], rebuiltHash: 'n', historicalHash: 'h', promptOk: true, schemaOk: true, metadataOk: true,
  }), 'blocked_metadata');
});

test('Schema 的编号顺序与输入一致', () => {
  assert.equal(schemaCovers(['b', 'a']), true);
  assert.equal(bucketOf(0), '0');
  assert.equal(bucketOf(15), '1-15');
  assert.equal(bucketOf(16), '>15');
});

test('正式输入哈希可以原样重建', () => {
  const audit = auditSavedHashes();
  assert.equal(audit.ok, true, audit.reason);
});

test('费用拟合不把缺样本当成零元', () => {
  const fit = fitLine([{ x: 2, y: 10 }, { x: 4, y: 18 }]);
  assert.equal(estimateTokens(fit, 3), 14);
  assert.equal(estimateTokens(null, 3), null);
});

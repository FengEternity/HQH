'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { loadTables } = require('./rag-baseline');
const { loadFrozenPrompt } = require('./hybrid-official-common');
const { rerankPool } = require('./hybrid-official-c2');
const { loadFieldCatalog } = require('./hybrid-threshold-pool-precheck');
const {
  checkFrozenPlan,
  hitFlips,
  preflight,
  relevantMoves,
} = require('./hybrid-threshold-pool-compare');

test('冻结计划是 7、20、93', () => {
  const dir = path.join(__dirname, '../datasets/120data/hybrid/threshold-pool-precheck');
  const pools = JSON.parse(fs.readFileSync(path.join(dir, 'pools.json'), 'utf8'));
  const plan = JSON.parse(fs.readFileSync(path.join(dir, 'request-plan.json'), 'utf8'));
  assert.deepEqual(checkFrozenPlan(pools, plan), []);
});

test('120 条冻结候选的文本和哈希都能对上', () => {
  const dir = path.join(__dirname, '../datasets/120data/hybrid/threshold-pool-precheck');
  const pools = JSON.parse(fs.readFileSync(path.join(dir, 'pools.json'), 'utf8'));
  const tables = loadTables();
  const queries = new Map(tables.queries.map((query) => [query.query_id, query]));
  const { catalog, conflicts } = loadFieldCatalog();
  assert.equal(conflicts.length, 0);
  const prompt = loadFrozenPrompt();
  for (const row of pools) {
    const reason = preflight(row, queries.get(row.query_id).query, catalog, prompt);
    assert.equal(reason, '', reason);
  }
});

test('首条变化和相关视频进退按对照计算', () => {
  const flips = hitFlips(new Map([['Q001', 0], ['Q002', 1]]), new Map([['Q001', 1], ['Q002', 0]]));
  assert.deepEqual(flips.miss_to_hit, ['Q001']);
  assert.deepEqual(flips.hit_to_miss, ['Q002']);
  assert.deepEqual(relevantMoves(['a', 'b'], ['b', 'c']), { entered: ['c'], dropped: ['a'] });
});

test('C2 失败只发一次请求', async () => {
  let calls = 0;
  const saved = await rerankPool({
    pool: {
      query_id: 'Q000',
      query: '查询',
      expected_match: 'Yes',
      candidate_ids: ['a'],
      candidates: [{ id: 'a', title: '甲', brand: '', model: '', tags: '', intro: '' }],
      metadata_source: 'test',
    },
    transport: async () => {
      calls += 1;
      return { status: 503, headers: {}, json: { message: 'busy' }, text: '', requestId: '' };
    },
    goldRows: [{ video_id: 'a', final_grade: 3 }],
    maxAttempts: 1,
  });
  assert.equal(calls, 1);
  assert.equal(saved.status, 'FAILED');
  assert.equal(saved.request_count, 1);
  assert.equal(saved.metrics.end_to_end.recall, 0);
  assert.equal(saved.metrics.technical_failure, true);
});

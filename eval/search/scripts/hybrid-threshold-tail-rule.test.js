'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { applyTail, stratify, SPLIT_SEED } = require('./hybrid-threshold-tail-rule');

test('尾部不足 m 时不截，整段可裁时保留第一条', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const eligible = (id) => id === 'c' || id === 'd' || id === 'a';
  assert.deepEqual(applyTail(ids, eligible, 3), ids);
  assert.deepEqual(applyTail(ids, eligible, 2), ['a', 'b']);
  assert.deepEqual(applyTail(['a', 'b', 'c'], (id) => id !== 'none', 1), ['a']);
  assert.deepEqual(applyTail(ids, eligible, 0), ids);
});

test('同一批查询的划分可重复且互斥', () => {
  const records = [];
  for (let index = 1; index <= 30; index += 1) {
    records.push({
      query_id: `Q${String(index).padStart(3, '0')}`,
      query_type: ['DIRECT', 'NATURAL_LANGUAGE', 'SEMANTIC_REWRITE'][index % 3],
      cohort: index % 5 === 0 ? 'nomatch' : (index % 4 === 0 ? 'added' : 'kept'),
      expected_match: index % 5 === 0 ? 'No' : 'Yes',
    });
  }
  const once = stratify(records, SPLIT_SEED);
  const twice = stratify(records, SPLIT_SEED);
  assert.deepEqual(once, twice);
  assert.equal(new Set(once.map((row) => row.query_id)).size, 30);
  assert.ok(once.some((row) => row.split === 'validation'));
  assert.ok(once.some((row) => row.split === 'development'));
});

'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const test = require('node:test');
const {
  appearingOpinions,
  classifyTrace,
  decisionTable,
  observe,
  recallBudget,
  simulations,
  verifyKnown,
  REQUEST_CAP,
} = require('./hybrid-timeout-shadow');

test('六类轨迹和无法判定的触发符合规则', () => {
  const rows = new Map(simulations().map((row) => [row.name, row]));
  assert.equal(rows.get('正常返回').triggered, false);
  assert.equal(rows.get('合法空名单').triggered, false);
  assert.equal(rows.get('合法空名单').empty_to_nonempty, false);
  assert.equal(rows.get('确认超时有卡片').triggered, true);
  assert.equal(rows.get('确认超时有卡片').empty_to_nonempty, true);
  assert.equal(rows.get('确认超时有卡片').shadow.hit10, 1);
  assert.deepEqual(rows.get('确认超时有卡片').fallback_ids, ['rel', 'other', 'plain']);
  assert.equal(rows.get('确认超时无卡片').triggered, false);
  assert.equal(rows.get('非确认阶段超时').bucket, 'timeout_before_confirmation');
  assert.equal(rows.get('确认格式失败').bucket, 'format_failure');
  assert.equal(rows.get('确认格式失败').triggered, false);
  assert.equal(rows.get('无法判定').bucket, 'undetermined');
  assert.equal(rows.get('无法判定').triggered, false);
  assert.equal(rows.get('无匹配空变非空').empty_to_nonempty, true);
  assert.equal(rows.get('无匹配空变非空').shadow.relevant, 0);
  assert.equal(rows.get('原本非空').diff.displaced_relevant.length, 0);
  assert.ok(rows.get('原本非空').diff.added_unlabeled.length > 0);
});

test('实时阶段记录也能区分确认超时', () => {
  const base = {
    reason: 'TIMEOUT',
    tool_calls: [
      { query: '甲', executed: true, cards: [{ id: 'a' }] },
      { query: '乙', executed: true, cards: [{ id: 'b' }] },
      { query: '丙', executed: true, cards: [] },
    ],
  };
  assert.equal(classifyTrace(Object.assign({}, base, {
    stages: [{ phase: 'model_request', outcome: 'TIMEOUT' }],
  })).bucket, 'timeout_with_cards');
  assert.equal(classifyTrace({
    reason: 'TIMEOUT',
    tool_calls: [{ query: '甲', executed: true, cards: [{ id: 'a' }] }],
    stages: [{ phase: 'model_request', outcome: 'TIMEOUT' }],
  }).bucket, 'undetermined');
});

test('决策主表把历史案例留在分母里，并保留人工意见', () => {
  const yesEmpty = observe({
    queryId: 'Q002',
    expectedMatch: 'Yes',
    keywordHits: [],
    vectorHits: [],
    goldRows: [{ video_id: 'rel', video_title: '相关', final_grade: 3 }],
    trace: {
      reason: 'TIMEOUT',
      tool_queries: [
        { query: '甲', executed: true, video_ids: ['rel'] },
        { query: '乙', executed: true, video_ids: ['37138adf6aa900e00235378612b8a0e1'] },
        { query: '丙', executed: true, video_ids: [] },
      ],
      turns: [{ turn: 1, outcome: 'OK' }, { turn: 2, outcome: 'TIMEOUT' }],
    },
  });
  const yesKept = observe({
    queryId: 'Q031',
    expectedMatch: 'Yes',
    keywordHits: [{ video_id: 'old', video_title: '原有', rank: 1 }],
    vectorHits: [],
    goldRows: [{ video_id: 'old', video_title: '原有', final_grade: 3 }],
    trace: { reason: 'OK_NONEMPTY', accepted_ids: ['old'], tool_queries: [] },
  });
  const noMatch = observe({
    queryId: 'Q077',
    expectedMatch: 'No',
    keywordHits: [],
    vectorHits: [],
    goldRows: [],
    trace: {
      reason: 'OK_EMPTY',
      accepted_ids: [],
      tool_queries: [],
    },
  });
  const table = decisionTable([yesEmpty, yesKept, noMatch]);
  assert.equal(table.yes_queries, 2);
  assert.equal(table.control.precision_defined, 1);
  assert.equal(table.shadow.precision_defined, 2);
  assert.equal(table.both_nonempty.queries, 1);
  assert.deepEqual(table.known_cases_in_denominator, ['Q002']);
  assert.equal(table.no_match.triggered, 0);
  assert.equal(table.no_match.empty_to_nonempty, 0);
  assert.equal(appearingOpinions([yesEmpty]).length, 1);
  const budget = recallBudget(JSON.parse(fs.readFileSync(
    path.join(__dirname, '../datasets/120data/hybrid/timing-e2e-120/attempt-ledger.json'),
    'utf8',
  )));
  assert.equal(budget.recall_A.calls, 258);
  assert.equal(budget.recall_A.missing_usage, 42);
  assert.equal(budget.recall_A.list_price_cny, 0.377169);
  assert.equal(budget.recall_C1.calls, 256);
  assert.equal(budget.recall_C2.calls, 264);
  assert.equal(REQUEST_CAP, 840);
});

test('三条历史查询复现空返回到前十命中', () => {
  const checks = verifyKnown();
  assert.deepEqual(checks.map((row) => row.query_id), ['Q002', 'Q069', 'Q100']);
  assert.deepEqual(checks.map((row) => row.shadow.first_relevant_rank), [1, 1, 3]);
  for (const row of checks) {
    assert.equal(row.role, 'implementation_check');
    assert.equal(row.triggered, true);
    assert.equal(row.control.returned, 0);
    assert.equal(row.shadow.hit10, 1);
    assert.equal(row.model_calls_added_by_shadow, 0);
  }
  const seen = observe({
    keywordHits: [],
    vectorHits: [],
    goldRows: [],
    trace: { reason: 'OK_NONEMPTY', accepted_ids: ['a'], tool_calls: [] },
  });
  assert.deepEqual(seen.control_top15, ['a']);
  assert.deepEqual(seen.shadow_top15, ['a']);
});

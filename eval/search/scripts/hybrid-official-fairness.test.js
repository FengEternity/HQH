'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { gainAtLeastRelevant, gradeForScoring, scoreWindow } = require('./rag-baseline-v2-metrics');
const {
  buildE2ERecord,
  buildFixedRecord,
  c1PoolPlan,
  e2eViews,
  listPriceCny,
  ratePool,
  summaryDocument,
} = require('./hybrid-official-common');

const prompt = '冻结提示词只在本测试里充当输入，不请求模型。';

function videoMap() {
  return new Map(['a', 'n', 'low', 'zero'].map((id) => [id, {
    title: id,
    brandName: '',
    modelName: '',
    tags: [],
    intro: '',
  }]));
}

describe('未标注视频', () => {
  it('0 分、1 分和未标注视频的 gain 都是 0，2 分和 3 分才相关', () => {
    assert.equal(gradeForScoring(undefined), 0);
    assert.equal(gradeForScoring(null), 0);
    assert.equal(gainAtLeastRelevant(0), 0);
    assert.equal(gainAtLeastRelevant(1), 0);
    assert.equal(gainAtLeastRelevant(2), 3);
    assert.equal(gainAtLeastRelevant(3), 7);
    const scored = scoreWindow(
      [
        { video_id: 'missing' },
        { video_id: 'low' },
        { video_id: 'zero' },
        { video_id: 'rel3' },
      ],
      [
        { video_id: 'rel3', final_grade: 3 },
        { video_id: 'rel2', final_grade: 2 },
        { video_id: 'low', final_grade: 1 },
        { video_id: 'zero', final_grade: 0 },
      ],
    );
    assert.equal(scored.labels[0].gain, 0);
    assert.equal(scored.labels[1].gain, 0);
    assert.equal(scored.labels[1].relevance_grade, 1);
    assert.equal(scored.labels[2].gain, 0);
    assert.equal(scored.labels[3].gain, 7);
    assert.equal(scored.relevant, 1);
    assert.equal(scored.recall, 1 / 2);
    assert.equal(scored.precision, 1 / 4);
    assert.equal(scored.hitAt1, 0);
    assert.ok(scored.ndcg > 0 && scored.ndcg < 1);
  });
});

describe('A 组降级和 C1 整池重排', () => {
  it('主动召回失败仍保留双路 RRF，并单独统计降级数量', () => {
    const query = { query_id: 'Y1', query: '合成', expected_match: 'Yes' };
    const gold = [{ video_id: 'a', final_grade: 3 }];
    const fixed = buildFixedRecord({
      query,
      gold,
      candidateIds: ['a'],
      rrfOrder: ['a'],
      rating: { status: 'OK', reason: '', order: ['a'], input_sha256: 'b', call_count: 1, latency_ms: 5, list_price_estimate_cny: 0.1 },
    });
    const degraded = buildE2ERecord({
      query,
      gold,
      fixed,
      recall: { status: 'FAILED', reason: 'TIMEOUT', rankedBy: '', proposedIds: ['card'], traces: [] },
      keywordHits: [{ video_id: 'a', rank: 1 }],
      ragHits: [{ video_id: 'low', rank: 1 }],
      llmIds: [],
      c1Ids: ['a'],
      c1: fixed.B.rating,
      c1Reused: true,
      recallMs: 20,
      fuseMs: 1,
    });
    const full = buildE2ERecord({
      query: { query_id: 'Y2', query: '合成', expected_match: 'Yes' },
      gold,
      fixed,
      recall: { status: 'OK', reason: 'OK_NONEMPTY', rankedBy: 'model', proposedIds: ['n'], traces: [{ prompt_tokens: 10, completion_tokens: 2 }] },
      keywordHits: [{ video_id: 'a', rank: 1 }],
      ragHits: [],
      llmIds: ['n'],
      c1Ids: ['a', 'n'],
      c1: { status: 'OK', reason: '', order: ['n', 'a'], input_sha256: 'full', call_count: 1, latency_ms: 8, list_price_estimate_cny: 0.2 },
      c1Reused: false,
      recallMs: 30,
      fuseMs: 1,
    });
    const summary = summaryDocument({
      layer: 'test',
      armNames: ['A', 'B', 'C1'],
      queries: e2eViews([degraded, full]),
    });
    assert.equal(degraded.A.llm_contributed, false);
    assert.equal(degraded.A.metrics.technical_failure, false);
    assert.deepEqual(degraded.A.order.includes('card'), false);
    assert.equal(summary.llm_recall.llm_recall_success, 1);
    assert.equal(summary.llm_recall.llm_recall_failure, 1);
    assert.equal(summary.llm_recall.ok_empty, 0);
    assert.equal(summary.llm_recall.degraded_because_recall_failed, 1);
    assert.equal(summary.llm_recall.llm_recall_success_rate, 0.5);
    assert.equal(summary.llm_recall.llm_recall_failure_rate, 0.5);
    assert.equal(summary.llm_recall.three_lane_rrf_queries, 1);
    assert.equal(summary.llm_recall.degraded_dual_lane_rrf_queries, 1);
    assert.equal(summary.arms.A.failure_rate, 0);
    assert.equal(full.C1.order.length, 2);
    assert.deepEqual(full.C1.candidate_ids, ['a', 'n']);
    assert.equal(full.C1.call_count, 1);
    assert.equal(degraded.C1.reused_b_rating, true);
    assert.equal(degraded.C1.call_count, 0);
    assert.deepEqual(degraded.C1.order, ['a']);
    const emptyRecall = buildE2ERecord({
      query: { query_id: 'Y3', query: '空召回', expected_match: 'Yes' },
      gold,
      fixed,
      recall: { status: 'OK', reason: 'OK_EMPTY', rankedBy: '', proposedIds: [], traces: [] },
      keywordHits: [{ video_id: 'a', rank: 1 }],
      ragHits: [],
      llmIds: [],
      c1Ids: ['a'],
      c1: fixed.B.rating,
      c1Reused: true,
      recallMs: 12,
      fuseMs: 1,
    });
    const withEmpty = summaryDocument({
      layer: 'test',
      armNames: ['A', 'B', 'C1'],
      queries: e2eViews([degraded, full, emptyRecall]),
    });
    assert.equal(withEmpty.llm_recall.llm_recall_success, 2);
    assert.equal(withEmpty.llm_recall.llm_recall_failure, 1);
    assert.equal(withEmpty.llm_recall.ok_empty, 1);
    assert.equal(withEmpty.llm_recall.three_lane_rrf_queries, 1);
    assert.equal(withEmpty.llm_recall.degraded_dual_lane_rrf_queries, 2);
  });

  it('候选池扩大时对全部编号重新评分，只评新增编号不能通过', async () => {
    const same = c1PoolPlan(['b', 'a'], ['a']);
    const expanded = c1PoolPlan(['a'], ['n']);
    assert.equal(same.reused_b_rating, true);
    assert.deepEqual(same.candidate_ids, ['a', 'b']);
    assert.equal(expanded.reused_b_rating, false);
    assert.deepEqual(expanded.candidate_ids, ['a', 'n']);
    let requested = [];
    const partial = await ratePool({
      chat: async (request) => {
        requested = request.messages[1].content;
        return { message: { content: JSON.stringify({ ratings: { n: 'DIRECT' } }) }, usage: { input: 4, output: 1 } };
      },
      systemPrompt: prompt,
      queryText: '扩大',
      ids: expanded.candidate_ids,
      videosById: videoMap(),
    });
    assert.equal(partial.status, 'FAILED');
    assert.match(requested, /"a"/);
    assert.match(requested, /"n"/);
    const complete = await ratePool({
      chat: async () => ({
        message: { content: JSON.stringify({ ratings: { a: 'WEAK', n: 'DIRECT' } }) },
        usage: { input: 4, output: 1 },
      }),
      systemPrompt: prompt,
      queryText: '扩大',
      ids: expanded.candidate_ids,
      videosById: videoMap(),
    });
    assert.equal(complete.status, 'OK');
    assert.deepEqual(complete.order, ['n', 'a']);
  });
});

describe('延迟和成本', () => {
  it('阶段 P95 不是完整系统 P95，缺少 Token 的调用不记为 0 元', () => {
    assert.equal(listPriceCny('', ''), null);
    assert.equal(listPriceCny(null, 1), null);
    const query = { query_id: 'Y1', query: '合成', expected_match: 'Yes' };
    const fixed = buildFixedRecord({
      query,
      gold: [{ video_id: 'a', final_grade: 3 }],
      candidateIds: ['a'],
      rrfOrder: ['a'],
      rating: { status: 'OK', reason: '', order: ['a'], input_sha256: 'b', call_count: 1, latency_ms: 5, list_price_estimate_cny: 0.1 },
    });
    const missing = buildE2ERecord({
      query,
      gold: [{ video_id: 'a', final_grade: 3 }],
      fixed,
      recall: { status: 'FAILED', reason: 'TIMEOUT', rankedBy: '', proposedIds: [], traces: [] },
      keywordHits: [{ video_id: 'a', rank: 1 }],
      ragHits: [],
      llmIds: [],
      c1Ids: ['a'],
      c1: fixed.B.rating,
      c1Reused: true,
      recallMs: 10,
      fuseMs: 1,
    });
    const summary = summaryDocument({
      layer: 'test',
      armNames: ['A', 'B', 'C1'],
      queries: e2eViews([missing]),
    });
    assert.equal(summary.arms.A.latency.stage_p95_is_full_system_p95, false);
    assert.equal(summary.arms.A.latency.full_system_p95_ms, null);
    assert.equal(summary.arms.A.cost.list_price_estimate_cny, null);
    assert.equal(summary.arms.A.cost.queries_missing_usage, 1);
    assert.equal(summary.arms.A.cost.missing_usage_counted_as_zero, false);
  });
});

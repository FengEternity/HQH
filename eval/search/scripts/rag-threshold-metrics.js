'use strict';

const { macroMetrics, noMatchStats } = require('./rag-baseline-metrics');

function percentile95(values) {
  const nums = (values || [])
    .filter((value) => typeof value === 'number' && Number.isFinite(value))
    .sort((left, right) => left - right);
  if (!nums.length) {
    return null;
  }
  const index = Math.ceil(nums.length * 0.95) - 1;
  return nums[Math.max(0, index)];
}

function queryCoverage(rows) {
  if (!rows.length) {
    return null;
  }
  const covered = rows.filter((row) => row.returned > 0).length;
  return covered / rows.length;
}

function metricRow(threshold, scope, metrics, detail, coverage, latency) {
  return {
    threshold,
    scope,
    queries: metrics.queries,
    recall_at_8: metrics.recall_at_8,
    precision_returned: metrics.precision_returned,
    ndcg_at_8: metrics.ndcg_at_8,
    query_coverage: coverage,
    p95_latency_ms: latency,
    detail: detail || '',
  };
}

function buildThresholdMetrics(groups) {
  const rows = [];
  for (const group of groups) {
    const yes = group.answerRows.filter((row) => row.result_status !== 'ERROR');
    rows.push(metricRow(
      group.threshold,
      'ALL_YES',
      macroMetrics(yes),
      '只含成功完成的有答案查询。未标注命中暂不计入相关，也不视为已确认不相关。',
      queryCoverage(yes),
      percentile95(yes.map((row) => row.latency_ms)),
    ));
    for (const type of ['DIRECT', 'NATURAL_LANGUAGE', 'SEMANTIC_REWRITE']) {
      const typed = yes.filter((row) => row.query_type === type);
      rows.push(metricRow(
        group.threshold,
        type,
        macroMetrics(typed),
        '该类有答案且成功完成的查询。',
        queryCoverage(typed),
        percentile95(typed.map((row) => row.latency_ms)),
      ));
    }
    const noStats = noMatchStats(group.noRows, group.noRows.length);
    rows.push({
      threshold: group.threshold,
      scope: 'NO_MATCH',
      queries: noStats.queries,
      recall_at_8: null,
      precision_returned: null,
      ndcg_at_8: null,
      query_coverage: null,
      p95_latency_ms: percentile95(
        group.noRows.filter((row) => row.result_status !== 'ERROR').map((row) => row.latency_ms),
      ),
      detail: [
        `正确空结果率 ${noStats.correct_empty_rate}`,
        `误召回查询率 ${noStats.false_recall_query_rate}`,
        `误召回总数 ${noStats.false_recall_total}`,
        `正确空结果 ${noStats.correct_empty}`,
        `误召回查询 ${noStats.false_recall_queries}`,
        `ERROR ${noStats.error_queries}`,
      ].join('；'),
    });
    const finished = group.allRows.filter((row) => row.result_status !== 'ERROR');
    rows.push(metricRow(
      group.threshold,
      'ALL',
      { queries: finished.length, recall_at_8: null, precision_returned: null, ndcg_at_8: null },
      '全部成功完成的查询，供 P95 延迟使用。',
      null,
      percentile95(finished.map((row) => row.latency_ms)),
    ));
  }
  return rows;
}

function unlabeledCandidates(groups, gold) {
  const baselineHits = new Map();
  for (const group of groups) {
    if (group.threshold !== groups[0].threshold) continue;
    for (const query of group.queries || []) {
      baselineHits.set(query.query_id, new Set((query.hits || []).map((hit) => hit.video_id)));
    }
  }
  const rows = [];
  for (const group of groups) {
    for (const query of group.queries || []) {
      const known = new Set((gold.get(query.query_id) || []).map((row) => String(row.video_id)));
      const atBaseline = baselineHits.get(query.query_id) || new Set();
      (query.hits || []).forEach((hit, index) => {
        if (known.has(hit.video_id)) return;
        rows.push({
          threshold: group.threshold,
          query_id: query.query_id,
          query: query.query,
          query_type: query.query_type,
          rank: index + 1,
          video_id: hit.video_id,
          video_title: hit.video_title,
          cosine_score: hit.cosine,
          also_at_baseline_threshold: atBaseline.has(hit.video_id) ? 'Yes' : 'No',
          review_note: '尚未出现在标准答案表，不能视为已确认不相关',
        });
      });
    }
  }
  return rows;
}

module.exports = {
  buildThresholdMetrics,
  percentile95,
  queryCoverage,
  unlabeledCandidates,
};

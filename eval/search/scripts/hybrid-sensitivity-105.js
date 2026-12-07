'use strict';

const fs = require('fs');
const path = require('path');
const { p95 } = require('./hybrid-official-common');

const E2E = path.join(__dirname, '../datasets/120data/hybrid/official/e2e');
const FIXED = path.join(__dirname, '../datasets/120data/hybrid/official/fixed-b');
const OUT = path.join(__dirname, '../datasets/120data/hybrid/final-audit/sensitivity-105.json');
const DROP = new Set(['Q006', 'Q019', 'Q059']);

function readDir(dir) {
  return fs.readdirSync(dir).filter((name) => /^Q\d+\.json$/.test(name)).map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
}

function mean(values) {
  const nums = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (!nums.length) return null;
  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

function round(value) {
  return typeof value === 'number' ? Math.round(value * 1000000) / 1000000 : null;
}

function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function bootstrap(pairs) {
  const draws = 10000;
  const random = rng(20261118);
  const observed = mean(pairs.map((pair) => pair[0] - pair[1]));
  const samples = [];
  for (let draw = 0; draw < draws; draw += 1) {
    let sum = 0;
    for (let index = 0; index < pairs.length; index += 1) {
      const pick = pairs[Math.floor(random() * pairs.length)];
      sum += pick[0] - pick[1];
    }
    samples.push(sum / pairs.length);
  }
  samples.sort((left, right) => left - right);
  return {
    queries: pairs.length,
    mean_difference: round(observed),
    ci95_low: round(samples[Math.floor(draws * 0.025)]),
    ci95_high: round(samples[Math.ceil(draws * 0.975) - 1]),
    draws,
    seed: 20261118,
  };
}

function compare(rows, left, right, field) {
  let leftWins = 0;
  let ties = 0;
  let rightWins = 0;
  const pairs = [];
  for (const row of rows) {
    const a = row[left].end_to_end[field];
    const b = row[right].end_to_end[field];
    if (typeof a !== 'number' || typeof b !== 'number') continue;
    pairs.push([a, b]);
    if (a > b) leftWins += 1;
    else if (a < b) rightWins += 1;
    else ties += 1;
  }
  return { compared: pairs.length, left_wins: leftWins, ties, right_wins: rightWins, bootstrap: bootstrap(pairs) };
}

function summarize(rows) {
  const result = {};
  for (const name of ['A', 'B', 'C1']) {
    const items = rows.map((row) => row[name]);
    const hits = items.filter((item) => item.end_to_end.hit_at_1 === 1).length;
    result[name] = {
      queries: rows.length,
      recall_at_15: mean(items.map((item) => item.end_to_end.recall)),
      ndcg_at_15: mean(items.map((item) => item.end_to_end.ndcg)),
      hit_at_1: mean(items.map((item) => item.end_to_end.hit_at_1)),
      hit_count: hits,
      precision_returned: mean(items.map((item) => item.end_to_end.precision)),
      precision_defined: items.filter((item) => typeof item.end_to_end.precision === 'number').length,
      valid_return: items.filter((item) => item.returned > 0).length,
    };
  }
  return result;
}

function pairBlock(rows) {
  const precision = (left, right) => rows.filter((row) => typeof row[left].end_to_end.precision === 'number' && typeof row[right].end_to_end.precision === 'number');
  return {
    C1_minus_A: {
      recall: compare(rows, 'C1', 'A', 'recall'),
      ndcg: compare(rows, 'C1', 'A', 'ndcg'),
      hit: compare(rows, 'C1', 'A', 'hit_at_1'),
      precision: compare(precision('C1', 'A'), 'C1', 'A', 'precision'),
    },
    C1_minus_B: {
      recall: compare(rows, 'C1', 'B', 'recall'),
      ndcg: compare(rows, 'C1', 'B', 'ndcg'),
      hit: compare(rows, 'C1', 'B', 'hit_at_1'),
      precision: compare(precision('C1', 'B'), 'C1', 'B', 'precision'),
    },
  };
}

function main() {
  const e2e = readDir(E2E);
  const fixed = readDir(FIXED);
  const rows = e2e.filter((row) => row.expected_match === 'Yes').map((row) => ({
    query_id: row.query_id,
    A: { returned: row.A.metrics.returned, end_to_end: row.A.metrics.end_to_end, pool: (row.A.candidate_ids || []).length },
    B: { returned: row.B.metrics.returned, end_to_end: row.B.metrics.end_to_end },
    C1: { returned: row.C1.metrics.returned, end_to_end: row.C1.metrics.end_to_end, pool: (row.C1.candidate_ids || []).length },
  }));
  const held = rows.filter((row) => DROP.has(row.query_id)).map((row) => ({
    query_id: row.query_id,
    A: row.A.end_to_end,
    B: row.B.end_to_end,
    C1: row.C1.end_to_end,
  }));
  const kept = rows.filter((row) => !DROP.has(row.query_id));
  const rankMs = fixed.map((row) => Number(row.B.latency && row.B.latency.rank_ms)).filter((value) => Number.isFinite(value));
  const realCalls = fixed.filter((row) => (row.B.call_count || 0) > 0).map((row) => Number(row.B.latency.rank_ms));
  const result = {
    note: '敏感性分析。不替代 108 条正式结果。',
    excluded: ['Q006', 'Q019', 'Q059'],
    excluded_scores: held,
    full_108: summarize(rows),
    held_out_105: summarize(kept),
    paired_108: pairBlock(rows),
    paired_105: pairBlock(kept),
    latency: {
      real_rerank_requests: realCalls.length,
      real_rerank_p95_ms: p95(realCalls),
      all_120_including_zero_p95_ms: p95(rankMs),
      zero_latency_queries: rankMs.filter((value) => value === 0).length,
      independent_B_p95_ms_in_audit_json: 4298,
      explanation: 'audit.json 的 independent_B_p95_ms 把没有重排序请求的查询记为 0 毫秒后，对 120 个值取 P95。它不是 80 次真实请求的 P95。',
    },
    pool_sizes: {
      max_c1_candidates_yes: Math.max(...rows.map((row) => row.C1.pool)),
      max_c1_candidates_all: Math.max(...e2e.map((row) => (row.C1.candidate_ids || []).length)),
    },
  };
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({
    n108: result.full_108,
    n105: result.held_out_105,
    pair105: result.paired_105,
    latency: result.latency,
    pools: result.pool_sizes,
    held: result.excluded_scores,
  }, null, 2));
}

main();

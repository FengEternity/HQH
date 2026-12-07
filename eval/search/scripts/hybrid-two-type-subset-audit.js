'use strict';

const fs = require('fs');
const path = require('path');
const { loadTables } = require('./rag-baseline');
const { noMatchStats } = require('./rag-baseline-metrics');
const { scoreArm, p95, readJson, writeJson } = require('./hybrid-official-common');

const ROOT = path.join(__dirname, '../datasets/120data');
const HYBRID = path.join(ROOT, 'hybrid');
const E2E = path.join(HYBRID, 'official/e2e');
const FIXED = path.join(HYBRID, 'official/fixed-b');
const C2 = path.join(HYBRID, 'official/c2');
const OUT = path.join(HYBRID, 'two-type-subset-audit.json');
const KEPT = new Set(['DIRECT', 'NATURAL_LANGUAGE']);
const EXPECTED_NO = ['Q037', 'Q038', 'Q039', 'Q040', 'Q077', 'Q078', 'Q079', 'Q080'];

function round(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 1000000) / 1000000 : null;
}

function mean(values) {
  const nums = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (!nums.length) return null;
  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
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
  const random = rng(20261118);
  const observed = mean(pairs.map((pair) => pair[0] - pair[1]));
  const samples = [];
  for (let draw = 0; draw < 10000; draw += 1) {
    let sum = 0;
    for (let index = 0; index < pairs.length; index += 1) {
      const pick = pairs[Math.floor(random() * pairs.length)];
      sum += pick[0] - pick[1];
    }
    samples.push(sum / pairs.length);
  }
  samples.sort((left, right) => left - right);
  return {
    compared: pairs.length,
    mean_difference: round(observed),
    ci95_low: round(samples[Math.floor(10000 * 0.025)]),
    ci95_high: round(samples[Math.ceil(10000 * 0.975) - 1]),
    draws: 10000,
    seed: 20261118,
  };
}

function compare(rows, left, right, field) {
  let leftWins = 0;
  let rightWins = 0;
  let ties = 0;
  const pairs = [];
  for (const row of rows) {
    const a = row[left][field];
    const b = row[right][field];
    if (typeof a !== 'number' || typeof b !== 'number') continue;
    pairs.push([a, b]);
    if (a > b) leftWins += 1;
    else if (a < b) rightWins += 1;
    else ties += 1;
  }
  return { left_wins: leftWins, ties, right_wins: rightWins, bootstrap: bootstrap(pairs) };
}

function macro(rows, name) {
  const yes = rows.filter((row) => row.expected_match === 'Yes');
  const precision = yes.map((row) => row[name].precision).filter((value) => typeof value === 'number');
  return {
    recall: round(mean(yes.map((row) => row[name].recall))),
    precision: round(mean(precision)),
    precision_defined: precision.length,
    ndcg: round(mean(yes.map((row) => row[name].ndcg))),
    hit_at_1: round(mean(yes.map((row) => row[name].hit))),
    hit_count: yes.filter((row) => row[name].hit === 1).length,
    valid_return: precision.length,
    valid_return_rate: round(precision.length / yes.length),
    yes: yes.length,
  };
}

function poolRecall(ids, goldRows) {
  const gold = (goldRows || []).filter((row) => Number(row.final_grade) >= 2);
  if (!gold.length) return null;
  const seen = new Set(ids);
  return gold.filter((row) => seen.has(row.video_id)).length / gold.length;
}

function armScore(query, order, goldRows, failed) {
  const scored = scoreArm({ expected_match: query.expected_match }, order, goldRows, failed);
  return {
    recall: scored.end_to_end.recall,
    precision: scored.end_to_end.precision,
    ndcg: scored.end_to_end.ndcg,
    hit: scored.end_to_end.hit_at_1,
    returned: scored.returned,
    technical_failure: scored.technical_failure,
  };
}

function sameOrder(left, right) {
  return (left || []).join('\n') === (right || []).join('\n');
}

function baselineById() {
  const text = fs.readFileSync(path.join(ROOT, 'baseline-v2/rag-baseline-v2-summary.csv'), 'utf8').replace(/^\uFEFF/, '');
  const lines = text.trim().split(/\r?\n/);
  const header = lines[0].split(',');
  const table = new Map();
  for (const line of lines.slice(1)) {
    const cells = line.split(',');
    const row = {};
    header.forEach((key, index) => { row[key] = cells[index]; });
    table.set(row.query_id, row);
  }
  return table;
}

function expectSubset(queries) {
  const kept = queries.filter((query) => KEPT.has(query.query_type));
  const counts = { DIRECT: 0, NATURAL_LANGUAGE: 0, Yes: 0, No: 0 };
  for (const query of kept) {
    counts[query.query_type] += 1;
    counts[query.expected_match] += 1;
  }
  const noIds = kept.filter((query) => query.expected_match === 'No').map((query) => query.query_id);
  const problems = [];
  if (kept.length !== 80) problems.push(`总查询 ${kept.length}，预期 80`);
  if (counts.DIRECT !== 40) problems.push(`DIRECT ${counts.DIRECT}，预期 40`);
  if (counts.NATURAL_LANGUAGE !== 40) problems.push(`NATURAL_LANGUAGE ${counts.NATURAL_LANGUAGE}，预期 40`);
  if (counts.Yes !== 72) problems.push(`有答案 ${counts.Yes}，预期 72`);
  if (counts.No !== 8) problems.push(`无匹配 ${counts.No}，预期 8`);
  if (noIds.join(',') !== EXPECTED_NO.join(',')) problems.push(`无匹配编号 ${noIds.join(',')}，预期 ${EXPECTED_NO.join(',')}`);
  return { kept, counts, noIds, problems };
}

function main() {
  const tables = loadTables();
  const gate = expectSubset(tables.queries);
  if (gate.problems.length) {
    console.error(JSON.stringify({ stopped: true, problems: gate.problems }, null, 2));
    process.exitCode = 2;
    return;
  }
  const baseline = baselineById();
  const missing = [];
  const bMismatches = [];
  const rows = [];
  for (const query of gate.kept) {
    const id = query.query_id;
    const e2eFile = path.join(E2E, `${id}.json`);
    const fixedFile = path.join(FIXED, `${id}.json`);
    const c2File = path.join(C2, `${id}.json`);
    const base = baseline.get(id);
    if (!fs.existsSync(e2eFile) || !fs.existsSync(fixedFile) || !fs.existsSync(c2File) || !base) {
      missing.push(id);
      continue;
    }
    const e2e = readJson(e2eFile);
    const fixed = readJson(fixedFile);
    const c2 = readJson(c2File);
    if (!sameOrder(e2e.B && e2e.B.order, fixed.B && fixed.B.order)
      || !sameOrder(e2e.B && e2e.B.candidate_ids, fixed.B && fixed.B.candidate_ids)) {
      bMismatches.push(id);
    }
    const goldRows = tables.gold.get(id) || [];
    const spec = { expected_match: query.expected_match };
    const baseReturned = base.result_status === 'EMPTY' ? 0 : Number(base.returned_15);
    rows.push({
      query_id: id,
      query_type: query.query_type,
      expected_match: query.expected_match,
      pool_recall: poolRecall(e2e.A.candidate_ids || [], goldRows),
      b_pool_recall: poolRecall((fixed.B && fixed.B.candidate_ids) || [], goldRows),
      baseline_v2: {
        recall: base.expected_match === 'Yes' ? Number(base.recall_at_15) : null,
        precision: base.precision_returned === '' ? null : Number(base.precision_returned),
        ndcg: base.expected_match === 'Yes' ? Number(base.ndcg_at_15) : null,
        hit: base.expected_match === 'Yes' ? Number(base.hit_at_1) : null,
        returned: Number.isFinite(baseReturned) ? baseReturned : 0,
        technical_failure: base.result_status === 'ERROR',
        result_status: base.result_status,
      },
      historical: armScore(spec, fixed.historical_dual_lane_rrf.order || [], goldRows, false),
      A: armScore(spec, e2e.A.order || [], goldRows, false),
      B: armScore(spec, fixed.B.order || [], goldRows, fixed.B.status === 'FAILED'),
      C1: armScore(spec, e2e.C1.order || [], goldRows, e2e.C1.status === 'FAILED'),
      C2: armScore(spec, c2.status === 'FAILED' ? [] : (c2.final_order || []), goldRows, c2.status === 'FAILED'),
      c2_status: c2.status,
      c2_latency: c2.request_count ? c2.request_latency_ms : null,
      c1_rank_ms: e2e.C1.reused_b_rating ? (fixed.B.latency && fixed.B.latency.rank_ms) : (e2e.C1.latency && e2e.C1.latency.rank_ms),
      c1_new_rank_ms: e2e.C1.reused_b_rating ? null : (e2e.C1.latency && e2e.C1.latency.rank_ms),
    });
  }
  if (missing.length || bMismatches.length) {
    console.error(JSON.stringify({ stopped: true, missing, b_order_mismatches: bMismatches }, null, 2));
    process.exitCode = 2;
    return;
  }
  const yes = rows.filter((row) => row.expected_match === 'Yes');
  const names = ['baseline_v2', 'historical', 'A', 'B', 'C1', 'C2'];
  const metrics = {};
  for (const name of names) metrics[name] = macro(rows, name);
  function noMatch(statusOf, returnedOf) {
    return noMatchStats(rows.filter((row) => row.expected_match === 'No').map((row) => ({
      result_status: statusOf(row),
      returned: returnedOf(row),
    })), 8);
  }
  const document = {
    subset: {
      rule: 'query_type === DIRECT || query_type === NATURAL_LANGUAGE',
      source: 'benchmark-queries_v14_finalized.csv',
      queries: gate.kept.length,
      direct: gate.counts.DIRECT,
      natural_language: gate.counts.NATURAL_LANGUAGE,
      yes: gate.counts.Yes,
      no: gate.counts.No,
      no_match_ids: gate.noIds,
      excluded: 'SEMANTIC_REWRITE',
    },
    b_matches_e2e: bMismatches.length === 0,
    per_query_sources: {
      baseline_v2: 'baseline-v2/rag-baseline-v2-summary.csv',
      historical: 'official/fixed-b historical_dual_lane_rrf.order',
      A_C1: 'official/e2e',
      B: 'official/fixed-b B.order，已与 e2e B.order 逐条一致',
      C2: 'official/c2',
    },
    metrics,
    pool_recall: {
      three_lane: round(mean(yes.map((row) => row.pool_recall))),
      dual_lane: round(mean(yes.map((row) => row.b_pool_recall))),
    },
    no_match: {
      baseline_v2: noMatch(
        (row) => (row.baseline_v2.result_status === 'ERROR' ? 'ERROR' : (row.baseline_v2.returned ? 'OK' : 'EMPTY')),
        (row) => row.baseline_v2.returned,
      ),
      historical: noMatch((row) => (row.historical.returned ? 'OK' : 'EMPTY'), (row) => row.historical.returned),
      A: noMatch((row) => (row.A.returned ? 'OK' : 'EMPTY'), (row) => row.A.returned),
      B: noMatch((row) => (row.B.technical_failure ? 'ERROR' : (row.B.returned ? 'OK' : 'EMPTY')), (row) => row.B.returned),
      C1: noMatch((row) => (row.C1.technical_failure ? 'ERROR' : (row.C1.returned ? 'OK' : 'EMPTY')), (row) => row.C1.returned),
      C2: noMatch((row) => (row.C2.technical_failure ? 'ERROR' : (row.C2.returned ? 'OK' : 'EMPTY')), (row) => row.C2.returned),
    },
    compare: {
      c1_minus_a: {
        recall: compare(yes, 'C1', 'A', 'recall'),
        ndcg: compare(yes, 'C1', 'A', 'ndcg'),
        hit: compare(yes, 'C1', 'A', 'hit'),
        precision: compare(yes, 'C1', 'A', 'precision'),
      },
      c2_minus_a: {
        recall: compare(yes, 'C2', 'A', 'recall'),
        ndcg: compare(yes, 'C2', 'A', 'ndcg'),
        hit: compare(yes, 'C2', 'A', 'hit'),
      },
      c2_minus_c1: {
        recall: compare(yes, 'C2', 'C1', 'recall'),
        ndcg: compare(yes, 'C2', 'C1', 'ndcg'),
        hit: compare(yes, 'C2', 'C1', 'hit'),
        precision: compare(yes, 'C2', 'C1', 'precision'),
      },
      a_minus_b: {
        recall: compare(yes, 'A', 'B', 'recall'),
        ndcg: compare(yes, 'A', 'B', 'ndcg'),
        hit: compare(yes, 'A', 'B', 'hit'),
      },
    },
    latency_saved_ms: {
      note: '以下分位来自已经保存的请求耗时，不是新的计时。完整 95 次 BGE 请求的正式 P95 仍是 253 毫秒。',
      published_bge_p95_95_calls: 253,
      subset_bge_calls: rows.filter((row) => row.c2_latency != null).length,
      subset_bge_p95: p95(rows.map((row) => row.c2_latency).filter((value) => value != null)),
      subset_c1_rank_p95: p95(rows.map((row) => row.c1_rank_ms).filter((value) => value > 0)),
    },
    scoring: 'scoreArm / noMatchStats，与 hybrid-four-group-audit.js 相同。Bootstrap 种子 20261118，10000 次。',
  };
  writeJson(OUT, document);
  console.log(JSON.stringify({
    subset: document.subset,
    metrics: document.metrics,
    pool_recall: document.pool_recall,
    no_match: document.no_match,
    compare: document.compare,
    latency_saved_ms: document.latency_saved_ms,
  }, null, 2));
}

if (require.main === module) main();

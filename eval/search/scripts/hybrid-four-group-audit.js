'use strict';

const fs = require('fs');
const path = require('path');
const { loadTables } = require('./rag-baseline');
const { noMatchStats } = require('./rag-baseline-metrics');
const { scoreArm, p95, readJson, writeJson } = require('./hybrid-official-common');
const { loadSavedPool, serializeCandidate } = require('./hybrid-official-c2');

const ROOT = path.join(__dirname, '../datasets/120data');
const HYBRID = path.join(ROOT, 'hybrid');
const E2E = path.join(HYBRID, 'official/e2e');
const FIXED = path.join(HYBRID, 'official/fixed-b');
const C2 = path.join(HYBRID, 'official/c2');
const OUT = path.join(HYBRID, 'final-audit/four-group-audit.json');
const MODEL_ID = 'BAAI/bge-reranker-v2-m3';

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

function queryIds() {
  return Array.from({ length: 120 }, (unused, index) => `Q${String(index + 1).padStart(3, '0')}`);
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

function listPrice(prompt, completion) {
  if (prompt == null || completion == null || prompt === '' || completion === '') return null;
  const input = Number(prompt);
  const output = Number(completion);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  return (input / 1000000) * 1 + (output / 1000000) * 4;
}

function tracePrice(traces) {
  let known = 0;
  let missing = 0;
  for (const trace of traces || []) {
    const price = listPrice(trace.prompt_tokens, trace.completion_tokens);
    if (price == null) missing += 1;
    else known += price;
  }
  return { known, missing, calls: (traces || []).length };
}

function baselineRows() {
  const text = fs.readFileSync(path.join(ROOT, 'baseline-v2/rag-baseline-v2-summary.csv'), 'utf8').replace(/^\uFEFF/, '');
  const lines = text.trim().split(/\r?\n/);
  const header = lines[0].split(',');
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    const row = {};
    header.forEach((key, index) => { row[key] = cells[index]; });
    return row;
  });
}

function auditC2(record, saved, goldRows) {
  const problems = [];
  const ids = record.candidate_ids || [];
  if (record.model_id !== MODEL_ID) problems.push('model');
  if (record.query !== saved.query) problems.push('query');
  if ((record.candidate_ids || []).join('\n') !== saved.candidate_ids.join('\n')) problems.push('candidate_ids');
  const documents = saved.candidates.map(serializeCandidate);
  if ((record.candidate_documents || []).join('\n---\n') !== documents.join('\n---\n')) problems.push('documents');
  if (record.request_body && (record.request_body.documents || []).join('\n---\n') !== documents.join('\n---\n')) problems.push('request_documents');
  if (record.request_body && record.request_body.model !== MODEL_ID) problems.push('request_model');
  if (!ids.length) {
    if (record.status !== 'NO_CANDIDATES' || record.request_count !== 0) problems.push('empty_pool');
  } else if (record.status === 'OK') {
    const scores = record.relevance_scores || [];
    const indexes = scores.map((item) => item.index);
    if (scores.length !== ids.length || new Set(indexes).size !== ids.length) problems.push('score_coverage');
    if (indexes.some((index) => !Number.isInteger(index) || index < 0 || index >= ids.length)) problems.push('index');
    if (scores.some((item) => typeof item.relevance_score !== 'number' || !Number.isFinite(item.relevance_score))) problems.push('score');
    const order = record.final_order || [];
    if (order.length !== ids.length || new Set(order).size !== ids.length) problems.push('order');
    const sorted = scores.slice().sort((left, right) => right.relevance_score - left.relevance_score || left.index - right.index);
    if (sorted.map((item) => ids[item.index]).join('\n') !== order.join('\n')) problems.push('sort');
    if (!record.request_id) problems.push('trace');
    if (record.request_count !== 1) problems.push('request_count');
    if (record.input_tokens == null || record.billed_units == null) problems.push('usage');
  } else {
    problems.push(`status:${record.status}`);
  }
  const recomputed = armScore(record, record.status === 'FAILED' ? [] : (record.final_order || []), goldRows, record.status === 'FAILED');
  const stored = record.metrics && record.metrics.end_to_end;
  if (stored && ['recall', 'precision', 'ndcg', 'hit_at_1'].some((field) => {
    const left = recomputed[field === 'hit_at_1' ? 'hit' : field];
    const right = stored[field];
    if (left == null && right == null) return false;
    return Math.abs(Number(left) - Number(right)) > 1e-9;
  })) problems.push('stored_metric');
  return { problems, recomputed };
}

function main() {
  const tables = loadTables();
  const ids = queryIds();
  const present = ids.filter((id) => fs.existsSync(path.join(C2, `${id}.json`)));
  const rows = [];
  const c2Problems = [];
  for (const id of ids) {
    const e2e = readJson(path.join(E2E, `${id}.json`));
    const fixed = readJson(path.join(FIXED, `${id}.json`));
    const c2 = readJson(path.join(C2, `${id}.json`));
    const saved = loadSavedPool(path.join(E2E, `${id}.json`));
    const goldRows = tables.gold.get(id) || [];
    const checked = auditC2(c2, saved, goldRows);
    if (!saved.ok || checked.problems.length) c2Problems.push({ query_id: id, saved: saved.ok ? [] : saved.problems, problems: checked.problems });
    const query = { expected_match: e2e.expected_match, query_id: id };
    const failed = (orderNode) => orderNode && orderNode.status === 'FAILED';
    rows.push({
      query_id: id,
      expected_match: e2e.expected_match,
      pool_ids: (e2e.A && e2e.A.candidate_ids) || [],
      same_pool: (e2e.A.candidate_ids || []).join('\n') === (e2e.C1.candidate_ids || []).join('\n')
        && (e2e.C1.candidate_ids || []).join('\n') === (c2.candidate_ids || []).join('\n'),
      pool_recall: poolRecall(e2e.A.candidate_ids || [], goldRows),
      b_pool_recall: poolRecall((fixed.B && fixed.B.candidate_ids) || [], goldRows),
      A: armScore(query, e2e.A.order || [], goldRows, false),
      B: armScore(query, e2e.B.order || [], goldRows, failed(e2e.B)),
      C1: armScore(query, e2e.C1.order || [], goldRows, failed(e2e.C1)),
      C2: checked.recomputed,
      historical: armScore(query, fixed.historical_dual_lane_rrf.order || [], goldRows, false),
      c2_status: c2.status,
      c2_request_count: c2.request_count || 0,
      c2_input_tokens: c2.input_tokens,
      c2_output_tokens: c2.output_tokens,
      c2_billed: c2.billed_units || null,
      c2_trace: c2.request_id || '',
      c2_latency: c2.request_count ? c2.request_latency_ms : null,
      recall_ms: e2e.recall && e2e.recall.latency_ms,
      c1_reused: e2e.C1.reused_b_rating === true,
      c1_rank_ms: e2e.C1.latency && e2e.C1.latency.rank_ms,
      b_rank_ms: fixed.B && fixed.B.latency && fixed.B.latency.rank_ms,
      recall_cost: tracePrice(e2e.recall && e2e.recall.traces),
      c1_rank_price: e2e.C1.reused_b_rating ? null : listPrice(
        e2e.C1.rating && e2e.C1.rating.prompt_tokens,
        e2e.C1.rating && e2e.C1.rating.completion_tokens,
      ),
      b_call_count: (fixed.B && fixed.B.call_count) || 0,
      b_rank_price: (fixed.B && fixed.B.call_count) ? listPrice(fixed.B.rating && fixed.B.rating.prompt_tokens, fixed.B.rating && fixed.B.rating.completion_tokens) : null,
    });
  }
  const yes = rows.filter((row) => row.expected_match === 'Yes');
  const names = ['A', 'B', 'C1', 'C2', 'historical'];
  const metrics = {};
  for (const name of names) metrics[name] = macro(rows, name);
  const base = baselineRows();
  const baseYes = base.filter((row) => row.expected_match === 'Yes');
  const basePrecision = baseYes.map((row) => row.precision_returned).filter((value) => value !== '');
  metrics.baseline_v2 = {
    recall: round(mean(baseYes.map((row) => Number(row.recall_at_15)))),
    precision: round(mean(basePrecision.map(Number))),
    precision_defined: basePrecision.length,
    ndcg: round(mean(baseYes.map((row) => Number(row.ndcg_at_15)))),
    hit_at_1: round(mean(baseYes.map((row) => Number(row.hit_at_1)))),
    hit_count: baseYes.filter((row) => Number(row.hit_at_1) === 1).length,
    valid_return: basePrecision.length,
    valid_return_rate: round(basePrecision.length / baseYes.length),
    yes: baseYes.length,
  };
  function noMatch(name, statusOf, returnedOf) {
    return noMatchStats(rows.filter((row) => row.expected_match === 'No').map((row) => ({
      result_status: statusOf(row),
      returned: returnedOf(row),
    })), 12);
  }
  const noMatchByArm = {
    baseline_v2: noMatchStats(base.filter((row) => row.expected_match === 'No').map((row) => ({
      result_status: row.result_status === 'EMPTY' ? 'EMPTY' : (row.result_status === 'ERROR' ? 'ERROR' : 'OK'),
      returned: Number(row.returned_15) || 0,
    })), 12),
    historical: noMatch('historical', (row) => (row.historical.returned ? 'OK' : 'EMPTY'), (row) => row.historical.returned),
    A: noMatch('A', (row) => (row.A.returned ? 'OK' : 'EMPTY'), (row) => row.A.returned),
    B: noMatch('B', (row) => (row.B.returned ? 'OK' : 'EMPTY'), (row) => row.B.returned),
    C1: noMatch('C1', (row) => (row.C1.returned ? 'OK' : 'EMPTY'), (row) => row.C1.returned),
    C2: noMatch('C2', (row) => (row.c2_status === 'FAILED' ? 'ERROR' : (row.C2.returned ? 'OK' : 'EMPTY')), (row) => row.C2.returned),
  };
  const calls = rows.filter((row) => row.c2_request_count > 0);
  const recallKnown = rows.reduce((sum, row) => sum + row.recall_cost.known, 0);
  const recallMissing = rows.reduce((sum, row) => sum + row.recall_cost.missing, 0);
  const bPrices = rows.map((row) => row.b_rank_price).filter((value) => typeof value === 'number');
  const c1New = rows.map((row) => row.c1_rank_price).filter((value) => typeof value === 'number');
  const independentC1 = rows.map((row) => {
    const rank = row.c1_reused ? (row.b_rank_ms || 0) : (row.c1_rank_ms || 0);
    return (row.recall_ms || 0) + rank;
  });
  const snapshot = fs.readFileSync(path.join(ROOT, 'baseline-v2/video-snapshot.csv'), 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/).slice(1);
  const q009 = rows.find((row) => row.query_id === 'Q009');
  const document = {
    files: present.length,
    missing: ids.filter((id) => !present.includes(id)),
    c2_status: rows.reduce((counts, row) => {
      counts[row.c2_status] = (counts[row.c2_status] || 0) + 1;
      return counts;
    }, {}),
    c2_problems: c2Problems,
    same_pool_yes: yes.filter((row) => row.same_pool).length,
    pool_recall: {
      three_lane: round(mean(yes.map((row) => row.pool_recall))),
      dual_lane: round(mean(yes.map((row) => row.b_pool_recall))),
    },
    metrics,
    no_match: noMatchByArm,
    compare: {
      c1_minus_a: {
        recall: compare(yes, 'C1', 'A', 'recall'),
        ndcg: compare(yes, 'C1', 'A', 'ndcg'),
        hit: compare(yes, 'C1', 'A', 'hit'),
      },
      c2_minus_c1: {
        recall: compare(yes, 'C2', 'C1', 'recall'),
        ndcg: compare(yes, 'C2', 'C1', 'ndcg'),
        hit: compare(yes, 'C2', 'C1', 'hit'),
        precision: compare(yes, 'C2', 'C1', 'precision'),
      },
      c2_minus_a: {
        recall: compare(yes, 'C2', 'A', 'recall'),
        ndcg: compare(yes, 'C2', 'A', 'ndcg'),
        hit: compare(yes, 'C2', 'A', 'hit'),
      },
    },
    q009: q009 && {
      pool_recall: q009.pool_recall,
      recall: { A: q009.A.recall, C1: q009.C1.recall, C2: q009.C2.recall },
    },
    c2_usage: {
      requests: calls.length,
      input_tokens: calls.reduce((sum, row) => sum + (row.c2_input_tokens || 0), 0),
      output_tokens: calls.reduce((sum, row) => sum + (row.c2_output_tokens || 0), 0),
      billed_input_tokens: calls.reduce((sum, row) => sum + ((row.c2_billed && row.c2_billed.input_tokens) || 0), 0),
      billed_output_tokens: calls.reduce((sum, row) => sum + ((row.c2_billed && row.c2_billed.output_tokens) || 0), 0),
      search_units: calls.reduce((sum, row) => sum + ((row.c2_billed && row.c2_billed.search_units) || 0), 0),
      missing_trace: calls.filter((row) => !row.c2_trace).length,
      duplicate_traces: calls.map((row) => row.c2_trace).filter((id, index, all) => all.indexOf(id) !== index),
      list_price_cny: null,
      price_note: 'BAAI/bge-reranker-v2-m3 与 Pro/BAAI/bge-reranker-v2-m3 不是同一个模型 ID。价格页把未加 Pro 的 ID 标为免费，但没有给出可结算的单价，因此不记 0 元，也不套用 Pro 的 ¥0.07。',
    },
    latency_ms: {
      recall_p95: p95(rows.map((row) => row.recall_ms)),
      b_rank_request_p95: p95(rows.map((row) => row.b_rank_ms).filter((value) => value > 0)),
      c1_new_rank_p95: p95(rows.filter((row) => !row.c1_reused && row.c1_rank_ms > 0).map((row) => row.c1_rank_ms)),
      c1_independent_p95: p95(independentC1),
      c2_bge_request_p95: p95(calls.map((row) => row.c2_latency)),
      c2_bge_requests: calls.length,
      full_system_p95: null,
    },
    cost_cny: {
      recall_known: round(recallKnown),
      recall_missing_traces: recallMissing,
      recall_complete: false,
    b_rank_known: round(bPrices.reduce((sum, value) => sum + value, 0)),
    b_rank_calls: rows.filter((row) => row.b_call_count > 0).length,
    c1_independent_rank_known: round(rows.reduce((sum, row) => {
      if (!(row.pool_ids || []).length) return sum;
      const price = row.c1_reused ? row.b_rank_price : row.c1_rank_price;
      return sum + (typeof price === 'number' ? price : 0);
    }, 0)),
      c1_new_rank_known: round(c1New.reduce((sum, value) => sum + value, 0)),
      c1_new_rank_calls: c1New.length,
      c1_independent_rank_calls: rows.filter((row) => (row.pool_ids || []).length > 0).length,
      c2_yuan: null,
    },
    snapshot_videos: snapshot.filter((line) => line.trim()).length,
  };
  writeJson(OUT, document);
  console.log(JSON.stringify({
    files: document.files,
    problems: document.c2_problems.length,
    metrics: document.metrics,
    c2_minus_c1: document.compare.c2_minus_c1,
    pool_recall: document.pool_recall,
    latency: document.latency_ms,
    no_match: document.no_match,
    snapshot_videos: document.snapshot_videos,
  }, null, 2));
}

main();

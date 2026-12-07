'use strict';

const fs = require('fs');
const path = require('path');
const { readTable } = require('./hybrid-pilot-select');
const { p95, listPriceCny } = require('./hybrid-official-common');

const ROOT = path.join(__dirname, '../datasets/120data');
const HYBRID = path.join(ROOT, 'hybrid');
const FIXED = path.join(HYBRID, 'official/fixed-b');
const E2E = path.join(HYBRID, 'official/e2e');
const OUT = path.join(HYBRID, 'final-audit/audit.json');
const QUERY_FILE = path.join(ROOT, 'benchmark-queries_v14_finalized.csv');
const GOLD_FILE = path.join(ROOT, 'benchmark-relevance.csv');
const BASELINE_SUMMARY = path.join(ROOT, 'baseline-v2/rag-baseline-v2-summary.csv');
const PROMPT = '459ac116450d47940ddbf5bace52936c827fecdecc8278a9c450f16c319af538';

function readJsonDir(dir) {
  return fs.readdirSync(dir)
    .filter((name) => /^Q\d+\.json$/.test(name))
    .sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
}

function ids(list) {
  return (list || []).slice().sort();
}

function sameIds(left, right) {
  const a = ids(left);
  const b = ids(right);
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function mean(values) {
  const nums = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (!nums.length) return null;
  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

function round(value) {
  return typeof value === 'number' ? Math.round(value * 1000000) / 1000000 : null;
}

function macro(rows, name) {
  const items = rows.map((row) => row[name]);
  return {
    queries: rows.length,
    recall_at_15: mean(items.map((item) => item.end_to_end.recall)),
    ndcg_at_15: mean(items.map((item) => item.end_to_end.ndcg)),
    hit_at_1: mean(items.map((item) => item.end_to_end.hit_at_1)),
    precision_returned: mean(items.map((item) => item.end_to_end.precision)),
    precision_defined: items.filter((item) => typeof item.end_to_end.precision === 'number').length,
    valid_return: items.filter((item) => item.returned > 0).length,
  };
}

function arm(record, name) {
  const item = record[name];
  return {
    returned: item.metrics.returned,
    technical_failure: item.metrics.technical_failure,
    end_to_end: item.metrics.end_to_end,
    ranking: item.metrics.ranking,
    order: item.order || [],
    candidate_ids: item.candidate_ids || [],
    eval_window: item.metrics.eval_window,
  };
}

function priceOf(promptTokens, completionTokens) {
  return listPriceCny(promptTokens, completionTokens);
}

function addTokens(bucket, promptTokens, completionTokens) {
  const input = Number(promptTokens);
  const output = Number(completionTokens);
  const known = Number.isFinite(input) && Number.isFinite(output) && promptTokens !== '' && completionTokens !== '';
  bucket.calls += 1;
  if (!known) {
    bucket.missing += 1;
    return;
  }
  bucket.prompt_tokens += input;
  bucket.completion_tokens += output;
  bucket.list_price_cny += priceOf(input, output);
}

function emptyBucket() {
  return { calls: 0, missing: 0, prompt_tokens: 0, completion_tokens: 0, list_price_cny: 0 };
}

function finishBucket(bucket) {
  return {
    calls: bucket.calls,
    missing_token_calls: bucket.missing,
    missing_counted_as_zero: false,
    prompt_tokens: bucket.prompt_tokens,
    completion_tokens: bucket.completion_tokens,
    list_price_estimate_cny: bucket.missing ? null : round(bucket.list_price_cny),
    list_price_known_cny: round(bucket.list_price_cny),
    list_price_complete: bucket.missing === 0,
    cost_is_bill: false,
    unit_price: '输入 1 元/百万 Token，输出 4 元/百万 Token，公开标价，不是账单',
  };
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

function bootstrap(pairs, draws) {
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
    unit: 'query_id',
  };
}

function compare(rows, leftName, rightName, field) {
  let left = 0;
  let tie = 0;
  let right = 0;
  const pairs = [];
  for (const row of rows) {
    const a = row[leftName].end_to_end[field];
    const b = row[rightName].end_to_end[field];
    if (typeof a !== 'number' || typeof b !== 'number') continue;
    pairs.push([a, b]);
    if (a > b) left += 1;
    else if (a < b) right += 1;
    else tie += 1;
  }
  return {
    compared: pairs.length,
    left_wins: left,
    ties: tie,
    right_wins: right,
    bootstrap: bootstrap(pairs, 10000),
  };
}

function gradeClass(grade) {
  if (grade == null) return 'unlabeled';
  if (grade >= 2) return 'relevant_2_or_3';
  return 'not_relevant_0_or_1';
}

function collectEngineering(file) {
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  const bucket = emptyBucket();
  const seen = new Set();
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    const input = node.prompt_tokens;
    const output = node.completion_tokens;
    if (input != null && output != null && node.latency_ms != null && !node.traces && !node.runs && !node.rating) {
      const key = `${input}|${output}|${node.latency_ms}|${node.input_sha256 || ''}|${node.raw_content ? String(node.raw_content).slice(0, 40) : ''}`;
      if (!seen.has(key)) {
        seen.add(key);
        addTokens(bucket, input, output);
      }
    }
    Object.values(node).forEach(visit);
  }
  visit(value);
  return finishBucket(bucket);
}

function main() {
  const expected = Array.from({ length: 120 }, (unused, index) => `Q${String(index + 1).padStart(3, '0')}`);
  const queries = readTable(QUERY_FILE);
  const goldRows = readTable(GOLD_FILE);
  const baselineRows = readTable(BASELINE_SUMMARY);
  const fixed = readJsonDir(FIXED);
  const e2e = readJsonDir(E2E);
  const fixedById = new Map(fixed.map((row) => [row.query_id, row]));
  const e2eById = new Map(e2e.map((row) => [row.query_id, row]));
  const queryById = new Map(queries.map((row) => [row.query_id, row]));
  const gold = new Map();
  const goldDup = [];
  const goldSeen = new Set();
  const gradeCounts = {};
  for (const row of goldRows) {
    const pair = `${row.query_id}\t${row.video_id}`;
    if (goldSeen.has(pair)) goldDup.push(pair);
    goldSeen.add(pair);
    const grade = Number(row.final_grade);
    gradeCounts[grade] = (gradeCounts[grade] || 0) + 1;
    if (!gold.has(row.query_id)) gold.set(row.query_id, new Map());
    gold.get(row.query_id).set(row.video_id, grade);
  }
  const fixedIds = fixed.map((row) => row.query_id);
  const e2eIds = e2e.map((row) => row.query_id);
  const missing = (list) => expected.filter((id) => !list.includes(id));
  const duplicate = (list) => list.filter((id, index) => list.indexOf(id) !== index);

  const recall = { OK_NONEMPTY: 0, OK_EMPTY: 0, TIMEOUT: 0, other: [] };
  const reuse = {
    nonempty_ranking: [],
    empty_state: [],
    reranked: [],
    rescued_from_empty_b: [],
    expanded_existing_b: [],
    hash_mismatch: [],
    set_mismatch: [],
    order_mismatch: [],
    metadata_not_stored_on_c1: true,
    schema_body_not_stored: true,
  };
  const newPairs = { relevant_2_or_3: [], not_relevant_0_or_1: [], unlabeled: [] };
  const nonemptyWithoutNew = [];
  const poolChanged = [];
  const rescuedYes = [];
  const top15 = { A: [], C1: [] };
  const byType = {};
  const yesRows = [];
  const noRows = [];
  const incrementalRecall = emptyBucket();
  const incrementalFixedB = emptyBucket();
  const incrementalC1 = emptyBucket();
  const independentA = emptyBucket();
  const independentB = emptyBucket();
  const independentC1Recall = emptyBucket();
  const independentC1Rerank = emptyBucket();
  const recallLatency = [];
  const fixedRankLatency = [];
  const newC1RankLatency = [];
  const incrementalE2ELatency = [];
  const independentALatency = [];
  const independentBLatency = [];
  const independentC1Latency = [];
  const anomalies = [];

  for (const id of expected) {
    const record = e2eById.get(id);
    const base = fixedById.get(id);
    const query = queryById.get(id);
    if (!record || !base || !query) {
      anomalies.push(`${id} 缺少正式记录或查询定义`);
      continue;
    }
    const reason = record.recall.reason;
    if (Object.prototype.hasOwnProperty.call(recall, reason)) recall[reason] += 1;
    else recall.other.push({ query_id: id, reason, status: record.recall.status });
    const baseIds = base.candidate_ids || [];
    const accepted = record.recall.accepted_ids || [];
    const fresh = accepted.filter((videoId) => !baseIds.includes(videoId));
    const c1Ids = record.C1.candidate_ids || [];
    const changed = !sameIds(c1Ids, baseIds);
    if (changed) poolChanged.push(id);
    if (reason === 'OK_NONEMPTY' && !fresh.length) nonemptyWithoutNew.push(id);
    for (const videoId of fresh) {
      const grade = gold.has(id) ? gold.get(id).get(videoId) : undefined;
      const item = { query_id: id, video_id: videoId, grade: grade == null ? null : grade };
      newPairs[gradeClass(grade)].push(item);
      if (grade != null && grade >= 2) {
        if (record.A.order.indexOf(videoId) >= 0 && record.A.order.indexOf(videoId) < 15) top15.A.push(item);
        if (record.C1.order.indexOf(videoId) >= 0 && record.C1.order.indexOf(videoId) < 15) top15.C1.push(item);
      }
    }
    const bEmpty = (base.B.order || []).length === 0;
    const aReturned = (record.A.order || []).length > 0;
    if (query.expected_match === 'Yes' && bEmpty && aReturned) rescuedYes.push(id);

    const hashOk = (record.C1.input_sha256 || '') === (base.input_sha256 || '');
    const setOk = sameIds(record.C1.candidate_ids, record.B.candidate_ids) || !record.C1.reused_b_rating;
    if (record.C1.reused_b_rating) {
      if (!hashOk) reuse.hash_mismatch.push(id);
      if (!sameIds(record.C1.candidate_ids, base.candidate_ids) || !sameIds(record.B.candidate_ids, base.candidate_ids)) reuse.set_mismatch.push(id);
      if (!sameIds(record.C1.order, record.B.order)) reuse.order_mismatch.push(id);
      if (bEmpty) reuse.empty_state.push(id);
      else reuse.nonempty_ranking.push(id);
    } else {
      reuse.reranked.push(id);
      if (bEmpty) reuse.rescued_from_empty_b.push(id);
      else reuse.expanded_existing_b.push(id);
      if (!sameIds(record.C1.order, record.C1.candidate_ids) && record.C1.status === 'OK') anomalies.push(`${id} 的 C1 排序不是完整候选池`);
    }
    if (!sameIds(record.A.candidate_ids, record.C1.candidate_ids)) anomalies.push(`${id} 的 A 与 C1 候选池不同`);
    if (record.prompt_sha256 !== PROMPT || base.prompt_sha256 !== PROMPT) anomalies.push(`${id} 的 Prompt 哈希不是冻结版本`);
    if (record.A.metrics.eval_window !== 15 || record.B.metrics.eval_window !== 15 || record.C1.metrics.eval_window !== 15) anomalies.push(`${id} 的评价窗口不是 15`);

    for (const trace of record.recall.traces || []) addTokens(incrementalRecall, trace.prompt_tokens, trace.completion_tokens);
    if (base.B.rating && base.B.call_count !== 0) addTokens(incrementalFixedB, base.B.rating.prompt_tokens, base.B.rating.completion_tokens);
    else if ((base.B.call_count || 0) > 0) incrementalFixedB.missing += base.B.call_count;
    if (!record.C1.reused_b_rating && record.C1.rating) addTokens(incrementalC1, record.C1.rating.prompt_tokens, record.C1.rating.completion_tokens);
    for (const trace of record.recall.traces || []) addTokens(independentA, trace.prompt_tokens, trace.completion_tokens);
    if ((base.B.call_count || 0) > 0 && base.B.rating) addTokens(independentB, base.B.rating.prompt_tokens, base.B.rating.completion_tokens);
    for (const trace of record.recall.traces || []) addTokens(independentC1Recall, trace.prompt_tokens, trace.completion_tokens);
    if ((record.C1.order || []).length > 0) {
      if (record.C1.reused_b_rating && base.B.rating) addTokens(independentC1Rerank, base.B.rating.prompt_tokens, base.B.rating.completion_tokens);
      else if (record.C1.rating) addTokens(independentC1Rerank, record.C1.rating.prompt_tokens, record.C1.rating.completion_tokens);
      else independentC1Rerank.missing += 1;
    }

    const recallMs = Number(record.recall.latency_ms);
    const fixedRankMs = Number(base.B.latency && base.B.latency.rank_ms);
    const newRankMs = !record.C1.reused_b_rating ? Number(record.C1.rating && record.C1.rating.latency_ms) : null;
    if (Number.isFinite(recallMs)) {
      recallLatency.push(recallMs);
      independentALatency.push(recallMs);
      incrementalE2ELatency.push(recallMs + (Number.isFinite(newRankMs) ? newRankMs : 0));
    }
    if ((base.B.call_count || 0) > 0 && Number.isFinite(fixedRankMs)) fixedRankLatency.push(fixedRankMs);
    if (Number.isFinite(newRankMs)) newC1RankLatency.push(newRankMs);
    const bLatency = (base.B.call_count || 0) > 0 && Number.isFinite(fixedRankMs) ? fixedRankMs : 0;
    independentBLatency.push(bLatency);
    const c1Rank = (record.C1.order || []).length === 0
      ? 0
      : (record.C1.reused_b_rating ? bLatency : (Number.isFinite(newRankMs) ? newRankMs : null));
    if (Number.isFinite(recallMs) && Number.isFinite(c1Rank)) independentC1Latency.push(recallMs + c1Rank);

    const type = query.query_type;
    if (!byType[type]) byType[type] = { queries: 0, yes: 0, ok_nonempty: 0, ok_empty: 0, timeout: 0, new_relevant_queries: new Set(), rescued_yes: 0 };
    byType[type].queries += 1;
    if (query.expected_match === 'Yes') byType[type].yes += 1;
    if (reason === 'OK_NONEMPTY') byType[type].ok_nonempty += 1;
    if (reason === 'OK_EMPTY') byType[type].ok_empty += 1;
    if (reason === 'TIMEOUT') byType[type].timeout += 1;
    if (fresh.some((videoId) => gold.has(id) && (gold.get(id).get(videoId) || 0) >= 2)) byType[type].new_relevant_queries.add(id);
    if (query.expected_match === 'Yes' && bEmpty && aReturned) byType[type].rescued_yes += 1;

    const scored = {
      query_id: id,
      expected_match: query.expected_match,
      query_type: type,
      same_pool_a_c1: sameIds(record.A.candidate_ids, record.C1.candidate_ids),
      same_pool_b_c1: sameIds(base.candidate_ids, record.C1.candidate_ids),
      A: arm(record, 'A'),
      B: arm(record, 'B'),
      C1: arm(record, 'C1'),
    };
    if (query.expected_match === 'Yes') yesRows.push(scored);
    else noRows.push({
      query_id: id,
      recall: reason,
      A: record.A.order || [],
      B: record.B.order || [],
      C1: record.C1.order || [],
      fresh,
    });
  }

  const yesBaseline = baselineRows.filter((row) => row.expected_match === 'Yes');
  const noBaseline = baselineRows.filter((row) => row.expected_match === 'No');
  const engineeringFiles = [
    'pilot/pilot-details.json',
    'pilot-fix/pilot-details.json',
    'pilot-spot/spot-details.json',
    'rerank-v2/details.json',
    'rerank-v2-repeatability/repeat-details.json',
    'rerank-v2-order-sensitivity/order-details.json',
    'rerank-v2.1-pilot/pilot-details.json',
    'rerank-v2.1-repeatability/repeat-details.json',
    'rerank-v2.1-stability/stability-details.json',
  ].map((name) => {
    const file = path.join(HYBRID, name);
    return { file: name, present: fs.existsSync(file), cost: fs.existsSync(file) ? collectEngineering(file) : null };
  });

  const histRows = yesRows.map((row) => {
    const base = fixedById.get(row.query_id);
    return {
      historical: { end_to_end: base.historical_dual_lane_rrf.metrics.end_to_end },
      B: { end_to_end: base.B.metrics.end_to_end },
    };
  });
  const result = {
    sources: {
      fixed_b: FIXED,
      e2e: E2E,
      queries: QUERY_FILE,
      gold: GOLD_FILE,
      baseline_v2: BASELINE_SUMMARY,
      prompt_sha256: PROMPT,
    },
    completeness: {
      expected: expected.length,
      fixed_files: fixed.length,
      e2e_files: e2e.length,
      fixed_missing: missing(fixedIds),
      e2e_missing: missing(e2eIds),
      fixed_duplicate: duplicate(fixedIds),
      e2e_duplicate: duplicate(e2eIds),
      query_rows: queries.length,
      yes: queries.filter((row) => row.expected_match === 'Yes').length,
      no: queries.filter((row) => row.expected_match === 'No').length,
      gold_rows: goldRows.length,
      gold_duplicate_pairs: goldDup,
      gold_grades: gradeCounts,
      gold_queries_outside_benchmark: [...gold.keys()].filter((id) => !queryById.has(id)),
      yes_without_gold: queries.filter((row) => row.expected_match === 'Yes' && !(gold.get(row.query_id) || new Map()).size).map((row) => row.query_id),
      no_with_gold: queries.filter((row) => row.expected_match === 'No' && (gold.get(row.query_id) || new Map()).size).map((row) => row.query_id),
      anomalies,
    },
    recall,
    protocol_complete: recall.OK_NONEMPTY + recall.OK_EMPTY,
    nonempty_recall: recall.OK_NONEMPTY,
    nonempty_without_new_candidate: nonemptyWithoutNew,
    pool_changed: poolChanged,
    new_pairs: {
      relevant_2_or_3: newPairs.relevant_2_or_3.length,
      not_relevant_0_or_1: newPairs.not_relevant_0_or_1.length,
      unlabeled: newPairs.unlabeled.length,
      relevant_in_a_top15: top15.A.length,
      relevant_in_c1_top15: top15.C1.length,
      relevant_pairs: newPairs.relevant_2_or_3,
    },
    rescued_yes: rescuedYes,
    reuse: {
      nonempty_ranking: reuse.nonempty_ranking.length,
      empty_state: reuse.empty_state.length,
      reranked: reuse.reranked.length,
      rescued_from_empty_b: reuse.rescued_from_empty_b,
      expanded_existing_b: reuse.expanded_existing_b,
      hash_mismatch: reuse.hash_mismatch,
      set_mismatch: reuse.set_mismatch,
      order_mismatch: reuse.order_mismatch,
      metadata_not_stored_on_c1: true,
      schema_body_not_stored: true,
    },
    by_type: Object.fromEntries(Object.entries(byType).map(([type, row]) => [type, {
      queries: row.queries,
      yes: row.yes,
      ok_nonempty: row.ok_nonempty,
      ok_empty: row.ok_empty,
      timeout: row.timeout,
      queries_with_new_relevant: row.new_relevant_queries.size,
      rescued_yes: row.rescued_yes,
    }])),
    no_match: noRows.map((row) => ({
      query_id: row.query_id,
      recall: row.recall,
      A: row.A.length,
      B: row.B.length,
      C1: row.C1.length,
      fresh: row.fresh,
    })),
    macros: {
      yes_end_to_end: {
        A: macro(yesRows, 'A'),
        B: macro(yesRows, 'B'),
        C1: macro(yesRows, 'C1'),
      },
      baseline_v2_recomputed: {
        recall_at_15: mean(yesBaseline.map((row) => Number(row.recall_at_15))),
        precision_returned: mean(yesBaseline.map((row) => row.precision_returned === '' ? null : Number(row.precision_returned))),
        ndcg_at_15: mean(yesBaseline.map((row) => Number(row.ndcg_at_15))),
        hit_at_1: mean(yesBaseline.map((row) => Number(row.hit_at_1))),
        precision_defined: yesBaseline.filter((row) => row.precision_returned !== '').length,
        no_empty: noBaseline.filter((row) => row.result_status === 'EMPTY').length,
        no_false: noBaseline.filter((row) => row.result_status !== 'EMPTY' && row.result_status !== 'ERROR').length,
      },
    },
    paired_all_yes: {
      A_vs_C1: {
        recall: compare(yesRows, 'C1', 'A', 'recall'),
        ndcg: compare(yesRows, 'C1', 'A', 'ndcg'),
        hit: compare(yesRows, 'C1', 'A', 'hit_at_1'),
        precision: compare(yesRows.filter((row) => typeof row.C1.end_to_end.precision === 'number' && typeof row.A.end_to_end.precision === 'number'), 'C1', 'A', 'precision'),
      },
      C1_vs_B: {
        recall: compare(yesRows, 'C1', 'B', 'recall'),
        ndcg: compare(yesRows, 'C1', 'B', 'ndcg'),
        hit: compare(yesRows, 'C1', 'B', 'hit_at_1'),
        precision: compare(yesRows.filter((row) => typeof row.C1.end_to_end.precision === 'number' && typeof row.B.end_to_end.precision === 'number'), 'C1', 'B', 'precision'),
      },
      A_vs_B: {
        recall: compare(yesRows, 'A', 'B', 'recall'),
        ndcg: compare(yesRows, 'A', 'B', 'ndcg'),
        hit: compare(yesRows, 'A', 'B', 'hit_at_1'),
        precision: compare(yesRows.filter((row) => typeof row.A.end_to_end.precision === 'number' && typeof row.B.end_to_end.precision === 'number'), 'A', 'B', 'precision'),
      },
    },
    paired_historical_rrf_vs_b: {
      recall: compare(histRows, 'B', 'historical', 'recall'),
      ndcg: compare(histRows, 'B', 'historical', 'ndcg'),
      hit: compare(histRows, 'B', 'historical', 'hit_at_1'),
      precision: compare(histRows.filter((row) => typeof row.B.end_to_end.precision === 'number' && typeof row.historical.end_to_end.precision === 'number'), 'B', 'historical', 'precision'),
    },
    paired_same_pool_b_c1: {
      queries: yesRows.filter((row) => row.same_pool_b_c1).length,
      recall: compare(yesRows.filter((row) => row.same_pool_b_c1), 'C1', 'B', 'recall'),
      ndcg: compare(yesRows.filter((row) => row.same_pool_b_c1), 'C1', 'B', 'ndcg'),
      hit: compare(yesRows.filter((row) => row.same_pool_b_c1), 'C1', 'B', 'hit_at_1'),
      precision: compare(yesRows.filter((row) => row.same_pool_b_c1 && typeof row.C1.end_to_end.precision === 'number' && typeof row.B.end_to_end.precision === 'number'), 'C1', 'B', 'precision'),
    },
    same_pool_counts: {
      a_c1: yesRows.filter((row) => row.same_pool_a_c1).length,
      b_c1: yesRows.filter((row) => row.same_pool_b_c1).length,
    },
    cost: {
      incremental: {
        fixed_b_rerank: finishBucket(incrementalFixedB),
        shared_recall: finishBucket(incrementalRecall),
        c1_new_rerank: finishBucket(incrementalC1),
      },
      independent: {
        A_recall: finishBucket(independentA),
        B_rerank: finishBucket(independentB),
        C1_recall: finishBucket(independentC1Recall),
        C1_rerank_including_reused_b: finishBucket(independentC1Rerank),
      },
    },
    latency: {
      keyword_and_vector: null,
      recall_p95_ms: p95(recallLatency),
      recall_queries: recallLatency.length,
      fixed_b_rerank_p95_ms: p95(fixedRankLatency),
      fixed_b_rerank_queries: fixedRankLatency.length,
      new_c1_rerank_p95_ms: p95(newC1RankLatency),
      new_c1_rerank_queries: newC1RankLatency.length,
      measured_e2e_run_p95_ms: p95(incrementalE2ELatency),
      independent_A_p95_ms: p95(independentALatency),
      independent_B_p95_ms: p95(independentBLatency),
      independent_C1_sum_p95_ms: p95(independentC1Latency),
      independent_C1_note: '逐查询把本次主动召回耗时与对应重排序耗时相加后再取 P95。复用查询的重排序耗时来自 fixed-b，不是同一次秒表。',
    },
    engineering_cost_files: engineeringFiles,
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({
    anomalies: result.completeness.anomalies.length,
    recall: result.recall,
    pool_changed: result.pool_changed.length,
    nonempty_without_new: result.nonempty_without_new_candidate.length,
    new_pairs: {
      relevant: result.new_pairs.relevant_2_or_3,
      other: result.new_pairs.not_relevant_0_or_1,
      unlabeled: result.new_pairs.unlabeled,
      a15: result.new_pairs.relevant_in_a_top15,
      c15: result.new_pairs.relevant_in_c1_top15,
    },
    rescued: result.rescued_yes.length,
    reuse: {
      nonempty: result.reuse.nonempty_ranking,
      empty: result.reuse.empty_state,
      reranked: result.reuse.reranked,
      rescued: result.reuse.rescued_from_empty_b.length,
      expanded: result.reuse.expanded_existing_b.length,
      hash: result.reuse.hash_mismatch.length,
    },
    out: OUT,
  }, null, 2));
}

main();

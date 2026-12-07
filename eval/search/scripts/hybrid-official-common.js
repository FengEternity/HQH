'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { scoreWindow } = require('./rag-baseline-v2-metrics');
const { EVAL_WINDOW } = require('./rag-baseline-v2-rank');
const { noMatchStats } = require('./rag-baseline-metrics');
const { fuseLanes } = require('./hybrid-fuse');
const { acceptRatings, programOrder, ratingSchema } = require('./hybrid-rerank-v21');
const { messageText } = require('./hybrid-hy3-message');

const DATA_DIR = path.join(__dirname, '../datasets/120data');
const HYBRID_DIR = path.join(DATA_DIR, 'hybrid');
const PROMPT_FILE = path.join(HYBRID_DIR, 'rerank-v2.1-pilot/prompt.json');
const OFFICIAL_DIR = path.join(HYBRID_DIR, 'official');
const EXPECTED_SHA = '459ac116450d47940ddbf5bace52936c827fecdecc8278a9c450f16c319af538';
const LIST_PRICE_INPUT_PER_MILLION = 1;
const LIST_PRICE_OUTPUT_PER_MILLION = 4;
const PARAMS = {
  model: 'hy3',
  temperature: 0,
  max_tokens: null,
  thinking: { type: 'disabled' },
  response_format: 'json_schema',
};

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function inputSha(systemPrompt, userMessage) {
  return sha256(JSON.stringify({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage },
    ],
    params: PARAMS,
  }));
}

function loadFrozenPrompt() {
  const saved = JSON.parse(fs.readFileSync(PROMPT_FILE, 'utf8'));
  if (saved.prompt_sha256 !== EXPECTED_SHA || sha256(saved.system_prompt) !== EXPECTED_SHA) {
    throw new Error('rerank-v2.1 Prompt 与冻结哈希不一致');
  }
  return saved.system_prompt;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.partial`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2));
  fs.renameSync(temporary, file);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function isComplete(file) {
  if (!fs.existsSync(file)) return false;
  try {
    return readJson(file).complete === true;
  } catch (error) {
    return false;
  }
}

function idsFor(rows, queryId) {
  const seen = new Set();
  const ids = [];
  for (const row of rows) {
    if (row.query_id !== queryId || !row.video_id || seen.has(row.video_id)) continue;
    seen.add(row.video_id);
    ids.push(row.video_id);
  }
  return ids.sort((left, right) => left.localeCompare(right));
}

function rankedIds(rows, queryId) {
  return rows
    .filter((row) => row.query_id === queryId && row.video_id)
    .sort((left, right) => Number(left.rank) - Number(right.rank))
    .map((row) => row.video_id);
}

function sameSet(left, right) {
  if (left.length !== right.length) return false;
  const seen = new Set(left);
  return right.every((id) => seen.has(id));
}

function candidatePayload(videosById, ids) {
  return ids.map((id) => {
    const video = videosById.get(id);
    if (!video) throw new Error(`候选 ${id} 不在已核对的视频快照中`);
    const tags = Array.isArray(video.tags) ? video.tags.join(' ') : String(video.tags || '');
    return {
      id,
      title: String(video.title || ''),
      brand: String(video.brandName || ''),
      model: String(video.modelName || ''),
      tags,
      intro: String(video.intro || ''),
    };
  });
}

function listPriceCny(promptTokens, completionTokens) {
  if (promptTokens == null || completionTokens == null || promptTokens === '' || completionTokens === '') return null;
  const input = Number(promptTokens);
  const output = Number(completionTokens);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  return (input / 1000000) * LIST_PRICE_INPUT_PER_MILLION
    + (output / 1000000) * LIST_PRICE_OUTPUT_PER_MILLION;
}

async function ratePool({ chat, systemPrompt, queryText, ids, videosById }) {
  if (!ids.length) {
    return {
      status: 'NO_CANDIDATES',
      reason: 'NO_CANDIDATES',
      json_ok: false,
      coverage: '',
      ratings: {},
      order: [],
      raw_content: '',
      input_sha256: '',
      prompt_tokens: 0,
      completion_tokens: 0,
      latency_ms: 0,
      call_count: 0,
      list_price_estimate_cny: null,
      cost_is_bill: false,
    };
  }
  const userMessage = JSON.stringify({ query: queryText, candidates: candidatePayload(videosById, ids) });
  const digest = inputSha(systemPrompt, userMessage);
  const mark = process.hrtime.bigint();
  let reply;
  try {
    reply = await chat({
      model: PARAMS.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ],
      temperature: PARAMS.temperature,
      thinking: PARAMS.thinking,
      response_format: ratingSchema(ids),
      timeoutMs: 60000,
    });
  } catch (error) {
    return {
      status: 'FAILED',
      reason: (error && error.code) || 'UNAVAILABLE',
      json_ok: false,
      coverage: 0,
      ratings: {},
      order: [],
      raw_content: '',
      error_excerpt: (error && error.excerpt) || '',
      user_message: userMessage,
      input_sha256: digest,
      prompt_sha256: EXPECTED_SHA,
      params: PARAMS,
      prompt_tokens: '',
      completion_tokens: '',
      latency_ms: Number((process.hrtime.bigint() - mark) / 1000000n),
      call_count: 1,
      list_price_estimate_cny: null,
      cost_is_bill: false,
    };
  }
  const text = messageText(reply.message);
  if (jsonHasDuplicateKeys(text)) {
    return {
      status: 'FAILED',
      reason: 'FINAL_FORMAT',
      json_ok: false,
      coverage: 0,
      ratings: {},
      order: [],
      raw_content: text,
      user_message: userMessage,
      input_sha256: digest,
      prompt_sha256: EXPECTED_SHA,
      params: PARAMS,
      prompt_tokens: reply.usage && reply.usage.input != null ? reply.usage.input : '',
      completion_tokens: reply.usage && reply.usage.output != null ? reply.usage.output : '',
      latency_ms: Number((process.hrtime.bigint() - mark) / 1000000n),
      call_count: 1,
      list_price_estimate_cny: null,
      cost_is_bill: false,
    };
  }
  const decision = acceptRatings(text, ids);
  const promptTokens = reply.usage && reply.usage.input != null ? reply.usage.input : '';
  const completionTokens = reply.usage && reply.usage.output != null ? reply.usage.output : '';
  return {
    status: decision.ok ? 'OK' : 'FAILED',
    reason: decision.ok ? '' : decision.code,
    json_ok: decision.jsonOk,
    coverage: decision.coverage,
    ratings: decision.ok ? decision.ratings : {},
    parsed_ratings: decision.parsedRatings || {},
    missing: decision.missing,
    extra: decision.extra,
    illegal: decision.illegal,
    order: decision.ok ? programOrder(ids, decision.ratings) : [],
    raw_content: text,
    response_model: reply.model || PARAMS.model,
    request_id: reply.request_id || '',
    user_message: userMessage,
    input_sha256: digest,
    prompt_sha256: EXPECTED_SHA,
    params: PARAMS,
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    latency_ms: Number((process.hrtime.bigint() - mark) / 1000000n),
    call_count: 1,
    list_price_estimate_cny: listPriceCny(promptTokens, completionTokens),
    cost_is_bill: false,
  };
}

function jsonHasDuplicateKeys(text) {
  const source = String(text || '');
  let index = 0;
  function fail() {
    throw new Error('bad json');
  }
  function skip() {
    while (index < source.length && ' \t\r\n'.includes(source[index])) index += 1;
  }
  function parseString() {
    if (source[index] !== '"') fail();
    index += 1;
    let value = '';
    while (index < source.length) {
      const char = source[index];
      if (char === '"') {
        index += 1;
        return value;
      }
      if (char === '\\') {
        index += 1;
        if (source[index] == null) fail();
        value += source[index];
        index += 1;
        continue;
      }
      value += char;
      index += 1;
    }
    fail();
    return value;
  }
  function parseValue() {
    skip();
    const char = source[index];
    if (char === '{') return parseObject();
    if (char === '[') return parseArray();
    if (char === '"') {
      parseString();
      return false;
    }
    if (char === '-' || (char >= '0' && char <= '9') || char === 't' || char === 'f' || char === 'n') {
      while (index < source.length && !',}] \t\r\n'.includes(source[index])) index += 1;
      return false;
    }
    fail();
    return false;
  }
  function parseArray() {
    index += 1;
    skip();
    if (source[index] === ']') {
      index += 1;
      return false;
    }
    while (true) {
      if (parseValue()) return true;
      skip();
      if (source[index] === ',') {
        index += 1;
        continue;
      }
      if (source[index] === ']') {
        index += 1;
        return false;
      }
      fail();
    }
  }
  function parseObject() {
    index += 1;
    const seen = new Set();
    skip();
    if (source[index] === '}') {
      index += 1;
      return false;
    }
    while (true) {
      skip();
      const key = parseString();
      if (seen.has(key)) return true;
      seen.add(key);
      skip();
      if (source[index] !== ':') fail();
      index += 1;
      if (parseValue()) return true;
      skip();
      if (source[index] === ',') {
        index += 1;
        continue;
      }
      if (source[index] === '}') {
        index += 1;
        return false;
      }
      fail();
    }
  }
  try {
    skip();
    return parseValue();
  } catch (error) {
    return false;
  }
}

function scoreArm(query, order, goldRows, technicalFailure) {
  const yes = query.expected_match === 'Yes';
  const usableOrder = technicalFailure ? [] : (order || []);
  const scored = scoreWindow(usableOrder.map((videoId) => ({ video_id: videoId })), yes ? goldRows : []);
  const returned = technicalFailure ? 0 : scored.returned;
  const precision = yes && returned > 0 ? scored.precision : null;
  return {
    technical_failure: Boolean(technicalFailure),
    usable: !technicalFailure,
    returned,
    precision_defined: precision != null,
    precision_convention: 'N/A',
    eval_window: EVAL_WINDOW,
    ranking: technicalFailure ? null : {
      recall: yes ? scored.recall : null,
      precision,
      ndcg: yes ? scored.ndcg : null,
      hit_at_1: yes ? scored.hitAt1 : null,
    },
    end_to_end: {
      recall: yes ? (technicalFailure ? 0 : scored.recall) : null,
      precision,
      ndcg: yes ? (technicalFailure ? 0 : scored.ndcg) : null,
      hit_at_1: yes ? (technicalFailure ? 0 : scored.hitAt1) : null,
    },
    empty_status: technicalFailure ? 'ERROR' : (returned === 0 ? 'EMPTY' : 'HAS_RESULTS'),
  };
}

function meanNumbers(values) {
  const nums = (values || []).filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (!nums.length) return null;
  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

function rankingMacro(arms) {
  const rows = (arms || []).filter((arm) => arm && arm.usable && arm.ranking);
  return {
    queries: rows.length,
    recall_at_15: meanNumbers(rows.map((arm) => arm.ranking.recall)),
    precision_returned: meanNumbers(rows.map((arm) => arm.ranking.precision)),
    precision_defined_queries: rows.filter((arm) => arm.precision_defined).length,
    valid_return_rate: rows.length ? rows.filter((arm) => arm.returned > 0).length / rows.length : null,
    ndcg_at_15: meanNumbers(rows.map((arm) => arm.ranking.ndcg)),
    hit_at_1: meanNumbers(rows.map((arm) => arm.ranking.hit_at_1)),
    eval_window: EVAL_WINDOW,
    precision_when_no_return: 'N/A',
  };
}

function endToEndMacro(arms) {
  const rows = arms || [];
  return {
    queries: rows.length,
    recall_at_15: meanNumbers(rows.map((arm) => arm.end_to_end.recall)),
    ndcg_at_15: meanNumbers(rows.map((arm) => arm.end_to_end.ndcg)),
    hit_at_1: meanNumbers(rows.map((arm) => arm.end_to_end.hit_at_1)),
    precision_returned: meanNumbers(rows.map((arm) => arm.end_to_end.precision)),
    precision_defined_queries: rows.filter((arm) => arm.precision_defined).length,
    valid_return_rate: rows.length ? rows.filter((arm) => arm.returned > 0).length / rows.length : null,
    technical_failures_as_zero: ['recall_at_15', 'ndcg_at_15', 'hit_at_1'],
    eval_window: EVAL_WINDOW,
    precision_when_no_return: 'N/A',
  };
}

function summarizeArms(queries, armNames) {
  const yes = (queries || []).filter((query) => query.expected_match === 'Yes');
  const common = yes.filter((query) => armNames.every((name) => query.arms[name] && query.arms[name].usable));
  const arms = {};
  for (const name of armNames) {
    const all = queries.map((query) => query.arms[name]);
    const failures = all.filter((arm) => arm.technical_failure);
    const no = queries.filter((query) => query.expected_match === 'No');
    arms[name] = {
      planned_queries: all.length,
      failure_count: failures.length,
      failure_rate: all.length ? failures.length / all.length : null,
      ranking_quality_common_success: rankingMacro(common.map((query) => query.arms[name])),
      end_to_end_all_yes: endToEndMacro(yes.map((query) => query.arms[name])),
      no_match: noMatchStats(no.map((query) => {
        const arm = query.arms[name];
        return noMatchRow(arm.technical_failure ? 'FAILED' : 'OK', arm.returned);
      }), no.length),
    };
  }
  return {
    common_success_query_ids: common.map((query) => query.query_id),
    empty_rule: '有可用排序且返回数为 0 才算空结果。重排序保留全部候选，不删除 UNRELATED。技术失败记为 ERROR，不算正确空结果。各组使用同一规则。',
    arms,
  };
}

function latencyBlock(parts) {
  const source = parts || {};
  return {
    keyword_ms: null,
    keyword_available: false,
    vector_ms: null,
    vector_available: false,
    llm_recall_ms: Number.isFinite(source.llmRecallMs) ? source.llmRecallMs : null,
    rank_ms: Number.isFinite(source.rankMs) ? source.rankMs : null,
    full_e2e_ms: null,
    full_e2e_available: false,
  };
}

function latencySummary(blocks) {
  const rows = blocks || [];
  return {
    keyword_p95_ms: null,
    keyword_available: false,
    vector_p95_ms: null,
    vector_available: false,
    llm_recall_p95_ms: p95(rows.map((row) => row && row.llm_recall_ms)),
    rank_p95_ms: p95(rows.map((row) => row && row.rank_ms)),
    full_e2e_p95_ms: null,
    full_e2e_available: false,
    full_system_p95_ms: null,
    stage_p95_is_full_system_p95: false,
    note: '冻结的关键词和 RAG 结果没有保存检索耗时。召回阶段和排序阶段的 P95 不是完整系统 P95。',
  };
}

function costSummary(calls) {
  const rows = calls || [];
  const known = [];
  const missing = [];
  for (const row of rows) {
    const price = row && row.list_price_estimate_cny;
    const priceKnown = typeof price === 'number' && Number.isFinite(price);
    const attempted = Number(row && row.call_count) > 0 || row && row.usage_missing === true;
    if (row && row.usage_missing === true || (attempted && !priceKnown)) missing.push(row);
    else if (priceKnown) known.push(price);
  }
  const knownSum = known.reduce((sum, value) => sum + value, 0);
  return {
    calls: rows.reduce((sum, row) => sum + (Number(row && row.call_count) || 0), 0),
    queries_missing_usage: missing.length,
    missing_usage_counted_as_zero: false,
    list_price_known_cny: knownSum,
    list_price_estimate_cny: missing.length ? null : knownSum,
    list_price_complete: missing.length === 0,
    cost_is_bill: false,
    scope: '只统计本次实际发出且有 Token 记录的 hy3 调用。复用结果不重复计价。缺少 Token 的调用单独计数，不记为 0 元。公开标价不是账单。',
  };
}

function c1PoolPlan(baseIds, llmIds) {
  const ids = (baseIds || []).slice();
  for (const id of llmIds || []) {
    if (!ids.includes(id)) ids.push(id);
  }
  ids.sort((left, right) => left.localeCompare(right));
  return {
    candidate_ids: ids,
    reused_b_rating: sameSet(ids, baseIds || []),
  };
}

function recallBreakdown(queries) {
  const rows = (queries || []).filter((query) => Object.prototype.hasOwnProperty.call(query, 'llm_contributed'));
  if (!rows.length) return null;
  const threeLane = rows.filter((query) => query.llm_contributed).length;
  const failed = rows.filter((query) => query.recall_status === 'FAILED').length;
  const emptyOk = rows.filter((query) => query.recall_status === 'OK' && !query.llm_contributed).length;
  const success = rows.length - failed;
  return {
    queries: rows.length,
    llm_recall_success: success,
    llm_recall_success_rate: success / rows.length,
    llm_recall_failure: failed,
    llm_recall_failure_rate: failed / rows.length,
    ok_nonempty: threeLane,
    ok_empty: emptyOk,
    three_lane_rrf_queries: threeLane,
    degraded_dual_lane_rrf_queries: rows.length - threeLane,
    degraded_because_recall_failed: failed,
    degraded_because_recall_empty: emptyOk,
    note: 'OK_EMPTY 是成功的空召回，不计入失败。只有 FAILED 才是主动召回失败。空召回和失败都不向 RRF 提供编号，A 组退回关键词 + RAG。',
  };
}

function summaryDocument({ layer, armNames, queries }) {
  const quality = summarizeArms(queries, armNames);
  const arms = {};
  for (const name of armNames) {
    arms[name] = Object.assign({}, quality.arms[name], {
      latency: latencySummary(queries.map((query) => query.latency[name])),
      cost: costSummary(queries.map((query) => query.cost[name])),
    });
  }
  return {
    prompt_sha256: EXPECTED_SHA,
    layer,
    eval_window: EVAL_WINDOW,
    candidate_limit: 30,
    precision_when_no_return: 'N/A',
    ranking_quality_scope: '各组共同成功的有答案查询',
    end_to_end_scope: '全部有答案查询。技术失败的 Recall@15、NDCG@15、Hit@1 记为 0。',
    common_success_query_ids: quality.common_success_query_ids,
    empty_rule: quality.empty_rule,
    arms,
    c2: { status: 'BLOCKED', reason: 'NO_DEDICATED_RERANKER', scored: false },
    group_a_note: 'group-a-three-lane-rrf 才是正式 A 组。historical-dual-lane-rrf 是已冻结的关键词 + RAG 双路结果，不能当作 A 组。',
    llm_recall: recallBreakdown(queries),
  };
}

function buildFixedRecord({ query, gold, candidateIds, rrfOrder, rating }) {
  const failed = rating.status === 'FAILED';
  return {
    complete: true,
    layer: 'fixed-keyword-rag',
    query_id: query.query_id,
    query: query.query,
    expected_match: query.expected_match,
    prompt_sha256: EXPECTED_SHA,
    candidate_ids: candidateIds,
    input_sha256: rating.input_sha256 || '',
    historical_dual_lane_rrf: {
      kind: 'historical-dual-lane-rrf',
      not_group_a: true,
      order: rrfOrder,
      metrics: scoreArm(query, rrfOrder, gold, false),
      latency: latencyBlock({}),
    },
    B: {
      kind: 'rerank-v2.1',
      status: rating.status,
      reason: rating.reason || '',
      order: rating.order || [],
      candidate_ids: candidateIds,
      input_sha256: rating.input_sha256 || '',
      call_count: rating.call_count || 0,
      rating,
      metrics: scoreArm(query, rating.order || [], gold, failed),
      latency: latencyBlock({ rankMs: Number(rating.latency_ms) }),
    },
  };
}

function buildE2ERecord({
  query,
  gold,
  fixed,
  recall,
  keywordHits,
  ragHits,
  llmIds,
  c1Ids,
  c1,
  c1Reused,
  recallMs,
  fuseMs,
}) {
  const recallOk = recall.status === 'OK' && recall.rankedBy === 'model';
  const llmLane = recallOk
    ? {
      source: 'llm',
      hits: llmIds.map((id, index) => ({ video_id: id, rank: index + 1 })),
    }
    : { source: 'llm', status: 'FAILED', hits: [] };
  const fused = fuseLanes([
    { source: 'keyword', hits: keywordHits },
    { source: 'rag', hits: ragHits },
    llmLane,
  ], 60);
  const aOrder = fused.map((hit) => hit.video_id);
  const bFailed = fixed.B.status === 'FAILED';
  const c1Failed = c1.status === 'FAILED';
  return {
    complete: true,
    layer: 'end-to-end',
    query_id: query.query_id,
    query: query.query,
    expected_match: query.expected_match,
    prompt_sha256: EXPECTED_SHA,
    shared_llm_recall_once: true,
    recall: {
      status: recall.status,
      reason: recall.reason || '',
      ranked_by: recall.rankedBy || '',
      proposed_ids: recall.proposedIds || [],
      accepted_ids: llmIds,
      latency_ms: recallMs,
      traces: recall.traces || [],
      card_order_used_as_rank: false,
    },
    A: {
      kind: 'group-a-three-lane-rrf',
      not_historical_dual_lane: true,
      llm_contributed: recallOk,
      llm_status: recallOk ? 'OK' : (recall.reason || recall.status),
      candidate_ids: c1Ids,
      order: aOrder,
      call_count: 0,
      metrics: scoreArm(query, aOrder, gold, false),
      latency: latencyBlock({ llmRecallMs: recallMs, rankMs: fuseMs }),
    },
    B: {
      kind: 'rerank-v2.1',
      reused_fixed_pool: true,
      status: fixed.B.status,
      reason: fixed.B.reason || '',
      candidate_ids: fixed.candidate_ids,
      input_sha256: fixed.input_sha256 || '',
      order: fixed.B.order || [],
      call_count: 0,
      metrics: scoreArm(query, fixed.B.order || [], gold, bFailed),
      latency: latencyBlock({ rankMs: fixed.B.latency.rank_ms }),
    },
    C1: {
      kind: 'rerank-v2.1',
      reused_b_rating: c1Reused,
      status: c1.status,
      reason: c1.reason || '',
      candidate_ids: c1Ids,
      input_sha256: c1.input_sha256 || '',
      order: c1.order || [],
      call_count: c1Reused ? 0 : (c1.call_count || 0),
      rating: c1Reused ? undefined : c1,
      metrics: scoreArm(query, c1.order || [], gold, c1Failed),
      latency: latencyBlock({
        llmRecallMs: recallMs,
        rankMs: c1Reused ? fixed.B.latency.rank_ms : Number(c1.latency_ms),
      }),
    },
    C2: blockedC2(query.query_id),
  };
}

function fixedViews(records) {
  return records.map((record) => ({
    query_id: record.query_id,
    expected_match: record.expected_match,
    arms: {
      historical_dual_lane_rrf: record.historical_dual_lane_rrf.metrics,
      B: record.B.metrics,
    },
    latency: {
      historical_dual_lane_rrf: record.historical_dual_lane_rrf.latency,
      B: record.B.latency,
    },
    cost: {
      historical_dual_lane_rrf: { call_count: 0, list_price_estimate_cny: 0 },
      B: record.B.rating,
    },
  }));
}

function e2eViews(records) {
  return records.map((record) => ({
    query_id: record.query_id,
    expected_match: record.expected_match,
    llm_contributed: record.A.llm_contributed,
    recall_status: record.recall.status,
    recall_reason: record.recall.reason,
    arms: { A: record.A.metrics, B: record.B.metrics, C1: record.C1.metrics },
    latency: { A: record.A.latency, B: record.B.latency, C1: record.C1.latency },
    cost: {
      A: recallCost(record),
      B: { call_count: 0, list_price_estimate_cny: 0, usage_missing: false, reused_not_billed: true },
      C1: {
        call_count: record.C1.call_count,
        list_price_estimate_cny: record.C1.reused_b_rating ? 0 : (record.C1.rating && record.C1.rating.list_price_estimate_cny),
        usage_missing: record.C1.reused_b_rating ? false : !(record.C1.rating && typeof record.C1.rating.list_price_estimate_cny === 'number'),
      },
    },
  }));
}

function recallListPrice(traces) {
  if (!(traces || []).length) return null;
  let input = 0;
  let output = 0;
  for (const trace of traces) {
    if (!Number.isFinite(Number(trace.prompt_tokens)) || !Number.isFinite(Number(trace.completion_tokens))) return null;
    input += Number(trace.prompt_tokens);
    output += Number(trace.completion_tokens);
  }
  return listPriceCny(input, output);
}

function recallCost(record) {
  const traces = (record.recall && record.recall.traces) || [];
  const price = recallListPrice(traces);
  const failed = record.recall && record.recall.status === 'FAILED';
  return {
    call_count: traces.length,
    list_price_estimate_cny: price,
    usage_missing: price == null && (failed || traces.length > 0),
  };
}

async function commitIfAbsent(file, produce) {
  if (isComplete(file)) return false;
  const value = await produce();
  if (isComplete(file)) return false;
  writeJson(file, value);
  return true;
}

function noMatchRow(status, returned) {
  if (status === 'FAILED') return { result_status: 'ERROR', returned: 0 };
  if (!returned) return { result_status: 'EMPTY', returned: 0 };
  return { result_status: 'OK', returned };
}

function p95(values) {
  const nums = (values || []).filter((value) => Number.isFinite(value)).sort((left, right) => left - right);
  if (!nums.length) return null;
  return nums[Math.min(nums.length - 1, Math.ceil(nums.length * 0.95) - 1)];
}

function blockedC2(queryId) {
  return {
    arm: 'C2',
    query_id: queryId,
    status: 'BLOCKED',
    reason: 'NO_DEDICATED_RERANKER',
    order: [],
    call_count: 0,
    complete: true,
  };
}

function assertCheck(condition, message) {
  if (!condition) throw new Error(message);
}

async function fairnessSelfCheck() {
  const prompt = loadFrozenPrompt();
  const videos = new Map([
    ['a', { title: '甲', brandName: '', modelName: '', tags: [], intro: '' }],
    ['b', { title: '乙', brandName: '', modelName: '', tags: [], intro: '' }],
  ]);
  let calls = 0;
  const empty = await ratePool({
    chat: async () => { calls += 1; return {}; },
    systemPrompt: prompt,
    queryText: '空',
    ids: [],
    videosById: videos,
  });
  assertCheck(calls === 0 && empty.status === 'NO_CANDIDATES' && empty.order.length === 0, '空候选池不应调用模型');

  const irrelevant = scoreArm(
    { expected_match: 'Yes' },
    ['a'],
    [{ video_id: 'b', final_grade: 3 }],
    false,
  );
  assertCheck(irrelevant.ranking.recall === 0 && irrelevant.ranking.precision === 0 && irrelevant.ranking.hit_at_1 === 0, '有候选但无相关结果的分数不正确');

  const failed = await ratePool({
    chat: async () => { throw Object.assign(new Error('down'), { code: 'UNAVAILABLE' }); },
    systemPrompt: prompt,
    queryText: '失败',
    ids: ['a'],
    videosById: videos,
  });
  const failedScore = scoreArm({ expected_match: 'Yes' }, failed.order, [{ video_id: 'a', final_grade: 3 }], failed.status === 'FAILED');
  assertCheck(failed.status === 'FAILED' && failedScore.ranking == null && failedScore.end_to_end.recall === 0 && failedScore.end_to_end.precision == null, '重排序失败没有按端到端口径记分');

  const badJson = await ratePool({
    chat: async () => ({ message: { content: 'not-json' }, usage: { input: 3, output: 1 } }),
    systemPrompt: prompt,
    queryText: '格式',
    ids: ['a'],
    videosById: videos,
  });
  assertCheck(badJson.status === 'FAILED' && badJson.reason === 'FINAL_FORMAT' && badJson.order.length === 0, '非法 JSON 被当成了排序');

  const missing = await ratePool({
    chat: async () => ({ message: { content: JSON.stringify({ ratings: { a: 'DIRECT' } }) }, usage: { input: 4, output: 1 } }),
    systemPrompt: prompt,
    queryText: '遗漏',
    ids: ['a', 'b'],
    videosById: videos,
  });
  const duplicate = await ratePool({
    chat: async () => ({ message: { content: '{"ratings":{"a":"DIRECT","a":"WEAK"}}' }, usage: { input: 4, output: 1 } }),
    systemPrompt: prompt,
    queryText: '重复',
    ids: ['a'],
    videosById: videos,
  });
  assertCheck(missing.status === 'FAILED' && duplicate.status === 'FAILED' && duplicate.order.length === 0, '编号遗漏或重复被接受');

  const kept = programOrder(['a', 'b'], { a: 'UNRELATED', b: 'UNRELATED' });
  assertCheck(kept.length === 2, '重排序删除了候选');

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hqh-official-'));
  try {
    const file = path.join(directory, 'Q001.json');
    let produced = 0;
    const first = await commitIfAbsent(file, async () => {
      produced += 1;
      return { complete: true, value: 1 };
    });
    const second = await commitIfAbsent(file, async () => {
      produced += 1;
      return { complete: true, value: 2 };
    });
    assertCheck(first === true && second === false && produced === 1 && readJson(file).value === 1, '已完成结果被覆盖');
    fs.writeFileSync(path.join(directory, 'Q002.json.partial'), '{');
    assertCheck(isComplete(path.join(directory, 'Q002.json')) === false, '不完整记录被当成已完成');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }

  const query = { query_id: 'Y1', query: '合成', expected_match: 'Yes' };
  const gold = [{ video_id: 'a', final_grade: 3 }];
  const fixed = buildFixedRecord({
    query,
    gold,
    candidateIds: ['a'],
    rrfOrder: ['a'],
    rating: { status: 'OK', reason: '', order: ['a'], input_sha256: 'abc', call_count: 1, latency_ms: 10, list_price_estimate_cny: 0.01 },
  });
  const failedQuery = { query_id: 'Y2', query: '失败合成', expected_match: 'Yes' };
  const failedFixed = buildFixedRecord({
    query: failedQuery,
    gold,
    candidateIds: ['a'],
    rrfOrder: ['a'],
    rating: { status: 'FAILED', reason: 'FINAL_FORMAT', order: [], input_sha256: 'def', call_count: 1, latency_ms: 11 },
  });
  const summary = summaryDocument({
    layer: 'self-check',
    armNames: ['historical_dual_lane_rrf', 'B'],
    queries: fixedViews([fixed, failedFixed]),
  });
  assertCheck(summary.common_success_query_ids.length === 1 && summary.common_success_query_ids[0] === 'Y1', '共同成功子集不正确');
  assertCheck(summary.arms.B.end_to_end_all_yes.recall_at_15 === 0.5, '端到端口径没有把技术失败记为 0');
  assertCheck(summary.arms.B.ranking_quality_common_success.recall_at_15 === 1, '排序质量没有限制在共同成功子集');
  assertCheck(summary.arms.B.failure_rate === 0.5, '失败率不正确');
  assertCheck(summary.arms.B.latency.full_e2e_available === false && summary.arms.B.latency.keyword_available === false, '缺失的检索耗时被当成完整 P95');
  assertCheck(fixed.historical_dual_lane_rrf.kind !== fixed.B.kind && fixed.historical_dual_lane_rrf.not_group_a === true, '历史双路 RRF 与 B 组没有分开');

  const e2e = buildE2ERecord({
    query,
    gold,
    fixed,
    recall: { status: 'FAILED', reason: 'TIMEOUT', rankedBy: '', proposedIds: ['card-order'], traces: [] },
    keywordHits: [{ video_id: 'a', video_title: '甲', rank: 1 }],
    ragHits: [],
    llmIds: [],
    c1Ids: ['a'],
    c1: fixed.B.rating,
    c1Reused: true,
    recallMs: 20,
    fuseMs: 1,
  });
  assertCheck(e2e.A.kind === 'group-a-three-lane-rrf' && e2e.A.order.length === 1 && e2e.A.order[0] === 'a', '主动召回失败后 A 组使用了错误候选');
  assertCheck(!e2e.A.order.includes('card-order') && e2e.recall.card_order_used_as_rank === false, '卡片顺序被当成了名次');
  assertCheck(e2e.B.reused_fixed_pool === true && e2e.B.call_count === 0, '端到端 B 组重复调用了模型');
  assertCheck(e2e.C1.reused_b_rating === true && e2e.C1.call_count === 0 && e2e.shared_llm_recall_once === true, '相同候选池没有复用同一次结果');
  assertCheck(e2e.C2.status === 'BLOCKED', 'C2 被写成了可运行成绩');
  assertCheck(e2e.A.metrics.eval_window === 15 && e2e.B.candidate_ids[0] === 'a', '评价窗口或候选池不正确');

  const longOrder = Array.from({ length: 16 }, (unused, index) => `v${index}`);
  const windowScore = scoreArm(
    { expected_match: 'Yes' },
    longOrder,
    [{ video_id: 'v15', final_grade: 3 }],
    false,
  );
  assertCheck(EVAL_WINDOW === 15 && windowScore.ranking.recall === 0, '评价窗口不是前 15 条');

  const noMatch = summarizeArms([
    {
      query_id: 'N1',
      expected_match: 'No',
      arms: {
        A: scoreArm({ expected_match: 'No' }, ['a', 'b'], [], false),
        B: scoreArm({ expected_match: 'No' }, ['a', 'b'], [], false),
      },
    },
    {
      query_id: 'N2',
      expected_match: 'No',
      arms: {
        A: scoreArm({ expected_match: 'No' }, [], [], false),
        B: scoreArm({ expected_match: 'No' }, [], [], false),
      },
    },
  ], ['A', 'B']);
  assertCheck(noMatch.arms.A.no_match.correct_empty === 1 && noMatch.arms.A.no_match.false_recall_queries === 1, '空结果规则不统一');
  assertCheck(noMatch.arms.A.no_match.false_recall_queries === noMatch.arms.B.no_match.false_recall_queries, '某一组使用了额外过滤');
}

async function selfCheck() {
  const prices = listPriceCny(1000000, 1000000);
  if (prices !== 5) throw new Error('标价估算自检未通过');
  if (p95([1]) !== 1 || p95([1, 2, 3, 4]) !== 4) throw new Error('P95 自检未通过');
  if (blockedC2('Q000').status !== 'BLOCKED') throw new Error('C2 状态自检未通过');
  if (EVAL_WINDOW !== 15) throw new Error('评价窗口不是 15');
  loadFrozenPrompt();
  await fairnessSelfCheck();
}

module.exports = {
  EXPECTED_SHA,
  HYBRID_DIR,
  OFFICIAL_DIR,
  PARAMS,
  blockedC2,
  buildE2ERecord,
  buildFixedRecord,
  candidatePayload,
  commitIfAbsent,
  c1PoolPlan,
  e2eViews,
  fixedViews,
  idsFor,
  inputSha,
  isComplete,
  listPriceCny,
  loadFrozenPrompt,
  noMatchRow,
  noMatchStats,
  p95,
  rankedIds,
  ratePool,
  readJson,
  sameSet,
  scoreArm,
  selfCheck,
  summaryDocument,
  writeJson,
};

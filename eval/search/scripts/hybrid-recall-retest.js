'use strict';

const fs = require('fs');
const path = require('path');
const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
const { resolveTextModel } = require('../../../cloudfunctions/agent/lib/ai-runtime');
const { findVideos } = require('../../../cloudfunctions/search/lib/findVideos');
const { EMBEDDING_MODEL } = require('../../../cloudfunctions/search/lib/searchConfig');
const { usableChunk } = require('../../../cloudfunctions/search/lib/vectorRank');
const { loadCollection } = require('./rag-baseline');
const { CANDIDATE_LIMIT } = require('./rag-baseline-v2-rank');
const { snapshotProblems } = require('./hybrid-fuse');
const { runEvalRecall } = require('./hybrid-recall-loop');
const { listPriceCny } = require('./hybrid-official-common');
const { elapsedMs, openLedger } = require('./hybrid-timing-ledger');
const {
  BASELINE,
  checkChunks,
  evaluateThreshold,
  fuseQuery,
  llmIdsOf,
  loadLocal,
  relevantGold,
  round6,
  scoreAll,
  snapshotVideos,
} = require('./hybrid-threshold-scan');

const OUT_DIR = path.join(__dirname, '../datasets/120data/hybrid/recall-retest');
const TIMING_LEDGER = path.join(__dirname, '../datasets/120data/hybrid/timing-e2e-120/attempt-ledger.json');
const QUERIES = ['Q084', 'Q093', 'Q043', 'Q075'];
const ROUNDS = [1, 2];
const GOAL_HEX = '3fe094360b3a6310';
const HTTP_PER_RUN = 3;
const HTTP_TOTAL = 24;
const BUDGET_MS = 20000;
const MAX_CALLS = 3;
const WINDOW = 15;
const TARGETS = {
  Q043: ['2612439e6aa0d5df027dabba60e15ed6'],
  Q075: ['2612439e6aa0d5df027dabba60e15ed6'],
  Q084: ['37138adf6aa0d81601adb32e7c46965d', '37138adf6aa9037b02359ad1332f4c93'],
  Q093: ['345cf9926ab7981901c2db921d775eac', 'c1dc89f26aa8fdd30319553f692b1e89'],
};

function goalThreshold() {
  return Buffer.from(GOAL_HEX, 'hex').readDoubleBE(0);
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function schedule() {
  const rows = [];
  for (const round of ROUNDS) {
    for (const queryId of QUERIES) rows.push({ round, query_id: queryId });
  }
  return rows;
}

function selectVector(sorted, threshold) {
  return sorted.filter((hit) => hit.cosine >= threshold).slice(0, CANDIDATE_LIMIT);
}

function estimateFromHistory() {
  const ledger = JSON.parse(fs.readFileSync(TIMING_LEDGER, 'utf8'));
  const rows = ledger.attempts.filter((attempt) => QUERIES.includes(attempt.query_id) && String(attempt.kind).startsWith('recall'));
  let input = 0;
  let output = 0;
  let priced = 0;
  let unpriced = 0;
  for (const attempt of rows) {
    if (typeof attempt.input_tokens === 'number' && typeof attempt.output_tokens === 'number') {
      input += attempt.input_tokens;
      output += attempt.output_tokens;
      priced += 1;
    } else {
      unpriced += 1;
    }
  }
  const historical = listPriceCny(input, output);
  const runs = QUERIES.length * 3;
  return {
    historical_recall_runs: runs,
    historical_http: rows.length,
    priced_http: priced,
    unpriced_http: unpriced,
    historical_list_price_cny: historical,
    this_round_estimate_cny: historical == null ? null : historical * (QUERIES.length * ROUNDS.length) / runs,
    cost_is_bill: false,
    note: '按这四条在全量计时中三次架构的已知 Token 等比例折到 8 次运行。超时没有 Token，不记为 0 元。这是估算，不是账单，也不是硬上限。',
  };
}

function assertTargets(replays) {
  const problems = [];
  for (const queryId of QUERIES) {
    const gained = new Set();
    for (const row of replays) {
      if (row.query_id !== queryId) continue;
      for (const id of row.gained_relevant || []) gained.add(id);
    }
    const expected = TARGETS[queryId];
    if (expected.length !== gained.size || expected.some((id) => !gained.has(id))) {
      problems.push(`${queryId} 的目标与历史回放净增不一致`);
    }
  }
  return problems;
}

function gradeOf(rows, videoId) {
  const found = (rows || []).find((row) => String(row.video_id) === videoId);
  return found ? Number(found.final_grade) : null;
}

function buildReference(pack, scored, threshold) {
  const queries = {};
  for (const queryId of QUERIES) {
    const query = pack.tables.queries.find((item) => item.query_id === queryId);
    const keyword = pack.keywordByQuery.get(queryId) || [];
    const vector = selectVector(scored.get(queryId), threshold).map((hit, index) => ({
      video_id: hit.video_id,
      rank: index + 1,
      cosine: hit.cosine,
    }));
    const officialIds = llmIdsOf(pack.official.get(queryId).recall);
    const order = fuseQuery(keyword, vector, officialIds);
    const goldRows = pack.tables.gold.get(queryId) || [];
    queries[queryId] = {
      query: query.query,
      official_reason: pack.official.get(queryId).recall.reason,
      official_accepted_ids: officialIds,
      keyword_ids: keyword.map((hit) => hit.video_id),
      vector_ids: vector.map((hit) => hit.video_id),
      reference_top15: order.slice(0, WINDOW),
      targets: TARGETS[queryId].map((videoId) => ({
        video_id: videoId,
        grade: gradeOf(goldRows, videoId),
        in_reference_top15: order.slice(0, WINDOW).includes(videoId),
      })),
    };
  }
  return {
    threshold_raw: threshold,
    threshold_hex: GOAL_HEX,
    comparison: 'cosine >= threshold_raw，然后按 cosine desc、publishedAt desc、video_id asc 取前 30',
    frozen_before_model_calls: true,
    queries,
  };
}

async function liveHy3(input) {
  const payload = { model: input.model, messages: input.messages, stream: false };
  for (const name of ['tools', 'tool_choice']) {
    if (input[name] !== undefined) payload[name] = input[name];
  }
  let response;
  try {
    response = await fetch(`https://${String(process.env.TCB_ENV_ID).trim()}.api.tcloudbasegateway.com/v1/ai/cloudbase/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${String(process.env.TCB_API_KEY).trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(Number(input.timeoutMs) || BUDGET_MS),
    });
  } catch (error) {
    const timed = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    const wrapped = new Error(timed ? 'TIMEOUT' : 'UNAVAILABLE');
    wrapped.code = wrapped.message;
    throw wrapped;
  }
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (error) { parsed = null; }
  if (response.status < 200 || response.status >= 300 || !parsed || !parsed.choices || !parsed.choices[0] || !parsed.choices[0].message) {
    const wrapped = new Error('UNAVAILABLE');
    wrapped.code = 'UNAVAILABLE';
    throw wrapped;
  }
  const choice = parsed.choices[0];
  const usage = parsed.usage || {};
  return {
    message: choice.message,
    finish_reason: choice.finish_reason || '',
    model: parsed.model || input.model,
    request_id: parsed.id || parsed.request_id || response.headers.get('x-request-id') || null,
    usage: {
      input: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : null,
      output: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : null,
    },
  };
}

function bindChat(ledger, spec, transport) {
  let seq = 0;
  return async function chat(input) {
    seq += 1;
    if (seq > HTTP_PER_RUN) {
      const blocked = new Error('BUDGET');
      blocked.code = 'BUDGET';
      throw blocked;
    }
    const gate = ledger.begin({
      query_id: spec.queryId,
      stage: `${spec.queryId}:r${spec.round}:${seq}`,
      kind: 'recall',
    });
    if (gate.action !== 'send') {
      const code = gate.action === 'budget_exhausted' ? 'BUDGET' : 'PENDING_ATTEMPT';
      const blocked = new Error(code);
      blocked.code = code;
      throw blocked;
    }
    const started = process.hrtime.bigint();
    try {
      const reply = await transport(input);
      const inputTokens = reply && reply.usage && typeof reply.usage.input === 'number' ? reply.usage.input : null;
      const outputTokens = reply && reply.usage && typeof reply.usage.output === 'number' ? reply.usage.output : null;
      ledger.finish(gate.attempt.id, {
        status: 'completed',
        latency_ms: elapsedMs(started),
        request_id: (reply && reply.request_id) || null,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        list_price_cny: listPriceCny(inputTokens, outputTokens),
      });
      return reply;
    } catch (error) {
      const code = (error && error.code) || 'UNAVAILABLE';
      ledger.finish(gate.attempt.id, {
        status: code === 'TIMEOUT' ? 'timeout' : 'failed',
        latency_ms: elapsedMs(started),
        request_id: null,
        input_tokens: null,
        output_tokens: null,
        list_price_cny: null,
      });
      if (error && error.code) throw error;
      const wrapped = new Error(code);
      wrapped.code = code;
      throw wrapped;
    }
  };
}

function acceptedIds(result) {
  if (!result || result.status !== 'OK' || result.rankedBy !== 'model') return [];
  return (result.acceptedIds || []).map((id) => String(id));
}

function judgeRun(spec) {
  const gold = new Set(relevantGold(spec.goldRows));
  const reference = new Set(spec.referenceTop15);
  const top = spec.order.slice(0, WINDOW);
  const topSet = new Set(top);
  const toolIds = new Set();
  for (const call of spec.toolCalls || []) {
    if (!call.executed) continue;
    for (const card of call.cards || []) toolIds.add(String(card.id));
  }
  const accepted = new Set(spec.accepted);
  return {
    targets: spec.targets.map((target) => ({
      video_id: target.video_id,
      grade: target.grade,
      tool_found: toolIds.has(target.video_id),
      model_selected: accepted.has(target.video_id),
      in_top15: topSet.has(target.video_id),
    })),
    gained_relevant: top.filter((id) => gold.has(id) && !reference.has(id)),
    displaced_relevant: Array.from(reference).filter((id) => gold.has(id) && !topSet.has(id)),
    unlabeled: top.filter((id) => !gold.has(id)),
  };
}

function reproduce(runs) {
  const rows = [];
  for (const queryId of QUERIES) {
    for (const videoId of TARGETS[queryId]) {
      const hits = runs.filter((run) => run.query_id === queryId && run.targets.some((target) => target.video_id === videoId && target.in_top15));
      rows.push({
        query_id: queryId,
        video_id: videoId,
        reproduced_runs: hits.length,
        label: hits.length === 2 ? '两次' : (hits.length === 1 ? '一次' : '零次'),
      });
    }
  }
  return rows;
}

function runFile(queryId, round) {
  return path.join(OUT_DIR, 'runs', `${queryId}-r${round}.json`);
}

function priorAttempts(ledger, queryId, round) {
  return ledger.attempts().filter((attempt) => String(attempt.stage || '').startsWith(`${queryId}:r${round}:`));
}

async function recallOnce(spec) {
  const existing = runFile(spec.queryId, spec.round);
  if (fs.existsSync(existing)) return JSON.parse(fs.readFileSync(existing, 'utf8'));
  const prior = priorAttempts(spec.ledger, spec.queryId, spec.round);
  if (prior.length) {
    const blocked = new Error('PENDING_ATTEMPT');
    blocked.code = 'PENDING_ATTEMPT';
    throw blocked;
  }
  const recall = await runEvalRecall({
    chat: bindChat(spec.ledger, spec, spec.transport),
    model: spec.model,
    query: spec.queryText,
    findVideos: (toolQuery) => findVideos(spec.videos, toolQuery, spec.synonyms),
    now: spec.now || Date.now,
    budgetMs: BUDGET_MS,
    maxCalls: MAX_CALLS,
  });
  const accepted = acceptedIds(recall);
  const order = fuseQuery(spec.keyword, spec.vector, accepted);
  const judged = judgeRun({
    goldRows: spec.goldRows,
    referenceTop15: spec.referenceTop15,
    order,
    toolCalls: recall.tool_calls,
    accepted,
    targets: spec.targets,
  });
  const saved = {
    query_id: spec.queryId,
    round: spec.round,
    status: recall.status,
    reason: recall.reason,
    ranked_by: recall.rankedBy || '',
    turns: (recall.stages || []).filter((stage) => stage.phase === 'model_request').map((stage) => ({
      turn: stage.turn,
      latency_ms: stage.latency_ms,
      remaining_ms: stage.remaining_ms,
      outcome: stage.outcome,
    })),
    tool_queries: (recall.tool_calls || []).map((call) => ({
      query: call.query,
      executed: call.executed,
      video_ids: (call.cards || []).map((card) => card.id),
    })),
    accepted_ids: accepted,
    top15: order.slice(0, WINDOW),
    targets: judged.targets,
    gained_relevant: judged.gained_relevant,
    displaced_relevant: judged.displaced_relevant,
    unlabeled: judged.unlabeled,
  };
  writeJson(existing, saved);
  return saved;
}

function reportText(reference, runs, priced) {
  const lines = [];
  lines.push('# 主动召回定向复测');
  lines.push('');
  lines.push('向量阈值固定为原始达标档，关键词名单使用正式结果，融合使用 A 组 RRF。没有调用 Embedding 或 Reranker。主动召回沿用正式 Prompt、hy3 和 20 秒预算。自动重试关闭。目标编号和等级只用于事后评价。');
  lines.push('');
  lines.push(`已知费用折算约 ¥${priced.this_round_estimate_cny.toFixed(6)}，其中历史超时 ${priced.unpriced_http} 次没有 Token。这不是账单。`);
  lines.push('');
  lines.push('| 查询 | 轮次 | 结果 | 接受名单 | 目标进入前 15 | 新进相关 | 挤出相关 | 未判定 |');
  lines.push('| --- | ---: | --- | --- | --- | ---: | ---: | ---: |');
  for (const run of runs) {
    const entered = run.targets.filter((target) => target.in_top15).map((target) => target.video_id.slice(0, 8));
    lines.push(`| ${run.query_id} | ${run.round} | ${run.reason || run.status} | ${run.accepted_ids.length} | ${entered.join('、') || '无'} | ${run.gained_relevant.length} | ${run.displaced_relevant.length} | ${run.unlabeled.length} |`);
  }
  lines.push('');
  lines.push('## 六个目标');
  lines.push('');
  for (const item of reproduce(runs)) {
    lines.push(`${item.query_id} ${item.video_id}：${item.label}`);
  }
  lines.push('');
  const timeouts = runs.filter((run) => run.reason === 'TIMEOUT' || run.reason === 'BUDGET');
  lines.push(`超时或在交回名单前用尽往返的有 ${timeouts.length} 次：${timeouts.map((run) => `${run.query_id} 第 ${run.round} 轮 ${run.reason}`).join('、') || '无'}。`);
  lines.push('');
  for (const run of runs) {
    lines.push(`### ${run.query_id} 第 ${run.round} 轮`);
    lines.push('');
    for (const target of run.targets) {
      lines.push(`${target.video_id}：工具${target.tool_found ? '找到' : '没找到'}，模型${target.model_selected ? '选中' : '没选'}，最终${target.in_top15 ? '进入' : '没有进入'}前 15。`);
    }
    const queries = run.tool_queries.map((call) => `${call.executed ? '' : '未执行 '}${call.query}（${call.video_ids.length}）`).join('；');
    lines.push(`工具查询：${queries || '无'}。接受：${run.accepted_ids.join('、') || '无'}。`);
    lines.push('');
  }
  lines.push('## 下一处');
  lines.push('');
  lines.push(nextStep(runs));
  lines.push('');
  lines.push('对照对象在 `reference.json`。逐次记录在 `runs/`。');
  lines.push('');
  return lines.join('\n');
}

function nextStep(runs) {
  const late = [];
  const missed = [];
  for (const queryId of QUERIES) {
    for (const videoId of TARGETS[queryId]) {
      const rows = runs.filter((run) => run.query_id === queryId).map((run) => run.targets.find((target) => target.video_id === videoId));
      const found = rows.some((target) => target && target.tool_found);
      const entered = rows.filter((target) => target && target.in_top15).length;
      const cutOff = runs.some((run) => run.query_id === queryId && (run.reason === 'TIMEOUT' || run.reason === 'BUDGET') && run.targets.some((target) => target.video_id === videoId && target.tool_found && !target.model_selected));
      if (entered === 2) continue;
      if (cutOff) late.push(`${queryId}`);
      else if (!found) missed.push(`${queryId}`);
    }
  }
  if (late.length && !missed.length) return '工具已经找到目标，但没有及时交回名单。下一项只给最终确认预留时间，不改工具查询。';
  if (missed.length && !late.length) return '工具没有找到目标。下一步检查工具查询和匹配，不改确认时间。';
  if (late.length && missed.length) return '两类情况都有：有的目标是工具找到了但名单没交回，有的是工具没找到。先不改代码，按查询分开决定。';
  return '六个目标都两次进入前 15。这一轮不再改阈值或召回。';
}

async function main() {
  const threshold = goalThreshold();
  const priced = estimateFromHistory();
  writeJson(path.join(OUT_DIR, 'budget.json'), Object.assign({
    query_runs: 8,
    http_per_run: HTTP_PER_RUN,
    http_total: HTTP_TOTAL,
    auto_retry: false,
    budget_ms: BUDGET_MS,
    max_tool_calls: MAX_CALLS,
  }, priced));
  console.log(JSON.stringify({ estimate_cny: priced.this_round_estimate_cny, unpriced_historical_http: priced.unpriced_http, http_total: HTTP_TOTAL }, null, 2));
  const pack = loadLocal();
  if (pack.cacheErrors.length) {
    console.error('查询缓存不一致，未调用模型。');
    process.exitCode = 2;
    return;
  }
  const replayProblems = assertTargets(JSON.parse(fs.readFileSync(path.join(__dirname, '../datasets/120data/hybrid/threshold-contrast/replays.json'), 'utf8')));
  if (replayProblems.length || round6(threshold) !== '0.518092') {
    console.error(`目标或阈值不一致：${replayProblems.join('；')}。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const required = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY', 'TCB_API_KEY'];
  const missing = required.filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    console.error(`缺少凭证：${missing.join('、')}。预算已输出，未调用模型。`);
    process.exitCode = 2;
    return;
  }
  console.log('正在只读视频和视频块。计数超过 3 秒会打印警告，这还不是模型调用。');
  const app = cloudbase.init({
    env: String(process.env.TCB_ENV_ID).trim(),
    secretId: String(process.env.TCB_SECRET_ID).trim(),
    secretKey: String(process.env.TCB_SECRET_KEY).trim(),
  });
  const db = app.database();
  const videos = await loadCollection(db, 'videos', { status: 'published' });
  const chunks = await loadCollection(db, 'search_chunks');
  const synonyms = await loadCollection(db, 'synonyms');
  const problems = snapshotProblems(pack.snapshot, videos).concat(checkChunks(pack.snapshot, chunks).problems);
  if (synonyms.length) problems.push(`同义词 ${synonyms.length} 条`);
  const config = await db.collection('admin_config').doc('agent_models').get();
  const model = resolveTextModel({ place: 'video_search', stored: config && config.data, env: process.env });
  if (model !== 'hy3') problems.push(`video_search 解析为 ${model}`);
  pack.videos = snapshotVideos(pack.snapshot);
  pack.chunks = chunks.filter((chunk) => chunk && chunk.sourceType === 'video');
  for (const video of pack.videos) {
    const chunk = pack.chunks.find((item) => String(item.sourceId) === video._id);
    if (!usableChunk(video, chunk, EMBEDDING_MODEL)) problems.push(`${video._id} 不能用于排名`);
  }
  if (problems.length) {
    console.error(`索引或目录不一致：${problems.join('；')}。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const scored = scoreAll(pack.videos, pack.chunks, pack.tables.queries, pack.cache);
  const baseline = evaluateThreshold(pack, scored, BASELINE);
  const goal = evaluateThreshold(pack, scored, threshold);
  if (round6(baseline.summary.recall_at_15) !== '0.665950' || round6(goal.summary.recall_at_15) !== '0.850977') {
    console.error('达标档没有复现，未调用模型。');
    process.exitCode = 2;
    return;
  }
  const reference = buildReference(pack, scored, threshold);
  const already = Object.values(reference.queries).some((query) => query.targets.some((target) => target.in_reference_top15));
  if (already) {
    console.error('目标视频已经在正式名单的达标档前 15 里，未调用模型。');
    process.exitCode = 2;
    return;
  }
  writeJson(path.join(OUT_DIR, 'reference.json'), reference);
  console.log('对照对象已固定。开始交错复测，模型调用最多 24 次。');
  const ledger = openLedger(path.join(OUT_DIR, 'attempt-ledger.json'), { recall: HTTP_TOTAL });
  const sortedVideos = videos.slice().sort((left, right) => String(left._id).localeCompare(String(right._id)));
  const runs = [];
  for (const item of schedule()) {
    const query = pack.tables.queries.find((row) => row.query_id === item.query_id);
    const fixed = reference.queries[item.query_id];
    const saved = await recallOnce({
      ledger,
      transport: liveHy3,
      model,
      queryId: item.query_id,
      round: item.round,
      queryText: query.query,
      videos: sortedVideos,
      synonyms: [],
      keyword: pack.keywordByQuery.get(item.query_id) || [],
      vector: fixed.vector_ids.map((id, index) => ({ video_id: id, rank: index + 1 })),
      goldRows: pack.tables.gold.get(item.query_id),
      referenceTop15: fixed.reference_top15,
      targets: fixed.targets,
    });
    runs.push(saved);
    console.log(`${item.query_id} 第 ${item.round} 轮 ${saved.reason || saved.status} 接受 ${saved.accepted_ids.length}`);
  }
  writeJson(path.join(OUT_DIR, 'summary.json'), { runs: runs.map((run) => ({ query_id: run.query_id, round: run.round, reason: run.reason, gained: run.gained_relevant.length, displaced: run.displaced_relevant.length })), reproduction: reproduce(runs) });
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText(reference, runs, priced), 'utf8');
  console.log(JSON.stringify({ written: runs.length, reproduction: reproduce(runs), timeouts: runs.filter((run) => run.reason === 'TIMEOUT' || run.reason === 'BUDGET').map((run) => `${run.query_id}:r${run.round}:${run.reason}`) }, null, 2));
}

module.exports = {
  GOAL_HEX,
  HTTP_PER_RUN,
  QUERIES,
  TARGETS,
  acceptedIds,
  bindChat,
  liveHy3,
  goalThreshold,
  judgeRun,
  nextStep,
  reproduce,
  schedule,
};

if (require.main === module) {
  Promise.resolve(main()).catch((error) => {
    console.error(String((error && error.message) || error).replace(/Bearer\s+\S+/gi, 'Bearer [redacted]'));
    process.exitCode = 1;
  });
}

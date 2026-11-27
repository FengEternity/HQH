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
const { openLedger } = require('./hybrid-timing-ledger');
const { fallbackCandidates } = require('./hybrid-timeout-fallback');
const {
  BASELINE,
  checkChunks,
  evaluateThreshold,
  fuseQuery,
  loadLocal,
  relevantGold,
  round6,
  scoreAll,
  snapshotVideos,
} = require('./hybrid-threshold-scan');
const {
  acceptedIds,
  bindChat,
  goalThreshold,
  liveHy3,
} = require('./hybrid-recall-retest');

const SAMPLE = path.join(__dirname, '../datasets/120data/hybrid/timeout-fallback-precheck/sample.json');
const OUT_DIR = path.join(__dirname, '../datasets/120data/hybrid/timeout-fallback-collect');
const HTTP_TOTAL = 60;
const BUDGET_MS = 20000;
const MAX_CALLS = 3;
const WINDOW = 15;
const HISTORICAL_POSITIVE = ['Q084', 'Q093', 'Q043', 'Q075'];

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function loadPlan() {
  const sample = JSON.parse(fs.readFileSync(SAMPLE, 'utf8'));
  const noMatch = (sample.no_match || []).map((row) => row.query_id);
  const yes = (sample.yes_controls || []).map((row) => row.query_id);
  const planned = sample.planned_queries || [];
  if (planned.length !== 20 || noMatch.length !== 12 || yes.length !== 8) {
    throw new Error('固定名单不是 12 条无匹配加 8 条有答案');
  }
  if (planned.join(',') !== noMatch.concat(yes).join(',')) {
    throw new Error('planned_queries 与两组名单不一致');
  }
  return { noMatch, yes, planned };
}

function selectVector(sorted, threshold) {
  return sorted.filter((hit) => hit.cosine >= threshold).slice(0, CANDIDATE_LIMIT);
}

function pairLists(reason, accepted, toolQueries) {
  const timeout = reason === 'TIMEOUT';
  const controlIds = timeout ? [] : accepted;
  const experimentIds = timeout ? fallbackCandidates(toolQueries, 3) : accepted.slice();
  return { timeout, controlIds, experimentIds };
}

function diffTops(control, experiment, goldIds) {
  const gold = new Set(goldIds || []);
  const controlSet = new Set(control);
  const experimentSet = new Set(experiment);
  return {
    gained_relevant: experiment.filter((id) => gold.has(id) && !controlSet.has(id)),
    displaced_relevant: control.filter((id) => gold.has(id) && !experimentSet.has(id)),
    new_unlabeled: experiment.filter((id) => !gold.has(id) && !controlSet.has(id)),
    added_videos: experiment.filter((id) => !controlSet.has(id)),
    first_changed: (experiment[0] || '') !== (control[0] || ''),
    empty_to_nonempty: control.length === 0 && experiment.length > 0,
  };
}

function usageOf(traces) {
  let input = 0;
  let output = 0;
  let priced = 0;
  let unpriced = 0;
  for (const trace of traces || []) {
    const prompt = trace.prompt_tokens;
    const completion = trace.completion_tokens;
    if (typeof prompt === 'number' && typeof completion === 'number') {
      input += prompt;
      output += completion;
      priced += 1;
    } else if (trace.status === 'FAILED') {
      unpriced += 1;
    }
  }
  return {
    input_tokens: priced ? input : null,
    output_tokens: priced ? output : null,
    priced_calls: priced,
    unpriced_calls: unpriced,
    list_price_cny: priced && unpriced === 0 ? listPriceCny(input, output) : (priced ? listPriceCny(input, output) : null),
    list_price_complete: unpriced === 0,
  };
}

function runFile(queryId) {
  return path.join(OUT_DIR, 'runs', `${queryId}.json`);
}

async function collectOne(spec) {
  const existing = runFile(spec.queryId);
  if (fs.existsSync(existing)) return JSON.parse(fs.readFileSync(existing, 'utf8'));
  const prior = spec.ledger.attempts().filter((attempt) => String(attempt.stage || '').startsWith(`${spec.queryId}:r1:`));
  if (prior.length) {
    const blocked = new Error('PENDING_ATTEMPT');
    blocked.code = 'PENDING_ATTEMPT';
    throw blocked;
  }
  const recall = await runEvalRecall({
    chat: bindChat(spec.ledger, { queryId: spec.queryId, round: 1 }, spec.transport),
    model: spec.model,
    query: spec.queryText,
    findVideos: (toolQuery) => findVideos(spec.videos, toolQuery, []),
    now: spec.now || Date.now,
    budgetMs: BUDGET_MS,
    maxCalls: MAX_CALLS,
  });
  const accepted = acceptedIds(recall);
  const toolQueries = (recall.tool_calls || []).map((call) => ({
    query: call.query,
    executed: call.executed,
    video_ids: (call.cards || []).map((card) => String(card.id)),
  }));
  const paired = pairLists(recall.reason, accepted, toolQueries);
  const control = fuseQuery(spec.keyword, spec.vector, paired.controlIds).slice(0, WINDOW);
  const experiment = fuseQuery(spec.keyword, spec.vector, paired.experimentIds).slice(0, WINDOW);
  const goldIds = relevantGold(spec.goldRows);
  const judged = diffTops(control, experiment, goldIds);
  const saved = {
    query_id: spec.queryId,
    group: spec.group,
    status: recall.status,
    reason: recall.reason,
    ranked_by: recall.rankedBy || '',
    turns: (recall.stages || []).filter((stage) => stage.phase === 'model_request').map((stage) => ({
      turn: stage.turn,
      latency_ms: stage.latency_ms,
      remaining_ms: stage.remaining_ms,
      outcome: stage.outcome,
    })),
    tool_queries: toolQueries,
    accepted_ids: accepted,
    fallback_ids: paired.timeout ? paired.experimentIds : [],
    control_top15: control,
    experiment_top15: experiment,
    card_count: toolQueries.reduce((sum, call) => sum + (call.executed ? call.video_ids.length : 0), 0),
    usage: usageOf(recall.traces),
    judged,
  };
  writeJson(existing, saved);
  return saved;
}

function summarize(runs, group) {
  const rows = runs.filter((run) => run.group === group);
  const timeouts = rows.filter((run) => run.reason === 'TIMEOUT');
  const withCards = timeouts.filter((run) => run.card_count > 0);
  return {
    queries: rows.length,
    timeouts: timeouts.length,
    timeouts_with_cards: withCards.length,
    fallback_triggered: timeouts.length,
    empty_to_nonempty: timeouts.filter((run) => run.judged.empty_to_nonempty).length,
    gained_relevant: rows.reduce((sum, run) => sum + run.judged.gained_relevant.length, 0),
    displaced_relevant: rows.reduce((sum, run) => sum + run.judged.displaced_relevant.length, 0),
    new_unlabeled: rows.reduce((sum, run) => sum + run.judged.new_unlabeled.length, 0),
  };
}

function judgment(noMatch, yes) {
  if (noMatch.timeouts + yes.timeouts === 0) {
    return '这 20 条没有实际超时。回退没有被触发，不能据此判断机制。不为凑样本再跑。';
  }
  if (noMatch.empty_to_nonempty > 0 || yes.new_unlabeled > yes.gained_relevant || yes.displaced_relevant > 0) {
    return '回退在这批对照里出现了空变非空、挤出相关或未标注多于新增相关。先不继续扩大验证。';
  }
  if (yes.gained_relevant > 0 && noMatch.empty_to_nonempty === 0 && yes.new_unlabeled === 0) {
    return '有答案对照有新增相关，无匹配没有被回退从空变成非空，也没有新的未标注。机制仍值得再验证，但前一轮 4 条正例不并入这批分母。';
  }
  return '超时样本以本轮实际次数为准。差异不足以把回退当成稳定收益，先不追加调用。';
}

function reportText(runs, priced) {
  const noMatch = summarize(runs, '无匹配');
  const yes = summarize(runs, '有答案');
  const lines = [];
  lines.push('# 超时回退扩大采集');
  lines.push('');
  lines.push('每条查询只跑一次主动召回。没有调用 Embedding 或 Reranker，也没有改生产配置。对照在超时时使用空名单；实验只在超时时轮流取卡，最多 3 张。正常完成两组名单相同。历史阈值扫描里无匹配非空 5/12 只作背景，本轮差异以这次配对为准。前一轮 Q084、Q093、Q043、Q075 的收益单独保留，不进入下面的分母。');
  lines.push('');
  lines.push(`已计价的调用约 ¥${priced == null ? '未知' : priced.toFixed(6)}。超时缺 Token 的调用不记为 0 元。这不是账单。`);
  lines.push('');
  lines.push('## 无匹配');
  lines.push('');
  lines.push(`12 条里实际超时 ${noMatch.timeouts} 条，超时且有卡片 ${noMatch.timeouts_with_cards} 条。回退触发分母是 ${noMatch.fallback_triggered}，全组分母是 12。回退后空变非空 ${noMatch.empty_to_nonempty} 条。`);
  lines.push('');
  lines.push('| 查询 | 状态 | 对照条数 | 实验条数 | 空变非空 | 新增视频 | 首条变化 |');
  lines.push('| --- | --- | ---: | ---: | --- | ---: | --- |');
  for (const run of runs.filter((item) => item.group === '无匹配')) {
    const nonempty = run.control_top15.length > 0;
    lines.push(`| ${run.query_id} | ${run.reason} | ${run.control_top15.length} | ${run.experiment_top15.length} | ${run.judged.empty_to_nonempty ? '是' : '否'} | ${nonempty ? run.judged.added_videos.length : 0} | ${nonempty && run.judged.first_changed ? '是' : '否'} |`);
  }
  lines.push('');
  lines.push('## 有答案');
  lines.push('');
  lines.push(`8 条里实际超时 ${yes.timeouts} 条。回退触发分母是 ${yes.fallback_triggered}，全组分母是 8。新进入 Top-15 的相关对 ${yes.gained_relevant}，被挤出的相关对 ${yes.displaced_relevant}，新增未标注对 ${yes.new_unlabeled}。`);
  lines.push('');
  lines.push('| 查询 | 状态 | 回退候选 | 新进相关 | 挤出相关 | 新未标注 |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: |');
  for (const run of runs.filter((item) => item.group === '有答案')) {
    lines.push(`| ${run.query_id} | ${run.reason} | ${run.fallback_ids.length} | ${run.judged.gained_relevant.length} | ${run.judged.displaced_relevant.length} | ${run.judged.new_unlabeled.length} |`);
  }
  lines.push('');
  lines.push('## 判断');
  lines.push('');
  lines.push(judgment(noMatch, yes));
  lines.push('');
  return lines.join('\n');
}

function pricedTotal(runs) {
  let input = 0;
  let output = 0;
  let any = false;
  for (const run of runs) {
    if (typeof run.usage.input_tokens === 'number' && typeof run.usage.output_tokens === 'number') {
      input += run.usage.input_tokens;
      output += run.usage.output_tokens;
      any = true;
    }
  }
  return any ? listPriceCny(input, output) : null;
}

async function main() {
  const plan = loadPlan();
  const threshold = goalThreshold();
  if (round6(threshold) !== '0.518092') throw new Error('阈值浮点与达标档不一致');
  writeJson(path.join(OUT_DIR, 'budget.json'), {
    queries: plan.planned,
    query_runs: 20,
    http_per_query: 3,
    http_total: HTTP_TOTAL,
    auto_retry: false,
    embed_calls: 0,
    rerank_calls: 0,
    historical_positive_held_out: HISTORICAL_POSITIVE,
  });
  console.log(JSON.stringify({ queries: 20, http_total: HTTP_TOTAL, embed_calls: 0, rerank_calls: 0 }, null, 2));
  const pack = loadLocal();
  if (pack.cacheErrors.length) {
    console.error('查询缓存不一致，未调用模型。');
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
  const ledger = openLedger(path.join(OUT_DIR, 'attempt-ledger.json'), { recall: HTTP_TOTAL });
  const sortedVideos = videos.slice().sort((left, right) => String(left._id).localeCompare(String(right._id)));
  const groupOf = new Map(plan.noMatch.map((id) => [id, '无匹配']).concat(plan.yes.map((id) => [id, '有答案'])));
  const runs = [];
  console.log('对照输入已固定。开始 20 条采集，每条最多 3 次模型往返。');
  for (const queryId of plan.planned) {
    const query = pack.tables.queries.find((row) => row.query_id === queryId);
    const keyword = (pack.keywordByQuery.get(queryId) || []).map((hit) => ({ video_id: hit.video_id, rank: hit.rank }));
    const vector = selectVector(scored.get(queryId), threshold).map((hit, index) => ({ video_id: hit.video_id, rank: index + 1 }));
    const saved = await collectOne({
      ledger,
      transport: liveHy3,
      model,
      queryId,
      group: groupOf.get(queryId),
      queryText: query.query,
      videos: sortedVideos,
      keyword,
      vector,
      goldRows: pack.tables.gold.get(queryId),
    });
    runs.push(saved);
    console.log(`${queryId} ${saved.reason || saved.status} 卡片 ${saved.card_count} 接受 ${saved.accepted_ids.length}`);
  }
  const price = pricedTotal(runs);
  writeJson(path.join(OUT_DIR, 'summary.json'), {
    no_match: summarize(runs, '无匹配'),
    yes: summarize(runs, '有答案'),
    list_price_cny: price,
    cost_is_bill: false,
    historical_positive_held_out: HISTORICAL_POSITIVE,
  });
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText(runs, price), 'utf8');
  console.log(JSON.stringify({
    written: runs.length,
    no_match: summarize(runs, '无匹配'),
    yes: summarize(runs, '有答案'),
    list_price_cny: price,
    http: ledger.used('recall'),
  }, null, 2));
}

module.exports = {
  diffTops,
  judgment,
  loadPlan,
  pairLists,
  summarize,
};

if (require.main === module) {
  Promise.resolve(main()).catch((error) => {
    console.error(String((error && error.message) || error).replace(/Bearer\s+\S+/gi, 'Bearer [redacted]'));
    process.exitCode = 1;
  });
}

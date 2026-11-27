'use strict';

const fs = require('fs');
const path = require('path');
const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
const { resolveTextModel } = require('../../../cloudfunctions/agent/lib/ai-runtime');
const { findVideos } = require('../../../cloudfunctions/search/lib/findVideos');
const { loadCollection, loadTables } = require('./rag-baseline');
const { snapshotProblems } = require('./hybrid-fuse');
const { readTable } = require('./hybrid-pilot-select');
const { runEvalRecall } = require('./hybrid-recall-loop');
const { evalChat } = require('./hybrid-eval-chat');
const {
  EXPECTED_SHA,
  HYBRID_DIR,
  OFFICIAL_DIR,
  buildE2ERecord,
  buildFixedRecord,
  commitIfAbsent,
  e2eViews,
  fixedViews,
  idsFor,
  isComplete,
  loadFrozenPrompt,
  c1PoolPlan,
  rankedIds,
  ratePool,
  readJson,
  sameSet,
  selfCheck,
  summaryDocument,
  writeJson,
} = require('./hybrid-official-common');

const SNAPSHOT_FILE = path.join(__dirname, '../datasets/120data/baseline-v2/video-snapshot.csv');
const BUDGET_MS = 20000;
const MAX_CALLS = 3;

function armDir(name) {
  return path.join(OFFICIAL_DIR, name);
}

function queryFile(arm, queryId) {
  return path.join(armDir(arm), `${queryId}.json`);
}

function parseArgs(argv) {
  const runIndex = argv.indexOf('--run');
  return { run: runIndex >= 0 ? argv[runIndex + 1] : '' };
}

function loadFrozenRows() {
  return {
    queries: loadTables().queries,
    gold: loadTables().gold,
    keyword: readTable(path.join(HYBRID_DIR, 'keyword-results.csv')),
    rag: readTable(path.join(HYBRID_DIR, 'rag-results.csv')),
    rrf: readTable(path.join(HYBRID_DIR, 'rrf-results.csv')),
  };
}

function auditPools(rows) {
  const mismatches = [];
  for (const query of rows.queries) {
    const pool = idsFor(rows.keyword, query.query_id);
    for (const id of idsFor(rows.rag, query.query_id)) {
      if (!pool.includes(id)) pool.push(id);
    }
    pool.sort((left, right) => left.localeCompare(right));
    const fused = rankedIds(rows.rrf, query.query_id);
    if (!sameSet(pool, fused)) mismatches.push(query.query_id);
  }
  return mismatches;
}

function printPlan(mismatches) {
  console.log(JSON.stringify({
    prompt_sha256: EXPECTED_SHA,
    arms: {
      A: '关键词 + RAG + LLM 主动召回，RRF。召回脚本已有，120 条端到端尚未运行。',
      B: '关键词 + RAG 的冻结候选池，rerank-v2.1。正式脚本已准备，尚未运行。',
      C1: '与 A 共用一次主动召回，再用 rerank-v2.1。正式脚本已准备，尚未运行。',
      C2: 'BLOCKED。仓库没有可运行的专用 Reranker，不调用模型，不写入成绩。',
    },
    fixed_pool_mismatches: mismatches.length,
    metrics: ['Recall@15', 'Precision@Returned', 'NDCG@15', 'Hit@1', 'component_latency', 'tokens', 'list_price_estimate_not_bill', 'failure_rate', 'no_match'],
    score_scopes: ['common_success_ranking', 'all_yes_end_to_end'],
    precision_when_no_return: 'N/A',
    full_e2e_p95_available: false,
    next: '确认本输出后，再决定是否运行 node eval/search/scripts/hybrid-official.js --run fixed-b',
  }, null, 2));
}

async function openCatalog() {
  const missing = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY', 'TCB_API_KEY']
    .filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    console.error(`缺少云开发凭据：${missing.join('、')}。未调用模型。`);
    process.exitCode = 1;
    return null;
  }
  const app = cloudbase.init({
    env: String(process.env.TCB_ENV_ID).trim(),
    secretId: String(process.env.TCB_SECRET_ID).trim(),
    secretKey: String(process.env.TCB_SECRET_KEY).trim(),
  });
  const db = app.database();
  const videos = await loadCollection(db, 'videos', { status: 'published' });
  const problems = snapshotProblems(readTable(SNAPSHOT_FILE), videos);
  if (problems.length) {
    console.error(`视频快照不一致 ${problems.length} 条。未调用模型。`);
    process.exitCode = 2;
    return null;
  }
  const config = await db.collection('admin_config').doc('agent_models').get();
  const model = resolveTextModel({ place: 'video_search', stored: config && config.data, env: process.env });
  if (model !== 'hy3') {
    console.error(`video_search 解析为 ${model}，与 hy3 不同。未调用模型。`);
    process.exitCode = 2;
    return null;
  }
  const synonyms = await loadCollection(db, 'synonyms');
  if (synonyms.length) {
    console.error(`同义词 ${synonyms.length} 条，与冻结的双路结果不是同一环境。未调用模型。`);
    process.exitCode = 2;
    return null;
  }
  return {
    model,
    synonyms,
    videosById: new Map(videos.map((video) => [String(video._id), video])),
    videos: videos.slice().sort((left, right) => String(left._id).localeCompare(String(right._id))),
  };
}

async function runFixedB(rows) {
  const mismatches = auditPools(rows);
  if (mismatches.length) {
    console.error(`冻结 RRF 与关键词并 RAG 候选池不一致 ${mismatches.length} 条。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const catalog = await openCatalog();
  if (!catalog) return;
  const systemPrompt = loadFrozenPrompt();
  let skipped = 0;
  let written = 0;
  for (const query of rows.queries) {
    const file = queryFile('fixed-b', query.query_id);
    if (isComplete(file)) {
      skipped += 1;
      continue;
    }
    const ids = idsFor(rows.keyword, query.query_id);
    for (const id of idsFor(rows.rag, query.query_id)) {
      if (!ids.includes(id)) ids.push(id);
    }
    ids.sort((left, right) => left.localeCompare(right));
    let rating;
    try {
      rating = await ratePool({
        chat: evalChat,
        systemPrompt,
        queryText: query.query,
        ids,
        videosById: catalog.videosById,
      });
    } catch (error) {
      rating = {
        status: 'FAILED',
        reason: 'UNAVAILABLE',
        order: [],
        raw_content: '',
        error_excerpt: error && error.message ? error.message : '',
        call_count: 0,
      };
    }
    const gold = rows.gold.get(query.query_id) || [];
    const record = buildFixedRecord({
      query,
      gold,
      candidateIds: ids,
      rrfOrder: rankedIds(rows.rrf, query.query_id),
      rating,
    });
    const saved = await commitIfAbsent(file, async () => record);
    if (saved) written += 1;
    console.log(JSON.stringify({ query_id: query.query_id, status: rating.status, reason: rating.reason || '' }));
  }
  writeLayerSummary('fixed-b', 'fixed-keyword-rag', ['historical_dual_lane_rrf', 'B'], fixedViews);
  console.log(JSON.stringify({ complete: true, arm: 'fixed-b', skipped, written, results: armDir('fixed-b') }, null, 2));
}

function laneHits(table, queryId) {
  return table
    .filter((row) => row.query_id === queryId && row.video_id)
    .sort((left, right) => Number(left.rank) - Number(right.rank))
    .map((row) => ({
      video_id: row.video_id,
      video_title: row.video_title || '',
      rank: Number(row.rank),
    }));
}

async function runE2E(rows) {
  const missingFixed = rows.queries.filter((query) => !isComplete(queryFile('fixed-b', query.query_id)));
  if (missingFixed.length) {
    console.error(`固定候选池 B 组还缺 ${missingFixed.length} 条。先运行 fixed-b。未调用端到端模型。`);
    process.exitCode = 2;
    return;
  }
  const catalog = await openCatalog();
  if (!catalog) return;
  const systemPrompt = loadFrozenPrompt();
  let skipped = 0;
  let written = 0;
  for (const query of rows.queries) {
    const file = queryFile('e2e', query.query_id);
    if (isComplete(file)) {
      skipped += 1;
      continue;
    }
    const fixed = JSON.parse(fs.readFileSync(queryFile('fixed-b', query.query_id), 'utf8'));
    const recallStarted = process.hrtime.bigint();
    let recall;
    try {
      recall = await runEvalRecall({
        chat: evalChat,
        model: catalog.model,
        query: query.query,
        findVideos: (toolQuery) => findVideos(catalog.videos, toolQuery, catalog.synonyms),
        now: Date.now,
        budgetMs: BUDGET_MS,
        maxCalls: MAX_CALLS,
      });
    } catch (error) {
      recall = { status: 'FAILED', reason: 'UNAVAILABLE', rankedBy: '', proposedIds: [], cardById: {}, traces: [] };
    }
    recall.latency_ms = Number((process.hrtime.bigint() - recallStarted) / 1000000n);
    const recallOk = recall.status === 'OK' && recall.rankedBy === 'model';
    const llmIds = recallOk ? recall.proposedIds.filter((id) => recall.cardById[id]) : [];
    const keyword = laneHits(rows.keyword, query.query_id);
    const rag = laneHits(rows.rag, query.query_id);
    const baseIds = fixed.candidate_ids.slice();
    const plan = c1PoolPlan(baseIds, llmIds);
    let c1 = fixed.B.rating;
    if (!plan.reused_b_rating) {
      try {
        c1 = await ratePool({
          chat: evalChat,
          systemPrompt,
          queryText: query.query,
          ids: plan.candidate_ids,
          videosById: catalog.videosById,
        });
      } catch (error) {
        c1 = { status: 'FAILED', reason: 'UNAVAILABLE', order: [], call_count: 0, usage_missing: true };
      }
    }
    const gold = rows.gold.get(query.query_id) || [];
    const fuseStarted = process.hrtime.bigint();
    const record = buildE2ERecord({
      query,
      gold,
      fixed,
      recall,
      keywordHits: keyword,
      ragHits: rag,
      llmIds,
      c1Ids: plan.candidate_ids,
      c1,
      c1Reused: plan.reused_b_rating,
      recallMs: recall.latency_ms,
      fuseMs: 0,
    });
    record.A.latency.rank_ms = Number((process.hrtime.bigint() - fuseStarted) / 1000000n);
    const saved = await commitIfAbsent(file, async () => record);
    if (saved) written += 1;
    console.log(JSON.stringify({ query_id: query.query_id, recall: recall.reason || recall.status, c1: c1.status, reused_b: plan.reused_b_rating }));
  }
  writeLayerSummary('e2e', 'end-to-end', ['A', 'B', 'C1'], e2eViews);
  console.log(JSON.stringify({ complete: true, arm: 'e2e', skipped, written, results: armDir('e2e') }, null, 2));
}

function writeLayerSummary(arm, layer, armNames, toViews) {
  const files = fs.readdirSync(armDir(arm))
    .filter((name) => name.endsWith('.json') && name !== 'summary.json')
    .map((name) => path.join(armDir(arm), name))
    .filter((file) => isComplete(file));
  const records = files.map((file) => readJson(file));
  writeJson(path.join(armDir(arm), 'summary.json'), summaryDocument({
    layer,
    armNames,
    queries: toViews(records),
  }));
}

async function main() {
  await selfCheck();
  const args = parseArgs(process.argv.slice(2));
  const rows = loadFrozenRows();
  const mismatches = auditPools(rows);
  if (!args.run) {
    printPlan(mismatches);
    return;
  }
  if (args.run === 'fixed-b') {
    await runFixedB(rows);
    return;
  }
  if (args.run === 'e2e') {
    await runE2E(rows);
    return;
  }
  console.error('只接受 --run fixed-b 或 --run e2e。未调用模型。');
  process.exitCode = 2;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.stack ? error.stack : 'hybrid_official_failed');
    process.exitCode = 1;
  });
}

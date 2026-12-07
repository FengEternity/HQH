'use strict';

const fs = require('fs');
const path = require('path');
const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
const { EMBEDDING_MODEL } = require('../../../cloudfunctions/search/lib/searchConfig');
const { resolveTextModel } = require('../../../cloudfunctions/agent/lib/ai-runtime');
const { noMatchStats } = require('./rag-baseline-metrics');
const {
  catalogStats,
  formatMetric,
  loadCollection,
  loadTables,
  writeCsv,
} = require('./rag-baseline');
const {
  CANDIDATE_LIMIT,
  V2_THRESHOLD,
  catalogExpected,
  rankCandidates,
  verifyQueryCache,
} = require('./rag-baseline-v2-rank');
const { macroWindow, scoreWindow } = require('./rag-baseline-v2-metrics');
const { cardChars } = require('./hybrid-llm');
const {
  RRF_K,
  TIE_BREAK,
  fuseLanes,
  keywordRank,
  snapshotProblems,
} = require('./hybrid-fuse');

const DATA_DIR = path.join(__dirname, '../datasets/120data');
const OUT_DIR = path.join(DATA_DIR, 'hybrid');
const SNAPSHOT_FILE = path.join(DATA_DIR, 'baseline-v2/video-snapshot.csv');
const V2_RESULTS = path.join(DATA_DIR, 'baseline-v2/rag-baseline-v2-results.csv');
const CACHE_FILE = path.join(DATA_DIR, 'threshold-sweep/query-embeddings.json');

const LANE_COLUMNS = [
  'query_id', 'query', 'query_type', 'expected_match', 'rank', 'video_id', 'video_title',
  'tier', 'published_at', 'cosine_score',
];
const FUSED_COLUMNS = [
  'query_id', 'query', 'query_type', 'expected_match', 'rank', 'video_id', 'video_title',
  'rrf_score', 'keyword_rank', 'rag_rank', 'llm_rank', 'llm_status',
];
const SUMMARY_COLUMNS = [
  'system', 'query_id', 'query', 'query_type', 'expected_match', 'returned_all', 'returned_15',
  'relevant_returned', 'gold', 'recall_at_15', 'precision_returned', 'ndcg_at_15', 'hit_at_1',
];
const METRIC_COLUMNS = [
  'system', 'scope', 'queries', 'recall_at_15', 'precision_returned', 'ndcg_at_15', 'hit_at_1', 'detail',
];

function parseCsv(source) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else quoted = false;
      } else cell += char;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (char !== '\r') cell += char;
  }
  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((record) => record.some((value) => value !== ''));
}

function readTable(file) {
  const rows = parseCsv(fs.readFileSync(file, 'utf8'));
  const header = rows[0];
  return rows.slice(1).map((record) => Object.fromEntries(header.map((name, index) => [name, record[index] || ''])));
}

function v2Signatures() {
  const byQuery = new Map();
  for (const row of readTable(V2_RESULTS)) {
    if (!byQuery.has(row.query_id)) byQuery.set(row.query_id, []);
    if (row.video_id) byQuery.get(row.query_id).push({ rank: Number(row.rank), text: `${row.video_id}:${row.cosine_score}` });
  }
  const signatures = new Map();
  for (const [id, hits] of byQuery) {
    hits.sort((left, right) => left.rank - right.rank);
    signatures.set(id, hits.map((hit) => hit.text).join('|'));
  }
  return signatures;
}

function laneRows(query, hits, cosine) {
  const common = {
    query_id: query.query_id,
    query: query.query,
    query_type: query.query_type,
    expected_match: query.expected_match,
  };
  if (!hits.length) {
    return [Object.assign({
      rank: '', video_id: '', video_title: '', tier: '', published_at: '', cosine_score: '',
    }, common)];
  }
  return hits.map((hit) => Object.assign({
    rank: hit.rank,
    video_id: hit.video_id,
    video_title: hit.video_title,
    tier: hit.tier == null ? '' : hit.tier,
    published_at: hit.published_at == null ? '' : hit.published_at,
    cosine_score: cosine ? Number(hit.cosine).toFixed(6) : '',
  }, common));
}

function fusedRows(query, hits, llmStatus) {
  const common = {
    query_id: query.query_id,
    query: query.query,
    query_type: query.query_type,
    expected_match: query.expected_match,
    llm_status: llmStatus,
  };
  if (!hits.length) {
    return [Object.assign({
      rank: '', video_id: '', video_title: '', rrf_score: '', keyword_rank: '', rag_rank: '', llm_rank: '',
    }, common)];
  }
  return hits.map((hit) => Object.assign({
    rank: hit.rank,
    video_id: hit.video_id,
    video_title: hit.video_title,
    rrf_score: hit.rrf_score.toFixed(8),
    keyword_rank: hit.keyword_rank,
    rag_rank: hit.rag_rank,
    llm_rank: hit.llm_rank,
  }, common));
}

function summaryFor(system, query, hits, gold) {
  const scored = scoreWindow(hits, gold);
  const yes = query.expected_match === 'Yes';
  return {
    row: {
      system,
      query_id: query.query_id,
      query: query.query,
      query_type: query.query_type,
      expected_match: query.expected_match,
      returned_all: hits.length,
      returned_15: scored.returned,
      relevant_returned: yes ? scored.relevant : '',
      gold: yes ? scored.gold : 0,
      recall_at_15: formatMetric(scored.recall),
      precision_returned: formatMetric(scored.precision),
      ndcg_at_15: formatMetric(scored.ndcg),
      hit_at_1: yes ? scored.hitAt1 : '',
    },
    metric: {
      query_type: query.query_type,
      result_status: hits.length ? 'OK' : 'EMPTY',
      returned: scored.returned,
      recall: scored.recall,
      precision: scored.precision,
      ndcg: scored.ndcg,
      hitAt1: yes ? scored.hitAt1 : null,
    },
    yes,
  };
}

function metricRowsFor(system, answerRows, noRows) {
  const rows = [];
  const push = (scope, metrics, detail) => rows.push({
    system,
    scope,
    queries: metrics.queries,
    recall_at_15: formatMetric(metrics.recall_at_15),
    precision_returned: formatMetric(metrics.precision_returned),
    ndcg_at_15: formatMetric(metrics.ndcg_at_15),
    hit_at_1: formatMetric(metrics.hit_at_1),
    detail,
  });
  push('ALL_YES', macroWindow(answerRows), '有答案查询的前 15 条。');
  for (const type of ['DIRECT', 'NATURAL_LANGUAGE', 'SEMANTIC_REWRITE']) {
    push(type, macroWindow(answerRows.filter((row) => row.query_type === type)), '该类有答案查询。');
  }
  const stats = noMatchStats(noRows, noRows.length);
  rows.push({
    system,
    scope: 'NO_MATCH',
    queries: stats.queries,
    recall_at_15: '',
    precision_returned: '',
    ndcg_at_15: '',
    hit_at_1: '',
    detail: [
      `正确空结果率 ${formatMetric(stats.correct_empty_rate)}`,
      `误召回查询率 ${formatMetric(stats.false_recall_query_rate)}`,
      `前 15 条内误召回视频总数 ${stats.false_recall_total}`,
    ].join('；'),
  });
  return rows;
}

function reportText(payload) {
  const lines = [
    '# 混合检索第一阶段',
    '',
    `关键词保留全部命中。完全平局时的实验性规则是 ${TIE_BREAK}。`,
    `RAG 使用 Baseline V2：阈值 ${V2_THRESHOLD.toFixed(3)}，Top-${CANDIDATE_LIMIT}。`,
    `RRF 的 k=${RRF_K}。某一路没有该视频时不加分，也不补名次。`,
    '本阶段没有调用聊天模型。',
    '',
    `快照核对：${payload.snapshotNote}`,
    `RAG 与 Baseline V2 明细一致：${payload.ragMatched}/${payload.queries}。`,
    `video_search 解析到的模型：${payload.model}`,
    '',
    '## 前 15 条指标',
    '',
    '| 系统 | Recall@15 | Precision@Returned | NDCG@15 | Hit@1 |',
    '| --- | ---: | ---: | ---: | ---: |',
  ];
  for (const system of ['keyword', 'rag', 'rrf']) {
    const row = payload.metrics.find((item) => item.system === system && item.scope === 'ALL_YES');
    lines.push(`| ${system} | ${row.recall_at_15} | ${row.precision_returned} | ${row.ndcg_at_15} | ${row.hit_at_1} |`);
  }
  lines.push('', '## 第二阶段模型核查', '');
  lines.push(payload.modelNote);
  lines.push('');
  lines.push(`78 条候选卡片的标题、品牌、型号、标签和简介合计 ${payload.cardChars} 个字符。仓库没有记录该模型的上下文上限，因此不能据此断定 78 条是否放得下。`);
  lines.push('B 和 C1 将使用同一模型、同一提示词，温度 0。输出必须是 {"order":["视频编号"]}，且恰好覆盖给定候选。解析失败时记为 RERANK_FAILED，不补造排序。');
  lines.push('主动召回最多 3 次工具调用，另有最后一轮 JSON。每次聊天返回 prompt_tokens 和 completion_tokens，仓库没有单价。超时或失败时，线上代码会用卡片插入顺序充当结果；实验接口丢弃该顺序，记为 FAILED。A 只融合成功的召回路径，C1 只排序当时已有的候选。');
  lines.push('专用 Reranker 尚未确定，C2 不在本阶段实施。');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

async function main() {
  const tables = loadTables();
  let goldCount = 0;
  for (const rows of tables.gold.values()) goldCount += rows.length;
  if (tables.queries.length !== 120 || goldCount !== 445) {
    throw new Error(`查询或标准答案数量不符：查询 ${tables.queries.length}，标准答案 ${goldCount}`);
  }
  const missing = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY']
    .filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    console.error(`缺少云开发凭据：${missing.join('、')}。未写入混合检索结果。`);
    process.exitCode = 1;
    return;
  }
  const cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  const app = cloudbase.init({
    env: String(process.env.TCB_ENV_ID).trim(),
    secretId: String(process.env.TCB_SECRET_ID).trim(),
    secretKey: String(process.env.TCB_SECRET_KEY).trim(),
  });
  const db = app.database();
  const videos = await loadCollection(db, 'videos', { status: 'published' });
  const chunks = await loadCollection(db, 'search_chunks');
  const synonyms = await loadCollection(db, 'synonyms');
  const catalog = catalogStats(videos, chunks);
  const catalogProblems = catalogExpected(catalog, synonyms.length);
  const snapshot = readTable(SNAPSHOT_FILE);
  const problems = catalogProblems.concat(snapshotProblems(snapshot, videos));
  if (problems.length) {
    console.error(`视频快照未通过核对：${problems.slice(0, 8).join('；')}。未写入混合检索结果。`);
    process.exitCode = 2;
    return;
  }
  const cacheProblems = verifyQueryCache(tables.queries, synonyms, cache);
  if (cacheProblems.length) {
    console.error(`查询向量缓存未通过核对：${cacheProblems.slice(0, 8).join('；')}。未写入混合检索结果。`);
    process.exitCode = 2;
    return;
  }
  const snapIds = new Set(snapshot.map((row) => row.video_id));
  const frozenVideos = videos.filter((video) => snapIds.has(String(video._id)));
  const previous = v2Signatures();
  const keywordDetails = [];
  const ragDetails = [];
  const fusedDetails = [];
  const summaries = [];
  const grouped = { keyword: [], rag: [], rrf: [] };
  const noGrouped = { keyword: [], rag: [], rrf: [] };
  const mismatches = [];
  for (const query of tables.queries) {
    const keywordHits = keywordRank(frozenVideos, query.query, synonyms);
    const ragHits = rankCandidates({
      videos: frozenVideos,
      chunks: catalog.rankingChunks,
      queryEmbedding: cache.items[query.query_id].embedding,
      model: EMBEDDING_MODEL,
      threshold: V2_THRESHOLD,
      limit: CANDIDATE_LIMIT,
    }).map((hit, index) => Object.assign({ rank: index + 1 }, hit));
    const signature = ragHits.map((hit) => `${hit.video_id}:${Number(hit.cosine).toFixed(6)}`).join('|');
    if (signature !== (previous.get(query.query_id) || '')) mismatches.push(query.query_id);
    const fused = fuseLanes([
      { source: 'keyword', hits: keywordHits },
      { source: 'rag', hits: ragHits },
      { source: 'llm', status: 'FAILED', hits: [] },
    ], RRF_K);
    keywordDetails.push.apply(keywordDetails, laneRows(query, keywordHits, false));
    ragDetails.push.apply(ragDetails, laneRows(query, ragHits, true));
    fusedDetails.push.apply(fusedDetails, fusedRows(query, fused, 'NOT_RUN'));
    const gold = tables.gold.get(query.query_id) || [];
    for (const [system, hits] of [['keyword', keywordHits], ['rag', ragHits], ['rrf', fused]]) {
      const scored = summaryFor(system, query, hits, gold);
      summaries.push(scored.row);
      (scored.yes ? grouped : noGrouped)[system].push(scored.metric);
    }
  }
  if (mismatches.length) {
    console.error(`RAG 与 Baseline V2 不一致：${mismatches.slice(0, 8).join(' ')}。未写入混合检索结果。`);
    process.exitCode = 2;
    return;
  }
  const metrics = [];
  for (const system of ['keyword', 'rag', 'rrf']) {
    metrics.push.apply(metrics, metricRowsFor(system, grouped[system], noGrouped[system]));
  }
  let stored = null;
  let configNote = '未读到 admin_config/agent_models，模型按代码默认值解析。';
  try {
    const snap = await db.collection('admin_config').doc('agent_models').get();
    stored = snap && snap.data ? snap.data : null;
    if (stored) configNote = '已读到 admin_config/agent_models。';
  } catch (error) {
    configNote = `读取模型配置失败：${error && error.message ? error.message : 'unknown'}。模型按代码默认值解析。`;
  }
  const model = resolveTextModel({ place: 'video_search', stored, env: process.env });
  const chars = frozenVideos.reduce((sum, video) => sum + cardChars(video), 0);
  writeCsv(path.join(OUT_DIR, 'keyword-results.csv'), LANE_COLUMNS, keywordDetails);
  writeCsv(path.join(OUT_DIR, 'rag-results.csv'), LANE_COLUMNS, ragDetails);
  writeCsv(path.join(OUT_DIR, 'rrf-results.csv'), FUSED_COLUMNS, fusedDetails);
  writeCsv(path.join(OUT_DIR, 'hybrid-summary.csv'), SUMMARY_COLUMNS, summaries);
  writeCsv(path.join(OUT_DIR, 'hybrid-metrics.csv'), METRIC_COLUMNS, metrics);
  const payload = {
    metrics,
    snapshotNote: '78 条视频编号和内容哈希与 Baseline V2 快照一致',
    ragMatched: tables.queries.length,
    queries: tables.queries.length,
    model,
    modelNote: `${configNote} 解析结果是 ${model}。它是对话模型，不是专用重排序模型。B 和 C1 可以共用它做 JSON 排序，但仓库没有它的上下文上限。`,
    cardChars: chars,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'hybrid-phase1-report.md'), reportText(payload), 'utf8');
  console.log(JSON.stringify({
    complete: true,
    queries: tables.queries.length,
    ragMatched: tables.queries.length,
    model,
    cardChars: chars,
    metrics: metrics.filter((row) => row.scope === 'ALL_YES'),
    results: OUT_DIR,
  }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.message ? error.message : 'hybrid_lanes_failed');
    process.exitCode = 1;
  });
}

'use strict';

const fs = require('fs');
const path = require('path');
const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
const { EMBEDDING_MODEL } = require('../../../cloudfunctions/search/lib/searchConfig');
const { usableChunk } = require('../../../cloudfunctions/search/lib/vectorRank');
const { noMatchStats } = require('./rag-baseline-metrics');
const { percentile95 } = require('./rag-threshold-metrics');
const {
  catalogStats,
  formatMetric,
  loadCollection,
  loadTables,
  writeCsv,
} = require('./rag-baseline');
const {
  CANDIDATE_LIMIT,
  EVAL_WINDOW,
  V2_THRESHOLD,
  catalogExpected,
  microsSince,
  rankCandidates,
  verifyQueryCache,
} = require('./rag-baseline-v2-rank');
const { macroWindow, scoreWindow } = require('./rag-baseline-v2-metrics');

const DATA_DIR = path.join(__dirname, '../datasets/120data');
const OUT_DIR = path.join(DATA_DIR, 'baseline-v2');
const CACHE_FILE = path.join(DATA_DIR, 'threshold-sweep/query-embeddings.json');
const SWEEP_SUMMARY = path.join(DATA_DIR, 'threshold-sweep/summary.csv');
const SWEEP_RESULTS = path.join(DATA_DIR, 'threshold-sweep/results.csv');
const ANSWER_TYPES = ['DIRECT', 'NATURAL_LANGUAGE', 'SEMANTIC_REWRITE'];

const RESULT_COLUMNS = [
  'query_id', 'query', 'query_type', 'expected_match', 'rank', 'video_id', 'video_title',
  'cosine_score', 'relevance_grade', 'is_relevant', 'in_eval_window', 'result_status',
  'historical_request_latency_ms', 'retrieval_latency_us', 'threshold', 'embed_calls',
  'prompt_tokens', 'total_tokens', 'estimated_cost', 'error',
];
const SUMMARY_COLUMNS = [
  'query_id', 'query', 'query_type', 'expected_match', 'result_status', 'returned_30',
  'returned_15', 'relevant_returned', 'gold', 'recall_at_15', 'precision_returned',
  'ndcg_at_15', 'hit_at_1', 'historical_request_latency_ms', 'retrieval_latency_us',
  'embed_calls', 'prompt_tokens', 'total_tokens', 'estimated_cost', 'error',
];
const METRIC_COLUMNS = [
  'scope', 'queries', 'recall_at_15', 'precision_returned', 'ndcg_at_15', 'hit_at_1',
  'p95_historical_request_latency_ms', 'p95_retrieval_latency_us', 'detail',
];
const SNAPSHOT_COLUMNS = [
  'video_id', 'video_title', 'published_at', 'content_hash', 'chunk_id', 'chunk_status',
  'embedding_model', 'embedding_dim', 'usable',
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

function signature(hits) {
  return hits.slice(0, 8).map((hit) => `${hit.video_id}:${Number(hit.cosine).toFixed(6)}`).join('|');
}

function sweepTop8() {
  const rows = readTable(SWEEP_RESULTS);
  const byQuery = new Map();
  for (const row of rows) {
    if (row.threshold !== '0.600') continue;
    if (!byQuery.has(row.query_id)) byQuery.set(row.query_id, []);
    if (row.video_id) {
      byQuery.get(row.query_id).push({
        rank: Number(row.rank),
        video_id: row.video_id,
        cosine: row.cosine_score,
      });
    }
  }
  const signatures = new Map();
  for (const [queryId, hits] of byQuery) {
    hits.sort((left, right) => left.rank - right.rank);
    signatures.set(queryId, hits.map((hit) => `${hit.video_id}:${hit.cosine}`).join('|'));
  }
  return signatures;
}

function sweepLatency() {
  const rows = readTable(SWEEP_SUMMARY);
  const byQuery = new Map();
  for (const row of rows) {
    if (row.threshold !== '0.600') continue;
    byQuery.set(row.query_id, {
      latency_ms: Number(row.latency_ms),
      embed_calls: row.embed_calls,
      prompt_tokens: row.prompt_tokens,
      total_tokens: row.total_tokens,
    });
  }
  return byQuery;
}

function snapshotRows(videos, chunks) {
  const bySource = new Map();
  for (const chunk of chunks) {
    if (chunk && chunk.sourceId) bySource.set(String(chunk.sourceId), chunk);
  }
  return videos.map((video) => {
    const chunk = bySource.get(String(video._id));
    const usable = usableChunk(video, chunk, EMBEDDING_MODEL);
    return {
      video_id: String(video._id),
      video_title: String(video.title || ''),
      published_at: video.publishedAt == null ? '' : video.publishedAt,
      content_hash: String(video.contentHash || ''),
      chunk_id: chunk ? String(chunk._id || '') : '',
      chunk_status: chunk ? String(chunk.status || '') : '',
      embedding_model: chunk ? String(chunk.embeddingModel || '') : '',
      embedding_dim: chunk && Array.isArray(chunk.embedding) ? chunk.embedding.length : '',
      usable: usable ? 'Yes' : 'No',
    };
  });
}

function metricLine(scope, metrics, rows, detail) {
  return {
    scope,
    queries: metrics.queries,
    recall_at_15: formatMetric(metrics.recall_at_15),
    precision_returned: formatMetric(metrics.precision_returned),
    ndcg_at_15: formatMetric(metrics.ndcg_at_15),
    hit_at_1: formatMetric(metrics.hit_at_1),
    p95_historical_request_latency_ms: percentile95(rows.map((row) => row.historicalLatency)) ?? '',
    p95_retrieval_latency_us: percentile95(rows.map((row) => row.retrievalLatencyUs)) ?? '',
    detail: detail || '',
  };
}

function reportText(payload) {
  const yes = payload.metrics.find((row) => row.scope === 'ALL_YES');
  const lines = [
    '# Baseline V2',
    '',
    '纯向量检索。模型 kinfra-text-embedding-0.6b，阈值 0.600，保存 Top-30，正式指标使用前 15 条。',
    '未使用关键词召回、LLM 主动召回、RRF 或 Reranker。',
    '',
    '标准答案 445 条。2 分和 3 分计为相关；1 分、0 分以及未出现在标准答案表中的视频不计为相关。NDCG 与 Baseline V1 使用同一公式：增益为 2^等级-1，因此 2 分增益为 3、3 分增益为 7，1 分和 0 分增益为 0。IDCG 把标准答案按等级从高到低排列后计算 DCG。V1 的窗口是 8，V2 的窗口是 15。',
    '',
    `目录：已上架 ${payload.catalog.publishedVideos}，可用向量 ${payload.catalog.usableChunks}，重复视频块 ${payload.catalog.duplicateVideoChunks}，同义词 ${payload.synonyms}。`,
    `查询向量缓存 ${payload.reusedEmbeddings} 条通过核对，本次嵌入调用 ${payload.embedCalls}。`,
    `与阈值实验 0.600 的前 8 条一致：${payload.compared}/${payload.queries}。`,
    '',
    '## 有答案查询',
    '',
    `| 指标 | 数值 |`,
    `| --- | ---: |`,
    `| Recall@15 | ${yes.recall_at_15} |`,
    `| Precision@Returned | ${yes.precision_returned} |`,
    `| NDCG@15 | ${yes.ndcg_at_15} |`,
    `| Hit@1 | ${yes.hit_at_1} |`,
    `| P95 历史请求延迟 | ${yes.p95_historical_request_latency_ms} ms |`,
    `| P95 检索延迟 | ${yes.p95_retrieval_latency_us} μs |`,
    '',
    '三类查询：',
    '',
    ...['DIRECT', 'NATURAL_LANGUAGE', 'SEMANTIC_REWRITE'].map((type) => {
      const row = payload.metrics.find((item) => item.scope === type);
      return `- ${type}：Recall@15 ${row.recall_at_15}，Precision@Returned ${row.precision_returned}，NDCG@15 ${row.ndcg_at_15}，Hit@1 ${row.hit_at_1}`;
    }),
    '',
    `缓存记录的 token 合计 ${payload.totalTokens}。`,
    '',
    '历史请求延迟来自阈值实验 0.600 的原记录，包含同义词展开、Embedding 和当时的排序，不是纯 Embedding 延迟。本次检索延迟用 process.hrtime.bigint() 测量本地余弦计算、阈值过滤和排序，单位是微秒。没有重新测量完整请求，因此不报告端到端延迟。',
    '',
    '无真实嵌入单价，单次成本留空。token 数沿用缓存中的用量。',
    '',
    '## 无匹配查询',
    '',
    payload.noMatchDetail,
    '',
  ];
  return `${lines.join('\n')}\n`;
}

async function main() {
  const tables = loadTables();
  let goldCount = 0;
  for (const rows of tables.gold.values()) goldCount += rows.length;
  if (tables.queries.length !== 120 || goldCount !== 445) {
    throw new Error(`查询或标准答案数量不符：查询 ${tables.queries.length}，标准答案 ${goldCount}`);
  }
  if (!fs.existsSync(CACHE_FILE)) {
    console.error('缺少查询向量缓存。未调用嵌入，未写入 Baseline V2。');
    process.exitCode = 1;
    return;
  }
  const cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  const missing = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY']
    .filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    console.error(`缺少云开发凭据：${missing.join('、')}。未写入 Baseline V2。`);
    process.exitCode = 1;
    return;
  }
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
  if (catalogProblems.length) {
    console.error(`视频库与预期不符：${catalogProblems.join('；')}。已停止，未写入 Baseline V2。`);
    process.exitCode = 2;
    return;
  }
  const cacheProblems = verifyQueryCache(tables.queries, synonyms, cache);
  if (cacheProblems.length) {
    console.error(`查询向量缓存未通过核对：${cacheProblems.slice(0, 8).join('；')}。未调用嵌入，未写入 Baseline V2。`);
    process.exitCode = 2;
    return;
  }
  const history = sweepLatency();
  const previousTop8 = sweepTop8();
  const details = [];
  const summaries = [];
  const answerRows = [];
  const noRows = [];
  const mismatches = [];
  for (const query of tables.queries) {
    const item = cache.items[query.query_id];
    const prior = history.get(query.query_id);
    if (!prior || !Number.isFinite(prior.latency_ms)) {
      throw new Error(`${query.query_id} 缺少 0.600 的历史延迟`);
    }
    if (String(prior.prompt_tokens) !== String(item.prompt || '') || String(prior.total_tokens) !== String(item.total || '')) {
      throw new Error(`${query.query_id} 的缓存 token 与阈值实验不一致`);
    }
    const started = process.hrtime.bigint();
    const hits = rankCandidates({
      videos,
      chunks: catalog.rankingChunks,
      queryEmbedding: item.embedding,
      model: EMBEDDING_MODEL,
      threshold: V2_THRESHOLD,
      limit: CANDIDATE_LIMIT,
    });
    const retrievalLatencyUs = microsSince(started);
    const historicalLatency = prior.latency_ms;
    const current = signature(hits);
    const expected = previousTop8.get(query.query_id) || '';
    if (current !== expected) {
      mismatches.push({ query_id: query.query_id, expected, current });
    }
    const gold = tables.gold.get(query.query_id) || [];
    const scored = scoreWindow(hits, gold);
    const status = hits.length ? 'OK' : 'EMPTY';
    const common = {
      query_id: query.query_id,
      query: query.query,
      query_type: query.query_type,
      expected_match: query.expected_match,
      result_status: status,
      historical_request_latency_ms: historicalLatency,
      retrieval_latency_us: retrievalLatencyUs,
      threshold: V2_THRESHOLD.toFixed(3),
      embed_calls: 0,
      prompt_tokens: item.prompt || '',
      total_tokens: item.total || '',
      estimated_cost: '',
      error: '',
    };
    if (!hits.length) {
      details.push(Object.assign({
        rank: '', video_id: '', video_title: '', cosine_score: '', relevance_grade: '',
        is_relevant: '', in_eval_window: '',
      }, common));
    } else {
      hits.forEach((hit, index) => {
        const label = scored.labels[index] || { relevance_grade: 0, is_relevant: 'No' };
        const graded = index < EVAL_WINDOW;
        details.push(Object.assign({
          rank: index + 1,
          video_id: hit.video_id,
          video_title: hit.video_title,
          cosine_score: Number(hit.cosine).toFixed(6),
          relevance_grade: label.relevance_grade,
          is_relevant: label.is_relevant,
          in_eval_window: graded ? 'Yes' : 'No',
        }, common));
      });
    }
    const yes = query.expected_match === 'Yes';
    summaries.push(Object.assign({
      returned_30: hits.length,
      returned_15: scored.returned,
      relevant_returned: yes ? scored.relevant : '',
      gold: yes ? scored.gold : 0,
      recall_at_15: formatMetric(scored.recall),
      precision_returned: formatMetric(scored.precision),
      ndcg_at_15: formatMetric(scored.ndcg),
      hit_at_1: yes ? scored.hitAt1 : '',
    }, common));
    const metric = {
      query_type: query.query_type,
      result_status: status,
      returned: scored.returned,
      recall: scored.recall,
      precision: scored.precision,
      ndcg: scored.ndcg,
      hitAt1: yes ? scored.hitAt1 : null,
      historicalLatency,
      retrievalLatencyUs,
    };
    if (yes) answerRows.push(metric);
    else noRows.push(metric);
  }
  if (mismatches.length) {
    console.error(JSON.stringify({
      stopped: true,
      reason: '前 8 条与阈值实验 0.600 不一致',
      mismatches: mismatches.slice(0, 5),
      mismatchCount: mismatches.length,
    }, null, 2));
    process.exitCode = 2;
    return;
  }
  const noStats = noMatchStats(noRows, noRows.length);
  const noMatchDetail = [
    `正确空结果率 ${formatMetric(noStats.correct_empty_rate)}`,
    `误召回查询率 ${formatMetric(noStats.false_recall_query_rate)}`,
    `误召回视频总数 ${noStats.false_recall_total}`,
    `正确空结果 ${noStats.correct_empty}`,
    `误召回查询 ${noStats.false_recall_queries}`,
    `ERROR ${noStats.error_queries}`,
  ].join('；');
  const metricRows = [
    metricLine('ALL_YES', macroWindow(answerRows), answerRows, '108 条有答案查询的宏平均。未出现在标准答案表中的命中按 0 分，不计入相关。'),
  ];
  for (const type of ANSWER_TYPES) {
    const typed = answerRows.filter((row) => row.query_type === type);
    metricRows.push(metricLine(type, macroWindow(typed), typed, '该类有答案查询。'));
  }
  metricRows.push({
    scope: 'NO_MATCH',
    queries: noStats.queries,
    recall_at_15: '',
    precision_returned: '',
    ndcg_at_15: '',
    hit_at_1: '',
    p95_historical_request_latency_ms: percentile95(noRows.map((row) => row.historicalLatency)) ?? '',
    p95_retrieval_latency_us: percentile95(noRows.map((row) => row.retrievalLatencyUs)) ?? '',
    detail: noMatchDetail,
  });
  metricRows.push(metricLine('ALL', {
    queries: answerRows.length + noRows.length,
    recall_at_15: null,
    precision_returned: null,
    ndcg_at_15: null,
    hit_at_1: null,
  }, answerRows.concat(noRows), '全部 120 条查询的延迟。P95 使用 ceil(0.95×n)-1。'));
  metricRows.push({
    scope: 'CATALOG',
    queries: catalog.publishedVideos,
    recall_at_15: '',
    precision_returned: '',
    ndcg_at_15: '',
    hit_at_1: '',
    p95_historical_request_latency_ms: '',
    p95_retrieval_latency_us: '',
    detail: `已上架视频 ${catalog.publishedVideos}；向量块总数 ${catalog.chunkDocuments}；可用向量块 ${catalog.usableChunks}；重复视频块 ${catalog.duplicateVideoChunks}；同义词 ${synonyms.length}`,
  });
  metricRows.push({
    scope: 'COMPARE',
    queries: tables.queries.length,
    recall_at_15: '',
    precision_returned: '',
    ndcg_at_15: '',
    hit_at_1: '',
    p95_historical_request_latency_ms: '',
    p95_retrieval_latency_us: '',
    detail: `前 8 条与 threshold-sweep 0.600 一致 ${tables.queries.length}/${tables.queries.length}`,
  });
  metricRows.push({
    scope: 'RUN',
    queries: tables.queries.length,
    recall_at_15: '',
    precision_returned: '',
    ndcg_at_15: '',
    hit_at_1: '',
    p95_historical_request_latency_ms: '',
    p95_retrieval_latency_us: '',
    detail: [
      '本轮评测完整',
      '复用查询向量 120',
      '新调用嵌入 0',
      `门槛 ${V2_THRESHOLD.toFixed(3)}`,
      `候选上限 ${CANDIDATE_LIMIT}`,
      `评价窗口 ${EVAL_WINDOW}`,
      '无真实单价，estimated_cost 留空',
      '历史请求延迟取阈值实验 0.600 的记录，含同义词展开、嵌入和当时排序',
      '检索延迟为本轮余弦、阈值过滤和排序，单位微秒',
      '未重新测量完整请求，不报告端到端延迟',
    ].join('；'),
  });
  const payload = {
    metrics: metricRows,
    catalog,
    synonyms: synonyms.length,
    reusedEmbeddings: 120,
    embedCalls: 0,
    compared: tables.queries.length,
    queries: tables.queries.length,
    noMatchDetail,
    totalTokens: summaries.reduce((sum, row) => sum + (Number(row.total_tokens) || 0), 0),
  };
  writeCsv(path.join(OUT_DIR, 'rag-baseline-v2-results.csv'), RESULT_COLUMNS, details);
  writeCsv(path.join(OUT_DIR, 'rag-baseline-v2-summary.csv'), SUMMARY_COLUMNS, summaries);
  writeCsv(path.join(OUT_DIR, 'rag-baseline-v2-metrics.csv'), METRIC_COLUMNS, metricRows);
  writeCsv(path.join(OUT_DIR, 'video-snapshot.csv'), SNAPSHOT_COLUMNS, snapshotRows(videos, catalog.rankingChunks));
  fs.writeFileSync(path.join(OUT_DIR, 'rag-baseline-v2-report.md'), reportText(payload), 'utf8');
  console.log(JSON.stringify({
    complete: true,
    queries: tables.queries.length,
    gold: goldCount,
    catalog: {
      publishedVideos: catalog.publishedVideos,
      usableChunks: catalog.usableChunks,
      duplicateVideoChunks: catalog.duplicateVideoChunks,
      synonyms: synonyms.length,
    },
    top8Matched: tables.queries.length,
    embedCalls: 0,
    allYes: metricRows[0],
    noMatch: noMatchDetail,
    results: path.join(OUT_DIR, 'rag-baseline-v2-results.csv'),
  }, null, 2));
}

async function retime() {
  const tables = loadTables();
  const missing = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY']
    .filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    console.error(`缺少云开发凭据：${missing.join('、')}。未改延迟统计。`);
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
  if (catalogProblems.length) {
    console.error(`视频库与预期不符：${catalogProblems.join('；')}。未改延迟统计。`);
    process.exitCode = 2;
    return;
  }
  const cacheProblems = verifyQueryCache(tables.queries, synonyms, cache);
  if (cacheProblems.length) {
    console.error(`查询向量缓存未通过核对：${cacheProblems.slice(0, 8).join('；')}。未改延迟统计。`);
    process.exitCode = 2;
    return;
  }
  const resultFile = path.join(OUT_DIR, 'rag-baseline-v2-results.csv');
  const summaryFile = path.join(OUT_DIR, 'rag-baseline-v2-summary.csv');
  const metricFile = path.join(OUT_DIR, 'rag-baseline-v2-metrics.csv');
  const resultRows = readTable(resultFile);
  const summaryRows = readTable(summaryFile);
  const metricRows = readTable(metricFile);
  const resultSignature = (rows) => rows.map((row) => [
    row.query_id, row.rank, row.video_id, row.cosine_score, row.relevance_grade,
    row.is_relevant, row.in_eval_window, row.result_status,
  ].join('\t')).join('\n');
  const summarySignature = (rows) => rows.map((row) => [
    row.query_id, row.returned_30, row.returned_15, row.relevant_returned, row.gold,
    row.recall_at_15, row.precision_returned, row.ndcg_at_15, row.hit_at_1,
  ].join('\t')).join('\n');
  const beforeResults = resultSignature(resultRows);
  const beforeSummary = summarySignature(summaryRows);
  const beforeNdcg = metricRows.map((row) => `${row.scope}:${row.ndcg_at_15}`).join('|');
  rankCandidates({
    videos,
    chunks: catalog.rankingChunks,
    queryEmbedding: cache.items[tables.queries[0].query_id].embedding,
    model: EMBEDDING_MODEL,
    threshold: V2_THRESHOLD,
    limit: CANDIDATE_LIMIT,
  });
  const timed = new Map();
  for (const query of tables.queries) {
    const existing = resultRows
      .filter((row) => row.query_id === query.query_id && row.video_id)
      .slice()
      .sort((left, right) => Number(left.rank) - Number(right.rank));
    const started = process.hrtime.bigint();
    const hits = rankCandidates({
      videos,
      chunks: catalog.rankingChunks,
      queryEmbedding: cache.items[query.query_id].embedding,
      model: EMBEDDING_MODEL,
      threshold: V2_THRESHOLD,
      limit: CANDIDATE_LIMIT,
    });
    const retrievalUs = microsSince(started);
    const got = hits.map((hit) => `${hit.video_id}:${Number(hit.cosine).toFixed(6)}`).join('|');
    const saved = existing.map((row) => `${row.video_id}:${row.cosine_score}`).join('|');
    if (got !== saved) {
      console.error(`${query.query_id} 的检索结果与已保存明细不一致，未改文件。`);
      process.exitCode = 2;
      return;
    }
    const source = resultRows.find((row) => row.query_id === query.query_id);
    const historical = Number(source.embed_latency_ms || source.historical_request_latency_ms);
    if (!Number.isFinite(historical)) {
      throw new Error(`${query.query_id} 缺少历史请求延迟`);
    }
    timed.set(query.query_id, { historical, retrievalUs });
  }
  const stamp = (row) => {
    const sample = timed.get(row.query_id);
    const next = Object.assign({}, row, {
      historical_request_latency_ms: sample.historical,
      retrieval_latency_us: sample.retrievalUs,
    });
    delete next.embed_latency_ms;
    delete next.retrieval_latency_ms;
    delete next.e2e_latency_ms;
    return next;
  };
  const nextResults = resultRows.map(stamp);
  const nextSummary = summaryRows.map(stamp);
  if (resultSignature(nextResults) !== beforeResults || summarySignature(nextSummary) !== beforeSummary) {
    throw new Error('重测时检索或相关性字段发生变化');
  }
  const valuesFor = (scope) => {
    const rows = nextSummary.filter((row) => {
      if (scope === 'ALL') return true;
      if (scope === 'ALL_YES') return row.expected_match === 'Yes';
      if (scope === 'NO_MATCH') return row.expected_match === 'No';
      return row.expected_match === 'Yes' && row.query_type === scope;
    });
    return {
      historical: percentile95(rows.map((row) => Number(row.historical_request_latency_ms))),
      retrieval: percentile95(rows.map((row) => Number(row.retrieval_latency_us))),
    };
  };
  const nextMetrics = metricRows.map((row) => {
    const timedScope = ['ALL_YES', 'DIRECT', 'NATURAL_LANGUAGE', 'SEMANTIC_REWRITE', 'NO_MATCH', 'ALL'].includes(row.scope);
    const sample = timedScope ? valuesFor(row.scope) : { historical: '', retrieval: '' };
    let detail = row.detail;
    if (row.scope === 'RUN') {
      detail = [
        '本轮评测完整',
        '复用查询向量 120',
        '新调用嵌入 0',
        '门槛 0.600',
        '候选上限 30',
        '评价窗口 15',
        '无真实单价，estimated_cost 留空',
        '历史请求延迟取阈值实验 0.600 的记录，含同义词展开、嵌入和当时排序',
        '检索延迟用 hrtime 重测余弦、阈值过滤和排序，单位微秒',
        '未重新测量完整请求，不报告端到端延迟',
        'NDCG 公式与 V1 一致，评价窗口为 15',
      ].join('；');
    }
    return {
      scope: row.scope,
      queries: row.queries,
      recall_at_15: row.recall_at_15,
      precision_returned: row.precision_returned,
      ndcg_at_15: row.ndcg_at_15,
      hit_at_1: row.hit_at_1,
      p95_historical_request_latency_ms: sample.historical === null ? '' : sample.historical,
      p95_retrieval_latency_us: sample.retrieval === null ? '' : sample.retrieval,
      detail,
    };
  });
  if (nextMetrics.map((row) => `${row.scope}:${row.ndcg_at_15}`).join('|') !== beforeNdcg) {
    throw new Error('NDCG 数值被改动');
  }
  const zeroRetrieval = nextSummary.filter((row) => Number(row.retrieval_latency_us) === 0).length;
  writeCsv(resultFile, RESULT_COLUMNS, nextResults);
  writeCsv(summaryFile, SUMMARY_COLUMNS, nextSummary);
  writeCsv(metricFile, METRIC_COLUMNS, nextMetrics);
  const reportPayload = {
    metrics: nextMetrics,
    catalog,
    synonyms: synonyms.length,
    reusedEmbeddings: 120,
    embedCalls: 0,
    compared: 120,
    queries: 120,
    noMatchDetail: nextMetrics.find((row) => row.scope === 'NO_MATCH').detail,
    totalTokens: nextSummary.reduce((sum, row) => sum + (Number(row.total_tokens) || 0), 0),
  };
  fs.writeFileSync(path.join(OUT_DIR, 'rag-baseline-v2-report.md'), reportText(reportPayload), 'utf8');
  const retrievalValues = nextSummary.map((row) => Number(row.retrieval_latency_us)).sort((left, right) => left - right);
  console.log(JSON.stringify({
    complete: true,
    queries: nextSummary.length,
    retrievalZero: zeroRetrieval,
    retrievalUs: {
      min: retrievalValues[0],
      median: retrievalValues[Math.floor((retrievalValues.length - 1) / 2)],
      p95: percentile95(retrievalValues),
      max: retrievalValues[retrievalValues.length - 1],
    },
    historicalP95: nextMetrics.find((row) => row.scope === 'ALL_YES').p95_historical_request_latency_ms,
    ndcgUnchanged: true,
    retrievalUnchanged: true,
  }, null, 2));
}

if (require.main === module) {
  const run = process.argv.includes('--retime') ? retime : main;
  run().catch((error) => {
    console.error(error && error.message ? error.message : 'baseline_v2_failed');
    process.exitCode = 1;
  });
}

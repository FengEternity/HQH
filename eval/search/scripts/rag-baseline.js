'use strict';

const fs = require('fs');
const https = require('https');
const path = require('path');
const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
const { expandQuery } = require('../../../cloudfunctions/search/lib/keywordSearch');
const { COSINE_THRESHOLD, EMBEDDING_MODEL } = require('../../../cloudfunctions/search/lib/searchConfig');
const { EMBED_TIMEOUT_MS, embedChunkText } = require('../../../cloudfunctions/search/lib/embedClient');
const { selectVectorHits, usableChunk } = require('../../../cloudfunctions/search/lib/vectorRank');
const {
  macroMetrics,
  noMatchStats,
  scoreHits,
  validateDatasets,
} = require('./rag-baseline-metrics');

const DATA_DIR = path.join(__dirname, '../datasets/120data');
const QUERY_FILE = path.join(DATA_DIR, 'benchmark-queries_v14_finalized.csv');
const RELEVANCE_FILE = path.join(DATA_DIR, 'benchmark-relevance.csv');
const RESULT_FILE = path.join(DATA_DIR, 'rag-baseline-results.csv');
const SUMMARY_FILE = path.join(DATA_DIR, 'rag-baseline-summary.csv');
const METRICS_FILE = path.join(DATA_DIR, 'rag-baseline-metrics.csv');
const PAGE_SIZE = 100;
const PAGE_CAP = 200;
const ANSWER_TYPES = ['DIRECT', 'NATURAL_LANGUAGE', 'SEMANTIC_REWRITE'];

const RESULT_COLUMNS = [
  'query_id',
  'query',
  'query_type',
  'expected_match',
  'rank',
  'video_id',
  'video_title',
  'cosine_score',
  'relevance_grade',
  'is_relevant',
  'result_status',
  'latency_ms',
  'threshold',
  'embed_calls',
  'prompt_tokens',
  'total_tokens',
  'estimated_cost',
  'error',
];
const SUMMARY_COLUMNS = [
  'query_id',
  'query',
  'query_type',
  'expected_match',
  'result_status',
  'returned',
  'relevant_returned',
  'gold',
  'recall_at_8',
  'precision_returned',
  'ndcg_at_8',
  'latency_ms',
  'embed_calls',
  'prompt_tokens',
  'total_tokens',
  'estimated_cost',
  'error',
];
const METRIC_COLUMNS = ['scope', 'queries', 'recall_at_8', 'precision_returned', 'ndcg_at_8', 'detail'];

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
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (char !== '\r') {
      cell += char;
    }
  }
  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function csvCell(value) {
  const text = value == null ? '' : String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function writeCsv(file, columns, rows) {
  const lines = [columns.join(',')];
  for (const row of rows) {
    lines.push(columns.map((key) => csvCell(row[key])).join(','));
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.partial`;
  fs.writeFileSync(temporary, `\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
  fs.renameSync(temporary, file);
}

function formatMetric(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(6) : '';
}

function loadTables() {
  const queryRows = parseCsv(fs.readFileSync(QUERY_FILE, 'utf8'));
  const relevanceRows = parseCsv(fs.readFileSync(RELEVANCE_FILE, 'utf8'));
  const qHeader = queryRows[0] || [];
  const rHeader = relevanceRows[0] || [];
  if (qHeader[0] !== 'query_id' || qHeader[1] !== 'query' || qHeader[4] !== 'expected_match') {
    throw new Error('查询表表头无法识别');
  }
  if (rHeader.join(',') !== 'query_id,video_id,video_title,final_grade') {
    throw new Error('标准答案表表头无法识别');
  }
  const checked = validateDatasets(
    queryRows.slice(1).filter((row) => row[0]).map((row) => ({
      query_id: row[0],
      query: row[1],
      query_type: row[2],
      expected_match: row[4],
    })),
    relevanceRows.slice(1).filter((row) => row[0]).map((row) => ({
      query_id: row[0],
      video_id: row[1],
      video_title: row[2],
      final_grade: row[3],
    })),
  );
  if (checked.errors.length) {
    throw new Error(checked.errors.join('；'));
  }
  return checked;
}

function httpRequest(options, body) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = https.request(options, (res) => {
      const parts = [];
      res.on('data', (part) => parts.push(part));
      res.on('end', () => {
        finish({
          statusCode: res.statusCode,
          body: Buffer.concat(parts).toString('utf8'),
        });
      });
    });
    req.setTimeout(EMBED_TIMEOUT_MS, () => {
      finish({ timeout: true });
      req.destroy();
    });
    req.on('error', () => finish({ error: true }));
    req.write(body);
    req.end();
  });
}

function readUsage(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    return { prompt: '', total: '' };
  }
  const usage = parsed && parsed.usage;
  if (!usage || typeof usage !== 'object') {
    return { prompt: '', total: '' };
  }
  const prompt = Number(usage.prompt_tokens != null ? usage.prompt_tokens : usage.input_tokens);
  const total = Number(usage.total_tokens);
  return {
    prompt: Number.isFinite(prompt) ? String(prompt) : '',
    total: Number.isFinite(total) ? String(total) : '',
  };
}

async function embedSentence(sentence) {
  let calls = 0;
  let usage = { prompt: '', total: '' };
  const request = async (options, body) => {
    calls += 1;
    const response = await httpRequest(options, body);
    if (response && response.statusCode === 200 && response.body) {
      const next = readUsage(response.body);
      if (next.prompt || next.total) usage = next;
    }
    return response;
  };
  let lastError = 'embed_failed';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const embedded = await embedChunkText(sentence, { env: process.env, request });
    if (embedded && embedded.ok) {
      return { ok: true, embedding: embedded.embedding, calls, usage };
    }
    lastError = (embedded && embedded.error) || 'embed_failed';
    if ((lastError !== 'embed_timeout' && lastError !== 'embed_failed') || attempt === 1) {
      break;
    }
  }
  return { ok: false, error: lastError, calls, usage };
}

function scoped(db, name, where) {
  const base = db.collection(name);
  return where ? base.where(where) : base;
}

async function loadCollection(db, name, where) {
  const counted = await scoped(db, name, where).count();
  const total = Number(counted && counted.total);
  if (!Number.isFinite(total) || total < 0) {
    throw new Error(`${name} 计数失败`);
  }
  const rows = [];
  const seen = new Set();
  for (let page = 0; page < PAGE_CAP; page += 1) {
    const loaded = await scoped(db, name, where)
      .orderBy('_id', 'asc')
      .skip(page * PAGE_SIZE)
      .limit(PAGE_SIZE)
      .get();
    const data = (loaded && loaded.data) || [];
    for (const row of data) {
      const id = String(row && row._id || '');
      if (!id || seen.has(id)) {
        throw new Error(`${name} 分页出现空编号或重复编号`);
      }
      seen.add(id);
      rows.push(row);
    }
    if (data.length < PAGE_SIZE) break;
    if (page === PAGE_CAP - 1) {
      throw new Error(`${name} 分页超过上限，结果不完整`);
    }
  }
  if (rows.length !== total) {
    throw new Error(`${name} 分页不完整：计数 ${total}，读到 ${rows.length}`);
  }
  return rows;
}

function catalogStats(videos, chunks) {
  const videoChunks = chunks
    .filter((chunk) => chunk && chunk.sourceType === 'video')
    .slice()
    .sort((left, right) => String(left._id || '').localeCompare(String(right._id || '')));
  const bySource = new Map();
  let duplicateSources = 0;
  for (const chunk of videoChunks) {
    const sourceId = String(chunk.sourceId || '');
    if (!sourceId) continue;
    if (bySource.has(sourceId)) duplicateSources += 1;
    bySource.set(sourceId, chunk);
  }
  const missing = [];
  let usable = 0;
  for (const video of videos) {
    const chunk = bySource.get(String(video._id));
    if (usableChunk(video, chunk, EMBEDDING_MODEL)) {
      usable += 1;
    } else {
      missing.push(String(video._id));
    }
  }
  return {
    publishedVideos: videos.length,
    chunkDocuments: chunks.length,
    videoChunks: videoChunks.length,
    duplicateVideoChunks: duplicateSources,
    usableChunks: usable,
    videosWithUsableChunk: usable,
    videosWithoutUsableChunk: videos.length - usable,
    videosWithoutUsableChunkIds: missing,
    rankingChunks: videoChunks,
  };
}

async function evaluateQuery(query, synonyms, videos, chunks) {
  const started = process.hrtime.bigint();
  const finish = (extra) => Object.assign({
    latency_ms: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
  }, extra);
  let sentence = '';
  try {
    sentence = expandQuery(query.query, synonyms).join(' ');
  } catch (error) {
    return finish({
      result_status: 'ERROR',
      hits: [],
      calls: 0,
      usage: { prompt: '', total: '' },
      error: 'expand_failed',
    });
  }
  if (!sentence) {
    return finish({
      result_status: 'ERROR',
      hits: [],
      calls: 0,
      usage: { prompt: '', total: '' },
      error: 'empty_sentence',
    });
  }
  const embedded = await embedSentence(sentence);
  if (!embedded.ok) {
    return finish({
      result_status: 'ERROR',
      hits: [],
      calls: embedded.calls,
      usage: embedded.usage,
      error: embedded.error,
    });
  }
  let ranked;
  try {
    ranked = selectVectorHits({
      videos,
      chunks,
      queryEmbedding: embedded.embedding,
      threshold: COSINE_THRESHOLD,
      model: EMBEDDING_MODEL,
    });
  } catch (error) {
    return finish({
      result_status: 'ERROR',
      hits: [],
      calls: embedded.calls,
      usage: embedded.usage,
      error: 'rank_failed',
    });
  }
  const hits = (ranked.hits || []).map((hit) => ({
    video_id: String(hit.video._id),
    video_title: String(hit.video.title || ''),
    cosine: hit.cosine,
  }));
  return finish({
    result_status: hits.length ? 'OK' : 'EMPTY',
    hits,
    calls: embedded.calls,
    usage: embedded.usage,
    error: '',
  });
}

function resultRows(query, outcome, scored) {
  const common = {
    query_id: query.query_id,
    query: query.query,
    query_type: query.query_type,
    expected_match: query.expected_match,
    result_status: outcome.result_status,
    latency_ms: outcome.latency_ms,
    threshold: COSINE_THRESHOLD,
    embed_calls: outcome.calls,
    prompt_tokens: outcome.usage.prompt,
    total_tokens: outcome.usage.total,
    estimated_cost: '',
    error: outcome.error,
  };
  if (outcome.result_status !== 'OK') {
    return [Object.assign({
      rank: '',
      video_id: '',
      video_title: '',
      cosine_score: '',
      relevance_grade: '',
      is_relevant: '',
    }, common)];
  }
  return outcome.hits.map((hit, index) => {
    const grade = scored.grades[index];
    return Object.assign({
      rank: index + 1,
      video_id: hit.video_id,
      video_title: hit.video_title,
      cosine_score: Number(hit.cosine).toFixed(6),
      relevance_grade: grade == null ? '' : grade,
      is_relevant: grade == null ? 'No' : 'Yes',
    }, common);
  });
}

function summaryRow(query, outcome, scored) {
  const failed = outcome.result_status === 'ERROR';
  return {
    query_id: query.query_id,
    query: query.query,
    query_type: query.query_type,
    expected_match: query.expected_match,
    result_status: outcome.result_status,
    returned: failed ? '' : outcome.hits.length,
    relevant_returned: failed || query.expected_match !== 'Yes' ? '' : scored.relevant,
    gold: query.expected_match === 'Yes' ? scored.gold : 0,
    recall_at_8: failed ? '' : formatMetric(scored.recall),
    precision_returned: failed ? '' : formatMetric(scored.precision),
    ndcg_at_8: failed ? '' : formatMetric(scored.ndcg),
    latency_ms: outcome.latency_ms,
    embed_calls: outcome.calls,
    prompt_tokens: outcome.usage.prompt,
    total_tokens: outcome.usage.total,
    estimated_cost: '',
    error: outcome.error,
  };
}

function metricRow(scope, metrics, detail) {
  return {
    scope,
    queries: metrics.queries,
    recall_at_8: formatMetric(metrics.recall_at_8),
    precision_returned: formatMetric(metrics.precision_returned),
    ndcg_at_8: formatMetric(metrics.ndcg_at_8),
    detail: detail || '',
  };
}

async function main() {
  const tables = loadTables();
  const missing = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY', 'TOKENHUB_API_KEY']
    .filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    console.error(`本地查询表已通过校验。缺少云开发或嵌入凭据：${missing.join('、')}。未写入评测结果。`);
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
  const details = [];
  const summaries = [];
  const answerRows = [];
  const noRows = [];
  for (const query of tables.queries) {
    const outcome = await evaluateQuery(query, synonyms, videos, catalog.rankingChunks);
    const gold = tables.gold.get(query.query_id) || [];
    const scored = scoreHits(outcome.hits, gold);
    details.push.apply(details, resultRows(query, outcome, scored));
    const summary = summaryRow(query, outcome, scored);
    summaries.push(summary);
    const metric = {
      query_type: query.query_type,
      result_status: outcome.result_status,
      returned: outcome.hits.length,
      recall: outcome.result_status === 'ERROR' ? null : scored.recall,
      precision: outcome.result_status === 'ERROR' ? null : scored.precision,
      ndcg: outcome.result_status === 'ERROR' ? null : scored.ndcg,
    };
    if (query.expected_match === 'Yes') answerRows.push(metric);
    else noRows.push(metric);
  }
  const errors = summaries.filter((row) => row.result_status === 'ERROR');
  const successfulAnswers = answerRows.filter((row) => row.result_status !== 'ERROR');
  const noStats = noMatchStats(noRows, noRows.length);
  const metricRows = [
    metricRow('ALL_YES', macroMetrics(successfulAnswers), '只含成功完成的有答案查询。ERROR 不计入。'),
  ];
  for (const type of ANSWER_TYPES) {
    metricRows.push(metricRow(
      type,
      macroMetrics(successfulAnswers.filter((row) => row.query_type === type)),
      '该类有答案且成功完成的查询。',
    ));
  }
  metricRows.push({
    scope: 'NO_MATCH',
    queries: noStats.queries,
    recall_at_8: '',
    precision_returned: '',
    ndcg_at_8: '',
    detail: [
      `正确空结果率 ${formatMetric(noStats.correct_empty_rate)}`,
      `误召回查询率 ${formatMetric(noStats.false_recall_query_rate)}`,
      `误召回总数 ${noStats.false_recall_total}`,
      `正确空结果 ${noStats.correct_empty}`,
      `误召回查询 ${noStats.false_recall_queries}`,
      `ERROR ${noStats.error_queries}`,
    ].join('；'),
  });
  metricRows.push({
    scope: 'CATALOG',
    queries: catalog.publishedVideos,
    recall_at_8: '',
    precision_returned: '',
    ndcg_at_8: '',
    detail: [
      `已上架视频 ${catalog.publishedVideos}`,
      `向量块总数 ${catalog.chunkDocuments}`,
      `视频向量块 ${catalog.videoChunks}`,
      `重复视频块 ${catalog.duplicateVideoChunks}`,
      `可用向量块 ${catalog.usableChunks}`,
      `有可用块的视频 ${catalog.videosWithUsableChunk}`,
      `无可用块的视频 ${catalog.videosWithoutUsableChunk}`,
      `同义词 ${synonyms.length}`,
    ].join('；'),
  });
  metricRows.push({
    scope: 'RUN',
    queries: summaries.length,
    recall_at_8: '',
    precision_returned: '',
    ndcg_at_8: '',
    detail: [
      errors.length ? '本轮评测不完整' : '本轮评测完整',
      `ERROR ${errors.length}`,
      errors.length ? `查询 ${errors.map((row) => row.query_id).join(' ')}` : '',
      'latency_ms 从同义词展开开始，含嵌入、相似度计算和排序，不含数据库预加载',
      '标准答案表以外的命中本轮按不相关计；标注并未穷举全部视频',
      '嵌入响应没有给出可核算单价，estimated_cost 留空',
      `门槛 ${COSINE_THRESHOLD}，模型 ${EMBEDDING_MODEL}`,
    ].filter(Boolean).join('；'),
  });
  writeCsv(RESULT_FILE, RESULT_COLUMNS, details);
  writeCsv(SUMMARY_FILE, SUMMARY_COLUMNS, summaries);
  writeCsv(METRICS_FILE, METRIC_COLUMNS, metricRows);
  console.log(JSON.stringify({
    complete: errors.length === 0,
    queries: summaries.length,
    errors: errors.map((row) => ({ query_id: row.query_id, error: row.error })),
    catalog: {
      publishedVideos: catalog.publishedVideos,
      chunkDocuments: catalog.chunkDocuments,
      usableChunks: catalog.usableChunks,
      videosWithUsableChunk: catalog.videosWithUsableChunk,
      videosWithoutUsableChunk: catalog.videosWithoutUsableChunk,
      synonyms: synonyms.length,
    },
    noMatch: noStats,
    results: RESULT_FILE,
  }, null, 2));
  if (errors.length) process.exitCode = 2;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.message ? error.message : 'baseline_failed');
    process.exitCode = 1;
  });
}

module.exports = {
  catalogStats,
  embedSentence,
  formatMetric,
  loadCollection,
  loadTables,
  writeCsv,
};

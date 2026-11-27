'use strict';

const fs = require('fs');
const path = require('path');
const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
const { COSINE_THRESHOLD, EMBEDDING_MODEL } = require('../../../cloudfunctions/search/lib/searchConfig');
const { selectVectorHits } = require('../../../cloudfunctions/search/lib/vectorRank');
const { expandQuery } = require('../../../cloudfunctions/search/lib/keywordSearch');
const { scoreHits } = require('./rag-baseline-metrics');
const {
  catalogStats,
  embedSentence,
  formatMetric,
  loadCollection,
  loadTables,
  writeCsv,
} = require('./rag-baseline');
const { buildThresholdMetrics, unlabeledCandidates } = require('./rag-threshold-metrics');

const DATA_DIR = path.join(__dirname, '../datasets/120data');
const OUT_DIR = path.join(DATA_DIR, 'threshold-sweep');
const CACHE_FILE = path.join(OUT_DIR, 'query-embeddings.json');
const BASELINE_RESULT_FILE = path.join(DATA_DIR, 'rag-baseline-results.csv');
const THRESHOLDS = [COSINE_THRESHOLD, 0.66, 0.64, 0.62, 0.6];

const RESULT_COLUMNS = [
  'threshold', 'query_id', 'query', 'query_type', 'expected_match', 'rank', 'video_id',
  'video_title', 'cosine_score', 'relevance_grade', 'is_relevant', 'label_state',
  'result_status', 'latency_ms', 'embed_calls', 'prompt_tokens', 'total_tokens',
  'estimated_cost', 'error',
];
const SUMMARY_COLUMNS = [
  'threshold', 'query_id', 'query', 'query_type', 'expected_match', 'result_status',
  'returned', 'relevant_returned', 'gold', 'recall_at_8', 'precision_returned', 'ndcg_at_8',
  'latency_ms', 'embed_calls', 'prompt_tokens', 'total_tokens', 'estimated_cost', 'error',
];
const METRIC_COLUMNS = [
  'threshold', 'scope', 'queries', 'recall_at_8', 'precision_returned', 'ndcg_at_8',
  'query_coverage', 'p95_latency_ms', 'detail',
];
const UNLABELED_COLUMNS = [
  'threshold', 'query_id', 'query', 'query_type', 'rank', 'video_id', 'video_title',
  'cosine_score', 'also_at_baseline_threshold', 'review_note',
];

function readCache() {
  if (!fs.existsSync(CACHE_FILE)) return { model: EMBEDDING_MODEL, items: {} };
  const parsed = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  if (!parsed || parsed.model !== EMBEDDING_MODEL || !parsed.items) {
    return { model: EMBEDDING_MODEL, items: {} };
  }
  return parsed;
}

function writeCache(cache) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const temporary = `${CACHE_FILE}.partial`;
  fs.writeFileSync(temporary, JSON.stringify(cache));
  fs.renameSync(temporary, CACHE_FILE);
}

function cachedEmbedding(cache, query, sentence) {
  const item = cache.items[query.query_id];
  if (!item || item.sentence !== sentence || !Array.isArray(item.embedding)) return null;
  return item;
}

function formatThreshold(value) {
  return Number(value).toFixed(3);
}

function rankOne(videos, chunks, embedding, threshold) {
  const ranked = selectVectorHits({
    videos,
    chunks,
    queryEmbedding: embedding,
    threshold,
    model: EMBEDDING_MODEL,
  });
  return (ranked.hits || []).map((hit) => ({
    video_id: String(hit.video._id),
    video_title: String(hit.video.title || ''),
    cosine: hit.cosine,
  }));
}

function resultRows(threshold, query, outcome, scored) {
  const common = {
    threshold: formatThreshold(threshold),
    query_id: query.query_id,
    query: query.query,
    query_type: query.query_type,
    expected_match: query.expected_match,
    result_status: outcome.result_status,
    latency_ms: outcome.latency_ms,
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
      label_state: '',
    }, common)];
  }
  return outcome.hits.map((hit, index) => {
    const grade = scored.grades[index];
    const labeled = grade != null;
    return Object.assign({
      rank: index + 1,
      video_id: hit.video_id,
      video_title: hit.video_title,
      cosine_score: Number(hit.cosine).toFixed(6),
      relevance_grade: labeled ? grade : '',
      is_relevant: labeled ? 'Yes' : '',
      label_state: labeled ? 'GRADED' : 'UNLABELED',
    }, common);
  });
}

function summaryRow(threshold, query, outcome, scored) {
  const failed = outcome.result_status === 'ERROR';
  return {
    threshold: formatThreshold(threshold),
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

function parseLoose(source) {
  return source.replace(/^\uFEFF/, '').split(/\r?\n/).filter((line) => line.length).map((line) => {
    const cells = [];
    let cell = '';
    let quoted = false;
    for (let index = 0; index < line.length; index += 1) {
      const char = line[index];
      if (quoted) {
        if (char === '"') {
          if (line[index + 1] === '"') {
            cell += '"';
            index += 1;
          } else {
            quoted = false;
          }
        } else {
          cell += char;
        }
      } else if (char === '"') {
        quoted = true;
      } else if (char === ',') {
        cells.push(cell);
        cell = '';
      } else {
        cell += char;
      }
    }
    cells.push(cell);
    return cells;
  });
}

function baselineSignature() {
  if (!fs.existsSync(BASELINE_RESULT_FILE)) return null;
  const rows = parseLoose(fs.readFileSync(BASELINE_RESULT_FILE, 'utf8'));
  const header = rows[0] || [];
  const idAt = header.indexOf('query_id');
  const videoAt = header.indexOf('video_id');
  const cosineAt = header.indexOf('cosine_score');
  const byQuery = new Map();
  for (const row of rows.slice(1)) {
    const id = row[idAt];
    if (!id) continue;
    if (!byQuery.has(id)) byQuery.set(id, []);
    if (row[videoAt]) byQuery.get(id).push(`${row[videoAt]}:${row[cosineAt]}`);
  }
  return byQuery;
}

function compareBaseline(prepared) {
  const saved = baselineSignature();
  if (!saved) return '未找到已提交的 Baseline 明细，跳过对照';
  const official = THRESHOLDS[0];
  let compared = 0;
  let matched = 0;
  const drifted = [];
  for (const item of prepared) {
    if (item.error) continue;
    compared += 1;
    const hits = (item.byThreshold.get(official) || []).map((hit) => `${hit.video_id}:${Number(hit.cosine).toFixed(6)}`);
    const previous = saved.get(item.query.query_id) || [];
    if (hits.join('|') === previous.join('|')) matched += 1;
    else if (drifted.length < 8) drifted.push(item.query.query_id);
  }
  const note = `门槛 ${formatThreshold(official)} 与已提交 Baseline 对照 ${matched}/${compared}`;
  return drifted.length ? `${note}；不一致 ${drifted.join(' ')}` : note;
}

async function embedQueries(queries, synonyms, cache) {
  const prepared = [];
  let reused = 0;
  let embedded = 0;
  for (const query of queries) {
    const started = process.hrtime.bigint();
    let sentence = '';
    try {
      sentence = expandQuery(query.query, synonyms).join(' ');
    } catch (error) {
      prepared.push({
        query,
        error: 'expand_failed',
        calls: 0,
        usage: { prompt: '', total: '' },
        embedMs: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
      });
      continue;
    }
    if (!sentence) {
      prepared.push({
        query,
        error: 'empty_sentence',
        calls: 0,
        usage: { prompt: '', total: '' },
        embedMs: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
      });
      continue;
    }
    const hit = cachedEmbedding(cache, query, sentence);
    if (hit) {
      reused += 1;
      prepared.push({
        query,
        sentence,
        embedding: hit.embedding,
        calls: 0,
        usage: { prompt: hit.prompt || '', total: hit.total || '' },
        embedMs: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
      });
      continue;
    }
    const result = await embedSentence(sentence);
    embedded += 1;
    if (!result.ok) {
      prepared.push({
        query,
        error: result.error,
        calls: result.calls,
        usage: result.usage,
        embedMs: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
      });
      continue;
    }
    cache.items[query.query_id] = {
      sentence,
      embedding: result.embedding,
      prompt: result.usage.prompt,
      total: result.usage.total,
    };
    writeCache(cache);
    prepared.push({
      query,
      sentence,
      embedding: result.embedding,
      calls: result.calls,
      usage: result.usage,
      embedMs: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
    });
  }
  return { prepared, reused, embedded };
}

function evaluatePrepared(prepared, videos, chunks) {
  const details = [];
  const summaries = [];
  const groups = THRESHOLDS.map((threshold) => ({
    threshold: formatThreshold(threshold),
    answerRows: [],
    noRows: [],
    allRows: [],
    queries: [],
  }));
  for (const item of prepared) {
    item.byThreshold = new Map();
    for (let index = 0; index < THRESHOLDS.length; index += 1) {
      const threshold = THRESHOLDS[index];
      const group = groups[index];
      const rankStarted = process.hrtime.bigint();
      let hits = [];
      let error = item.error || '';
      if (!error) {
        try {
          hits = rankOne(videos, chunks, item.embedding, threshold);
        } catch (failure) {
          error = 'rank_failed';
          hits = [];
        }
      }
      const rankMs = Math.round(Number(process.hrtime.bigint() - rankStarted) / 1e6);
      const outcome = {
        result_status: error ? 'ERROR' : (hits.length ? 'OK' : 'EMPTY'),
        hits,
        calls: item.calls,
        usage: item.usage,
        error,
        latency_ms: item.embedMs + rankMs,
      };
      item.byThreshold.set(threshold, hits);
      const gold = item.gold || [];
      const scored = scoreHits(hits, gold);
      details.push.apply(details, resultRows(threshold, item.query, outcome, scored));
      summaries.push(summaryRow(threshold, item.query, outcome, scored));
      const metric = {
        query_id: item.query.query_id,
        query: item.query.query,
        query_type: item.query.query_type,
        result_status: outcome.result_status,
        returned: hits.length,
        recall: error ? null : scored.recall,
        precision: error ? null : scored.precision,
        ndcg: error ? null : scored.ndcg,
        latency_ms: outcome.latency_ms,
        hits,
      };
      group.allRows.push(metric);
      group.queries.push(metric);
      if (item.query.expected_match === 'Yes') group.answerRows.push(metric);
      else group.noRows.push(metric);
    }
  }
  return { details, summaries, groups };
}

async function main() {
  if (COSINE_THRESHOLD !== 0.678) {
    throw new Error(`生产阈值已不是 0.678，当前为 ${COSINE_THRESHOLD}`);
  }
  const tables = loadTables();
  const cache = readCache();
  const missingCloud = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY']
    .filter((name) => !String(process.env[name] || '').trim());
  if (missingCloud.length) {
    console.error(`本地查询表已通过校验。缺少凭据：${missingCloud.join('、')}。未写入阈值实验结果。`);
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
  const needsEmbed = tables.queries.some((query) => {
    const sentence = expandQuery(query.query, synonyms).join(' ');
    return !cachedEmbedding(cache, query, sentence);
  });
  if (needsEmbed && !String(process.env.TOKENHUB_API_KEY || '').trim()) {
    console.error('本地目录已读完。缺少 TOKENHUB_API_KEY，无法补齐查询向量。未写入阈值实验结果。');
    process.exitCode = 1;
    return;
  }
  const embedded = await embedQueries(tables.queries, synonyms, cache);
  for (const item of embedded.prepared) {
    item.gold = tables.gold.get(item.query.query_id) || [];
  }
  const evaluated = evaluatePrepared(embedded.prepared, videos, catalog.rankingChunks);
  const unlabeled = unlabeledCandidates(evaluated.groups, tables.gold);
  const metrics = buildThresholdMetrics(evaluated.groups).map((row) => ({
    threshold: row.threshold,
    scope: row.scope,
    queries: row.queries,
    recall_at_8: formatMetric(row.recall_at_8),
    precision_returned: formatMetric(row.precision_returned),
    ndcg_at_8: formatMetric(row.ndcg_at_8),
    query_coverage: formatMetric(row.query_coverage),
    p95_latency_ms: row.p95_latency_ms == null ? '' : row.p95_latency_ms,
    detail: row.detail,
  }));
  const errors = evaluated.summaries.filter((row) => row.result_status === 'ERROR');
  const comparison = compareBaseline(embedded.prepared);
  metrics.push({
    threshold: '',
    scope: 'CATALOG',
    queries: catalog.publishedVideos,
    recall_at_8: '',
    precision_returned: '',
    ndcg_at_8: '',
    query_coverage: '',
    p95_latency_ms: '',
    detail: [
      `已上架视频 ${catalog.publishedVideos}`,
      `向量块总数 ${catalog.chunkDocuments}`,
      `可用向量块 ${catalog.usableChunks}`,
      `无可用块的视频 ${catalog.videosWithoutUsableChunk}`,
      `同义词 ${synonyms.length}`,
    ].join('；'),
  });
  metrics.push({
    threshold: '',
    scope: 'RUN',
    queries: tables.queries.length,
    recall_at_8: '',
    precision_returned: '',
    ndcg_at_8: '',
    query_coverage: '',
    p95_latency_ms: '',
    detail: [
      errors.length ? '本轮评测不完整' : '本轮评测完整',
      `ERROR ${new Set(errors.map((row) => row.query_id)).size}`,
      `复用本地查询向量 ${embedded.reused}`,
      `新调用嵌入 ${embedded.embedded}`,
      '每个查询只嵌入一次；五个阈值共用该向量，并分别调用 selectVectorHits',
      'latency_ms 含一次同义词展开和嵌入，加上该阈值自己的相似度计算和排序，不含数据库预加载',
      '查询覆盖率是至少返回一条结果的查询占比，只在有答案查询上计算',
      'P95 用向上取整名次：ceil(0.95×查询数)-1',
      '未标注命中另存，不能直接当成不相关',
      comparison,
      `模型 ${EMBEDDING_MODEL}`,
    ].join('；'),
  });
  writeCsv(path.join(OUT_DIR, 'results.csv'), RESULT_COLUMNS, evaluated.details);
  writeCsv(path.join(OUT_DIR, 'summary.csv'), SUMMARY_COLUMNS, evaluated.summaries);
  writeCsv(path.join(OUT_DIR, 'metrics.csv'), METRIC_COLUMNS, metrics);
  writeCsv(path.join(OUT_DIR, 'unlabeled-candidates.csv'), UNLABELED_COLUMNS, unlabeled);
  console.log(JSON.stringify({
    complete: errors.length === 0,
    thresholds: THRESHOLDS.map(formatThreshold),
    embedded: embedded.embedded,
    reusedEmbeddings: embedded.reused,
    unlabeledCandidates: unlabeled.length,
    comparison,
    catalog: {
      publishedVideos: catalog.publishedVideos,
      usableChunks: catalog.usableChunks,
      synonyms: synonyms.length,
    },
    results: path.join(OUT_DIR, 'results.csv'),
  }, null, 2));
  if (errors.length) process.exitCode = 2;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.message ? error.message : 'threshold_sweep_failed');
    process.exitCode = 1;
  });
}

module.exports = {
  THRESHOLDS,
  rankOne,
};

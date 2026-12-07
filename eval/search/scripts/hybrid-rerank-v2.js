'use strict';

const fs = require('fs');
const path = require('path');
const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
const { resolveTextModel } = require('../../../cloudfunctions/agent/lib/ai-runtime');
const { loadCollection, loadTables, writeCsv } = require('./rag-baseline');
const { keywordRank, snapshotProblems } = require('./hybrid-fuse');
const {
  auditVideos,
  hashCoveredBlob,
  keywordResultDiffs,
  rebuiltBlob,
} = require('./hybrid-blob-audit');
const { readTable } = require('./hybrid-pilot-select');
const { RERANK_PROMPT_SHA256, RERANK_PROMPT_VERSION, RERANK_SYSTEM } = require('./hybrid-llm');
const { rerankWithConstraint } = require('./hybrid-rerank-fix');
const { evalChat } = require('./hybrid-eval-chat');

const DATA_DIR = path.join(__dirname, '../datasets/120data');
const HYBRID_DIR = path.join(DATA_DIR, 'hybrid');
const OUT_DIR = path.join(HYBRID_DIR, 'rerank-v2');
const SNAPSHOT_FILE = path.join(DATA_DIR, 'baseline-v2/video-snapshot.csv');
const QUERY_IDS = ['Q032', 'Q019', 'Q059', 'Q092', 'Q006', 'Q061'];

function keywordDiffs(queries, actualVideos, coveredVideos, synonyms) {
  const diffs = [];
  for (const query of queries) {
    const actual = keywordRank(actualVideos, query.query, synonyms).map((hit) => hit.video_id).join('|');
    const covered = keywordRank(coveredVideos, query.query, synonyms).map((hit) => hit.video_id).join('|');
    if (actual !== covered) diffs.push(query.query_id);
  }
  return diffs;
}

function idsFor(rows, queryId) {
  const ids = [];
  const seen = new Set();
  for (const row of rows) {
    if (row.query_id !== queryId || !row.video_id || seen.has(row.video_id)) continue;
    seen.add(row.video_id);
    ids.push(row.video_id);
  }
  return ids;
}

function candidatePayload(videosById, ids) {
  return ids.slice().sort((left, right) => left.localeCompare(right)).map((id) => {
    const video = videosById.get(id) || {};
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

async function main() {
  const missing = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY']
    .filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    console.error(`缺少云开发凭据：${missing.join('、')}。未调用模型。`);
    process.exitCode = 1;
    return;
  }
  const tables = loadTables();
  const snapshot = readTable(SNAPSHOT_FILE);
  const app = cloudbase.init({
    env: String(process.env.TCB_ENV_ID).trim(),
    secretId: String(process.env.TCB_SECRET_ID).trim(),
    secretKey: String(process.env.TCB_SECRET_KEY).trim(),
  });
  const db = app.database();
  const videos = await loadCollection(db, 'videos', { status: 'published' });
  const synonyms = await loadCollection(db, 'synonyms');
  const problems = snapshotProblems(snapshot, videos);
  if (synonyms.length !== 0) problems.push(`同义词 ${synonyms.length}`);
  const rebuiltVideos = videos
    .map((video) => Object.assign({}, video, { searchBlob: rebuiltBlob(video) }))
    .sort((left, right) => String(left._id).localeCompare(String(right._id)));
  const blobMismatches = videos
    .filter((video) => String(video.searchBlob || '') !== rebuiltBlob(video))
    .map((video) => String(video._id));
  const covered = rebuiltVideos.map((video) => Object.assign({}, video, { searchBlob: hashCoveredBlob(video) }));
  const hashDiffs = keywordDiffs(tables.queries, rebuiltVideos, covered, synonyms);
  const freshKeyword = [];
  for (const query of tables.queries) {
    freshKeyword.push.apply(freshKeyword, keywordRank(rebuiltVideos, query.query, synonyms).map((hit) => ({
      query_id: query.query_id,
      rank: hit.rank,
      video_id: hit.video_id,
      tier: hit.tier,
      published_at: hit.published_at,
    })));
  }
  const keywordRows = readTable(path.join(HYBRID_DIR, 'keyword-results.csv'));
  const phase1Diffs = keywordResultDiffs(freshKeyword, keywordRows);
  const auditRows = auditVideos(videos, snapshot);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'searchblob-audit.md'), [
    '# 重排序提示词 v2 运行前核查',
    `库存正文不一致 ${blobMismatches.length} 条。`,
    `与第一阶段关键词结果不一致 ${phase1Diffs.length} 条。`,
    `去掉哈希未覆盖字段后排序变化 ${hashDiffs.length} 条。`,
    `快照问题 ${problems.length} 条。`,
    `内容哈希一致 ${auditRows.filter((row) => row.content_hash_match === 'Yes').length} 条。`,
    '',
  ].join('\n'), 'utf8');
  if (problems.length || blobMismatches.length || phase1Diffs.length) {
    console.error(`核查未通过：快照 ${problems.length}，正文 ${blobMismatches.length}，关键词 ${phase1Diffs.length}。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const config = await db.collection('admin_config').doc('agent_models').get();
  const model = resolveTextModel({ place: 'video_search', stored: config && config.data, env: process.env });
  if (model !== 'hy3') {
    console.error(`video_search 解析为 ${model}，与已确认的 hy3 不同。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  if (!String(process.env.TCB_API_KEY || '').trim()) {
    console.error('缺少 TCB_API_KEY。核查已通过，未调用模型。');
    process.exitCode = 1;
    return;
  }
  const queries = readTable(path.join(DATA_DIR, 'benchmark-queries_v14_finalized.csv'));
  const selected = QUERY_IDS.map((id) => queries.find((row) => row.query_id === id)).filter(Boolean);
  if (selected.length !== QUERY_IDS.length) {
    console.error(`代表性查询缺少 ${QUERY_IDS.length - selected.length} 条。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  fs.writeFileSync(path.join(OUT_DIR, 'prompt.json'), JSON.stringify({
    prompt_version: RERANK_PROMPT_VERSION,
    prompt_sha256: RERANK_PROMPT_SHA256,
    system_prompt: RERANK_SYSTEM,
  }, null, 2), 'utf8');
  const ragRows = readTable(path.join(HYBRID_DIR, 'rag-results.csv'));
  const videosById = new Map(rebuiltVideos.map((video) => [String(video._id), video]));
  const details = [];
  const ranking = [];
  for (const query of selected) {
    const pool = Array.from(new Set(idsFor(keywordRows, query.query_id).concat(idsFor(ragRows, query.query_id))));
    const candidates = candidatePayload(videosById, pool);
    const result = candidates.length
      ? await rerankWithConstraint({
        chat: evalChat,
        model,
        queryText: query.query,
        candidates,
        format: 'json_schema',
      })
      : {
        status: 'NO_CANDIDATES',
        reason: 'NO_CANDIDATES',
        coverage: '',
        order: [],
        call_count: 0,
        prompt_tokens: 0,
        completion_tokens: 0,
        latency_ms: 0,
        constraint: '',
        prompt_version: RERANK_PROMPT_VERSION,
        prompt_sha256: RERANK_PROMPT_SHA256,
        raw_content: '',
        candidate_ids: [],
      };
    const byId = new Map(candidates.map((item) => [item.id, item]));
    result.order.forEach((id, index) => {
      const item = byId.get(id) || { id, title: '', brand: '', model: '', tags: '', intro: '' };
      ranking.push({
        query_id: query.query_id,
        query: query.query,
        query_type: query.query_type,
        rank: index + 1,
        video_id: id,
        title: item.title,
        brand: item.brand,
        model: item.model,
        tags: item.tags,
        intro: item.intro,
        prompt_version: result.prompt_version,
        prompt_sha256: result.prompt_sha256,
        constraint: result.constraint,
        coverage: result.coverage,
        status: result.status,
      });
    });
    details.push({
      query_id: query.query_id,
      query: query.query,
      query_type: query.query_type,
      candidate_count: candidates.length,
      input_ids: candidates.map((item) => item.id),
      result,
    });
    console.log(JSON.stringify({
      query_id: query.query_id,
      status: result.status,
      coverage: result.coverage,
      calls: result.call_count,
      prompt_version: result.prompt_version,
    }));
  }
  writeCsv(path.join(OUT_DIR, 'ranking.csv'), [
    'query_id', 'query', 'query_type', 'rank', 'video_id', 'title', 'brand', 'model', 'tags', 'intro',
    'prompt_version', 'prompt_sha256', 'constraint', 'coverage', 'status',
  ], ranking);
  fs.writeFileSync(path.join(OUT_DIR, 'details.json'), JSON.stringify({
    prompt_version: RERANK_PROMPT_VERSION,
    prompt_sha256: RERANK_PROMPT_SHA256,
    details,
  }, null, 2), 'utf8');
  console.log(JSON.stringify({
    complete: details.length === selected.length,
    model,
    queries: details.length,
    prompt_version: RERANK_PROMPT_VERSION,
    prompt_sha256: RERANK_PROMPT_SHA256,
    results: OUT_DIR,
  }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.stack ? error.stack : 'hybrid_rerank_v2_failed');
    process.exitCode = 1;
  });
}

'use strict';

const fs = require('fs');
const path = require('path');
const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
const { resolveTextModel } = require('../../../cloudfunctions/agent/lib/ai-runtime');
const { findVideos, FIND_VIDEOS_CARD_CAP } = require('../../../cloudfunctions/search/lib/findVideos');
const { loadCollection, loadTables, writeCsv } = require('./rag-baseline');
const { keywordRank, snapshotProblems } = require('./hybrid-fuse');
const {
  auditVideos,
  hashCoveredBlob,
  keywordResultDiffs,
  rebuiltBlob,
} = require('./hybrid-blob-audit');
const { planRerank, readTable } = require('./hybrid-pilot-select');
const { runEvalRecall } = require('./hybrid-recall-loop');
const { rerankWithConstraint } = require('./hybrid-rerank-fix');
const { evalChat } = require('./hybrid-eval-chat');

const DATA_DIR = path.join(__dirname, '../datasets/120data');
const HYBRID_DIR = path.join(DATA_DIR, 'hybrid');
const PRIOR_DIR = path.join(HYBRID_DIR, 'pilot');
const OUT_DIR = path.join(HYBRID_DIR, 'pilot-fix');
const SNAPSHOT_FILE = path.join(DATA_DIR, 'baseline-v2/video-snapshot.csv');
const BUDGET_MS = 20000;
const MAX_CALLS = 3;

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

function noCandidates() {
  return {
    status: 'NO_CANDIDATES',
    reason: 'NO_CANDIDATES',
    json_ok: false,
    coverage: '',
    order: [],
    call_count: 0,
    calls: [],
    prompt_tokens: 0,
    completion_tokens: 0,
    latency_ms: 0,
    response_model: '',
    content_excerpt: '',
  };
}

function sumCalls(calls, key) {
  if (!calls.length) return 0;
  if (calls.some((call) => call[key] === '' || call[key] == null)) return '';
  return calls.reduce((sum, call) => sum + Number(call[key]), 0);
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
    `# 修正版运行前核查`,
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
  const selected = readTable(path.join(PRIOR_DIR, 'pilot-queries.csv'));
  if (selected.length !== 12) {
    console.error(`原试运行查询不是 12 条。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const ragRows = readTable(path.join(HYBRID_DIR, 'rag-results.csv'));
  const videosById = new Map(rebuiltVideos.map((video) => [String(video._id), video]));
  const emptyProbe = { used: false };
  const details = [];
  for (const query of selected) {
    try {
      const poolB = Array.from(new Set(idsFor(keywordRows, query.query_id).concat(idsFor(ragRows, query.query_id))));
      const started = process.hrtime.bigint();
      const recall = await runEvalRecall({
        chat: evalChat,
        model,
        query: query.query,
        findVideos: (toolQuery) => findVideos(rebuiltVideos, toolQuery, synonyms),
        now: Date.now,
        budgetMs: BUDGET_MS,
        maxCalls: MAX_CALLS,
      });
      recall.latency_ms = Number((process.hrtime.bigint() - started) / 1000000n);
      const accepted = recall.rankedBy === 'model'
        ? recall.proposedIds.filter((id) => recall.cardById[id])
        : [];
      const baseSet = new Set(poolB);
      const newIds = accepted.filter((id) => !baseSet.has(id));
      const poolC1 = poolB.concat(newIds);
      const rerankB = planRerank(poolB.length, emptyProbe) === 'NO_CANDIDATES'
        ? noCandidates()
        : await rerankWithConstraint({
          chat: evalChat,
          model,
          queryText: query.query,
          candidates: candidatePayload(videosById, poolB),
        });
      const rerankC1 = planRerank(poolC1.length, emptyProbe) === 'NO_CANDIDATES'
        ? noCandidates()
        : await rerankWithConstraint({
          chat: evalChat,
          model,
          queryText: query.query,
          candidates: candidatePayload(videosById, poolC1),
        });
      details.push({
        query,
        pool_b: poolB.length,
        pool_c1: poolC1.length,
        recall: {
          status: recall.status,
          reason: recall.reason,
          json_ok: recall.json_ok,
          calls: recall.traces.map((trace) => ({
            status: trace.status,
            reason: trace.reason || '',
            finish_reason: trace.finish_reason || '',
            message_keys: trace.message_keys || [],
            structured_tool_calls: trace.structured_tool_calls || 0,
            markup_tool_calls: trace.markup_tool_calls || 0,
            prompt_tokens: trace.prompt_tokens,
            completion_tokens: trace.completion_tokens,
            latency_ms: trace.latency_ms,
            response_model: trace.response_model || '',
          })),
          call_count: recall.traces.length,
          tool_calls: recall.tool_calls,
          model_ids: recall.proposedIds,
          accepted_ids: accepted,
          new_ids: newIds,
          nudged: recall.nudged,
          prompt_tokens: sumCalls(recall.traces, 'prompt_tokens'),
          completion_tokens: sumCalls(recall.traces, 'completion_tokens'),
          latency_ms: recall.latency_ms,
        },
        rerank_b: rerankB,
        rerank_c1: rerankC1,
      });
      console.log(JSON.stringify({
        query_id: query.query_id,
        recall: recall.status === 'OK' ? 'OK' : recall.reason,
        rerank_b: rerankB.status,
        rerank_c1: rerankC1.status,
      }));
    } catch (error) {
      const reason = (error && error.code) || 'UNAVAILABLE';
      details.push({
        query,
        pool_b: '',
        pool_c1: '',
        recall: {
          status: 'FAILED', reason, json_ok: false, calls: [], call_count: 0, tool_calls: [],
          model_ids: [], accepted_ids: [], new_ids: [], nudged: false,
          prompt_tokens: '', completion_tokens: '', latency_ms: '',
        },
        rerank_b: { status: 'FAILED', reason, json_ok: false, coverage: '', order: [], call_count: 0, calls: [], prompt_tokens: '', completion_tokens: '', latency_ms: '', response_model: '', content_excerpt: '' },
        rerank_c1: { status: 'FAILED', reason, json_ok: false, coverage: '', order: [], call_count: 0, calls: [], prompt_tokens: '', completion_tokens: '', latency_ms: '', response_model: '', content_excerpt: '' },
      });
      console.log(JSON.stringify({ query_id: query.query_id, recall: reason, rerank_b: reason, rerank_c1: reason }));
    }
  }
  const summary = details.map((detail) => ({
    query_id: detail.query.query_id,
    query: detail.query.query,
    query_type: detail.query.query_type,
    pool_b: detail.pool_b,
    pool_c1: detail.pool_c1,
    recall_status: detail.recall.status,
    recall_reason: detail.recall.reason,
    recall_calls: detail.recall.call_count,
    recall_new: detail.recall.new_ids.length,
    recall_prompt_tokens: detail.recall.prompt_tokens,
    recall_completion_tokens: detail.recall.completion_tokens,
    recall_latency_ms: detail.recall.latency_ms,
    rerank_b_status: detail.rerank_b.status,
    rerank_b_reason: detail.rerank_b.reason,
    rerank_b_calls: detail.rerank_b.call_count,
    rerank_b_coverage: detail.rerank_b.coverage,
    rerank_b_prompt_tokens: detail.rerank_b.prompt_tokens,
    rerank_b_completion_tokens: detail.rerank_b.completion_tokens,
    rerank_b_latency_ms: detail.rerank_b.latency_ms,
    rerank_c1_status: detail.rerank_c1.status,
    rerank_c1_reason: detail.rerank_c1.reason,
    rerank_c1_calls: detail.rerank_c1.call_count,
    rerank_c1_coverage: detail.rerank_c1.coverage,
    rerank_c1_prompt_tokens: detail.rerank_c1.prompt_tokens,
    rerank_c1_completion_tokens: detail.rerank_c1.completion_tokens,
    rerank_c1_latency_ms: detail.rerank_c1.latency_ms,
  }));
  writeCsv(path.join(OUT_DIR, 'pilot-summary.csv'), Object.keys(summary[0]), summary);
  fs.writeFileSync(path.join(OUT_DIR, 'pilot-details.json'), JSON.stringify(details, null, 2), 'utf8');
  const recallOk = summary.filter((row) => row.recall_status === 'OK').length;
  const bAttempted = summary.filter((row) => row.rerank_b_status !== 'NO_CANDIDATES');
  const cAttempted = summary.filter((row) => row.rerank_c1_status !== 'NO_CANDIDATES');
  fs.writeFileSync(path.join(OUT_DIR, 'pilot-report.md'), [
    '# 修正版 12 条工程试运行',
    '',
    '原始试运行仍保留在 hybrid/pilot。本组不纳入正式评测。',
    `模型 hy3。主动召回最多 ${MAX_CALLS} 次工具调用，每次最多 ${FIND_VIDEOS_CARD_CAP} 张卡片，预算 ${BUDGET_MS} 毫秒。`,
    '工具调用按视频编号升序。这是评测环境的确定性规则，不是线上未指定顺序。',
    'B 和 C1 使用同一模型、同一提示词、温度 0，并优先使用 JSON Schema。Schema 不可用或结果不合法时只做一次格式修正，仍不合法则失败，不补编号。',
    '',
    `主动召回成功 ${recallOk}/12。`,
    `B 完整排序成功 ${bAttempted.filter((row) => row.rerank_b_status === 'OK').length}/${bAttempted.length}。`,
    `C1 完整排序成功 ${cAttempted.filter((row) => row.rerank_c1_status === 'OK').length}/${cAttempted.length}。`,
    '',
  ].join('\n'), 'utf8');
  console.log(JSON.stringify({
    complete: true,
    model,
    queries: summary.length,
    auditDiffs: phase1Diffs.length,
    recallOk,
    results: OUT_DIR,
  }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.stack ? error.stack : 'hybrid_pilot_fix_failed');
    process.exitCode = 1;
  });
}

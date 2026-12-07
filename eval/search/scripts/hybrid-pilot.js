'use strict';

const fs = require('fs');
const path = require('path');
const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
const { createTokenHubClient, resolveTextModel } = require('../../../cloudfunctions/agent/lib/ai-runtime');
const { runVideoSearchLoop } = require('../../../cloudfunctions/agent/lib/videoSearchLane');
const { findVideos, FIND_VIDEOS_CARD_CAP } = require('../../../cloudfunctions/search/lib/findVideos');
const { loadCollection, loadTables, writeCsv } = require('./rag-baseline');
const { keywordRank, snapshotProblems } = require('./hybrid-fuse');
const {
  BLOB_ONLY_FIELDS,
  HASH_FIELDS,
  auditVideos,
  hashCoveredBlob,
  keywordResultDiffs,
  rebuiltBlob,
} = require('./hybrid-blob-audit');
const {
  RERANK_SYSTEM,
  RERANK_TEMPERATURE,
  RERANK_THINKING,
  acceptRerank,
  classifyRecall,
  llmRecallRanks,
} = require('./hybrid-llm');
const { planRerank, poolsFromResults, readTable, selectPilot } = require('./hybrid-pilot-select');

const DATA_DIR = path.join(__dirname, '../datasets/120data');
const HYBRID_DIR = path.join(DATA_DIR, 'hybrid');
const PILOT_DIR = path.join(HYBRID_DIR, 'pilot');
const SNAPSHOT_FILE = path.join(DATA_DIR, 'baseline-v2/video-snapshot.csv');
const VIDEO_SEARCH_BUDGET_MS = 20000;
const VIDEO_SEARCH_MAX_CALLS = 3;
const LIST_PRICE_INPUT_YUAN_PER_MILLION = 1;
const LIST_PRICE_OUTPUT_YUAN_PER_MILLION = 4;

const AUDIT_COLUMNS = [
  'video_id', 'content_hash_match', 'has_stored_blob', 'stored_equals_rebuilt',
  'actual_equals_hash_covered', 'abstract_chars', 'entity_chars', 'segment_count',
];
const QUERY_COLUMNS = [
  'query_id', 'query', 'query_type', 'expected_match', 'scale', 'keyword_count', 'rag_count', 'pool_b',
];
const SUMMARY_COLUMNS = [
  'query_id', 'query', 'query_type', 'expected_match', 'scale', 'pool_b', 'pool_c1',
  'recall_status', 'recall_json_ok', 'recall_calls', 'recall_accepted', 'recall_new', 'recall_prompt_tokens',
  'recall_completion_tokens', 'recall_latency_ms', 'recall_reason', 'response_model',
  'rerank_b_status', 'rerank_b_json_ok', 'rerank_b_coverage', 'rerank_b_calls', 'rerank_b_prompt_tokens',
  'rerank_b_completion_tokens', 'rerank_b_latency_ms', 'rerank_b_reason',
  'rerank_c1_status', 'rerank_c1_json_ok', 'rerank_c1_coverage', 'rerank_c1_calls', 'rerank_c1_prompt_tokens',
  'rerank_c1_completion_tokens', 'rerank_c1_latency_ms', 'rerank_c1_reason',
];

function messageText(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (typeof part === 'string' ? part : String((part && part.text) || ''))).join('');
}

function sumUsage(calls) {
  let prompt = 0;
  let completion = 0;
  let missing = false;
  for (const call of calls || []) {
    if (typeof call.prompt_tokens !== 'number' || typeof call.completion_tokens !== 'number') missing = true;
    else {
      prompt += call.prompt_tokens;
      completion += call.completion_tokens;
    }
  }
  return {
    prompt_tokens: missing ? '' : prompt,
    completion_tokens: missing ? '' : completion,
  };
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

function keywordDiffs(queries, actualVideos, coveredVideos, synonyms) {
  const diffs = [];
  for (const query of queries) {
    const actual = keywordRank(actualVideos, query.query, synonyms).map((hit) => hit.video_id).join('|');
    const covered = keywordRank(coveredVideos, query.query, synonyms).map((hit) => hit.video_id).join('|');
    if (actual !== covered) diffs.push(query.query_id);
  }
  return diffs;
}

function auditMarkdown(rows, hashDiffs, phase1Diffs, blobMismatches) {
  const count = (key, value) => rows.filter((row) => row[key] === value).length;
  return [
    '# 关键词正文核查',
    '',
    '完整 searchBlob 使用生产代码 buildSearchBlob，包含标题、简介、摘要、口播稿、转写片段、品牌、型号、标签、实体和别名。',
    `内容哈希只覆盖：${HASH_FIELDS.join('、')}。口播稿为空时才改用转写片段。`,
    `哈希未覆盖、但检索正文包含：${BLOB_ONLY_FIELDS.join('、')}。`,
    '生产数据没有修改，第一阶段关键词结果没有改写。',
    '',
    `视频 ${rows.length} 条。`,
    `内容哈希与 Baseline V2 快照一致 ${count('content_hash_match', 'Yes')} 条。`,
    `库里存有 searchBlob ${count('has_stored_blob', 'Yes')} 条。`,
    `库存正文与生产规则重建的完整正文一致 ${count('stored_equals_rebuilt', 'Yes')} 条。`,
    blobMismatches.length ? `不一致的视频：${blobMismatches.join('、')}` : '库存正文与重建正文没有差异。',
    `完整正文与只含哈希字段的正文一致 ${count('actual_equals_hash_covered', 'Yes')} 条。`,
    `摘要非空 ${rows.filter((row) => row.abstract_chars > 0).length} 条。`,
    `实体或别名非空 ${rows.filter((row) => row.entity_chars > 0).length} 条。`,
    `带转写片段 ${rows.filter((row) => row.segment_count > 0).length} 条。`,
    '',
    `用完整 searchBlob 重跑 120 条关键词后，与第一阶段 keyword-results.csv 不同的查询有 ${phase1Diffs.length} 条。`,
    phase1Diffs.length ? phase1Diffs.join('、') : '120 条查询的名次、视频编号、档位和上架时间一致。',
    `仅去掉哈希未覆盖字段后，排序发生变化的查询有 ${hashDiffs.length} 条。`,
    hashDiffs.length ? hashDiffs.join('、') : '去掉这些字段后，120 条关键词排序没有变化。',
    '',
    '模型调用门槛：库存正文必须等于重建正文，并且 120 条关键词结果必须与第一阶段逐条一致。任一不成立就停止，不调用模型。',
    '',
  ].join('\n');
}

async function rerank(client, model, queryText, candidates) {
  const ids = candidates.map((item) => item.id);
  const started = process.hrtime.bigint();
  try {
    const reply = await client.chat({
      model,
      temperature: RERANK_TEMPERATURE,
      thinking: RERANK_THINKING,
      messages: [
        { role: 'system', content: RERANK_SYSTEM },
        { role: 'user', content: JSON.stringify({ query: queryText, candidates }) },
      ],
      timeoutMs: 60000,
    });
    const text = messageText(reply.message);
    const decision = acceptRerank(text, ids);
    const usage = reply.usage || {};
    const call = {
      prompt_tokens: usage.input,
      completion_tokens: usage.output,
      latency_ms: Number((process.hrtime.bigint() - started) / 1000000n),
      response_model: reply.model || model,
      status: decision.ok ? 'OK' : 'FAILED',
    };
    return {
      status: call.status,
      json_ok: decision.jsonOk ? 'Yes' : 'No',
      coverage: decision.ok ? 1 : Number(decision.coverage || 0),
      order: decision.order,
      reason: decision.ok ? '' : decision.code,
      prompt_tokens: call.prompt_tokens,
      completion_tokens: call.completion_tokens,
      latency_ms: call.latency_ms,
      response_model: call.response_model,
      content_excerpt: text.slice(0, 500),
      call_count: 1,
      calls: [call],
    };
  } catch (error) {
    const call = {
      prompt_tokens: '',
      completion_tokens: '',
      latency_ms: Number((process.hrtime.bigint() - started) / 1000000n),
      response_model: '',
      status: 'FAILED',
      reason: (error && error.code) || 'UNAVAILABLE',
    };
    return {
      status: 'FAILED',
      json_ok: 'No',
      coverage: 0,
      order: [],
      reason: call.reason,
      prompt_tokens: '',
      completion_tokens: '',
      latency_ms: call.latency_ms,
      response_model: '',
      content_excerpt: '',
      call_count: 1,
      calls: [call],
    };
  }
}

function noCandidates() {
  return {
    status: 'NO_CANDIDATES',
    json_ok: '',
    coverage: '',
    order: [],
    reason: 'NO_CANDIDATES',
    prompt_tokens: 0,
    completion_tokens: 0,
    latency_ms: 0,
    response_model: '',
    content_excerpt: '',
    call_count: 0,
    calls: [],
  };
}

async function recallQuery(client, model, query, videos, synonyms) {
  const traces = [];
  const toolCalls = [];
  const started = process.hrtime.bigint();
  let loopResult;
  try {
    loopResult = await runVideoSearchLoop({
      chat: async (input) => {
        const callStarted = process.hrtime.bigint();
        try {
          const reply = await client.chat(input);
          const usage = reply.usage || {};
          traces.push({
            status: 'OK',
            prompt_tokens: usage.input,
            completion_tokens: usage.output,
            latency_ms: Number((process.hrtime.bigint() - callStarted) / 1000000n),
            response_model: reply.model || '',
            content: messageText(reply.message),
            toolCalls: (reply.message && reply.message.tool_calls) || [],
          });
          return reply;
        } catch (error) {
          traces.push({
            status: 'FAILED',
            reason: (error && error.code) || 'UNAVAILABLE',
            prompt_tokens: '',
            completion_tokens: '',
            latency_ms: Number((process.hrtime.bigint() - callStarted) / 1000000n),
            response_model: '',
            content: '',
            toolCalls: [],
          });
          throw error;
        }
      },
      model,
      query: query.query,
      findVideos: async (toolQuery) => {
        const cards = findVideos(videos, toolQuery, synonyms);
        toolCalls.push({
          query: toolQuery,
          card_cap: FIND_VIDEOS_CARD_CAP,
          video_order: 'video_id_asc',
          returned: cards.length,
          cards: cards.map((card) => ({ id: card.id, title: card.title || '' })),
        });
        return cards;
      },
      now: Date.now,
      budgetMs: VIDEO_SEARCH_BUDGET_MS,
      maxCalls: VIDEO_SEARCH_MAX_CALLS,
      onStep: async () => {},
    });
  } catch (error) {
    loopResult = {
      ok: false,
      error: (error && error.code) || 'UNAVAILABLE',
      proposedIds: [],
      cardById: {},
      calls: [],
    };
  }
  const classified = classifyRecall(loopResult, traces);
  const lane = llmRecallRanks({
    ok: loopResult && loopResult.ok,
    error: classified.reason,
    rankedBy: classified.rankedBy,
    proposedIds: classified.proposedIds,
    cardById: (loopResult && loopResult.cardById) || {},
  });
  const usage = sumUsage(traces);
  return {
    status: lane.status,
    json_ok: classified.jsonOk ? 'Yes' : 'No',
    reason: lane.status === 'OK' ? '' : (lane.reason || classified.reason),
    tool_calls: toolCalls,
    model_ids: classified.proposedIds,
    accepted_ids: lane.ranks.map((hit) => hit.video_id),
    prompt_tokens: usage.prompt_tokens,
    completion_tokens: usage.completion_tokens,
    latency_ms: Number((process.hrtime.bigint() - started) / 1000000n),
    call_count: traces.length,
    calls: traces.map((call) => ({
      status: call.status,
      reason: call.reason || '',
      prompt_tokens: call.prompt_tokens,
      completion_tokens: call.completion_tokens,
      latency_ms: call.latency_ms,
      response_model: call.response_model,
    })),
    response_model: traces.map((call) => call.response_model).filter(Boolean).join('|'),
    final_excerpt: traces.length ? String(traces[traces.length - 1].content || '').slice(0, 500) : '',
  };
}

function summaryRow(query, recall, rerankB, rerankC1, poolC1) {
  return {
    query_id: query.query_id,
    query: query.query,
    query_type: query.query_type,
    expected_match: query.expected_match,
    scale: query.scale,
    pool_b: query.pool,
    pool_c1: poolC1,
    recall_status: recall.status,
    recall_json_ok: recall.json_ok,
    recall_calls: recall.call_count,
    recall_accepted: recall.accepted_ids.length,
    recall_new: recall.new_ids.length,
    recall_prompt_tokens: recall.prompt_tokens,
    recall_completion_tokens: recall.completion_tokens,
    recall_latency_ms: recall.latency_ms,
    recall_reason: recall.reason,
    response_model: [recall.response_model, rerankB.response_model, rerankC1.response_model].filter(Boolean).join('|'),
    rerank_b_status: rerankB.status,
    rerank_b_json_ok: rerankB.json_ok,
    rerank_b_coverage: rerankB.coverage,
    rerank_b_calls: rerankB.call_count,
    rerank_b_prompt_tokens: rerankB.prompt_tokens,
    rerank_b_completion_tokens: rerankB.completion_tokens,
    rerank_b_latency_ms: rerankB.latency_ms,
    rerank_b_reason: rerankB.reason,
    rerank_c1_status: rerankC1.status,
    rerank_c1_json_ok: rerankC1.json_ok,
    rerank_c1_coverage: rerankC1.coverage,
    rerank_c1_calls: rerankC1.call_count,
    rerank_c1_prompt_tokens: rerankC1.prompt_tokens,
    rerank_c1_completion_tokens: rerankC1.completion_tokens,
    rerank_c1_latency_ms: rerankC1.latency_ms,
    rerank_c1_reason: rerankC1.reason,
  };
}

function rate(rows, predicate) {
  if (!rows.length) return '';
  return (rows.filter(predicate).length / rows.length).toFixed(6);
}

function tokenTotal(rows, key) {
  let sum = 0;
  for (const row of rows) {
    if (row[key] === '' || row[key] == null) return '';
    sum += Number(row[key]);
  }
  return sum;
}

function listPriceYuan(prompt, completion) {
  if (prompt === '' || completion === '') return '';
  return ((Number(prompt) / 1e6) * LIST_PRICE_INPUT_YUAN_PER_MILLION
    + (Number(completion) / 1e6) * LIST_PRICE_OUTPUT_YUAN_PER_MILLION).toFixed(6);
}

function pilotMarkdown(model, rows, details) {
  const recallPrompt = tokenTotal(rows, 'recall_prompt_tokens');
  const recallCompletion = tokenTotal(rows, 'recall_completion_tokens');
  const bPrompt = tokenTotal(rows, 'rerank_b_prompt_tokens');
  const bCompletion = tokenTotal(rows, 'rerank_b_completion_tokens');
  const cPrompt = tokenTotal(rows, 'rerank_c1_prompt_tokens');
  const cCompletion = tokenTotal(rows, 'rerank_c1_completion_tokens');
  const lines = [
    '# 12 条工程试运行',
    '',
    '这组结果只验证调用、JSON 和失败处理，不纳入 120 条正式评测，也不下正式实验结论。',
    `解析模型：${model}。主动召回使用 hy3，最多 ${VIDEO_SEARCH_MAX_CALLS} 次工具调用，每次最多 ${FIND_VIDEOS_CARD_CAP} 张卡片，预算 ${VIDEO_SEARCH_BUDGET_MS} 毫秒。`,
    'findVideos 的视频按编号升序遍历。这是评测环境为了可复现采用的确定性规则，不是线上云函数原来的未指定顺序。',
    'B 和 C1 使用同一模型、同一提示词、温度 0，并关闭深度思考。候选按视频编号升序送入，不含标准答案、相关性等级或评测结果。',
    '只有模型最终输出的视频编号列表算有效排名。失败、超时和 JSON 解析错误单独记录，不补造排名。',
    '空候选在正式实验中不调用重排序。本次试运行只对第一次空候选调用一次模型，其余记为 NO_CANDIDATES。',
    '',
    `主动召回成功率 ${rate(rows, (row) => row.recall_status === 'OK')}。JSON 数组正确率 ${rate(rows, (row) => row.recall_json_ok === 'Yes')}。`,
    `B 重排序成功率 ${rate(rows.filter((row) => row.rerank_b_status !== 'NO_CANDIDATES'), (row) => row.rerank_b_status === 'OK')}，未调用 ${rows.filter((row) => row.rerank_b_status === 'NO_CANDIDATES').length} 条。`,
    `C1 重排序成功率 ${rate(rows.filter((row) => row.rerank_c1_status !== 'NO_CANDIDATES'), (row) => row.rerank_c1_status === 'OK')}，未调用 ${rows.filter((row) => row.rerank_c1_status === 'NO_CANDIDATES').length} 条。`,
    `主动召回新增候选合计 ${rows.reduce((sum, row) => sum + Number(row.recall_new || 0), 0)}。`,
    '',
    `主动召回 Token：输入 ${recallPrompt}，输出 ${recallCompletion}。按 TokenHub 广州公开清单，hy3 输入 1 元/百万、输出 4 元/百万，估算 ${listPriceYuan(recallPrompt, recallCompletion)} 元。`,
    `B 重排序 Token：输入 ${bPrompt}，输出 ${bCompletion}。清单估算 ${listPriceYuan(bPrompt, bCompletion)} 元。`,
    `C1 重排序 Token：输入 ${cPrompt}，输出 ${cCompletion}。清单估算 ${listPriceYuan(cPrompt, cCompletion)} 元。`,
    '调用走 CloudBase 网关。公开清单只用于估算，不是实际账单，缓存命中未计入。',
    '',
    '| 查询 | 类型 | 规模 | B候选 | 召回 | 新增 | B重排 | C1重排 |',
    '| --- | --- | --- | ---: | --- | ---: | --- | --- |',
  ];
  for (const row of rows) {
    lines.push(`| ${row.query_id} ${row.query} | ${row.query_type} | ${row.scale} | ${row.pool_b} | ${row.recall_status} ${row.recall_reason} | ${row.recall_new} | ${row.rerank_b_status} ${row.rerank_b_reason} | ${row.rerank_c1_status} ${row.rerank_c1_reason} |`);
  }
  lines.push('', '失败时不把工具卡片的插入顺序当作排名。C1 只排序当时已经存在的候选。');
  const models = new Set();
  for (const detail of details) {
    for (const value of [detail.recall.response_model, detail.rerank_b.response_model, detail.rerank_c1.response_model]) {
      for (const name of String(value || '').split('|')) if (name) models.add(name);
    }
  }
  lines.push(`接口返回的模型名称：${Array.from(models).join('、') || model}。`);
  lines.push('');
  return `${lines.join('\n')}\n`;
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
  const rows = auditVideos(videos, snapshot);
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
  fs.mkdirSync(HYBRID_DIR, { recursive: true });
  writeCsv(path.join(HYBRID_DIR, 'searchblob-audit.csv'), AUDIT_COLUMNS, rows);
  fs.writeFileSync(path.join(HYBRID_DIR, 'searchblob-audit.md'), auditMarkdown(rows, hashDiffs, phase1Diffs, blobMismatches), 'utf8');
  if (problems.length || blobMismatches.length || phase1Diffs.length) {
    const reasons = [];
    if (problems.length) reasons.push(`快照 ${problems.slice(0, 8).join('；')}`);
    if (blobMismatches.length) reasons.push(`searchBlob 不一致 ${blobMismatches.length} 条`);
    if (phase1Diffs.length) reasons.push(`关键词结果不一致 ${phase1Diffs.slice(0, 12).join(' ')}`);
    console.error(`核查未通过：${reasons.join('。')}。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  let stored = null;
  const snap = await db.collection('admin_config').doc('agent_models').get();
  stored = snap && snap.data ? snap.data : null;
  const model = resolveTextModel({ place: 'video_search', stored, env: process.env });
  if (model !== 'hy3') {
    console.error(`video_search 解析为 ${model}，与已确认的 hy3 不同。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  if (!String(process.env.TCB_API_KEY || '').trim()) {
    console.error('缺少 TCB_API_KEY。字段核查已写入，未调用模型。');
    process.exitCode = 1;
    return;
  }
  const ragRows = readTable(path.join(HYBRID_DIR, 'rag-results.csv'));
  const selected = selectPilot(poolsFromResults(keywordRows, ragRows));
  fs.mkdirSync(PILOT_DIR, { recursive: true });
  writeCsv(path.join(PILOT_DIR, 'pilot-queries.csv'), QUERY_COLUMNS, selected.map((row) => ({
    query_id: row.query_id,
    query: row.query,
    query_type: row.query_type,
    expected_match: row.expected_match,
    scale: row.scale,
    keyword_count: row.keyword_count,
    rag_count: row.rag_count,
    pool_b: row.pool,
  })));
  const videosById = new Map(rebuiltVideos.map((video) => [String(video._id), video]));
  const client = createTokenHubClient();
  const summaries = [];
  const details = [];
  const emptyProbe = { used: false };
  for (const query of selected) {
    const baseIds = idsFor(keywordRows, query.query_id).concat(idsFor(ragRows, query.query_id));
    const poolB = Array.from(new Set(baseIds));
    const recall = await recallQuery(client, model, query, rebuiltVideos, synonyms);
    const baseSet = new Set(poolB);
    recall.new_ids = recall.accepted_ids.filter((id) => !baseSet.has(id));
    const poolC1 = poolB.concat(recall.new_ids);
    const rerankB = planRerank(poolB.length, emptyProbe) === 'NO_CANDIDATES'
      ? noCandidates()
      : await rerank(client, model, query.query, candidatePayload(videosById, poolB));
    const rerankC1 = planRerank(poolC1.length, emptyProbe) === 'NO_CANDIDATES'
      ? noCandidates()
      : await rerank(client, model, query.query, candidatePayload(videosById, poolC1));
    summaries.push(summaryRow(query, recall, rerankB, rerankC1, poolC1.length));
    details.push({ query, recall, rerank_b: rerankB, rerank_c1: rerankC1 });
    console.log(JSON.stringify({
      query_id: query.query_id,
      recall: recall.status,
      rerank_b: rerankB.status,
      rerank_c1: rerankC1.status,
    }));
  }
  writeCsv(path.join(PILOT_DIR, 'pilot-summary.csv'), SUMMARY_COLUMNS, summaries);
  fs.writeFileSync(path.join(PILOT_DIR, 'pilot-details.json'), JSON.stringify(details, null, 2), 'utf8');
  fs.writeFileSync(path.join(PILOT_DIR, 'pilot-report.md'), pilotMarkdown(model, summaries, details), 'utf8');
  console.log(JSON.stringify({
    complete: true,
    model,
    queries: summaries.length,
    auditDiffs: phase1Diffs.length,
    results: PILOT_DIR,
  }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.stack ? error.stack : 'hybrid_pilot_failed');
    process.exitCode = 1;
  });
}

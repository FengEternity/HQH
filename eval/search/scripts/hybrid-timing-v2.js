'use strict';

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');
const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
const { resolveTextModel } = require('../../../cloudfunctions/agent/lib/ai-runtime');
const { findVideos } = require('../../../cloudfunctions/search/lib/findVideos');
const { EMBEDDING_MODEL } = require('../../../cloudfunctions/search/lib/searchConfig');
const { expandQuery } = require('../../../cloudfunctions/search/lib/keywordSearch');
const { catalogStats, loadCollection, loadTables } = require('./rag-baseline');
const { embedChunkText } = require('../../../cloudfunctions/search/lib/embedClient');
const { openLedger, openQueryClock } = require('./hybrid-timing-ledger');
const { readTable } = require('./hybrid-pilot-select');
const { runEvalRecall } = require('./hybrid-recall-loop');
const { keywordRank, fuseLanes, snapshotProblems, RRF_K } = require('./hybrid-fuse');
const {
  CANDIDATE_LIMIT,
  EVAL_WINDOW,
  V2_THRESHOLD,
  catalogExpected,
  rankCandidates,
} = require('./rag-baseline-v2-rank');
const { scoreWindow } = require('./rag-baseline-v2-metrics');
const {
  EXPECTED_SHA,
  c1PoolPlan,
  inputSha,
  listPriceCny,
  loadFrozenPrompt,
  ratePool,
} = require('./hybrid-official-common');
const {
  MODEL_ID,
  PUBLISHED_EXAMPLE_MAX_LENGTH,
  acceptRanking,
  requestBody,
  serializeCandidate,
  wireBody,
} = require('./hybrid-official-c2');

const QUERY_IDS = ['Q001', 'Q009', 'Q013', 'Q019', 'Q012', 'Q042', 'Q051', 'Q058', 'Q077', 'Q086', 'Q081', 'Q118'];
const GOLD_SHA = '838513fd90ca23dcd8d181bdc2f108b810bb8dc07dba2453025ebfb49929e328';
const SNAPSHOT_SHA = '86656523c6f2efd6da9e83e7b2f811ae47bff72e4a70a234be348861b1e18371';
const DATA_DIR = path.join(__dirname, '../datasets/120data');
const GOLD_FILE = path.join(DATA_DIR, 'benchmark-relevance.csv');
const SNAPSHOT_FILE = path.join(DATA_DIR, 'baseline-v2/video-snapshot.csv');
const OUT_DIR = path.join(DATA_DIR, 'hybrid/timing-v2');
const BUDGET_MS = 20000;
const MAX_CALLS = 3;
const PLAN_LIMITS = { embed: 12, recall_http_expected: 28, b_rerank: 9, c1_extra: 4, c2: 10 };
const BUDGET = {
  embed_calls: 12,
  embed_list_price_cny: null,
  recall_http_expected: 28,
  recall_list_price_cny: 0.060495,
  b_rerank_calls: 9,
  b_list_price_cny: 0.019810,
  c1_extra_calls: 4,
  c1_extra_list_price_cny: 0.007741,
  hy3_incremental_list_price_cny: 0.088046,
  c2_calls: 10,
  c2_input_tokens_expected: 8209,
  c2_list_price_cny: null,
  note: '公开单价估算，不是账单。嵌入和 C2 没有可引用人民币单价。超过 B 9 次、C1 额外 4 次或 C2 10 次就停止，不补调用。',
};

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function elapsedMs(started) {
  return Number((process.hrtime.bigint() - started) / 1000000n);
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.partial`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2));
  fs.renameSync(temporary, file);
}

function percentile(values, ratio) {
  const nums = (values || []).filter((value) => Number.isFinite(value)).sort((left, right) => left - right);
  if (!nums.length) return null;
  return nums[Math.min(nums.length - 1, Math.ceil(nums.length * ratio) - 1)];
}

function candidateMessage(videosById, queryText, ids) {
  const candidates = ids.map((id) => {
    const video = videosById.get(id);
    if (!video) throw new Error(`候选 ${id} 不在已核对的视频快照中`);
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
  return JSON.stringify({ query: queryText, candidates });
}

function c2Digest(body) {
  return sha256(Buffer.from(JSON.stringify({
    serialization: 'title-brand-model-tags-intro-v1',
    request: wireBody(body),
  }), 'utf8'));
}

function retryDelayMs(headers) {
  const raw = headers && (headers['retry-after'] || headers['Retry-After']);
  if (raw == null || raw === '') return 2000;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(60000, Math.round(seconds * 1000));
  const when = Date.parse(String(raw));
  if (Number.isFinite(when)) return Math.min(60000, Math.max(0, when - Date.now()));
  return 2000;
}

function siliconflowTransport(apiKey) {
  return function transport(body) {
    const payload = JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = https.request({
        hostname: 'api.siliconflow.cn',
        path: '/v1/rerank',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: 30000,
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch (error) { json = null; }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json,
            requestId: res.headers['x-siliconcloud-trace-id'] || '',
          });
        });
      });
      req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
  };
}

function loadSavedRetrieval() {
  const records = [];
  for (const queryId of QUERY_IDS) {
    const file = path.join(OUT_DIR, 'queries', `${queryId}.json`);
    if (!fs.existsSync(file)) return null;
    const row = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!row.embed || !row.recall || !Array.isArray(row.base_ids) || !Array.isArray(row.c1_ids)) return null;
    records.push(row);
  }
  return records;
}

function kindFor(stage) {
  if (stage === 'llm_recall') return 'recall';
  if (stage === 'rerank_v21_B') return 'b_rerank';
  if (stage === 'rerank_v21_C1') return 'c1_extra';
  return stage;
}

function createChat(ledger) {
  const calls = [];
  let stage = '';
  let queryId = '';
  async function chat(input) {
    const seq = calls.length + 1;
    const gate = ledger.begin({
      query_id: queryId,
      stage: `${stage}:${seq}`,
      kind: kindFor(stage),
    });
    if (gate.action !== 'send') {
      const blocked = new Error(gate.action === 'budget_exhausted' ? 'BUDGET' : (gate.action === 'skip' ? 'SKIP_COMPLETED' : 'PENDING_ATTEMPT'));
      blocked.code = blocked.message;
      throw blocked;
    }
    const started = process.hrtime.bigint();
    const payload = { model: input.model, messages: input.messages, stream: false };
    for (const name of ['tools', 'tool_choice', 'temperature', 'thinking', 'response_format']) {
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
        signal: AbortSignal.timeout(Number(input.timeoutMs) || 20000),
      });
    } catch (error) {
      const timed = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      ledger.finish(gate.attempt.id, {
        status: timed ? 'timeout' : 'failed',
        latency_ms: elapsedMs(started),
        request_id: null,
        input_tokens: null,
        output_tokens: null,
      });
      calls.push({
        stage,
        model: input.model,
        latency_ms: elapsedMs(started),
        http_status: 0,
        timeout: Boolean(timed),
        failure: timed ? 'TIMEOUT' : 'UNAVAILABLE',
        request_id: null,
        input_tokens: null,
        output_tokens: null,
        usage: null,
        list_price_estimate_cny: null,
        cost_is_bill: false,
        retry_count: 0,
      });
      const wrapped = new Error(timed ? 'TIMEOUT' : 'UNAVAILABLE');
      wrapped.code = wrapped.message;
      throw wrapped;
    }
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch (error) { body = null; }
    const headerId = response.headers.get('x-request-id') || response.headers.get('x-cloudbase-request-id');
    const requestId = (body && (body.id || body.request_id)) || headerId || null;
    const usage = (body && body.usage) || {};
    const inputTokens = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : null;
    const outputTokens = typeof usage.completion_tokens === 'number' ? usage.completion_tokens : null;
    const failed = response.status < 200 || response.status >= 300 || !body;
    const callRecord = {
      stage,
      model: (body && body.model) || input.model,
      latency_ms: elapsedMs(started),
      http_status: response.status,
      timeout: false,
      failure: failed ? (response.status === 401 || response.status === 403 ? 'AUTH' : (response.status === 400 ? 'SCHEMA_REJECTED' : 'UNAVAILABLE')) : '',
      request_id: requestId,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      usage: body && body.usage ? body.usage : null,
      list_price_estimate_cny: listPriceCny(inputTokens, outputTokens),
      cost_is_bill: false,
      retry_count: 0,
    };
    calls.push(callRecord);
    ledger.finish(gate.attempt.id, {
      status: callRecord.failure ? (callRecord.failure === 'TIMEOUT' ? 'timeout' : 'failed') : 'completed',
      latency_ms: callRecord.latency_ms,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      request_id: requestId,
      list_price_cny: callRecord.list_price_estimate_cny,
    });
    if (response.status === 400 && input.response_format) {
      const wrapped = new Error('SCHEMA_REJECTED');
      wrapped.code = 'SCHEMA_REJECTED';
      throw wrapped;
    }
    if (failed || !(body.choices && body.choices[0] && body.choices[0].message)) {
      const wrapped = new Error(response.status === 401 || response.status === 403 ? 'AUTH' : 'UNAVAILABLE');
      wrapped.code = wrapped.message;
      throw wrapped;
    }
    const choice = body.choices[0];
    return {
      message: choice.message,
      finish_reason: choice.finish_reason || '',
      model: body.model || input.model,
      request_id: requestId,
      usage: { input: inputTokens, output: outputTokens },
    };
  }
  return {
    calls,
    chat,
    setStage(name) { stage = name; },
    setQuery(id) { queryId = id; },
  };
}

async function bgeRank(apiKey, queryText, ids, videosById, ledger, queryId) {
  if (!ids.length) {
    return { status: 'NO_CANDIDATES', failure: '', order: [], scores: [], attempts: [], stage_ms: 0, call_count: 0, input_tokens: null, output_tokens: null, billed_units: null, request_id: null, list_price_cny: null };
  }
  const documents = ids.map((id) => {
    const video = videosById.get(id);
    const tags = Array.isArray(video.tags) ? video.tags.join(' ') : String(video.tags || '');
    return serializeCandidate({
      title: video.title,
      brand: video.brandName,
      model: video.modelName,
      tags,
      intro: video.intro,
    });
  });
  if (documents.some((text) => queryText.length + text.length > PUBLISHED_EXAMPLE_MAX_LENGTH)) {
    return { status: 'FAILED', failure: 'INPUT_LONGER_THAN_PUBLISHED_EXAMPLE', order: [], scores: [], attempts: [], stage_ms: 0, call_count: 0, input_tokens: null, output_tokens: null, billed_units: null, request_id: null, list_price_cny: null };
  }
  const body = requestBody(queryText, documents);
  const transport = siliconflowTransport(apiKey);
  const attempts = [];
  const started = process.hrtime.bigint();
  const transient = new Set([429, 500, 502, 503, 504]);
  const abortStatus = new Set([400, 401, 403, 404]);
  let response = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const gate = ledger.begin({ query_id: queryId, stage: `bge:${attempt + 1}`, kind: 'c2' });
    if (gate.action !== 'send') {
      return { status: 'FAILED', failure: gate.action === 'budget_exhausted' ? 'BUDGET' : gate.action.toUpperCase(), order: [], scores: [], attempts, stage_ms: elapsedMs(started), call_count: attempts.length, input_tokens: null, output_tokens: null, billed_units: null, request_id: null, list_price_cny: null };
    }
    const mark = process.hrtime.bigint();
    try {
      response = await transport(wireBody(body));
      attempts.push({
        attempt: attempt + 1,
        http_status: response.status,
        latency_ms: elapsedMs(mark),
        request_id: response.requestId || null,
        failure: response.status === 200 ? '' : `HTTP_${response.status}`,
      });
      ledger.finish(gate.attempt.id, {
        status: response.status === 200 ? 'completed' : 'failed',
        latency_ms: elapsedMs(mark),
        request_id: response.requestId || null,
        input_tokens: response.json && response.json.meta && response.json.meta.tokens ? response.json.meta.tokens.input_tokens : null,
        output_tokens: response.json && response.json.meta && response.json.meta.tokens ? response.json.meta.tokens.output_tokens : null,
      });
      if (response.status === 200 || !transient.has(response.status) || attempt === 1) break;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs(response.headers)));
    } catch (error) {
      const code = (error && error.code) || 'REQUEST_FAILED';
      attempts.push({ attempt: attempt + 1, http_status: 0, latency_ms: elapsedMs(mark), request_id: null, failure: code });
      ledger.finish(gate.attempt.id, {
        status: code === 'TIMEOUT' ? 'timeout' : 'failed',
        latency_ms: elapsedMs(mark),
        request_id: null,
      });
      const retryable = ['TIMEOUT', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED'].includes(code);
      if (!retryable || attempt === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  const stageMs = elapsedMs(started);
  const okHttp = response && response.status === 200;
  const usage = (okHttp && response.json && response.json.meta) || {};
  const tokens = usage.tokens || {};
  const decision = okHttp ? acceptRanking(response.json && response.json.results, ids) : { ok: false, reason: (attempts[attempts.length - 1] && attempts[attempts.length - 1].failure) || 'REQUEST_FAILED' };
  return {
    status: decision.ok ? 'OK' : 'FAILED',
    failure: decision.ok ? '' : (decision.reason || 'FAILED'),
    order: decision.ok ? decision.order : [],
    scores: decision.ok ? decision.rows : [],
    attempts,
    stage_ms: stageMs,
    call_count: attempts.length,
    input_tokens: typeof tokens.input_tokens === 'number' ? tokens.input_tokens : null,
    output_tokens: typeof tokens.output_tokens === 'number' ? tokens.output_tokens : null,
    billed_units: usage.billed_units || null,
    request_id: (response && response.requestId) || null,
    list_price_cny: null,
    input_sha256: c2Digest(body),
    abort: Boolean(response && abortStatus.has(response.status)),
  };
}

function armPath(record) {
  const vector = record.stages.query_embedding_ms + record.stages.vector_similarity_ms;
  const three = Math.max(record.stages.keyword_ms, vector, record.stages.llm_recall_ms);
  const dual = Math.max(record.stages.keyword_ms, vector);
  return {
    vector_ms: vector,
    A_ms: three + record.stages.rrf_ms + record.stages.assembly_A_ms,
    B_ms: dual + record.stages.rerank_v21_B_ms + record.stages.assembly_B_ms,
    C1_ms: three + record.stages.rerank_v21_C1_ms + record.stages.assembly_C1_ms,
    C2_ms: three + record.stages.bge_ms + record.stages.assembly_C2_ms,
    note: '路径值按依赖关系取关键路径。关键词、向量和主动召回互不依赖，向量内部是嵌入完成后再做相似度。共用阶段的这条路径不是四套架构各自独立秒表。',
  };
}

function metricsOf(order, goldRows) {
  const scored = scoreWindow((order || []).map((videoId) => ({ video_id: videoId })), goldRows || []);
  return {
    recall_at_15: scored.recall,
    precision_returned: scored.precision,
    ndcg_at_15: scored.ndcg,
    hit_at_1: scored.hitAt1,
    window: EVAL_WINDOW,
  };
}

async function embedMeasured(ledger, queryId, sentence) {
  let calls = 0;
  let lastError = 'embed_failed';
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const gate = ledger.begin({ query_id: queryId, stage: `embed:${attempt}`, kind: 'embed' });
    if (gate.action === 'skip') continue;
    if (gate.action !== 'send') return { ok: false, error: gate.action, calls, usage: { prompt: '', total: '' } };
    const started = process.hrtime.bigint();
    const embedded = await embedChunkText(sentence, { env: process.env });
    calls += 1;
    ledger.finish(gate.attempt.id, {
      status: embedded && embedded.ok ? 'completed' : 'failed',
      latency_ms: elapsedMs(started),
      request_id: null,
      input_tokens: null,
      output_tokens: null,
    });
    if (embedded && embedded.ok) {
      return { ok: true, embedding: embedded.embedding, calls, usage: { prompt: '', total: '' } };
    }
    lastError = (embedded && embedded.error) || 'embed_failed';
    if (lastError !== 'embed_timeout' && lastError !== 'embed_failed') break;
  }
  return { ok: false, error: lastError, calls, usage: { prompt: '', total: '' } };
}

async function retrieveOne(query, context, recorder, ledger) {
  const goldRows = context.gold.get(query.query_id) || [];
  const keywordStarted = process.hrtime.bigint();
  const keywordHits = keywordRank(context.videos, query.query, context.synonyms);
  const keywordMs = elapsedMs(keywordStarted);
  const sentence = expandQuery(query.query, context.synonyms).join(' ');
  recorder.setQuery(query.query_id);
  const embedStarted = process.hrtime.bigint();
  const embedded = await embedMeasured(ledger, query.query_id, sentence);
  const embedMs = elapsedMs(embedStarted);
  const similarityStarted = process.hrtime.bigint();
  const rankedRag = embedded.ok ? rankCandidates({
    videos: context.videos,
    chunks: context.chunks,
    queryEmbedding: embedded.embedding,
    model: EMBEDDING_MODEL,
    threshold: V2_THRESHOLD,
    limit: CANDIDATE_LIMIT,
  }) : [];
  const ragHits = rankedRag.map((hit, index) => Object.assign({}, hit, { rank: index + 1 }));
  const similarityMs = elapsedMs(similarityStarted);
  recorder.setStage('llm_recall');
  const recallFrom = recorder.calls.length;
  const recallStarted = process.hrtime.bigint();
  let recall;
  try {
    recall = await runEvalRecall({
      chat: recorder.chat,
      model: context.model,
      query: query.query,
      findVideos: (toolQuery) => findVideos(context.videos, toolQuery, context.synonyms),
      now: Date.now,
      budgetMs: BUDGET_MS,
      maxCalls: MAX_CALLS,
    });
  } catch (error) {
    recall = { status: 'FAILED', reason: (error && error.code) || 'UNAVAILABLE', rankedBy: '', proposedIds: [], cardById: {}, traces: [] };
  }
  const recallMs = elapsedMs(recallStarted);
  const recallCalls = recorder.calls.slice(recallFrom);
  const recallOk = recall.status === 'OK' && recall.rankedBy === 'model';
  const llmIds = recallOk ? recall.proposedIds.filter((id) => recall.cardById[id]) : [];
  const llmHits = llmIds.map((id, index) => ({
    video_id: id,
    video_title: String((context.videosById.get(id) && context.videosById.get(id).title) || ''),
    rank: index + 1,
  }));
  const rrfStarted = process.hrtime.bigint();
  const fused = fuseLanes([
    { source: 'keyword', status: 'OK', hits: keywordHits },
    { source: 'rag', status: embedded.ok ? 'OK' : 'FAILED', hits: ragHits },
    { source: 'llm', status: recallOk ? 'OK' : 'FAILED', hits: llmHits },
  ], RRF_K);
  const rrfMs = elapsedMs(rrfStarted);
  const baseIds = keywordHits.map((hit) => hit.video_id);
  for (const hit of ragHits) {
    if (!baseIds.includes(hit.video_id)) baseIds.push(hit.video_id);
  }
  baseIds.sort((left, right) => left.localeCompare(right));
  const plan = c1PoolPlan(baseIds, llmIds);
  const bMessage = baseIds.length ? candidateMessage(context.videosById, query.query, baseIds) : '';
  const c1Message = plan.candidate_ids.length ? candidateMessage(context.videosById, query.query, plan.candidate_ids) : '';
  const bHash = bMessage ? inputSha(context.systemPrompt, bMessage) : '';
  const c1Hash = c1Message ? inputSha(context.systemPrompt, c1Message) : '';
  return {
    query_id: query.query_id,
    query: query.query,
    expected_match: query.expected_match,
    sentence,
    cache_hit: false,
    stages: {
      keyword_ms: keywordMs,
      query_embedding_ms: embedMs,
      vector_similarity_ms: similarityMs,
      llm_recall_ms: recallMs,
      rrf_ms: rrfMs,
      rerank_v21_B_ms: 0,
      rerank_v21_C1_ms: 0,
      bge_ms: 0,
      assembly_A_ms: 0,
      assembly_B_ms: 0,
      assembly_C1_ms: 0,
      assembly_C2_ms: 0,
    },
    keyword_ids: keywordHits.map((hit) => hit.video_id),
    rag_ids: ragHits.map((hit) => hit.video_id),
    llm_ids: llmIds,
    base_ids: baseIds,
    c1_ids: plan.candidate_ids,
    a_order: fused.map((row) => row.video_id),
    b_hash: bHash,
    c1_hash: c1Hash,
    share_rerank: Boolean(bHash && bHash === c1Hash),
    embed: {
      ok: embedded.ok,
      calls: embedded.calls,
      usage: embedded.usage,
      request_id: null,
      list_price_cny: null,
      failure: embedded.ok ? '' : embedded.error,
    },
    recall: {
      status: recall.status,
      reason: recall.reason || '',
      ranked_by: recall.rankedBy || '',
      calls: recallCalls,
    },
    gold_rows: goldRows,
  };
}

function assemble(record, orders) {
  const built = {};
  for (const arm of ['A', 'B', 'C1', 'C2']) {
    const mark = process.hrtime.bigint();
    built[arm] = {
      arm,
      order: orders[arm],
      metrics: metricsOf(orders[arm], record.gold_rows),
    };
    JSON.stringify(built[arm]);
    record.stages[`assembly_${arm}_ms`] = elapsedMs(mark);
  }
  record.orders = {
    A: orders.A,
    B: orders.B,
    C1: orders.C1,
    C2: orders.C2,
  };
  record.metrics = {
    A: built.A.metrics,
    B: built.B.metrics,
    C1: built.C1.metrics,
    C2: built.C2.metrics,
  };
  record.path_ms = armPath(record);
  record.path_estimate_ms = record.path_ms;
  record.independent_e2e_wall_ms = null;
  record.shared_run_wall_ms = record.stages.keyword_ms
    + record.stages.query_embedding_ms
    + record.stages.vector_similarity_ms
    + record.stages.llm_recall_ms
    + record.stages.rrf_ms
    + record.stages.rerank_v21_B_ms
    + (record.share_rerank ? 0 : record.stages.rerank_v21_C1_ms)
    + record.stages.bge_ms
    + record.stages.assembly_A_ms
    + record.stages.assembly_B_ms
    + record.stages.assembly_C1_ms
    + record.stages.assembly_C2_ms;
  record.stage_sum_ms = record.shared_run_wall_ms;
}

async function main() {
  const budgetFile = path.join(OUT_DIR, 'budget.json');
  writeJson(budgetFile, {
    printed_before_model_calls: true,
    limits: PLAN_LIMITS,
    budget: BUDGET,
    concurrency: '查询串行。同一条查询的各阶段分开计时，再按依赖关系合成路径。',
    timeout_ms: { recall_budget: BUDGET_MS, rerank_v21: 60000, bge: 30000, embed: '沿用 embedSentence' },
    retry: {
      hy3: '不重试。',
      embed: '沿用 embedSentence：超时或失败最多再试一次。',
      bge: '429、5xx、超时和网络错误最多再试一次；有 Retry-After 则遵守，上限 60 秒，否则等待 2 秒。400、401、403、404 不重试。',
    },
  });
  console.log(JSON.stringify({ budget: BUDGET, limits: PLAN_LIMITS }, null, 2));
  const goldSha = sha256(fs.readFileSync(GOLD_FILE));
  const snapshotSha = sha256(fs.readFileSync(SNAPSHOT_FILE));
  if (goldSha !== GOLD_SHA || snapshotSha !== SNAPSHOT_SHA) {
    console.error('标准答案或视频快照哈希不一致，未调用模型。');
    process.exitCode = 2;
    return;
  }
  const systemPrompt = loadFrozenPrompt();
  if (sha256(Buffer.from(systemPrompt, 'utf8')) !== EXPECTED_SHA) {
    console.error('冻结 Prompt 哈希不一致，未调用模型。');
    process.exitCode = 2;
    return;
  }
  const required = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY', 'TCB_API_KEY', 'TOKENHUB_API_KEY', 'SILICONFLOW_API_KEY'];
  const missing = required.filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    console.error(`缺少凭证：${missing.join('、')}。预算已输出，未调用模型。`);
    process.exitCode = 2;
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
  const problems = snapshotProblems(readTable(SNAPSHOT_FILE), videos).concat(catalogExpected(catalog, synonyms.length));
  const config = await db.collection('admin_config').doc('agent_models').get();
  const model = resolveTextModel({ place: 'video_search', stored: config && config.data, env: process.env });
  if (model !== 'hy3') problems.push(`video_search 解析为 ${model}`);
  if (problems.length) {
    console.error(`快照或目录不一致：${problems.join('；')}。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const tables = loadTables();
  const byId = new Map(tables.queries.map((query) => [query.query_id, query]));
  const context = {
    model,
    synonyms,
    videos: videos.slice().sort((left, right) => String(left._id).localeCompare(String(right._id))),
    videosById: new Map(videos.map((video) => [String(video._id), video])),
    chunks: catalog.rankingChunks,
    gold: tables.gold,
    systemPrompt,
  };
  const ledger = openLedger(path.join(OUT_DIR, 'attempt-ledger.json'), {
    embed: PLAN_LIMITS.embed,
    recall: PLAN_LIMITS.recall_http_expected,
    b_rerank: PLAN_LIMITS.b_rerank,
    c1_extra: PLAN_LIMITS.c1_extra,
    c2: PLAN_LIMITS.c2,
  });
  const recorder = createChat(ledger);
  const freshEntries = new Map();
  const saved = loadSavedRetrieval();
  const records = [];
  if (saved) {
    console.log('复用已保存的 12 条检索计时，不再请求嵌入和主动召回。');
    records.push(...saved);
  } else {
    for (const queryId of QUERY_IDS) {
      let record;
      try {
        freshEntries.set(queryId, process.hrtime.bigint());
        record = await retrieveOne(byId.get(queryId), context, recorder, ledger);
      } catch (error) {
        writeJson(path.join(OUT_DIR, 'aborted-attempt.json'), {
          query_id: queryId,
          failure: String((error && error.message) || error),
          calls: recorder.calls,
        });
        throw error;
      }
      records.push(record);
      writeJson(path.join(OUT_DIR, 'queries', `${queryId}.json`), record);
      if (record.recall.calls.some((call) => call.failure === 'AUTH')) {
        console.error('鉴权失败，已停止，未补调用。');
        process.exitCode = 1;
        return;
      }
    }
  }
  const plan = {
    embed: records.reduce((sum, row) => sum + (Number(row.embed.calls) || 0), 0),
    b_rerank: records.filter((row) => row.base_ids.length).length,
    c1_extra: records.filter((row) => row.c1_ids.length && !row.share_rerank).length,
    c2: records.filter((row) => row.c1_ids.length).length,
  };
  writeJson(path.join(OUT_DIR, 'call-plan.json'), { plan, limits: PLAN_LIMITS });
  if (plan.b_rerank > PLAN_LIMITS.b_rerank || plan.c1_extra > PLAN_LIMITS.c1_extra || plan.c2 > PLAN_LIMITS.c2) {
    console.error(`实际排序调用计划超过预算：${JSON.stringify(plan)}。已停止，未发出排序请求。`);
    process.exitCode = 2;
    return;
  }
  const apiKey = String(process.env.SILICONFLOW_API_KEY).trim();
  for (const record of records) {
    if (record.bge && record.b_rating && record.path_ms) continue;
    recorder.setQuery(record.query_id);
    const bFrom = recorder.calls.length;
    recorder.setStage('rerank_v21_B');
    let bRating;
    const bStarted = process.hrtime.bigint();
    if (!record.base_ids.length) {
      bRating = { status: 'NO_CANDIDATES', reason: 'NO_CANDIDATES', order: [], call_count: 0, request_id: null };
      record.stages.rerank_v21_B_ms = 0;
    } else {
      bRating = await ratePool({
        chat: recorder.chat,
        systemPrompt,
        queryText: record.query,
        ids: record.base_ids,
        videosById: context.videosById,
      });
      record.stages.rerank_v21_B_ms = elapsedMs(bStarted);
    }
    record.b_rating = { status: bRating.status, reason: bRating.reason || '', order: bRating.order || [], call_count: bRating.call_count || 0, calls: recorder.calls.slice(bFrom) };
    const c1From = recorder.calls.length;
    recorder.setStage('rerank_v21_C1');
    let c1Rating;
    if (!record.c1_ids.length) {
      c1Rating = { status: 'NO_CANDIDATES', reason: 'NO_CANDIDATES', order: [], call_count: 0 };
      record.stages.rerank_v21_C1_ms = 0;
    } else if (record.share_rerank) {
      c1Rating = bRating;
      record.stages.rerank_v21_C1_ms = record.stages.rerank_v21_B_ms;
    } else {
      const c1Started = process.hrtime.bigint();
      c1Rating = await ratePool({
        chat: recorder.chat,
        systemPrompt,
        queryText: record.query,
        ids: record.c1_ids,
        videosById: context.videosById,
      });
      record.stages.rerank_v21_C1_ms = elapsedMs(c1Started);
    }
    record.c1_rating = {
      status: c1Rating.status,
      reason: c1Rating.reason || '',
      order: c1Rating.order || [],
      shared_with_b: record.share_rerank,
      call_count: record.share_rerank ? 0 : (c1Rating.call_count || 0),
      calls: recorder.calls.slice(c1From),
    };
    const bge = await bgeRank(apiKey, record.query, record.c1_ids, context.videosById, ledger, record.query_id);
    record.stages.bge_ms = bge.stage_ms;
    record.bge = bge;
    if (freshEntries.has(record.query_id)) {
      record.shared_attempt_wall_ms = elapsedMs(freshEntries.get(record.query_id));
    }
    assemble(record, {
      A: record.a_order,
      B: bRating.order || [],
      C1: c1Rating.order || [],
      C2: bge.order || [],
    });
    delete record.gold_rows;
    writeJson(path.join(OUT_DIR, 'queries', `${record.query_id}.json`), record);
    if ((bRating.reason === 'AUTH') || record.c1_rating.calls.some((call) => call.failure === 'AUTH') || bge.abort) {
      console.error('鉴权失败，已停止，未补调用。');
      process.exitCode = 1;
      return;
    }
  }
  const summary = summarize(records);
  writeJson(path.join(OUT_DIR, 'stage-summary.json'), summary);
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText(summary), 'utf8');
  const manifest = ['relative_path,sha256'];
  const files = walk(OUT_DIR).filter((file) => path.basename(file) !== 'sha256-manifest.csv').sort();
  for (const file of files) {
    manifest.push(`${file.split(path.sep).join('/')},${sha256(fs.readFileSync(file))}`);
  }
  fs.writeFileSync(path.join(OUT_DIR, 'sha256-manifest.csv'), `\uFEFF${manifest.join('\r\n')}\r\n`);
  console.log(JSON.stringify({
    written: records.length,
    embed_calls: summary.calls.embed,
    recall_calls: summary.calls.recall,
    b_calls: summary.calls.b_rerank,
    c1_extra_calls: summary.calls.c1_extra,
    c2_calls: summary.calls.c2,
    hy3_list_price_cny: summary.cost.incremental_hy3_list_price_cny,
    c2_input_tokens: summary.cost.c2_input_tokens,
    c2_list_price_cny: null,
  }, null, 2));
}

function walk(dir, acc = []) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) walk(full, acc);
    else acc.push(full);
  }
  return acc;
}

function summarize(records) {
  const recallTimeout = new Set(records.filter((row) => row.recall.reason === 'TIMEOUT').map((row) => row.query_id));
  const finished = records.filter((row) => !recallTimeout.has(row.query_id));
  const stageNames = ['keyword_ms', 'query_embedding_ms', 'vector_similarity_ms', 'llm_recall_ms', 'rrf_ms', 'rerank_v21_B_ms', 'rerank_v21_C1_ms', 'bge_ms'];
  const stages = {};
  for (const name of stageNames) {
    const requested = records.filter((row) => {
      if (name === 'rerank_v21_B_ms') return row.base_ids.length > 0;
      if (name === 'rerank_v21_C1_ms') return row.c1_ids.length > 0;
      if (name === 'bge_ms') return row.c1_ids.length > 0;
      return true;
    });
    stages[name] = {
      n: requested.length,
      p50_ms: percentile(requested.map((row) => row.stages[name]), 0.5),
      p95_ms: percentile(requested.map((row) => row.stages[name]), 0.95),
    };
  }
  function pathStats(rows) {
    return {
      n: rows.length,
      A_p50_ms: percentile(rows.map((row) => row.path_ms.A_ms), 0.5),
      A_p95_ms: percentile(rows.map((row) => row.path_ms.A_ms), 0.95),
      B_p50_ms: percentile(rows.map((row) => row.path_ms.B_ms), 0.5),
      B_p95_ms: percentile(rows.map((row) => row.path_ms.B_ms), 0.95),
      C1_p50_ms: percentile(rows.map((row) => row.path_ms.C1_ms), 0.5),
      C1_p95_ms: percentile(rows.map((row) => row.path_ms.C1_ms), 0.95),
      C2_p50_ms: percentile(rows.map((row) => row.path_ms.C2_ms), 0.5),
      C2_p95_ms: percentile(rows.map((row) => row.path_ms.C2_ms), 0.95),
    };
  }
  const hy3Calls = records.flatMap((row) => (row.recall.calls || []).concat((row.b_rating && row.b_rating.calls) || [], (row.c1_rating && row.c1_rating.calls) || []));
  const priced = hy3Calls.filter((call) => typeof call.list_price_estimate_cny === 'number');
  const incremental = priced.reduce((sum, call) => sum + call.list_price_estimate_cny, 0);
  const recallPriced = records.flatMap((row) => row.recall.calls).filter((call) => typeof call.list_price_estimate_cny === 'number');
  const bPriced = records.flatMap((row) => row.b_rating.calls).filter((call) => typeof call.list_price_estimate_cny === 'number');
  const c1Priced = records.flatMap((row) => row.c1_rating.calls).filter((call) => typeof call.list_price_estimate_cny === 'number');
  const sharedPriced = records.filter((row) => row.share_rerank).flatMap((row) => row.b_rating.calls).filter((call) => typeof call.list_price_estimate_cny === 'number');
  const sharedPrice = sharedPriced.reduce((sum, call) => sum + call.list_price_estimate_cny, 0);
  const c2Tokens = records.reduce((sum, row) => sum + (Number(row.bge.input_tokens) || 0), 0);
  return {
    queries: records.map((row) => ({
      query_id: row.query_id,
      stages: row.stages,
      path_ms: row.path_ms,
      shared_run_wall_ms: row.shared_run_wall_ms,
      share_rerank: row.share_rerank,
      recall_status: row.recall.status,
      recall_reason: row.recall.reason,
      b_status: row.b_rating.status,
      c1_status: row.c1_rating.status,
      c2_status: row.bge.status,
      metrics: row.metrics,
    })),
    stages,
    path_including_timeout: pathStats(records),
    path_excluding_timeout: pathStats(finished),
    timeout_query_ids: Array.from(recallTimeout),
    calls: {
      embed: records.reduce((sum, row) => sum + (Number(row.embed.calls) || 0), 0),
      recall: records.reduce((sum, row) => sum + row.recall.calls.length, 0),
      b_rerank: records.reduce((sum, row) => sum + (row.b_rating.call_count || 0), 0),
      c1_extra: records.reduce((sum, row) => sum + (row.c1_rating.call_count || 0), 0),
      c2: records.reduce((sum, row) => sum + (row.bge.call_count || 0), 0),
    },
    cost: {
      incremental_hy3_list_price_cny: incremental,
      incremental_hy3_priced_calls: priced.length,
      incremental_hy3_unpriced_calls: hy3Calls.length - priced.length,
      recall_list_price_cny: recallPriced.reduce((sum, call) => sum + call.list_price_estimate_cny, 0),
      b_list_price_cny: bPriced.reduce((sum, call) => sum + call.list_price_estimate_cny, 0),
      c1_extra_list_price_cny: c1Priced.reduce((sum, call) => sum + call.list_price_estimate_cny, 0),
      c1_independent_list_price_cny: recallPriced.reduce((sum, call) => sum + call.list_price_estimate_cny, 0) + sharedPrice + c1Priced.reduce((sum, call) => sum + call.list_price_estimate_cny, 0),
      c1_independent_note: '独立 C1 包含召回，以及全部非空 C1 重排序。与 B 共用的调用在增量成本里只计一次，在独立 C1 里按这一次的用量计入。只属于 B 的重排序不计入 C1。',
      shared_rerank_list_price_cny: sharedPrice,
      embed_list_price_cny: null,
      c2_input_tokens: c2Tokens,
      c2_list_price_cny: null,
      cost_is_bill: false,
    },
  };
}

function reportText(summary) {
  const lines = [];
  lines.push('# 12 条共享计时试运行');
  lines.push('');
  lines.push('查询为 Q001、Q009、Q013、Q019、Q012、Q042、Q051、Q058、Q077、Q086、Q081、Q118。RAG 阈值 0.600，候选上限 30，评价窗口 15。视频快照 78 条，标准答案为 445 行 v16。Prompt 和模型参数没有改动。');
  lines.push('');
  lines.push('各阶段用 `process.hrtime.bigint()` 分开计时。查询嵌入和向量相似度是前后依赖，路径里把两者相加一次。关键词、向量和主动召回互不依赖，架构路径取这三段的最大值，再接该架构实际使用的融合或重排序和结果构造。`shared_run_wall_ms` 是这次共享执行里实际走过的各段之和，共用的重排序只加一次。它不是四套架构各自独立跑出来的秒表。');
  lines.push('');
  lines.push('12 条的 P95 落在样本最大值上，只检查计时链路。');
  lines.push('');
  lines.push('## 调用与成本');
  lines.push('');
  lines.push(`嵌入 ${summary.calls.embed} 次，人民币单价未知。主动召回 ${summary.calls.recall} 次。B 重排序 ${summary.calls.b_rerank} 次。C1 因输入哈希不同另调用 ${summary.calls.c1_extra} 次。C2 ${summary.calls.c2} 次，输入 Token ${summary.cost.c2_input_tokens}，人民币费用未知。`);
  lines.push('');
  lines.push(`本轮 hy3 增量公开单价估算 ¥${summary.cost.incremental_hy3_list_price_cny.toFixed(6)}，其中有单价的调用 ${summary.cost.incremental_hy3_priced_calls} 次，缺少 Token 的调用 ${summary.cost.incremental_hy3_unpriced_calls} 次。缺少 Token 的调用不记为 0 元。这不是账单。`);
  lines.push('');
  lines.push(`独立口径：A 的召回约 ¥${summary.cost.recall_list_price_cny.toFixed(6)}。B 的重排序约 ¥${summary.cost.b_list_price_cny.toFixed(6)}。C1 独立包含全部非空重排序，约 ¥${summary.cost.c1_independent_list_price_cny.toFixed(6)}。C2 的召回与 A 相同，BGE 费用未知。嵌入在四种独立口径里都另计，单价未知。`);
  lines.push('');
  lines.push('## 路径分位');
  lines.push('');
  lines.push(`含超时，n=${summary.path_including_timeout.n}：A P50 ${summary.path_including_timeout.A_p50_ms} ms，P95 ${summary.path_including_timeout.A_p95_ms} ms；B P50 ${summary.path_including_timeout.B_p50_ms} ms，P95 ${summary.path_including_timeout.B_p95_ms} ms；C1 P50 ${summary.path_including_timeout.C1_p50_ms} ms，P95 ${summary.path_including_timeout.C1_p95_ms} ms；C2 P50 ${summary.path_including_timeout.C2_p50_ms} ms，P95 ${summary.path_including_timeout.C2_p95_ms} ms。`);
  lines.push('');
  lines.push(`不含召回超时，n=${summary.path_excluding_timeout.n}：A P50 ${summary.path_excluding_timeout.A_p50_ms} ms，P95 ${summary.path_excluding_timeout.A_p95_ms} ms；B P50 ${summary.path_excluding_timeout.B_p50_ms} ms，P95 ${summary.path_excluding_timeout.B_p95_ms} ms；C1 P50 ${summary.path_excluding_timeout.C1_p50_ms} ms，P95 ${summary.path_excluding_timeout.C1_p95_ms} ms；C2 P50 ${summary.path_excluding_timeout.C2_p50_ms} ms，P95 ${summary.path_excluding_timeout.C2_p95_ms} ms。超时查询：${summary.timeout_query_ids.join('、') || '无'}。`);
  lines.push('');
  lines.push('逐查询记录在 `queries/`。阶段汇总在 `stage-summary.json`。');
  lines.push('');
  lines.push('另有一次没有写入结果的 Q001 B 重排序，发生在传输函数报错之前。它的 Token 和请求 ID 没有留下，费用未知，不记为 0 元，也不进上面的增量合计。见 `unrecorded-calls.json`。');
  lines.push('');
  return lines.join('\n');
}

if (require.main === module) {
  Promise.resolve(main()).catch((error) => {
    console.error(String((error && error.message) || error).replace(/Bearer\s+\S+/gi, 'Bearer [redacted]'));
    process.exitCode = 1;
  });
}

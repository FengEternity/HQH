'use strict';

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');
const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
const { resolveTextModel } = require('../../../cloudfunctions/agent/lib/ai-runtime');
const { findVideos } = require('../../../cloudfunctions/search/lib/findVideos');
const { EMBEDDING_MODEL } = require('../../../cloudfunctions/search/lib/searchConfig');
const { parseEmbeddingResponse } = require('../../../cloudfunctions/search/lib/embedResponse');
const { expandQuery } = require('../../../cloudfunctions/search/lib/keywordSearch');
const { catalogStats, loadCollection, loadTables } = require('./rag-baseline');
const { openIndependentClock, openLedger } = require('./hybrid-timing-ledger');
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
const ARCHITECTURES = ['A', 'B', 'C1', 'C2'];
const GOLD_SHA = '838513fd90ca23dcd8d181bdc2f108b810bb8dc07dba2453025ebfb49929e328';
const SNAPSHOT_SHA = '86656523c6f2efd6da9e83e7b2f811ae47bff72e4a70a234be348861b1e18371';
const DATA_DIR = path.join(__dirname, '../datasets/120data');
const GOLD_FILE = path.join(DATA_DIR, 'benchmark-relevance.csv');
const SNAPSHOT_FILE = path.join(DATA_DIR, 'baseline-v2/video-snapshot.csv');
const OUT_DIR = path.join(DATA_DIR, 'hybrid/timing-independent');
const EVALUATION_FILE = path.join(DATA_DIR, 'hybrid/final-architecture-evaluation.md');
const CLOSE_FILE = path.join(DATA_DIR, 'hybrid/phase1-close.md');
const BUDGET_MS = 20000;
const MAX_CALLS = 3;
const LIMITS = {
  embed: 48,
  recall_A: 36,
  recall_C1: 36,
  recall_C2: 36,
  b_rerank: 12,
  c1_rerank: 12,
  c2: 12,
};
const RECALL_TOTAL_LIMIT = 108;
const HTTP_AUTO_RETRY = false;
const FULL_QUERY_IDS = Array.from({ length: 120 }, (_, index) => `Q${String(index + 1).padStart(3, '0')}`);
const FULL_LIMITS = {
  embed: 480,
  recall_A: 360,
  recall_C1: 360,
  recall_C2: 360,
  b_rerank: 120,
  c1_rerank: 120,
  c2: 120,
};
const FULL_RECALL_TOTAL = 1080;

let run = {
  id: 'pilot',
  queryIds: QUERY_IDS,
  outDir: OUT_DIR,
  limits: LIMITS,
  recallTotal: RECALL_TOTAL_LIMIT,
  perRecall: 36,
  perRerank: 12,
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

function httpsPost(options, payload) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function auditRetryClosed() {
  const own = fs.readFileSync(__filename, 'utf8');
  const embed = fs.readFileSync(path.join(__dirname, '../../../cloudfunctions/search/lib/embedClient.js'), 'utf8');
  const chat = fs.readFileSync(path.join(__dirname, 'hybrid-eval-chat.js'), 'utf8');
  const recall = fs.readFileSync(path.join(__dirname, 'hybrid-recall-loop.js'), 'utf8');
  const problems = [];
  if (HTTP_AUTO_RETRY !== false) problems.push('HTTP_AUTO_RETRY 不是 false');
  const forbiddenCall = ['embed' + 'Sentence(', 'callWith' + 'Retry('];
  if (forbiddenCall.some((needle) => own.includes(needle))) problems.push('独立实测脚本引用了会自动重试的函数');
  if (/for\s*\(\s*let\s+attempt/.test(own)) problems.push('独立实测脚本含有尝试循环');
  const embedFn = embed.slice(embed.indexOf('async function embedChunkText'), embed.indexOf('module.exports'));
  if ((embedFn.match(/await request\(/g) || []).length !== 1) problems.push('embedChunkText 不是单次请求');
  const evalFn = chat.slice(chat.indexOf('async function evalChat'), chat.indexOf('async function probeCompletion'));
  if ((evalFn.match(/await fetch\(/g) || []).length !== 1) problems.push('evalChat 不是单次请求');
  if (/retry/i.test(recall)) problems.push('主动召回循环含有重试字样');
  return { ok: problems.length === 0, problems, http_auto_retry: false };
}

function guardBegin(ledger, spec) {
  const recallKinds = new Set(['recall_A', 'recall_C1', 'recall_C2']);
  if (recallKinds.has(spec.kind)) {
    const used = ledger.used('recall_A') + ledger.used('recall_C1') + ledger.used('recall_C2');
    if (used >= run.recallTotal) {
      return { action: 'budget_exhausted', kind: 'recall_total', used, limit: run.recallTotal };
    }
  }
  return ledger.begin(spec);
}

function bindChat(ledger, spec, transport) {
  const calls = [];
  let seq = 0;
  async function chat(input) {
    seq += 1;
    const gate = guardBegin(ledger, {
      query_id: spec.queryId,
      stage: `${spec.stagePrefix}:${seq}`,
      kind: spec.kind,
    });
    if (gate.action !== 'send') {
      const code = gate.action === 'budget_exhausted' ? 'BUDGET' : (gate.action === 'skip' ? 'SKIP_COMPLETED' : 'PENDING_ATTEMPT');
      const blocked = new Error(code);
      blocked.code = code;
      throw blocked;
    }
    const started = process.hrtime.bigint();
    try {
      const reply = await transport(input);
      const inputTokens = reply && reply.usage && typeof reply.usage.input === 'number' ? reply.usage.input : null;
      const outputTokens = reply && reply.usage && typeof reply.usage.output === 'number' ? reply.usage.output : null;
      const price = listPriceCny(inputTokens, outputTokens);
      ledger.finish(gate.attempt.id, {
        status: 'completed',
        latency_ms: elapsedMs(started),
        request_id: (reply && reply.request_id) || null,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        list_price_cny: price,
      });
      calls.push({
        latency_ms: elapsedMs(started),
        request_id: (reply && reply.request_id) || null,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        list_price_estimate_cny: price,
        failure: '',
      });
      return reply;
    } catch (error) {
      const code = (error && error.code) || 'UNAVAILABLE';
      if (!['BUDGET', 'PENDING_ATTEMPT', 'SKIP_COMPLETED'].includes(code)) {
        ledger.finish(gate.attempt.id, {
          status: code === 'TIMEOUT' ? 'timeout' : 'failed',
          latency_ms: elapsedMs(started),
          request_id: null,
          input_tokens: null,
          output_tokens: null,
          list_price_cny: null,
        });
      }
      calls.push({
        latency_ms: elapsedMs(started),
        request_id: null,
        input_tokens: null,
        output_tokens: null,
        list_price_estimate_cny: null,
        failure: code,
      });
      if (error && error.code) throw error;
      const wrapped = new Error(code);
      wrapped.code = code;
      throw wrapped;
    }
  }
  chat.calls = calls;
  return chat;
}

async function liveHy3(input) {
  const payload = { model: input.model, messages: input.messages, stream: false };
  for (const name of ['tools', 'tool_choice', 'temperature', 'thinking', 'response_format']) {
    if (input[name] !== undefined) payload[name] = input[name];
  }
  const body = JSON.stringify(payload);
  let response;
  try {
    response = await fetch(`https://${String(process.env.TCB_ENV_ID).trim()}.api.tcloudbasegateway.com/v1/ai/cloudbase/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${String(process.env.TCB_API_KEY).trim()}`,
        'Content-Type': 'application/json',
      },
      body,
      signal: AbortSignal.timeout(Number(input.timeoutMs) || 20000),
    });
  } catch (error) {
    const timed = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    const wrapped = new Error(timed ? 'TIMEOUT' : 'UNAVAILABLE');
    wrapped.code = wrapped.message;
    throw wrapped;
  }
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (error) { parsed = null; }
  if (response.status === 401 || response.status === 403) {
    const wrapped = new Error('AUTH');
    wrapped.code = 'AUTH';
    throw wrapped;
  }
  if (response.status < 200 || response.status >= 300 || !parsed || !parsed.choices || !parsed.choices[0] || !parsed.choices[0].message) {
    const wrapped = new Error('UNAVAILABLE');
    wrapped.code = 'UNAVAILABLE';
    throw wrapped;
  }
  const choice = parsed.choices[0];
  const usage = parsed.usage || {};
  const headerId = response.headers.get('x-request-id') || response.headers.get('x-cloudbase-request-id');
  return {
    message: choice.message,
    finish_reason: choice.finish_reason || '',
    model: parsed.model || input.model,
    request_id: parsed.id || parsed.request_id || headerId || null,
    usage: {
      input: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : null,
      output: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : null,
    },
  };
}

async function liveEmbed(sentence) {
  const apiKey = String(process.env.TOKENHUB_API_KEY || '').trim();
  if (!apiKey) return { ok: false, error: 'embed_failed', usage: { input: null, total: null }, request_id: null };
  const payload = JSON.stringify({ model: EMBEDDING_MODEL, input: sentence, encoding_format: 'float' });
  let response;
  try {
    response = await httpsPost({
      protocol: 'https:',
      hostname: 'tokenhub.tencentmaas.com',
      path: '/v1/embeddings',
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
      timeout: 12000,
    }, payload);
  } catch (error) {
    const timed = error && error.code === 'TIMEOUT';
    return { ok: false, error: timed ? 'embed_timeout' : 'embed_failed', usage: { input: null, total: null }, request_id: null };
  }
  const requestId = (response.headers && (response.headers['x-request-id'] || response.headers['x-tc-requestid'])) || null;
  let usage = { input: null, total: null };
  let parsed = null;
  try { parsed = JSON.parse(response.body); } catch (error) { parsed = null; }
  if (parsed && parsed.usage) {
    const input = Number(parsed.usage.prompt_tokens != null ? parsed.usage.prompt_tokens : parsed.usage.input_tokens);
    const total = Number(parsed.usage.total_tokens);
    usage = {
      input: Number.isFinite(input) ? input : null,
      total: Number.isFinite(total) ? total : null,
    };
  }
  if (response.statusCode !== 200) {
    return { ok: false, error: 'embed_failed', usage, request_id: requestId };
  }
  const embedded = parseEmbeddingResponse(parsed);
  return Object.assign({ usage, request_id: requestId }, embedded.ok ? embedded : { ok: false, error: embedded.error || 'embed_failed' });
}

function liveBge(apiKey) {
  return function transport(body) {
    const payload = JSON.stringify(body);
    return httpsPost({
      hostname: 'api.siliconflow.cn',
      path: '/v1/rerank',
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
      timeout: 30000,
    }, payload).then((response) => {
      let json = null;
      try { json = JSON.parse(response.body); } catch (error) { json = null; }
      return {
        status: response.statusCode,
        headers: response.headers,
        json,
        requestId: (response.headers && response.headers['x-siliconcloud-trace-id']) || '',
      };
    });
  };
}

function dualIds(keywordHits, ragHits) {
  const ids = keywordHits.map((hit) => hit.video_id);
  for (const hit of ragHits) {
    if (!ids.includes(hit.video_id)) ids.push(hit.video_id);
  }
  ids.sort((left, right) => left.localeCompare(right));
  return ids;
}

function outcomeOf(record) {
  if (record.recall && record.recall.reason === 'TIMEOUT') return 'timeout';
  if (record.rerank && record.rerank.reason === 'TIMEOUT') return 'timeout';
  if ((record.embed && record.embed.ok === false) || (record.rerank && record.rerank.status === 'FAILED')) return 'degraded';
  if (record.rerank && record.rerank.status === 'NO_CANDIDATES') return 'empty';
  if (record.architecture === 'A' && record.order.length === 0 && record.recall && record.recall.reason === 'OK_EMPTY') return 'empty';
  return 'ok';
}

async function embedOnce(ledger, architecture, queryId, sentence, embedFn) {
  const gate = guardBegin(ledger, { query_id: queryId, stage: `${architecture}:embed:1`, kind: 'embed' });
  if (gate.action !== 'send') return { ok: false, error: gate.action, calls: 0, usage: { input: null, total: null }, request_id: null };
  const started = process.hrtime.bigint();
  const embedded = await embedFn(sentence);
  const failed = !embedded || embedded.ok !== true;
  ledger.finish(gate.attempt.id, {
    status: failed ? ((embedded && embedded.error) === 'embed_timeout' ? 'timeout' : 'failed') : 'completed',
    latency_ms: elapsedMs(started),
    request_id: (embedded && embedded.request_id) || null,
    input_tokens: embedded && embedded.usage ? embedded.usage.input : null,
    output_tokens: null,
    list_price_cny: null,
  });
  return {
    ok: !failed,
    embedding: embedded && embedded.embedding,
    error: failed ? ((embedded && embedded.error) || 'embed_failed') : '',
    calls: 1,
    usage: (embedded && embedded.usage) || { input: null, total: null },
    request_id: (embedded && embedded.request_id) || null,
  };
}

async function bgeOnce(ledger, queryId, queryText, ids, videosById, transport) {
  if (!ids.length) {
    return { status: 'NO_CANDIDATES', reason: 'NO_CANDIDATES', order: [], call_count: 0, request_id: null, input_tokens: null, output_tokens: null, list_price_cny: null };
  }
  const documents = ids.map((id) => {
    const video = videosById.get(id);
    const tags = Array.isArray(video.tags) ? video.tags.join(' ') : String(video.tags || '');
    return serializeCandidate({ title: video.title, brand: video.brandName, model: video.modelName, tags, intro: video.intro });
  });
  if (documents.some((text) => queryText.length + text.length > PUBLISHED_EXAMPLE_MAX_LENGTH)) {
    return { status: 'FAILED', reason: 'INPUT_LONGER_THAN_PUBLISHED_EXAMPLE', order: [], call_count: 0, request_id: null, input_tokens: null, output_tokens: null, list_price_cny: null };
  }
  const gate = guardBegin(ledger, { query_id: queryId, stage: 'C2:bge:1', kind: 'c2' });
  if (gate.action !== 'send') {
    return { status: 'FAILED', reason: gate.action === 'budget_exhausted' ? 'BUDGET' : gate.action.toUpperCase(), order: [], call_count: 0, request_id: null, input_tokens: null, output_tokens: null, list_price_cny: null };
  }
  const started = process.hrtime.bigint();
  try {
    const response = await transport(wireBody(requestBody(queryText, documents)));
    const tokens = response.json && response.json.meta && response.json.meta.tokens ? response.json.meta.tokens : {};
    ledger.finish(gate.attempt.id, {
      status: response.status === 200 ? 'completed' : 'failed',
      latency_ms: elapsedMs(started),
      request_id: response.requestId || null,
      input_tokens: typeof tokens.input_tokens === 'number' ? tokens.input_tokens : null,
      output_tokens: typeof tokens.output_tokens === 'number' ? tokens.output_tokens : null,
      list_price_cny: null,
    });
    const decision = response.status === 200 ? acceptRanking(response.json && response.json.results, ids) : { ok: false, reason: `HTTP_${response.status}` };
    return {
      status: decision.ok ? 'OK' : 'FAILED',
      reason: decision.ok ? '' : (decision.reason || 'FAILED'),
      order: decision.ok ? decision.order : [],
      call_count: 1,
      request_id: response.requestId || null,
      input_tokens: typeof tokens.input_tokens === 'number' ? tokens.input_tokens : null,
      output_tokens: typeof tokens.output_tokens === 'number' ? tokens.output_tokens : null,
      list_price_cny: null,
      http_status: response.status,
    };
  } catch (error) {
    const code = (error && error.code) || 'REQUEST_FAILED';
    ledger.finish(gate.attempt.id, {
      status: code === 'TIMEOUT' ? 'timeout' : 'failed',
      latency_ms: elapsedMs(started),
      request_id: null,
      list_price_cny: null,
    });
    return { status: 'FAILED', reason: code, order: [], call_count: 1, request_id: null, input_tokens: null, output_tokens: null, list_price_cny: null };
  }
}

async function measureOne(spec) {
  const { architecture, query, context, ledger } = spec;
  const clock = openIndependentClock();
  const embedFn = spec.embed || liveEmbed;
  const rankFn = spec.rankCandidates || rankCandidates;
  const keywordFn = spec.keywordRank || keywordRank;
  const hy3 = spec.hy3 || liveHy3;
  const bgeTransport = spec.bge || liveBge(String(process.env.SILICONFLOW_API_KEY || '').trim());
  const find = spec.findVideos || ((toolQueryText) => findVideos(context.videos, toolQueryText, context.synonyms));
  const recallChat = architecture === 'B' ? null : bindChat(ledger, {
    queryId: query.query_id,
    stagePrefix: `${architecture}:recall`,
    kind: `recall_${architecture}`,
  }, hy3);
  const rerankKind = architecture === 'B' ? 'b_rerank' : 'c1_rerank';
  const rerankChat = architecture === 'C2' || architecture === 'A' ? null : bindChat(ledger, {
    queryId: query.query_id,
    stagePrefix: `${architecture}:rerank`,
    kind: rerankKind,
  }, hy3);

  const keywordPromise = clock.stage('keyword', async () => keywordFn(context.videos, query.query, context.synonyms));
  const vectorPromise = (async () => {
    const sentence = expandQuery(query.query, context.synonyms).join(' ');
    const embedded = await clock.stage('query_embedding', async () => embedOnce(ledger, architecture, query.query_id, sentence, embedFn));
    const hits = await clock.stage('vector_similarity', async () => {
      if (!embedded.ok) return [];
      const ranked = await rankFn({
        videos: context.videos,
        chunks: context.chunks,
        queryEmbedding: embedded.embedding,
        model: EMBEDDING_MODEL,
        threshold: V2_THRESHOLD,
        limit: CANDIDATE_LIMIT,
      });
      return (ranked || []).map((hit, index) => Object.assign({}, hit, { rank: index + 1 }));
    });
    return { sentence, embedded, hits };
  })();
  const recallPromise = architecture === 'B'
    ? Promise.resolve({ status: 'NOT_USED', reason: '', rankedBy: '', proposedIds: [], cardById: {} })
    : clock.stage('llm_recall', async () => runEvalRecall({
      chat: recallChat,
      model: context.model,
      query: query.query,
      findVideos: find,
      now: spec.now || Date.now,
      budgetMs: BUDGET_MS,
      maxCalls: MAX_CALLS,
    }));

  const [keywordHits, vector, recall] = await Promise.all([keywordPromise, vectorPromise, recallPromise]);
  const stopCode = [vector.embedded.error, recall.reason].find((code) => ['budget_exhausted', 'BUDGET', 'PENDING_ATTEMPT', 'blocked', 'SKIP_COMPLETED', 'skip'].includes(code));
  if (stopCode) {
    return { stop: stopCode === 'budget_exhausted' || stopCode === 'BUDGET' ? 'budget_exhausted' : stopCode };
  }
  const recallOk = recall.status === 'OK' && recall.rankedBy === 'model';
  const llmIds = recallOk ? recall.proposedIds.filter((id) => recall.cardById[id]) : [];
  const llmHits = llmIds.map((id, index) => ({ video_id: id, rank: index + 1 }));
  const baseIds = dualIds(keywordHits, vector.hits);
  const plan = c1PoolPlan(baseIds, llmIds);
  const poolIds = architecture === 'B' ? baseIds : plan.candidate_ids;
  let order = [];
  let rerank = { status: 'NOT_USED', reason: '', order: [], call_count: 0, request_id: null };
  if (architecture === 'A') {
    order = await clock.stage('rrf', async () => fuseLanes([
      { source: 'keyword', status: 'OK', hits: keywordHits },
      { source: 'rag', status: vector.embedded.ok ? 'OK' : 'FAILED', hits: vector.hits },
      { source: 'llm', status: recallOk ? 'OK' : 'FAILED', hits: llmHits },
    ], RRF_K).map((row) => row.video_id));
  } else if (architecture === 'C2') {
    rerank = await clock.stage('bge', async () => bgeOnce(ledger, query.query_id, query.query, poolIds, context.videosById, bgeTransport));
    if (rerank.reason === 'BUDGET' || rerank.reason === 'BLOCKED' || rerank.reason === 'SKIP') return { stop: rerank.reason === 'BUDGET' ? 'budget_exhausted' : rerank.reason };
    order = rerank.order || [];
  } else {
    rerank = await clock.stage('rerank_v21', async () => {
      if (!poolIds.length) return { status: 'NO_CANDIDATES', reason: 'NO_CANDIDATES', order: [], call_count: 0, request_id: null };
      const rated = await ratePool({
        chat: rerankChat,
        systemPrompt: context.systemPrompt,
        queryText: query.query,
        ids: poolIds,
        videosById: context.videosById,
      });
      return {
        status: rated.status,
        reason: rated.reason || '',
        order: rated.order || [],
        call_count: rated.call_count || 0,
        request_id: rerankChat.calls.length ? rerankChat.calls[rerankChat.calls.length - 1].request_id : null,
      };
    });
    if (rerank.reason === 'BUDGET' || rerank.reason === 'PENDING_ATTEMPT' || rerank.reason === 'SKIP_COMPLETED') {
      return { stop: rerank.reason === 'BUDGET' ? 'budget_exhausted' : rerank.reason };
    }
    order = rerank.status === 'OK' ? rerank.order : [];
  }
  const timed = await clock.stage('assembly', async () => {
    const metrics = scoreWindow((order || []).map((videoId) => ({ video_id: videoId })), context.gold.get(query.query_id) || []);
    return {
      recall_at_15: metrics.recall,
      precision_returned: metrics.precision,
      ndcg_at_15: metrics.ndcg,
      hit_at_1: metrics.hitAt1,
      window: EVAL_WINDOW,
    };
  });
  const clocked = clock.finish();
  const record = {
    architecture,
    query_id: query.query_id,
    query: query.query,
    http_auto_retry: false,
    cache_hit: false,
    independent_e2e_wall_ms: clocked.independent_e2e_wall_ms,
    stage_intervals: clocked.stage_intervals,
    keyword_ids: keywordHits.map((hit) => hit.video_id),
    rag_ids: vector.hits.map((hit) => hit.video_id),
    llm_ids: llmIds,
    pool_ids: poolIds,
    order,
    embed: {
      ok: vector.embedded.ok,
      calls: vector.embedded.calls,
      usage: vector.embedded.usage,
      request_id: vector.embedded.request_id,
      list_price_cny: null,
      failure: vector.embedded.ok ? '' : vector.embedded.error,
    },
    recall: {
      status: recall.status,
      reason: recall.reason || '',
      ranked_by: recall.rankedBy || '',
      calls: recallChat ? recallChat.calls.slice() : [],
    },
    rerank,
    metrics: timed,
    included_in_main_percentile: true,
  };
  record.outcome = outcomeOf(record);
  if (record.recall.reason === 'AUTH' || record.rerank.reason === 'AUTH') return { stop: 'AUTH', record };
  if (record.rerank.http_status === 401 || record.rerank.http_status === 403) return { stop: 'AUTH', record };
  return { record };
}

function savedRecord(architecture, queryId) {
  const file = path.join(run.outDir, 'queries', architecture, `${queryId}.json`);
  if (!fs.existsSync(file)) return null;
  const row = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (row && row.architecture === architecture && Number.isFinite(row.independent_e2e_wall_ms)) return row;
  return null;
}

function armStats(rows) {
  return {
    n: rows.length,
    p50_ms: percentile(rows.map((row) => row.independent_e2e_wall_ms), 0.5),
    p95_ms: percentile(rows.map((row) => row.independent_e2e_wall_ms), 0.95),
    p95_index: rows.length ? Math.min(rows.length - 1, Math.ceil(rows.length * 0.95) - 1) : null,
    p95_is_sample_maximum: rows.length > 0 && Math.min(rows.length - 1, Math.ceil(rows.length * 0.95) - 1) === rows.length - 1,
  };
}

function summarize(records, ledger) {
  const attempts = ledger.attempts();
  const byArch = {};
  for (const architecture of ARCHITECTURES) {
    const rows = records.filter((row) => row.architecture === architecture);
    const finished = rows.filter((row) => row.recall.reason !== 'TIMEOUT');
    byArch[architecture] = {
      main: armStats(rows),
      excluding_recall_timeout: armStats(finished),
      timeout_query_ids: rows.filter((row) => row.outcome === 'timeout').map((row) => row.query_id),
      degraded_query_ids: rows.filter((row) => row.outcome === 'degraded').map((row) => row.query_id),
      empty_query_ids: rows.filter((row) => row.outcome === 'empty').map((row) => row.query_id),
    };
  }
  function countKind(kind) {
    return attempts.filter((attempt) => attempt.kind === kind).length;
  }
  const hy3 = attempts.filter((attempt) => attempt.kind !== 'embed' && attempt.kind !== 'c2');
  const priced = hy3.filter((attempt) => typeof attempt.list_price_cny === 'number');
  return {
    sample_query_ids: run.queryIds,
    sample_id: run.id,
    p95_scope: run.id === 'full'
      ? '这 120 条是 Benchmark-120 的全量独立端到端实测。n=120 时最近秩 P95 的下标是 113，从 0 计，不是样本最大值。查询和架构都串行，每套冷嵌入，所以它不是线上并发延迟。'
      : '这 12 条查询的最近秩 P95 等于样本最大值。它只描述这一次独立实测，不是 120 条全库端到端 P95。',
    http_auto_retry: false,
    architectures: byArch,
    queries: records.map((row) => ({
      architecture: row.architecture,
      query_id: row.query_id,
      independent_e2e_wall_ms: row.independent_e2e_wall_ms,
      outcome: row.outcome,
      recall_reason: row.recall.reason,
      rerank_status: row.rerank.status,
      rerank_reason: row.rerank.reason,
    })),
    limits: run.limits,
    recall_total_limit: run.recallTotal,
    calls: {
      embed: countKind('embed'),
      recall_A: countKind('recall_A'),
      recall_C1: countKind('recall_C1'),
      recall_C2: countKind('recall_C2'),
      recall_total: countKind('recall_A') + countKind('recall_C1') + countKind('recall_C2'),
      b_rerank: countKind('b_rerank'),
      c1_rerank: countKind('c1_rerank'),
      c2: countKind('c2'),
      pending_verification: attempts.filter((attempt) => attempt.status === 'pending_verification').length,
    },
    cost: {
      hy3_list_price_cny: priced.reduce((sum, attempt) => sum + attempt.list_price_cny, 0),
      hy3_priced_calls: priced.length,
      hy3_unpriced_calls: hy3.filter((attempt) => attempt.list_price_cny == null && attempt.status !== 'no_candidates').length,
      embed_list_price_cny: null,
      c2_input_tokens: attempts.filter((attempt) => attempt.kind === 'c2' && typeof attempt.input_tokens === 'number').reduce((sum, attempt) => sum + attempt.input_tokens, 0),
      c2_unpriced_calls: attempts.filter((attempt) => attempt.kind === 'c2').length,
      c2_list_price_cny: null,
      cost_is_bill: false,
    },
  };
}

function reportText(summary) {
  const lines = [];
  const title = run.id === 'full' ? '# 120 条四套架构独立端到端实测' : '# 12 条四套架构独立端到端实测';
  const queries = run.id === 'full'
    ? '查询为 Benchmark-120 的 Q001 到 Q120。'
    : '查询为 Q001、Q009、Q013、Q019、Q012、Q042、Q051、Q058、Q077、Q086、Q081、Q118。';
  lines.push(title);
  lines.push('');
  lines.push(`${queries}四套架构分开冷嵌入，查询和架构都串行。同一条查询内部，关键词、查询嵌入加相似度、主动召回这三段互不依赖，外层秒表包含它们的并行墙钟，再接该架构自己的融合或重排序。B 不发主动召回。不跨架构复用召回或重排结果。`);
  lines.push('');
  lines.push('RAG 阈值 0.600，候选上限 30，评价窗口 15。视频快照 78 条，标准答案 445 行 v16。Prompt 和模型参数没有改动。本轮 HTTP 自动重试关闭。');
  lines.push('');
  lines.push(summary.p95_scope);
  lines.push('');
  lines.push('## 墙钟分位');
  lines.push('');
  lines.push('主统计保留超时、降级和正常空返回。');
  lines.push('');
  for (const architecture of ARCHITECTURES) {
    const arm = summary.architectures[architecture];
    const p95Note = arm.main.p95_is_sample_maximum
      ? `n=${arm.main.n} 时最近秩 P95 是这 ${arm.main.n} 个数里的最大值。`
      : `n=${arm.main.n} 时最近秩 P95 的下标是 ${arm.main.p95_index}，从 0 计，不是样本最大值。`;
    lines.push(`${architecture} 主统计 n=${arm.main.n}：P50 ${arm.main.p50_ms} ms，P95 ${arm.main.p95_ms} ms。${p95Note}`);
    lines.push(`${architecture} 去掉该架构召回超时后的对照 n=${arm.excluding_recall_timeout.n}：P50 ${arm.excluding_recall_timeout.p50_ms} ms，P95 ${arm.excluding_recall_timeout.p95_ms} ms。这列不是主统计。`);
    lines.push(`超时：${arm.timeout_query_ids.join('、') || '无'}。降级：${arm.degraded_query_ids.join('、') || '无'}。正常空返回：${arm.empty_query_ids.join('、') || '无'}。`);
    lines.push('');
  }
  lines.push('## 逐查询外层墙钟');
  lines.push('');
  lines.push('| 架构 | 查询 | 墙钟 ms | 结果 | 召回 | 排序 |');
  lines.push('| --- | --- | ---: | --- | --- | --- |');
  for (const row of summary.queries) {
    lines.push(`| ${row.architecture} | ${row.query_id} | ${row.independent_e2e_wall_ms} | ${row.outcome} | ${row.recall_reason || '—'} | ${row.rerank_status} ${row.rerank_reason || ''} |`);
  }
  lines.push('');
  lines.push('## 请求与费用');
  lines.push('');
  lines.push(`嵌入 ${summary.calls.embed} 次，上限 ${summary.limits.embed}，人民币单价未知。主动召回合计 ${summary.calls.recall_total} 次，上限 ${summary.recall_total_limit}；A ${summary.calls.recall_A}，C1 ${summary.calls.recall_C1}，C2 ${summary.calls.recall_C2}，各上限 ${run.perRecall}。B 重排序 ${summary.calls.b_rerank} 次，C1 重排序 ${summary.calls.c1_rerank} 次，C2 ${summary.calls.c2} 次，各上限 ${run.perRerank}。待核 ${summary.calls.pending_verification} 次。`);
  lines.push('');
  lines.push(`hy3 公开单价估算 ¥${summary.cost.hy3_list_price_cny.toFixed(6)}，有 Token 的调用 ${summary.cost.hy3_priced_calls} 次，缺少 Token 的调用 ${summary.cost.hy3_unpriced_calls} 次。缺少的费用未知，不记为 0 元。嵌入费用未知。C2 输入 Token ${summary.cost.c2_input_tokens}，人民币费用未知。这不是账单。`);
  lines.push('');
  return lines.join('\n');
}

function replaceMarked(file, start, end, section) {
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const block = `${start}\n${section.trim()}\n${end}\n`;
  if (current.includes(start) && current.includes(end)) {
    const pattern = new RegExp(`${start}[\\s\\S]*?${end}\\n?`);
    fs.writeFileSync(file, current.replace(pattern, block));
    return;
  }
  fs.writeFileSync(file, `${current.replace(/\s*$/, '')}\n\n${block}`);
}

function updateFullEvaluation(summary) {
  const arms = summary.architectures;
  const section = `
## 13. 120 条独立端到端实测

本节是 Benchmark-120 全量的外层墙钟。第 12 节的 12 条样本、分位数、费用和 C1 的 3/8 条抽查未通过结论都保留。n=120 的最近秩 P95 下标是 113，不是样本最大值。查询和架构串行，每套冷嵌入。

| 架构 | n | P50 ms | P95 ms | 超时条数 | 降级条数 | 正常空返回条数 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | ${arms.A.main.n} | ${arms.A.main.p50_ms} | ${arms.A.main.p95_ms} | ${arms.A.timeout_query_ids.length} | ${arms.A.degraded_query_ids.length} | ${arms.A.empty_query_ids.length} |
| B | ${arms.B.main.n} | ${arms.B.main.p50_ms} | ${arms.B.main.p95_ms} | ${arms.B.timeout_query_ids.length} | ${arms.B.degraded_query_ids.length} | ${arms.B.empty_query_ids.length} |
| C1 | ${arms.C1.main.n} | ${arms.C1.main.p50_ms} | ${arms.C1.main.p95_ms} | ${arms.C1.timeout_query_ids.length} | ${arms.C1.degraded_query_ids.length} | ${arms.C1.empty_query_ids.length} |
| C2 | ${arms.C2.main.n} | ${arms.C2.main.p50_ms} | ${arms.C2.main.p95_ms} | ${arms.C2.timeout_query_ids.length} | ${arms.C2.degraded_query_ids.length} | ${arms.C2.empty_query_ids.length} |

本轮已发尝试：嵌入 ${summary.calls.embed} 次，主动召回 ${summary.calls.recall_total} 次，B 重排序 ${summary.calls.b_rerank} 次，C1 重排序 ${summary.calls.c1_rerank} 次，C2 ${summary.calls.c2} 次。hy3 有 Token 的公开单价估算 ¥${summary.cost.hy3_list_price_cny.toFixed(6)}，缺少 Token 的 ${summary.cost.hy3_unpriced_calls} 次费用未知。嵌入和 C2 的人民币费用未知。不是账单。

逐查询墙钟在 \`hybrid/timing-e2e-120/report.md\`。这是全量时间结果。没有据此改 Prompt，也没有启动第二阶段付费实验。
`;
  replaceMarked(EVALUATION_FILE, '<!-- e2e-120-start -->', '<!-- e2e-120-end -->', section);
}

function updateEvaluation(summary) {
  if (run.id === 'full') {
    updateFullEvaluation(summary);
    return;
  }
  const arms = summary.architectures;
  const section = `
## 12. 第一阶段收口：12 条独立端到端实测与重复性

本节只补充后来完成的测量。第 2 节的 108 条质量指标、正式结果文件和冻结 Prompt 都没有改。

C1 后来按事先写定的 8 条同输入抽查重发了一次。3/8 条出现评分等级变化，超过最多 2 条的抽查线，结论是未通过。完整性校验 8/8 通过。不放宽门槛，不修改 Prompt。第 8 节里“1 条出现等级波动，抽查通过后冻结”说的是冻结前那一次，不是这次。C2 这次完整排序 7/8，Top-1 是 8/8，分数最大绝对漂移 0.006114。

下表是同一批 12 条查询各自冷启动后的外层单调时钟。入口是该架构收到查询，出口是最终顺序可以返回。超时、降级和正常空返回留在主统计。n=12 的最近秩 P95 是样本最大值，只适用于这 12 条，不是 120 条全库 P95。

| 架构 | n | P50 ms | P95 ms | 超时 | 降级 | 正常空返回 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| A | ${arms.A.main.n} | ${arms.A.main.p50_ms} | ${arms.A.main.p95_ms} | ${arms.A.timeout_query_ids.join('、') || '无'} | ${arms.A.degraded_query_ids.join('、') || '无'} | ${arms.A.empty_query_ids.join('、') || '无'} |
| B | ${arms.B.main.n} | ${arms.B.main.p50_ms} | ${arms.B.main.p95_ms} | ${arms.B.timeout_query_ids.join('、') || '无'} | ${arms.B.degraded_query_ids.join('、') || '无'} | ${arms.B.empty_query_ids.join('、') || '无'} |
| C1 | ${arms.C1.main.n} | ${arms.C1.main.p50_ms} | ${arms.C1.main.p95_ms} | ${arms.C1.timeout_query_ids.join('、') || '无'} | ${arms.C1.degraded_query_ids.join('、') || '无'} | ${arms.C1.empty_query_ids.join('、') || '无'} |
| C2 | ${arms.C2.main.n} | ${arms.C2.main.p50_ms} | ${arms.C2.main.p95_ms} | ${arms.C2.timeout_query_ids.join('、') || '无'} | ${arms.C2.degraded_query_ids.join('、') || '无'} | ${arms.C2.empty_query_ids.join('、') || '无'} |

本轮已发尝试：嵌入 ${summary.calls.embed} 次，主动召回 ${summary.calls.recall_total} 次，B 重排序 ${summary.calls.b_rerank} 次，C1 重排序 ${summary.calls.c1_rerank} 次，C2 ${summary.calls.c2} 次。hy3 有 Token 的公开单价估算 ¥${summary.cost.hy3_list_price_cny.toFixed(6)}，缺少 Token 的 ${summary.cost.hy3_unpriced_calls} 次费用未知。嵌入和 C2 的人民币费用未知。不是账单。

逐查询墙钟在 \`hybrid/timing-independent/report.md\`。第一阶段的质量比较、重复性结论和这 12 条独立墙钟到此收口。不据此启动 120 条计时，也不启动第二阶段付费实验。
`;
  replaceMarked(EVALUATION_FILE, '<!-- independent-e2e-start -->', '<!-- independent-e2e-end -->', section);
  replaceMarked(CLOSE_FILE, '<!-- independent-run-start -->', '<!-- independent-run-end -->', `
## 独立实测已完成

上面“端到端分位还没有”描述的是补测之前。这次 12 条四套独立墙钟已经写入 \`timing-independent/report.md\`，并补进 \`final-architecture-evaluation.md\` 第 12 节。C1 的 3/8 条等级变化和未通过抽查的结论保留。没有改正式结果和冻结 Prompt。没有启动 120 条计时或第二阶段付费实验。
`);
}

function walk(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) walk(full, acc);
    else acc.push(full);
  }
  return acc;
}

function useFullSample() {
  run = {
    id: 'full',
    queryIds: FULL_QUERY_IDS,
    outDir: path.join(DATA_DIR, 'hybrid/timing-e2e-120'),
    limits: FULL_LIMITS,
    recallTotal: FULL_RECALL_TOTAL,
    perRecall: 360,
    perRerank: 120,
  };
}

async function main() {
  if (process.argv.includes('--full')) useFullSample();
  const audit = auditRetryClosed();
  writeJson(path.join(run.outDir, 'retry-audit.json'), audit);
  if (!audit.ok) {
    console.error(`自动重试未关闭：${audit.problems.join('；')}。未调用模型。`);
    process.exitCode = 2;
    return;
  }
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
  const listedIds = loadTables().queries.map((query) => query.query_id);
  if (run.id === 'full' && listedIds.join(',') !== run.queryIds.join(',')) {
    console.error('全量查询名单与 Benchmark-120 不一致，未调用模型。');
    process.exitCode = 2;
    return;
  }
  if (run.queryIds.some((queryId) => !listedIds.includes(queryId))) {
    console.error('查询名单里有基准之外的编号，未调用模型。');
    process.exitCode = 2;
    return;
  }
  const budget = {
    printed_before_model_calls: true,
    sample: run.id,
    queries: run.queryIds.length,
    http_auto_retry: false,
    limits: run.limits,
    recall_total_limit: run.recallTotal,
    concurrency: `四套架构串行，${run.queryIds.length} 条查询串行。同一条内部的关键词、向量和主动召回并行，外层单调时钟从架构收到查询计到结果可返回。`,
    cache: '每套架构自己冷嵌入。不复用另一套的召回或重排，也不读旧的查询向量缓存。12 条试运行的结果不并入这次全量分位。',
    estimate_not_a_bill: run.id === 'full' ? {
      hy3_if_three_recall_passes_match_official_known_cny: 1.656204,
      hy3_official_recall_note: '正式实验单遍召回已知 ¥0.552068，按三套各自再跑一遍估算。超时缺 Token 的部分仍然未知。',
      b_if_about_80_nonempty_cny: 0.099433,
      c1_if_about_95_nonempty_cny: 0.118455,
      embed_list_price_cny: null,
      c2_list_price_cny: null,
    } : null,
    note: '上限按已发尝试累计。空池不发排序请求。待核尝试继续占预算，不自动重发。上面的金额是估算，不是账单，也不是硬上限。超过次数上限就停止。',
  };
  writeJson(path.join(run.outDir, 'budget.json'), budget);
  console.log(JSON.stringify(budget, null, 2));
  console.log('接下来先读已上架视频和索引。云数据库计数超过 3 秒会打印一条警告，这还不是模型调用。每完成一条会另打印一行。');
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
  const ledger = openLedger(path.join(run.outDir, 'attempt-ledger.json'), run.limits);
  const records = [];
  const planned = run.queryIds.length * ARCHITECTURES.length;
  for (const architecture of ARCHITECTURES) {
    for (const queryId of run.queryIds) {
      const existing = savedRecord(architecture, queryId);
      if (existing) {
        records.push(existing);
        console.log(`${architecture} ${queryId} 复用已保存 ${existing.independent_e2e_wall_ms}ms ${existing.outcome} ${records.length}/${planned}`);
        continue;
      }
      const measured = await measureOne({ architecture, query: byId.get(queryId), context, ledger });
      if (measured.stop) {
        writeJson(path.join(run.outDir, 'stopped.json'), { architecture, query_id: queryId, stop: measured.stop });
        console.error(`停止在 ${architecture} ${queryId}：${measured.stop}。未自动重发。`);
        process.exitCode = measured.stop === 'AUTH' ? 1 : 2;
        return;
      }
      writeJson(path.join(run.outDir, 'queries', architecture, `${queryId}.json`), measured.record);
      records.push(measured.record);
      console.log(`${architecture} ${queryId} ${measured.record.independent_e2e_wall_ms}ms ${measured.record.outcome} ${records.length}/${planned}`);
    }
  }
  const summary = summarize(records, ledger);
  writeJson(path.join(run.outDir, 'summary.json'), summary);
  fs.writeFileSync(path.join(run.outDir, 'report.md'), reportText(summary), 'utf8');
  updateEvaluation(summary);
  const manifest = ['relative_path,sha256'];
  const files = walk(run.outDir).filter((file) => path.basename(file) !== 'sha256-manifest.csv').sort();
  for (const file of files) {
    manifest.push(`${path.relative(run.outDir, file).split(path.sep).join('/')},${sha256(fs.readFileSync(file))}`);
  }
  fs.writeFileSync(path.join(run.outDir, 'sha256-manifest.csv'), `\uFEFF${manifest.join('\r\n')}\r\n`);
  console.log(JSON.stringify({
    written: records.length,
    calls: summary.calls,
    p50_ms: Object.fromEntries(ARCHITECTURES.map((architecture) => [architecture, summary.architectures[architecture].main.p50_ms])),
    p95_ms: Object.fromEntries(ARCHITECTURES.map((architecture) => [architecture, summary.architectures[architecture].main.p95_ms])),
    hy3_list_price_cny: summary.cost.hy3_list_price_cny,
    c2_list_price_cny: null,
    embed_list_price_cny: null,
  }, null, 2));
}

module.exports = {
  ARCHITECTURES,
  HTTP_AUTO_RETRY,
  FULL_LIMITS,
  FULL_QUERY_IDS,
  FULL_RECALL_TOTAL,
  LIMITS,
  QUERY_IDS,
  RECALL_TOTAL_LIMIT,
  auditRetryClosed,
  measureOne,
  openLedger,
  summarize,
};

if (require.main === module) {
  Promise.resolve(main()).catch((error) => {
    console.error(String((error && error.message) || error).replace(/Bearer\s+\S+/gi, 'Bearer [redacted]'));
    process.exitCode = 1;
  });
}

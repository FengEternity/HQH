'use strict';

const crypto = require('crypto');
const { spawnSync } = require('child_process');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { loadTables } = require('./rag-baseline');
const { scoreArm, commitIfAbsent, isComplete, readJson, sameSet, writeJson } = require('./hybrid-official-common');

const MODEL_ID = 'BAAI/bge-reranker-v2-m3';
const ENDPOINT = 'https://api.siliconflow.cn/v1/rerank';
const API_KEY_ENV = 'SILICONFLOW_API_KEY';
const SERIALIZATION = 'title-brand-model-tags-intro-v1';
const FIXED_BACKOFF_MS = 2000;
const REQUEST_TIMEOUT_MS = 30000;
const MAX_RETRY_AFTER_MS = 60000;
const PUBLISHED_EXAMPLE_MAX_LENGTH = 512;
const E2E_DIR = path.join(__dirname, '../datasets/120data/hybrid/official/e2e');
const FIXED_DIR = path.join(__dirname, '../datasets/120data/hybrid/official/fixed-b');
const C2_DIR = path.join(__dirname, '../datasets/120data/hybrid/official/c2');
const TOKEN_SCRIPT = path.join(__dirname, 'hybrid-official-c2-tokens.py');
const MODEL_POSITION_LIMIT = 8194;
const TRANSIENT_STATUS = new Set([429, 500, 502, 503, 504]);
const ABORT_STATUS = new Set([400, 401, 403, 404]);

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function fieldText(value) {
  if (value == null) return '';
  if (Array.isArray(value)) return value.map((item) => String(item)).join(' ');
  return String(value);
}

function serializeCandidate(candidate) {
  return [
    `标题：${fieldText(candidate.title)}`,
    `品牌：${fieldText(candidate.brand)}`,
    `型号：${fieldText(candidate.model)}`,
    `标签：${fieldText(candidate.tags)}`,
    `简介：${fieldText(candidate.intro)}`,
  ].join('\n');
}

function requestBody(query, documents) {
  return {
    model: MODEL_ID,
    query,
    documents,
    top_n: documents.length,
    return_documents: false,
    max_chunks_per_doc: 1,
    overlap_tokens: 0,
    serialization: SERIALIZATION,
  };
}

function wireBody(body) {
  return {
    model: body.model,
    query: body.query,
    documents: body.documents,
    top_n: body.top_n,
    return_documents: body.return_documents,
    max_chunks_per_doc: body.max_chunks_per_doc,
    overlap_tokens: body.overlap_tokens,
  };
}

function inputDigest(body) {
  return sha256(JSON.stringify({ serialization: SERIALIZATION, request: wireBody(body) }));
}

function savedMessage(node) {
  if (!node || typeof node !== 'object') return '';
  if (typeof node.user_message === 'string') return node.user_message;
  if (node.rating && typeof node.rating.user_message === 'string') return node.rating.user_message;
  return '';
}

function parseSavedCandidates(message) {
  const parsed = JSON.parse(message);
  if (!parsed || typeof parsed.query !== 'string' || !Array.isArray(parsed.candidates)) {
    throw new Error('已保存的候选消息不是 query 加 candidates');
  }
  return parsed;
}

function alignCandidates(queryText, ids, message) {
  const parsed = parseSavedCandidates(message);
  if (parsed.query !== queryText) throw new Error('已保存候选里的查询原文与 C1 不一致');
  const byId = new Map();
  for (const candidate of parsed.candidates) {
    if (!candidate || typeof candidate.id !== 'string' || byId.has(candidate.id)) {
      throw new Error('已保存候选缺少编号或编号重复');
    }
    byId.set(candidate.id, candidate);
  }
  if (!sameSet(ids, [...byId.keys()])) throw new Error('已保存候选编号与 C1 候选池不一致');
  return ids.map((id) => {
    const candidate = byId.get(id);
    return {
      id,
      title: fieldText(candidate.title),
      brand: fieldText(candidate.brand),
      model: fieldText(candidate.model),
      tags: fieldText(candidate.tags),
      intro: fieldText(candidate.intro),
    };
  });
}

function listQueryFiles(dir) {
  return fs.readdirSync(dir)
    .filter((name) => /^Q\d{3}\.json$/.test(name))
    .sort();
}

function loadSavedPool(file) {
  const record = readJson(file);
  const c1 = record.C1 || {};
  const ids = Array.isArray(c1.candidate_ids) ? c1.candidate_ids.slice() : null;
  const problems = [];
  if (!record.query_id || record.query_id !== path.basename(file, '.json')) problems.push('query_id');
  if (typeof record.query !== 'string' || !record.query) problems.push('query');
  if (!ids || ids.some((id) => typeof id !== 'string' || !id)) problems.push('candidate_ids');
  if (!record.A || !sameSet(ids || [], record.A.candidate_ids || [])) problems.push('A_C1_pool');
  if (problems.length) {
    return { ok: false, query_id: path.basename(file, '.json'), problems };
  }
  if (!ids.length) {
    return {
      ok: true,
      query_id: record.query_id,
      query: record.query,
      expected_match: record.expected_match || '',
      candidate_ids: [],
      candidates: [],
      metadata_source: 'empty_pool',
    };
  }
  let message = savedMessage(c1);
  let source = 'e2e_c1_user_message';
  if (!message && c1.reused_b_rating === true) {
    const fixedFile = path.join(FIXED_DIR, `${record.query_id}.json`);
    if (!fs.existsSync(fixedFile)) {
      return { ok: false, query_id: record.query_id, problems: ['fixed_b_file_missing'] };
    }
    const fixed = readJson(fixedFile);
    const fixedIds = (fixed.B && fixed.B.candidate_ids) || fixed.candidate_ids || [];
    if (!sameSet(ids, fixedIds)) {
      return { ok: false, query_id: record.query_id, problems: ['fixed_b_pool_differs'] };
    }
    message = savedMessage(fixed.B);
    source = 'fixed_b_same_pool_user_message';
  }
  if (!message) return { ok: false, query_id: record.query_id, problems: ['candidate_metadata_missing'] };
  try {
    const candidates = alignCandidates(record.query, ids, message);
    return {
      ok: true,
      query_id: record.query_id,
      query: record.query,
      expected_match: record.expected_match || '',
      candidate_ids: ids,
      candidates,
      metadata_source: source,
    };
  } catch (error) {
    return { ok: false, query_id: record.query_id, problems: [error.message] };
  }
}

function lengthReport(pools) {
  let maxQueryChars = 0;
  let maxDocumentChars = 0;
  let maxPairChars = 0;
  const over = [];
  for (const pool of pools.filter((item) => item.ok && item.candidate_ids.length)) {
    maxQueryChars = Math.max(maxQueryChars, pool.query.length);
    for (const candidate of pool.candidates) {
      const text = serializeCandidate(candidate);
      const pair = pool.query.length + text.length;
      maxDocumentChars = Math.max(maxDocumentChars, text.length);
      maxPairChars = Math.max(maxPairChars, pair);
      if (pair > PUBLISHED_EXAMPLE_MAX_LENGTH) {
        over.push({ query_id: pool.query_id, video_id: candidate.id, pair_chars: pair, document_chars: text.length });
      }
    }
  }
  return {
    assumption: '接口文档没有给出硬性 Token 上限。BAAI 用法示例把 tokenizer 的 max_length 设为 512，bge-m3 的位置长度是 8192。这里用字符数作为不超过 512 的保守检查：中文在 XLM-R 里通常一字一个 Token。',
    published_example_max_length: PUBLISHED_EXAMPLE_MAX_LENGTH,
    max_query_chars: maxQueryChars,
    max_document_chars: maxDocumentChars,
    max_pair_chars: maxPairChars,
    pairs_over_published_example: over.length,
    over_examples: over.slice(0, 10),
    silent_truncation: false,
    request_disables_chunking: { max_chunks_per_doc: 1, overlap_tokens: 0 },
  };
}

function auditSavedPools() {
  const names = listQueryFiles(E2E_DIR);
  const pools = names.map((name) => loadSavedPool(path.join(E2E_DIR, name)));
  const failed = pools.filter((item) => !item.ok);
  const ready = pools.filter((item) => item.ok);
  const sizes = ready.map((item) => item.candidate_ids.length);
  const nonempty = ready.filter((item) => item.candidate_ids.length > 0);
  return {
    query_files: names.length,
    aligned: failed.length === 0 && names.length === 120,
    problems: failed,
    metadata_source: {
      empty_pool: ready.filter((item) => item.metadata_source === 'empty_pool').length,
      e2e_c1_user_message: ready.filter((item) => item.metadata_source === 'e2e_c1_user_message').length,
      fixed_b_same_pool_user_message: ready.filter((item) => item.metadata_source === 'fixed_b_same_pool_user_message').length,
    },
    pool_sizes: {
      empty: sizes.filter((size) => size === 0).length,
      one: sizes.filter((size) => size === 1).length,
      max: sizes.reduce((max, size) => Math.max(max, size), 0),
      nonempty: nonempty.length,
    },
    planned_model_requests: nonempty.length,
    length: lengthReport(ready),
    pools: ready,
  };
}

function fieldSignature(candidate) {
  return {
    title: fieldText(candidate.title),
    brand: fieldText(candidate.brand),
    model: fieldText(candidate.model),
    tags: fieldText(candidate.tags),
    intro: fieldText(candidate.intro),
  };
}

function rememberVideo(byVideo, candidate, queryId, mismatches) {
  const signature = JSON.stringify(fieldSignature(candidate));
  const prior = byVideo.get(candidate.id);
  if (!prior) {
    byVideo.set(candidate.id, { signature, query_id: queryId });
    return;
  }
  if (prior.signature !== signature) {
    mismatches.push({
      query_id: queryId,
      video_id: candidate.id,
      problem: 'video_fields_differ',
      other_query_id: prior.query_id,
    });
  }
}

function auditFixedMetadata() {
  const mismatches = [];
  const byVideo = new Map();
  let fixedQueries = 0;
  let bRankDiffers = 0;
  for (const name of listQueryFiles(E2E_DIR)) {
    const e2e = readJson(path.join(E2E_DIR, name));
    const pool = loadSavedPool(path.join(E2E_DIR, name));
    if (!pool.ok) {
      mismatches.push({ query_id: path.basename(name, '.json'), problems: pool.problems });
      continue;
    }
    if (pool.candidate_ids.join('\n') !== pool.candidates.map((item) => item.id).join('\n')) {
      mismatches.push({ query_id: pool.query_id, problem: 'document_order' });
    }
    for (const candidate of pool.candidates) rememberVideo(byVideo, candidate, pool.query_id, mismatches);
    if (pool.metadata_source !== 'fixed_b_same_pool_user_message') continue;
    fixedQueries += 1;
    const fixed = readJson(path.join(FIXED_DIR, `${pool.query_id}.json`));
    const message = savedMessage(fixed.B);
    let parsed;
    try {
      parsed = parseSavedCandidates(message);
    } catch (error) {
      mismatches.push({ query_id: pool.query_id, problem: error.message });
      continue;
    }
    if (e2e.query !== pool.query || e2e.query !== fixed.query || e2e.query !== parsed.query) {
      mismatches.push({ query_id: pool.query_id, problem: 'query' });
    }
    const c1Ids = e2e.C1.candidate_ids || [];
    const fixedIds = (fixed.B && fixed.B.candidate_ids) || [];
    if (pool.candidate_ids.join('\n') !== c1Ids.join('\n') || !sameSet(c1Ids, fixedIds) || !sameSet(c1Ids, parsed.candidates.map((item) => item.id))) {
      mismatches.push({ query_id: pool.query_id, problem: 'candidate_ids' });
    }
    const bOrder = (fixed.B && fixed.B.order) || [];
    if (bOrder.join('\n') !== c1Ids.join('\n')) bRankDiffers += 1;
    if (bOrder.join('\n') !== c1Ids.join('\n') && pool.candidates.map((item) => item.id).join('\n') === bOrder.join('\n')) {
      mismatches.push({ query_id: pool.query_id, problem: 'used_b_order' });
    }
    const savedById = new Map(parsed.candidates.map((item) => [item.id, fieldSignature(item)]));
    for (const candidate of pool.candidates) {
      const saved = savedById.get(candidate.id);
      if (!saved || JSON.stringify(saved) !== JSON.stringify(fieldSignature(candidate))) {
        mismatches.push({ query_id: pool.query_id, video_id: candidate.id, problem: 'fields' });
      }
    }
  }
  return {
    ok: mismatches.length === 0,
    fixed_queries: fixedQueries,
    videos: byVideo.size,
    b_rank_differs_from_c1_order: bRankDiffers,
    document_order: 'C1.candidate_ids',
    mismatches,
  };
}

function selectTokenizerPython(candidates, canUse) {
  const seen = new Set();
  for (const candidate of candidates) {
    const executable = String(candidate || '').trim();
    const key = executable.toLowerCase();
    if (!executable || seen.has(key) || key.includes('windowsapps')) continue;
    seen.add(key);
    if (canUse(executable)) return executable;
  }
  return '';
}

function pythonCanTokenize(executable) {
  const proc = spawnSync(executable, ['-c', 'import sentencepiece'], { encoding: 'utf8' });
  return proc.status === 0;
}

function tokenizerPythonCandidates() {
  const candidates = [];
  const fromEnv = String(process.env.HQH_C2_PYTHON || '').trim();
  if (fromEnv) candidates.push(fromEnv);
  if (process.platform === 'win32') {
    const where = spawnSync('where.exe', ['python'], { encoding: 'utf8' });
    candidates.push(...String(where.stdout || '').split(/\r?\n/));
  }
  candidates.push('python');
  return candidates;
}

function resolveTokenizerPython() {
  const selected = selectTokenizerPython(tokenizerPythonCandidates(), pythonCanTokenize);
  if (!selected) {
    throw new Error('没有找到带 sentencepiece 的 Python。可设置 HQH_C2_PYTHON 指向可用的 python.exe。WindowsApps 别名不能用于 Token 计数。');
  }
  return selected;
}

function measureTokens(pools, python = resolveTokenizerPython()) {
  const rows = [];
  for (const pool of pools) {
    for (const candidate of pool.candidates) {
      rows.push({
        query_id: pool.query_id,
        video_id: candidate.id,
        query: pool.query,
        document: serializeCandidate(candidate),
      });
    }
  }
  const proc = spawnSync(python, [TOKEN_SCRIPT], {
    input: JSON.stringify(rows),
    encoding: 'utf8',
    env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
    maxBuffer: 32 * 1024 * 1024,
    cwd: __dirname,
  });
  if (proc.status !== 0) {
    const detail = String(proc.stderr || proc.stdout || proc.error || 'python');
    throw new Error(`BGE tokenizer 计数失败（${python}，退出码 ${proc.status}）：${detail.slice(-800)}`);
  }
  const counted = JSON.parse(proc.stdout);
  const maxTokens = counted.max_tokens || 0;
  const fitsPublishedExample = maxTokens <= PUBLISHED_EXAMPLE_MAX_LENGTH;
  const fitsModelWindow = maxTokens <= MODEL_POSITION_LIMIT;
  return {
    tokenizer: counted.tokenizer,
    tokenizer_python: python,
    tokenizer_class: counted.tokenizer_class,
    tokenizer_model_max_length: counted.model_max_length,
    model_config_max_position_embeddings: MODEL_POSITION_LIMIT,
    pairs: counted.pairs,
    max_tokens: maxTokens,
    max_pair: counted.max_pair,
    fits_published_example_512: fitsPublishedExample,
    fits_model_position_window: fitsModelWindow,
    max_chunks_per_doc: 1,
    content_dropped: fitsPublishedExample ? false : null,
    content_loss_reason: fitsPublishedExample
      ? '最长 query-document 配对不超过 512 个 Token，小于 BGE 示例截断长度，也小于模型位置长度 8194。max_chunks_per_doc=1 时服务端不会切出第二段，因此不会丢掉候选正文。'
      : '存在配对超过 512 Token。接口没有公布单段窗口，不能确认 max_chunks_per_doc=1 是否只保留第一段。',
  };
}

function dryRunReport() {
  const audit = auditSavedPools();
  const lengthBlocked = audit.length.pairs_over_published_example > 0;
  return {
    complete: true,
    live_calls: 0,
    model_id: MODEL_ID,
    endpoint: ENDPOINT,
    api_key_env: API_KEY_ENV,
    aligned_with_c1: audit.aligned,
    query_files: audit.query_files,
    problems: audit.problems,
    metadata_source: audit.metadata_source,
    pool_sizes: audit.pool_sizes,
    planned_model_requests: audit.planned_model_requests,
    length: audit.length,
    ready_for_live: audit.aligned && !lengthBlocked,
    length_blocked: lengthBlocked,
    price: {
      written_into_results: false,
      verified_unit_price: null,
      page: 'https://www.siliconflow.cn/pricing',
      docs: 'https://docs.siliconflow.cn/docs/api/rerank-post',
      observation: '已确认继续使用价格页标记为免费的 BAAI/bge-reranker-v2-m3，不改用 Pro。正式记录只保存接口返回的 usage 和 billed_units，不把费用写成 0。',
    },
    api: {
      model_locked: MODEL_ID,
      top_n: '等于该查询的候选数量，要求返回全部候选',
      chunking: 'max_chunks_per_doc=1 且 overlap_tokens=0，避免服务把一篇候选切成多段后只取最高分',
      usage_fields: ['id', 'results[].index', 'results[].relevance_score', 'meta.tokens', 'meta.billed_units', 'x-siliconcloud-trace-id'],
      retry: '429、5xx、超时和网络错误最多再试一次；有 Retry-After 则遵守，上限 60 秒，否则固定等待 2 秒。401、403、404、400 不重试并停止后续查询。',
      english_openapi_enum_omits_bge: true,
    },
  };
}

function acceptRanking(results, ids) {
  if (!Array.isArray(results) || results.length !== ids.length) {
    return { ok: false, reason: 'RESULT_COUNT' };
  }
  const seen = new Set();
  const rows = [];
  for (const item of results) {
    const index = item && item.index;
    const score = item && item.relevance_score;
    if (!Number.isInteger(index) || index < 0 || index >= ids.length || seen.has(index)) {
      return { ok: false, reason: 'INDEX' };
    }
    if (typeof score !== 'number' || !Number.isFinite(score)) return { ok: false, reason: 'SCORE' };
    seen.add(index);
    rows.push({ index, video_id: ids[index], relevance_score: score });
  }
  if (seen.size !== ids.length) return { ok: false, reason: 'INDEX' };
  rows.sort((left, right) => right.relevance_score - left.relevance_score || left.index - right.index);
  return { ok: true, rows, order: rows.map((row) => row.video_id) };
}

function safeError(error) {
  return String((error && error.message) || error || 'REQUEST_FAILED')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .slice(0, 500);
}

function retryDelayMs(headers) {
  const raw = headers && (headers['retry-after'] || headers['Retry-After']);
  if (raw == null || raw === '') return FIXED_BACKOFF_MS;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1000));
  const when = Date.parse(String(raw));
  if (Number.isFinite(when)) return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, when - Date.now()));
  return FIXED_BACKOFF_MS;
}

function usageOf(json) {
  const meta = json && json.meta;
  const tokens = (meta && meta.tokens) || (json && json.tokens) || {};
  const billed = (meta && meta.billed_units) || null;
  const input = tokens.input_tokens;
  const output = tokens.output_tokens;
  return {
    input_tokens: typeof input === 'number' && Number.isFinite(input) ? input : null,
    output_tokens: typeof output === 'number' && Number.isFinite(output) ? output : null,
    billed_units: billed,
    request_id: (json && typeof json.id === 'string' && json.id) || '',
  };
}

async function callWithRetry({ transport, body, sleep, maxAttempts = 2 }) {
  const attempts = [];
  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const limit = Math.max(1, maxAttempts);
  for (let attempt = 0; attempt < limit; attempt += 1) {
    const started = Date.now();
    try {
      const response = await transport(wireBody(body));
      const latency = Date.now() - started;
      attempts.push({
        attempt: attempt + 1,
        http_status: response.status,
        latency_ms: latency,
        request_id: response.requestId || usageOf(response.json).request_id,
        error: response.status === 200 ? '' : safeError(response.json && (response.json.message || response.text) || `HTTP_${response.status}`),
      });
      if (response.status === 200) return { ok: true, response, attempts };
      const transient = TRANSIENT_STATUS.has(response.status);
      if (!transient || attempt === limit - 1) {
        return { ok: false, abort: ABORT_STATUS.has(response.status), response, attempts, reason: `HTTP_${response.status}` };
      }
      await wait(retryDelayMs(response.headers));
    } catch (error) {
      const latency = Date.now() - started;
      const transient = ['TIMEOUT', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED'].includes(error && error.code);
      attempts.push({
        attempt: attempt + 1,
        http_status: null,
        latency_ms: latency,
        request_id: '',
        error: safeError(error),
      });
      if (!transient || attempt === limit - 1) {
        return { ok: false, abort: false, attempts, reason: (error && error.code) || 'REQUEST_FAILED' };
      }
      await wait(FIXED_BACKOFF_MS);
    }
  }
  return { ok: false, abort: false, attempts, reason: 'REQUEST_FAILED' };
}

function resultRecord(pool, extra) {
  const documents = pool.candidates.map(serializeCandidate);
  const body = documents.length ? requestBody(pool.query, documents) : null;
  return Object.assign({
    complete: true,
    arm: 'C2',
    query_id: pool.query_id,
    query: pool.query,
    expected_match: pool.expected_match,
    model_id: MODEL_ID,
    endpoint: ENDPOINT,
    candidate_ids: pool.candidate_ids,
    candidate_documents: documents,
    metadata_source: pool.metadata_source,
    input_sha256: body ? inputDigest(body) : '',
    serialization: SERIALIZATION,
    request_body: body ? wireBody(body) : null,
    raw_response: null,
    relevance_scores: [],
    final_order: [],
    request_count: 0,
    attempts: [],
    request_latency_ms: 0,
    input_tokens: null,
    output_tokens: null,
    billed_units: null,
    request_id: '',
    list_price_cny: null,
    cost_is_bill: false,
  }, extra);
}

async function rerankPool({ pool, transport, sleep, goldRows, maxAttempts = 2 }) {
  if (!pool.candidate_ids.length) {
    const metrics = scoreArm({ expected_match: pool.expected_match }, [], goldRows || [], false);
    return resultRecord(pool, {
      status: 'NO_CANDIDATES',
      failure_reason: '',
      metrics,
    });
  }
  const documents = pool.candidates.map(serializeCandidate);
  if (documents.some((text) => pool.query.length + text.length > PUBLISHED_EXAMPLE_MAX_LENGTH)) {
    return resultRecord(pool, {
      status: 'FAILED',
      failure_reason: 'INPUT_LONGER_THAN_PUBLISHED_EXAMPLE',
      metrics: scoreArm({ expected_match: pool.expected_match }, [], goldRows || [], true),
    });
  }
  const body = requestBody(pool.query, documents);
  const called = await callWithRetry({ transport, body, sleep, maxAttempts });
  const latency = called.attempts.reduce((sum, item) => sum + item.latency_ms, 0);
  const response = called.response || {};
  const usage = usageOf(response.json);
  const base = {
    raw_response: response.json || null,
    request_count: called.attempts.length,
    attempts: called.attempts,
    request_latency_ms: latency,
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    billed_units: usage.billed_units,
    request_id: response.requestId || usage.request_id,
    abort: Boolean(called.abort),
  };
  if (!called.ok) {
    return resultRecord(pool, Object.assign(base, {
      status: 'FAILED',
      failure_reason: called.reason,
      metrics: scoreArm({ expected_match: pool.expected_match }, [], goldRows || [], true),
    }));
  }
  const decision = acceptRanking(response.json && response.json.results, pool.candidate_ids);
  if (!decision.ok) {
    return resultRecord(pool, Object.assign(base, {
      status: 'FAILED',
      failure_reason: decision.reason,
      metrics: scoreArm({ expected_match: pool.expected_match }, [], goldRows || [], true),
    }));
  }
  return resultRecord(pool, Object.assign(base, {
    status: 'OK',
    failure_reason: '',
    relevance_scores: decision.rows,
    final_order: decision.order,
    metrics: scoreArm({ expected_match: pool.expected_match }, decision.order, goldRows || [], false),
  }));
}

function liveTransport(apiKey) {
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
        timeout: REQUEST_TIMEOUT_MS,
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

function goldRowsFor(queryId) {
  const tables = loadTables();
  return tables.gold.get(queryId) || [];
}

function preparationGate() {
  const fields = auditFixedMetadata();
  const audit = auditSavedPools();
  let tokens = null;
  let tokenError = '';
  let python = '';
  try {
    python = resolveTokenizerPython();
    tokens = measureTokens(audit.pools, python);
  } catch (error) {
    tokenError = safeError(error);
  }
  const ready = Boolean(fields.ok && audit.aligned && tokens && tokens.content_dropped === false);
  return { ready, fields, aligned: audit.aligned, tokens, tokenError, python };
}

function reportBlocked(gate, action) {
  if (gate.ready) return false;
  console.error(`前置检查未通过。${action}`);
  console.error(`候选字段：${gate.fields && gate.fields.ok ? '通过' : '失败'}`);
  console.error(`候选池对齐：${gate.aligned ? '通过' : '失败'}`);
  if (!gate.tokens) {
    console.error('Token 长度：失败');
    console.error(gate.tokenError || 'tokenizer 没有返回结果');
  } else if (gate.tokens.content_dropped !== false) {
    console.error(`Token 长度：失败。最长 ${gate.tokens.max_tokens}，阈值 ${PUBLISHED_EXAMPLE_MAX_LENGTH}`);
    console.error(gate.tokens.content_loss_reason || '');
  }
  if (gate.python) console.error(`Python：${gate.python}`);
  return true;
}

function writeAudits() {
  const gate = preparationGate();
  writeJson(path.join(C2_DIR, 'fixed-b-field-audit.json'), Object.assign({ complete: true }, gate.fields));
  if (gate.tokens) writeJson(path.join(C2_DIR, 'token-length.json'), Object.assign({ complete: true }, gate.tokens));
  console.log(JSON.stringify({
    ready: gate.ready,
    fixed_queries: gate.fields.fixed_queries,
    mismatches: gate.fields.mismatches.length,
    b_rank_differs_from_c1_order: gate.fields.b_rank_differs_from_c1_order,
    max_tokens: gate.tokens && gate.tokens.max_tokens,
    max_pair: gate.tokens && gate.tokens.max_pair,
    content_dropped: gate.tokens && gate.tokens.content_dropped,
    python: gate.python,
    token_error: gate.tokenError,
  }, null, 2));
  if (!gate.ready) process.exitCode = 2;
  return gate;
}

function nextRetryFile(queryId, root = C2_DIR) {
  const dir = path.join(root, 'retries', queryId);
  fs.mkdirSync(dir, { recursive: true });
  const existing = fs.readdirSync(dir).filter((name) => /^attempt-\d+\.json$/.test(name));
  const next = existing.reduce((max, name) => Math.max(max, Number(name.match(/\d+/)[0])), 0) + 1;
  return path.join(dir, `attempt-${next}.json`);
}

async function retryFailed() {
  const apiKey = String(process.env[API_KEY_ENV] || '').trim();
  if (!apiKey) {
    console.error(`缺少 ${API_KEY_ENV}。未调用模型。`);
    process.exitCode = 1;
    return;
  }
  const gate = preparationGate();
  if (reportBlocked(gate, '未重试。')) {
    process.exitCode = 2;
    return;
  }
  const goldByQuery = loadTables().gold;
  const failed = listQueryFiles(C2_DIR)
    .map((name) => path.join(C2_DIR, name))
    .filter((file) => {
      const saved = readJson(file);
      return saved.status === 'FAILED' && saved.complete === true;
    });
  const written = [];
  for (const file of failed) {
    const original = readJson(file);
    const before = fs.readFileSync(file);
    const pool = gate.fields && auditSavedPools().pools.find((item) => item.query_id === original.query_id);
    const target = nextRetryFile(original.query_id);
    const fresh = await rerankPool({
      pool,
      transport: liveTransport(apiKey),
      goldRows: goldByQuery.get(original.query_id) || [],
    });
    fresh.original_file = path.basename(file);
    fresh.original_failure_reason = original.failure_reason || '';
    fresh.overwrites_official = false;
    writeJson(target, fresh);
    if (!fs.readFileSync(file).equals(before)) throw new Error(`${original.query_id} 的原始失败记录被改写`);
    written.push(path.relative(C2_DIR, target));
    if (fresh.abort) {
      console.error(`${original.query_id} 重试返回不可恢复错误 ${fresh.failure_reason}。已停止，未更换模型。`);
      process.exitCode = 2;
      console.log(JSON.stringify({ written }, null, 2));
      return;
    }
  }
  console.log(JSON.stringify({ retried: written.length, written }, null, 2));
}

async function runSmoke(queryId) {
  if (!/^Q\d{3}$/.test(queryId || '')) {
    console.error('用法：node eval/search/scripts/hybrid-official-c2.js --smoke-test Q019');
    process.exitCode = 1;
    return;
  }
  const apiKey = String(process.env[API_KEY_ENV] || '').trim();
  if (!apiKey) {
    console.error(`缺少 ${API_KEY_ENV}。未调用模型。`);
    process.exitCode = 1;
    return;
  }
  const gate = preparationGate();
  writeJson(path.join(C2_DIR, 'fixed-b-field-audit.json'), Object.assign({ complete: true }, gate.fields));
  if (gate.tokens) writeJson(path.join(C2_DIR, 'token-length.json'), Object.assign({ complete: true }, gate.tokens));
  if (reportBlocked(gate, '未调用模型。')) {
    process.exitCode = 2;
    return;
  }
  const pool = auditSavedPools().pools.find((item) => item.query_id === queryId);
  if (!pool || !pool.candidate_ids.length) {
    console.error(`${queryId} 没有可调用的 C1 候选池。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const official = path.join(C2_DIR, `${queryId}.json`);
  const before = fs.existsSync(official) ? fs.readFileSync(official) : null;
  const saved = await rerankPool({
    pool,
    transport: liveTransport(apiKey),
    goldRows: goldRowsFor(queryId),
    maxAttempts: 1,
  });
  saved.smoke_test = true;
  saved.official_result_written = false;
  const smokeDir = path.join(C2_DIR, 'smoke-test');
  writeJson(path.join(smokeDir, `${queryId}.json`), saved);
  if (before === null && fs.existsSync(official)) fs.unlinkSync(official);
  if (before !== null && !fs.readFileSync(official).equals(before)) {
    throw new Error('冒烟测试改写了正式结果');
  }
  const scores = saved.relevance_scores || [];
  const smokeOk = saved.status === 'OK'
    && scores.length === pool.candidate_ids.length
    && scores.every((row) => typeof row.relevance_score === 'number' && Number.isFinite(row.relevance_score))
    && saved.model_id === MODEL_ID;
  console.log(JSON.stringify({
    query_id: queryId,
    status: saved.status,
    failure_reason: saved.failure_reason,
    candidates: pool.candidate_ids.length,
    scores: scores.length,
    request_count: saved.request_count,
    input_tokens: saved.input_tokens,
    output_tokens: saved.output_tokens,
    billed_units: saved.billed_units,
    request_id: saved.request_id,
    final_order: saved.final_order,
    smoke_ok: smokeOk,
    file: path.join('official/c2/smoke-test', `${queryId}.json`),
  }, null, 2));
  if (!smokeOk) process.exitCode = 2;
}

async function runLive() {
  const apiKey = String(process.env[API_KEY_ENV] || '').trim();
  if (!apiKey) {
    console.error(`缺少 ${API_KEY_ENV}。未调用模型。`);
    process.exitCode = 1;
    return;
  }
  const gate = preparationGate();
  if (reportBlocked(gate, '未调用模型。')) {
    process.exitCode = 2;
    return;
  }
  const goldByQuery = loadTables().gold;
  const audit = auditSavedPools();
  let written = 0;
  let skipped = 0;
  for (const pool of audit.pools) {
    const file = path.join(C2_DIR, `${pool.query_id}.json`);
    const created = await commitIfAbsent(file, () => rerankPool({
      pool,
      transport: liveTransport(apiKey),
      goldRows: goldByQuery.get(pool.query_id) || [],
    }));
    if (!created && isComplete(file)) skipped += 1;
    else written += 1;
    const saved = readJson(file);
    if (saved.abort) {
      console.error(`${pool.query_id} 返回不可恢复错误 ${saved.failure_reason}。已停止，未更换模型。`);
      process.exitCode = 2;
      return;
    }
  }
  console.log(JSON.stringify({ written, skipped, model_id: MODEL_ID, live_calls_made_by_script: true }, null, 2));
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--run')) return runLive();
  if (argv.includes('--retry-failed')) return retryFailed();
  if (argv.includes('--audit')) return writeAudits();
  const smokeAt = argv.indexOf('--smoke-test');
  if (smokeAt >= 0) return runSmoke(argv[smokeAt + 1]);
  if (!argv.includes('--dry-run')) {
    console.log(JSON.stringify({
      model_id: MODEL_ID,
      endpoint: ENDPOINT,
      api_key_env: API_KEY_ENV,
      next: 'node eval/search/scripts/hybrid-official-c2.js --dry-run',
      live: '确认后再运行 node eval/search/scripts/hybrid-official-c2.js --run',
    }, null, 2));
    return undefined;
  }
  const report = dryRunReport();
  writeJson(path.join(C2_DIR, 'dry-run.json'), report);
  const printable = Object.assign({}, report);
  delete printable.problems;
  printable.problem_count = report.problems.length;
  console.log(JSON.stringify(printable, null, 2));
  return undefined;
}

if (require.main === module) {
  Promise.resolve(main()).catch((error) => {
    console.error(safeError(error));
    process.exitCode = 1;
  });
}

module.exports = {
  API_KEY_ENV,
  MODEL_ID,
  PUBLISHED_EXAMPLE_MAX_LENGTH,
  acceptRanking,
  auditFixedMetadata,
  selectTokenizerPython,
  auditSavedPools,
  callWithRetry,
  dryRunReport,
  loadSavedPool,
  nextRetryFile,
  liveTransport,
  rerankPool,
  requestBody,
  serializeCandidate,
  wireBody,
};

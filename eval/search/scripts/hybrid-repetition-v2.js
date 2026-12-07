'use strict';

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { evalChat } = require('./hybrid-eval-chat');
const { messageText } = require('./hybrid-hy3-message');
const {
  EXPECTED_SHA,
  inputSha,
  listPriceCny,
  loadFrozenPrompt,
} = require('./hybrid-official-common');
const { acceptRatings, programOrder, ratingSchema } = require('./hybrid-rerank-v21');
const { acceptRanking, serializeCandidate } = require('./hybrid-official-c2');

const QUERY_IDS = ['Q019', 'Q009', 'Q058', 'Q013', 'Q086', 'Q081', 'Q045', 'Q022'];
const GOLD_SHA = '838513fd90ca23dcd8d181bdc2f108b810bb8dc07dba2453025ebfb49929e328';
const DATA_DIR = path.join(__dirname, '../datasets/120data');
const GOLD_FILE = path.join(DATA_DIR, 'benchmark-relevance.csv');
const OFFICIAL = path.join(DATA_DIR, 'hybrid/official');
const OUT_DIR = path.join(DATA_DIR, 'hybrid/repetition-v2');
const C1_TIMEOUT_MS = 60000;
const C2_TIMEOUT_MS = 30000;

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function sha256Text(value) {
  return sha256(Buffer.from(String(value), 'utf8'));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.partial`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2));
  fs.renameSync(temporary, file);
}

function csvCell(value) {
  const text = value == null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function sameList(left, right) {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function c2Digest(body) {
  return sha256Text(JSON.stringify({
    serialization: 'title-brand-model-tags-intro-v1',
    request: {
      model: body.model,
      query: body.query,
      documents: body.documents,
      top_n: body.top_n,
      return_documents: body.return_documents,
      max_chunks_per_doc: body.max_chunks_per_doc,
      overlap_tokens: body.overlap_tokens,
    },
  }));
}

function loadPlans(systemPrompt) {
  const problems = [];
  const plans = [];
  for (const queryId of QUERY_IDS) {
    const e2e = readJson(path.join(OFFICIAL, 'e2e', `${queryId}.json`));
    const fixed = readJson(path.join(OFFICIAL, 'fixed-b', `${queryId}.json`));
    const c2 = readJson(path.join(OFFICIAL, 'c2', `${queryId}.json`));
    const ids = (e2e.C1 && e2e.C1.candidate_ids) || [];
    const message = (e2e.C1 && e2e.C1.rating && e2e.C1.rating.user_message)
      || (e2e.C1 && e2e.C1.reused_b_rating && fixed.B && fixed.B.rating && fixed.B.rating.user_message)
      || '';
    const historicalInput = (e2e.C1 && e2e.C1.rating && e2e.C1.rating.input_sha256) || (e2e.C1 && e2e.C1.input_sha256) || '';
    const originalRatings = (e2e.C1 && e2e.C1.rating && e2e.C1.rating.ratings)
      || (e2e.C1 && e2e.C1.reused_b_rating && fixed.B && fixed.B.rating && fixed.B.rating.ratings)
      || null;
    let parsed = null;
    try {
      parsed = JSON.parse(message);
    } catch (error) {
      parsed = null;
    }
    const parsedIds = parsed && Array.isArray(parsed.candidates) ? parsed.candidates.map((item) => item && item.id) : [];
    const documents = parsed && Array.isArray(parsed.candidates) ? parsed.candidates.map(serializeCandidate) : [];
    const schema = ids.length ? ratingSchema(ids) : null;
    const c1Body = message ? {
      model: 'hy3',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: message },
      ],
      stream: false,
      temperature: 0,
      thinking: { type: 'disabled' },
      response_format: schema,
    } : null;
    const checks = [
      [ids.length > 0, '候选池为空'],
      [Boolean(message), '缺少已保存的 C1 用户提示词'],
      [Boolean(parsed), 'C1 用户提示词不是 JSON'],
      [sameList(parsedIds, ids), '候选编号或顺序与已保存提示词不一致'],
      [inputSha(systemPrompt, message) === historicalInput, 'C1 历史输入哈希不一致'],
      [sameList(c2.candidate_ids || [], ids), 'C2 候选编号或顺序不一致'],
      [sameList((c2.request_body && c2.request_body.documents) || [], documents), 'C2 候选文本与 C1 原文不一致'],
      [c2.model_id === 'BAAI/bge-reranker-v2-m3', 'C2 模型不是 BAAI/bge-reranker-v2-m3'],
      [c2.serialization === 'title-brand-model-tags-intro-v1', 'C2 序列化方式已变化'],
      [c2Digest(c2.request_body || {}) === c2.input_sha256, 'C2 历史输入哈希不一致'],
      [Array.isArray(e2e.C1.order) && e2e.C1.order.length === ids.length, 'C1 原排序不完整'],
      [Array.isArray(c2.final_order) && c2.final_order.length === ids.length, 'C2 原排序不完整'],
      [originalRatings && ids.every((id) => originalRatings[id]), 'C1 原等级缺失'],
    ];
    checks.filter((item) => !item[0]).forEach((item) => problems.push(`${queryId} ${item[1]}`));
    plans.push({
      queryId,
      query: e2e.query,
      ids,
      message,
      historicalInput,
      schema,
      schemaSha: schema ? sha256Text(JSON.stringify(schema)) : '',
      c1Body,
      c1RequestSha: c1Body ? sha256Text(JSON.stringify(c1Body)) : '',
      c2Body: c2.request_body,
      c2RequestSha: c2.request_body ? sha256Text(JSON.stringify(c2.request_body)) : '',
      c2HistoricalInput: c2.input_sha256,
      originalC1Order: e2e.C1.order || [],
      originalRatings,
      originalC2Order: c2.final_order || [],
      originalScores: new Map((c2.relevance_scores || []).map((row) => [row.video_id, row.relevance_score])),
    });
  }
  return { plans, problems };
}

function postJson(url, headers, body, timeoutMs) {
  const payload = JSON.stringify(body);
  const address = new URL(url);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: address.hostname,
      path: `${address.pathname}${address.search}`,
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      }, headers),
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (error) { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('TIMEOUT'), { code: 'TIMEOUT' })));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function runC1(plan) {
  const started = process.hrtime.bigint();
  let reply = null;
  let errorCode = '';
  try {
    reply = await evalChat({
      model: plan.c1Body.model,
      messages: plan.c1Body.messages,
      temperature: plan.c1Body.temperature,
      thinking: plan.c1Body.thinking,
      response_format: plan.c1Body.response_format,
      timeoutMs: C1_TIMEOUT_MS,
    });
  } catch (error) {
    errorCode = (error && error.code) || 'UNAVAILABLE';
  }
  const latency = Number((process.hrtime.bigint() - started) / 1000000n);
  const text = reply ? messageText(reply.message) : '';
  const decision = reply ? acceptRatings(text, plan.ids) : { ok: false, code: errorCode, ratings: {}, missing: plan.ids, extra: [], illegal: [] };
  const order = decision.ok ? programOrder(plan.ids, decision.ratings) : [];
  const promptTokens = reply && reply.usage ? reply.usage.input : '';
  const completionTokens = reply && reply.usage ? reply.usage.output : '';
  return {
    complete: true,
    repetition: 1,
    arm: 'C1',
    query_id: plan.queryId,
    query: plan.query,
    candidate_ids: plan.ids,
    historical_input_sha256: plan.historicalInput,
    schema_sha256: plan.schemaSha,
    request_body_sha256: plan.c1RequestSha,
    model_id: 'hy3',
    params: { temperature: 0, thinking: { type: 'disabled' }, response_format: 'json_schema' },
    raw_response: text,
    ratings: decision.ok ? decision.ratings : {},
    format_anomalies: {
      status: decision.ok ? 'OK' : 'FAILED',
      reason: decision.ok ? '' : (decision.code || errorCode),
      missing: decision.missing || [],
      extra: decision.extra || [],
      illegal: decision.illegal || [],
    },
    final_order: order,
    latency_ms: latency,
    prompt_tokens: promptTokens == null ? '' : promptTokens,
    completion_tokens: completionTokens == null ? '' : completionTokens,
    request_id: '',
    list_price_estimate_cny: listPriceCny(promptTokens, completionTokens),
    cost_is_bill: false,
    call_count: 1,
    retry_count: 0,
  };
}

async function runC2(plan, apiKey) {
  const started = process.hrtime.bigint();
  let response = null;
  let errorCode = '';
  try {
    response = await postJson('https://api.siliconflow.cn/v1/rerank', {
      Authorization: `Bearer ${apiKey}`,
    }, plan.c2Body, C2_TIMEOUT_MS);
  } catch (error) {
    errorCode = (error && error.code) || 'UNAVAILABLE';
  }
  const latency = Number((process.hrtime.bigint() - started) / 1000000n);
  const json = response && response.json;
  const usage = (json && json.meta) || {};
  const tokens = usage.tokens || {};
  const decision = response && response.status >= 200 && response.status < 300
    ? acceptRanking(json && json.results, plan.ids)
    : { ok: false, reason: errorCode || `HTTP_${response && response.status}` };
  return {
    complete: true,
    repetition: 1,
    arm: 'C2',
    query_id: plan.queryId,
    query: plan.query,
    candidate_ids: plan.ids,
    historical_input_sha256: plan.c2HistoricalInput,
    schema_sha256: '',
    request_body_sha256: plan.c2RequestSha,
    model_id: 'BAAI/bge-reranker-v2-m3',
    serialization: 'title-brand-model-tags-intro-v1',
    params: {
      top_n: plan.c2Body.top_n,
      return_documents: false,
      max_chunks_per_doc: 1,
      overlap_tokens: 0,
    },
    raw_response: json,
    http_status: response ? response.status : 0,
    relevance_scores: decision.ok ? decision.rows : [],
    final_order: decision.ok ? decision.order : [],
    failure_reason: decision.ok ? '' : decision.reason,
    latency_ms: latency,
    input_tokens: tokens.input_tokens == null ? '' : tokens.input_tokens,
    output_tokens: tokens.output_tokens == null ? '' : tokens.output_tokens,
    billed_units: usage.billed_units || null,
    request_id: (response && (response.headers['x-siliconcloud-trace-id'] || '')) || (json && json.id) || '',
    list_price_cny: null,
    cost_is_bill: false,
    call_count: 1,
    retry_count: 0,
  };
}

function overlap(left, right, limit) {
  const a = new Set(left.slice(0, limit));
  const b = right.slice(0, limit);
  return b.filter((id) => a.has(id)).length / limit;
}

function analyze(plans, c1Results, c2Results) {
  const rankRows = [['arm', 'query_id', 'video_id', 'original_rank', 'repeat_rank', 'rank_delta']];
  const summary = { C1: [], C2: [] };
  plans.forEach((plan, index) => {
    const c1 = c1Results[index];
    const c2 = c2Results[index];
    const n = plan.ids.length;
    const window = Math.min(15, n);
    const c1Same = c1.format_anomalies.status === 'OK' && sameList(plan.originalC1Order, c1.final_order);
    const c2Same = !c2.failure_reason && sameList(plan.originalC2Order, c2.final_order);
    const levelChanges = [];
    if (c1.format_anomalies.status === 'OK') {
      plan.ids.forEach((id) => {
        if (plan.originalRatings[id] !== c1.ratings[id]) {
          levelChanges.push({ video_id: id, from: plan.originalRatings[id], to: c1.ratings[id] });
        }
      });
    }
    const scoreDeltas = [];
    if (!c2.failure_reason) {
      const next = new Map(c2.relevance_scores.map((row) => [row.video_id, row.relevance_score]));
      plan.ids.forEach((id) => {
        const delta = next.get(id) - plan.originalScores.get(id);
        scoreDeltas.push(Math.abs(delta));
      });
    }
    summary.C1.push({
      query_id: plan.queryId,
      status: c1.format_anomalies.status,
      order_same: c1Same,
      top1_same: c1.format_anomalies.status === 'OK' && plan.originalC1Order[0] === c1.final_order[0],
      top_window_overlap: c1.format_anomalies.status === 'OK' ? overlap(plan.originalC1Order, c1.final_order, window) : null,
      level_changes: levelChanges,
      anomalies: c1.format_anomalies,
    });
    summary.C2.push({
      query_id: plan.queryId,
      status: c2.failure_reason ? 'FAILED' : 'OK',
      order_same: c2Same,
      top1_same: !c2.failure_reason && plan.originalC2Order[0] === c2.final_order[0],
      top_window_overlap: c2.failure_reason ? null : overlap(plan.originalC2Order, c2.final_order, window),
      mean_abs_score_drift: scoreDeltas.length ? scoreDeltas.reduce((sum, value) => sum + value, 0) / scoreDeltas.length : null,
      max_abs_score_drift: scoreDeltas.length ? Math.max(...scoreDeltas) : null,
    });
    [
      ['C1', plan.originalC1Order, c1.final_order],
      ['C2', plan.originalC2Order, c2.final_order],
    ].forEach(([arm, original, repeat]) => {
      const repeatRank = new Map(repeat.map((id, rank) => [id, rank + 1]));
      original.forEach((id, rank) => {
        rankRows.push([arm, plan.queryId, id, rank + 1, repeatRank.get(id) || '', repeatRank.has(id) ? repeatRank.get(id) - rank - 1 : '']);
      });
    });
  });
  return { summary, rankRows };
}

async function main() {
  const goldSha = sha256(fs.readFileSync(GOLD_FILE));
  if (goldSha !== GOLD_SHA) {
    console.error(`标准答案哈希不一致：${goldSha}`);
    process.exitCode = 2;
    return;
  }
  const systemPrompt = loadFrozenPrompt();
  if (sha256Text(systemPrompt) !== EXPECTED_SHA) {
    console.error('冻结 Prompt 哈希不一致');
    process.exitCode = 2;
    return;
  }
  const { plans, problems } = loadPlans(systemPrompt);
  const preflight = {
    complete: problems.length === 0,
    gold_sha256: goldSha,
    prompt_sha256: EXPECTED_SHA,
    queries: plans.map((plan) => ({
      query_id: plan.queryId,
      candidate_ids: plan.ids,
      historical_c1_input_sha256: plan.historicalInput,
      schema_sha256: plan.schemaSha,
      c1_request_body_sha256: plan.c1RequestSha,
      historical_c2_input_sha256: plan.c2HistoricalInput,
      c2_request_body_sha256: plan.c2RequestSha,
    })),
    problems,
  };
  writeJson(path.join(OUT_DIR, 'preflight.json'), preflight);
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exitCode = 2;
    return;
  }
  if (!process.env.TCB_ENV_ID || !process.env.TCB_API_KEY || !process.env.SILICONFLOW_API_KEY) {
    console.error('缺少模型网关凭证，已停止，未发出请求');
    process.exitCode = 2;
    return;
  }
  const c1Results = [];
  const c2Results = [];
  for (const plan of plans) {
    const c1 = await runC1(plan);
    writeJson(path.join(OUT_DIR, 'c1', `${plan.queryId}.json`), c1);
    c1Results.push(c1);
    if (c1.format_anomalies.reason === 'AUTH') break;
    const c2 = await runC2(plan, String(process.env.SILICONFLOW_API_KEY).trim());
    writeJson(path.join(OUT_DIR, 'c2', `${plan.queryId}.json`), c2);
    c2Results.push(c2);
    if (c2.http_status === 401 || c2.http_status === 403) break;
  }
  if (c1Results.length !== plans.length || c2Results.length !== plans.length) {
    console.error('部分请求因鉴权失败停止，未补调用');
    process.exitCode = 1;
    return;
  }
  const analysis = analyze(plans, c1Results, c2Results);
  const manifest = ['arm,query_id,file_path,file_sha256'];
  for (const arm of ['c1', 'c2']) {
    for (const queryId of QUERY_IDS) {
      const file = path.join(OUT_DIR, arm, `${queryId}.json`);
      manifest.push([arm.toUpperCase(), queryId, path.posix.join('eval/search/datasets/120data/hybrid/repetition-v2', arm, `${queryId}.json`), sha256(fs.readFileSync(file))].join(','));
    }
  }
  fs.writeFileSync(path.join(OUT_DIR, 'result-hashes.csv'), `\uFEFF${manifest.join('\r\n')}\r\n`);
  fs.writeFileSync(path.join(OUT_DIR, 'rank-changes.csv'), `\uFEFF${analysis.rankRows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`);
  writeJson(path.join(OUT_DIR, 'analysis.json'), analysis.summary);
  const c1Price = c1Results.reduce((sum, row) => sum + (typeof row.list_price_estimate_cny === 'number' ? row.list_price_estimate_cny : 0), 0);
  const c1Known = c1Results.filter((row) => typeof row.list_price_estimate_cny === 'number').length;
  const c2Input = c2Results.reduce((sum, row) => sum + (Number(row.input_tokens) || 0), 0);
  console.log(JSON.stringify({
    written: c1Results.length + c2Results.length,
    c1_ok: c1Results.filter((row) => row.format_anomalies.status === 'OK').length,
    c2_ok: c2Results.filter((row) => !row.failure_reason).length,
    c1_order_same: analysis.summary.C1.filter((row) => row.order_same).length,
    c2_order_same: analysis.summary.C2.filter((row) => row.order_same).length,
    c1_price_known: Number(c1Price.toFixed(6)),
    c1_priced_calls: c1Known,
    c2_input_tokens: c2Input,
  }, null, 2));
}

if (require.main === module) {
  Promise.resolve(main()).catch((error) => {
    console.error(String((error && error.message) || error).replace(/Bearer\s+\S+/gi, 'Bearer [redacted]'));
    process.exitCode = 1;
  });
}

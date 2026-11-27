'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
const { resolveTextModel } = require('../../../cloudfunctions/agent/lib/ai-runtime');
const { loadCollection } = require('./rag-baseline');
const { snapshotProblems } = require('./hybrid-fuse');
const { poolsFromResults, readTable } = require('./hybrid-pilot-select');
const { acceptRatings, programOrder, ratingSchema } = require('./hybrid-rerank-v21');
const { evalChat } = require('./hybrid-eval-chat');
const { messageText } = require('./hybrid-hy3-message');
const { writeCsv } = require('./rag-baseline');

const DATA_DIR = path.join(__dirname, '../datasets/120data');
const HYBRID_DIR = path.join(DATA_DIR, 'hybrid');
const QUERY_FILE = path.join(DATA_DIR, 'benchmark-queries_v14_finalized.csv');
const SNAPSHOT_FILE = path.join(DATA_DIR, 'baseline-v2/video-snapshot.csv');
const PROMPT_FILE = path.join(HYBRID_DIR, 'rerank-v2.1-pilot/prompt.json');
const OUT_DIR = path.join(HYBRID_DIR, 'rerank-v2.1-stability');
const EXPECTED_SHA = '459ac116450d47940ddbf5bace52936c827fecdecc8278a9c450f16c319af538';
const HELD_OUT = ['Q006', 'Q019', 'Q059'];
const SEED_LABEL = 'hqh-rerank-v2.1-stability-8';
const PARAMS = {
  model: 'hy3',
  temperature: 0,
  max_tokens: null,
  thinking: { type: 'disabled' },
  response_format: 'json_schema',
};

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function inputSha(systemPrompt, userMessage) {
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userMessage },
  ];
  return sha256(JSON.stringify({ messages, params: PARAMS }));
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(rows, label) {
  const seed = crypto.createHash('sha256').update(label).digest().readUInt32BE(0);
  const random = mulberry32(seed);
  const copy = rows.slice();
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    const held = copy[index];
    copy[index] = copy[swap];
    copy[swap] = held;
  }
  return copy;
}

function poolIds(keywordRows, ragRows, queryId) {
  const seen = new Set();
  const ids = [];
  for (const row of keywordRows.concat(ragRows)) {
    if (row.query_id !== queryId || !row.video_id || seen.has(row.video_id)) continue;
    seen.add(row.video_id);
    ids.push(row.video_id);
  }
  return ids.sort((left, right) => left.localeCompare(right));
}

function selectStabilityQueries(queries, keywordRows, ragRows) {
  const sizes = new Map(poolsFromResults(keywordRows, ragRows).map((row) => [row.query_id, row.pool]));
  const held = new Set(HELD_OUT);
  const eligible = [];
  let empty = 0;
  for (const query of queries) {
    if (query.expected_match !== 'Yes' || held.has(query.query_id)) continue;
    const pool = sizes.get(query.query_id) || 0;
    if (!pool) {
      empty += 1;
      continue;
    }
    eligible.push({
      query_id: query.query_id,
      query: query.query,
      query_type: query.query_type,
      pool,
      ids: poolIds(keywordRows, ragRows, query.query_id),
    });
  }
  eligible.sort((left, right) => left.pool - right.pool || left.query_id.localeCompare(right.query_id));
  const width = Math.floor(eligible.length / 4);
  const extra = eligible.length % 4;
  const strata = [];
  let cursor = 0;
  for (let index = 0; index < 4; index += 1) {
    const size = width + (index >= 4 - extra ? 1 : 0);
    strata.push(eligible.slice(cursor, cursor + size));
    cursor += size;
  }
  const selected = [];
  strata.forEach((rows, index) => {
    shuffle(rows, `${SEED_LABEL}:stratum-${index}`).slice(0, 2).forEach((row) => {
      selected.push(Object.assign({ stratum: index }, row));
    });
  });
  if (selected.length !== 8 || new Set(selected.map((row) => row.query_id)).size !== 8) {
    throw new Error('稳定性抽查没有抽出 8 条不同查询');
  }
  if (selected.some((row) => held.has(row.query_id) || !row.ids.length)) throw new Error('抽查样本包含排除查询或空候选');
  return { empty, eligible: eligible.length, strata, selected };
}

function candidatePayload(videosById, ids) {
  return ids.map((id) => {
    const video = videosById.get(id);
    if (!video) throw new Error(`候选 ${id} 不在已发布视频中，未调用模型`);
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

function loadPrompt() {
  const saved = JSON.parse(fs.readFileSync(PROMPT_FILE, 'utf8'));
  if (saved.prompt_sha256 !== EXPECTED_SHA || sha256(saved.system_prompt) !== EXPECTED_SHA) {
    throw new Error('rerank-v2.1 Prompt 哈希与冻结值不一致，未调用模型');
  }
  return saved.system_prompt;
}

async function callOnce(systemPrompt, userMessage, schema, ids) {
  const digest = inputSha(systemPrompt, userMessage);
  const mark = process.hrtime.bigint();
  let reply;
  try {
    reply = await evalChat({
      model: PARAMS.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ],
      temperature: PARAMS.temperature,
      thinking: PARAMS.thinking,
      response_format: schema,
      timeoutMs: 60000,
    });
  } catch (error) {
    return {
      status: 'FAILED',
      reason: (error && error.code) || 'UNAVAILABLE',
      json_ok: false,
      coverage: 0,
      ratings: {},
      missing: ids.slice(),
      extra: [],
      illegal: [],
      order: [],
      raw_content: '',
      error_excerpt: (error && error.excerpt) || '',
      input_sha256: digest,
      prompt_tokens: '',
      completion_tokens: '',
      latency_ms: Number((process.hrtime.bigint() - mark) / 1000000n),
      call_count: 1,
    };
  }
  const text = messageText(reply.message);
  const decision = acceptRatings(text, ids);
  return {
    status: decision.ok ? 'OK' : 'FAILED',
    reason: decision.ok ? '' : decision.code,
    json_ok: decision.jsonOk,
    coverage: decision.coverage,
    ratings: decision.ok ? decision.ratings : {},
    parsed_ratings: decision.parsedRatings || {},
    missing: decision.missing,
    extra: decision.extra,
    illegal: decision.illegal,
    order: decision.ok ? programOrder(ids, decision.ratings) : [],
    raw_content: text,
    response_model: reply.model || PARAMS.model,
    input_sha256: digest,
    prompt_tokens: reply.usage && reply.usage.input != null ? reply.usage.input : '',
    completion_tokens: reply.usage && reply.usage.output != null ? reply.usage.output : '',
    latency_ms: Number((process.hrtime.bigint() - mark) / 1000000n),
    call_count: 1,
  };
}

function sameRatings(left, right, ids) {
  return ids.every((id) => left[id] && left[id] === right[id]);
}

function queryDecision(runs, ids) {
  const ok = runs.filter((run) => run.status === 'OK');
  const changed = ok.length === 2 && !sameRatings(ok[0].ratings, ok[1].ratings, ids);
  const formatFailed = runs.some((run) => run.status !== 'OK');
  const agreed = ok.length === 2 ? ids.filter((id) => ok[0].ratings[id] === ok[1].ratings[id]).length : 0;
  return {
    changed,
    formatFailed,
    flagged: changed || formatFailed,
    agreed,
    comparable: ok.length === 2 ? ids.length : 0,
  };
}

function report(payload) {
  const calls = payload.queries.reduce((rows, query) => rows.concat(query.runs), []);
  const okCalls = calls.filter((run) => run.status === 'OK').length;
  const transportFailed = calls.filter((run) => run.status !== 'OK' && !run.raw_content).length;
  const agreed = payload.queries.reduce((sum, query) => sum + query.decision.agreed, 0);
  const comparable = payload.queries.reduce((sum, query) => sum + query.decision.comparable, 0);
  const flagged = payload.queries.filter((query) => query.decision.flagged);
  const passed = flagged.length <= 2;
  const lines = [
    '# rerank-v2.1 扩大稳定性抽查',
    '',
    '样本从剩余有答案查询中按候选池规模排序后分成 4 层，每层用固定种子抽取 2 条。Q006、Q019、Q059 不进入样本。候选池为空的有答案查询不进入样本。人工等级没有参与抽样，也没有传给模型。',
    `Prompt SHA-256 \`${EXPECTED_SHA}\`。每条查询先调用一次，再原样发送同一份 System Prompt、User Message、候选顺序、JSON Schema 和请求参数。失败不重试，不补评分。`,
    '',
    `有答案查询排除 3 条已测查询后，空候选 ${payload.selection.empty} 条，可抽取 ${payload.selection.eligible} 条。`,
    '',
    '| 查询 | 层 | 候选数 | 两次评分相同 | 一致评分 | 格式或调用失败 | 计入验收 |',
    '| --- | ---: | ---: | --- | ---: | --- | --- |',
  ];
  for (const query of payload.queries) {
    const agreement = query.decision.comparable ? `${query.decision.agreed}/${query.decision.comparable}` : '';
    lines.push(`| ${query.query_id} ${query.query} | ${query.stratum} | ${query.ids.length} | ${query.decision.comparable ? (query.decision.changed ? '否' : '是') : ''} | ${agreement} | ${query.decision.formatFailed ? '是' : '否'} | ${query.decision.flagged ? '是' : '否'} |`);
  }
  lines.push('');
  lines.push(`查询级评分或格式问题 ${flagged.length}/8。验收标准是不超过 2 条：${passed ? '达到' : '未达到'}。`);
  lines.push(`全部可比候选的评分一致率 ${comparable ? (agreed / comparable).toFixed(6) : ''}（${agreed}/${comparable}）。`);
  lines.push(`JSON 完整率 ${(okCalls / calls.length).toFixed(6)}（${okCalls}/${calls.length}）。`);
  lines.push(`模型调用失败率 ${(transportFailed / calls.length).toFixed(6)}（${transportFailed}/${calls.length}）。这里只计超时、鉴权、网关和 Schema 拒绝，不含已返回但评分不完整的响应。`);
  lines.push(`输入哈希一致的查询 ${payload.queries.filter((query) => query.hash_consistent).length}/8。`);
  lines.push('');
  if (passed) {
    lines.push('达到验收标准。rerank-v2.1 可以冻结，不再修改 Prompt，不再为这 8 条或原先 3 条继续调模型。正式实验另行启动。');
  } else {
    const engineering = flagged.filter((query) => query.decision.formatFailed && !query.decision.changed);
    lines.push(engineering.length
      ? '未达到验收标准。存在格式或调用失败，先核对是否为请求构造错误。评分不一致且两次请求哈希相同的查询，视为模型波动，不再据此修改 Prompt。'
      : '未达到验收标准。两次请求的输入哈希一致，评分差异来自模型波动，不是候选或 Prompt 被改写。保留本次结果，不再调整 Prompt 或更换模型。');
  }
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const selection = selectStabilityQueries(
    readTable(QUERY_FILE),
    readTable(path.join(HYBRID_DIR, 'keyword-results.csv')),
    readTable(path.join(HYBRID_DIR, 'rag-results.csv')),
  );
  const again = selectStabilityQueries(
    readTable(QUERY_FILE),
    readTable(path.join(HYBRID_DIR, 'keyword-results.csv')),
    readTable(path.join(HYBRID_DIR, 'rag-results.csv')),
  );
  if (JSON.stringify(selection.selected.map((row) => row.query_id)) !== JSON.stringify(again.selected.map((row) => row.query_id))) {
    throw new Error('抽查样本不稳定，未调用模型');
  }
  console.log(JSON.stringify({
    selected: selection.selected.map((row) => ({ query_id: row.query_id, stratum: row.stratum, pool: row.pool })),
    empty: selection.empty,
    eligible: selection.eligible,
  }));
  const missing = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY', 'TCB_API_KEY']
    .filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    console.error(`缺少云开发凭据：${missing.join('、')}。样本已确定，未调用模型，未写入结果。`);
    process.exitCode = 1;
    return;
  }
  if (fs.existsSync(OUT_DIR) && fs.readdirSync(OUT_DIR).length) {
    console.error(`结果目录已存在：${OUT_DIR}。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const systemPrompt = loadPrompt();
  const app = cloudbase.init({
    env: String(process.env.TCB_ENV_ID).trim(),
    secretId: String(process.env.TCB_SECRET_ID).trim(),
    secretKey: String(process.env.TCB_SECRET_KEY).trim(),
  });
  const db = app.database();
  const videos = await loadCollection(db, 'videos', { status: 'published' });
  const problems = snapshotProblems(readTable(SNAPSHOT_FILE), videos);
  if (problems.length) {
    console.error(`视频快照不一致 ${problems.length} 条。未调用模型，未写入结果。`);
    process.exitCode = 2;
    return;
  }
  const config = await db.collection('admin_config').doc('agent_models').get();
  const model = resolveTextModel({ place: 'video_search', stored: config && config.data, env: process.env });
  if (model !== 'hy3') {
    console.error(`video_search 解析为 ${model}，与 hy3 不同。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const videosById = new Map(videos.map((video) => [String(video._id), video]));
  const prepared = selection.selected.map((sample) => {
    const candidates = candidatePayload(videosById, sample.ids);
    return Object.assign({}, sample, {
      candidates,
      user_message: JSON.stringify({ query: sample.query, candidates }),
      schema: ratingSchema(sample.ids),
    });
  });
  const queries = [];
  for (const sample of prepared) {
    const userMessage = sample.user_message;
    const first = await callOnce(systemPrompt, userMessage, sample.schema, sample.ids);
    const second = await callOnce(systemPrompt, userMessage, sample.schema, sample.ids);
    const runs = [Object.assign({ run: 1 }, first), Object.assign({ run: 2 }, second)];
    const hashConsistent = runs.every((run) => run.input_sha256 === inputSha(systemPrompt, userMessage));
    if (!hashConsistent) throw new Error(`${sample.query_id} 的两次输入哈希不一致，已停止`);
    const item = {
      query_id: sample.query_id,
      query: sample.query,
      query_type: sample.query_type,
      stratum: sample.stratum,
      pool: sample.pool,
      ids: sample.ids,
      system_prompt: systemPrompt,
      user_message: userMessage,
      schema: sample.schema,
      runs,
      hash_consistent: hashConsistent,
      decision: queryDecision(runs, sample.ids),
    };
    queries.push(item);
    console.log(JSON.stringify({
      query_id: sample.query_id,
      flagged: item.decision.flagged,
      runs: runs.map((run) => ({ run: run.run, status: run.status, reason: run.reason, coverage: run.coverage, input_sha256: run.input_sha256 })),
    }));
  }
  const payload = {
    prompt_sha256: EXPECTED_SHA,
    seed_label: SEED_LABEL,
    selection: {
      empty: selection.empty,
      eligible: selection.eligible,
      selected: selection.selected.map((row) => ({ query_id: row.query_id, stratum: row.stratum, pool: row.pool })),
    },
    queries,
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'stability-details.json'), JSON.stringify(payload, null, 2), 'utf8');
  const ratingRows = [];
  for (const query of queries) {
    for (const run of query.runs) {
      query.ids.forEach((videoId, index) => ratingRows.push({
        query_id: query.query_id,
        run: run.run,
        video_id: videoId,
        input_position: index + 1,
        rating: run.status === 'OK' ? run.ratings[videoId] : '',
        status: run.status,
        input_sha256: run.input_sha256,
      }));
    }
  }
  writeCsv(path.join(OUT_DIR, 'stability-ratings.csv'), ['query_id', 'run', 'video_id', 'input_position', 'rating', 'status', 'input_sha256'], ratingRows);
  fs.writeFileSync(path.join(OUT_DIR, 'stability-report.md'), report(payload), 'utf8');
  const flagged = queries.filter((query) => query.decision.flagged).length;
  console.log(JSON.stringify({ complete: true, flagged, passed: flagged <= 2, results: OUT_DIR }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.stack ? error.stack : 'hybrid_rerank_v21_stability_failed');
    process.exitCode = 1;
  });
}

module.exports = { selectStabilityQueries };

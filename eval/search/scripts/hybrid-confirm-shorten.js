'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { VIDEO_SEARCH_SYSTEM, VIDEO_SEARCH_TOOL } = require('../../../cloudfunctions/agent/lib/videoSearchLane');
const { contentHash } = require('../../../cloudfunctions/catalog/lib/videoContentHash');
const { buildSearchBlob } = require('../../../cloudfunctions/search/lib/keywordSearch');
const { findVideos } = require('../../../cloudfunctions/search/lib/findVideos');
const { loadTables } = require('./rag-baseline');
const { readTable } = require('./hybrid-pilot-select');
const { fuseQuery } = require('./hybrid-threshold-scan');
const { listPriceCny, scoreArm } = require('./hybrid-official-common');
const { classifyFinalArray, parseRecallIds } = require('./hybrid-llm');
const { elapsedMs, openLedger } = require('./hybrid-timing-ledger');

const HYBRID = path.join(__dirname, '../datasets/120data/hybrid');
const OUT_DIR = path.join(HYBRID, 'confirm-shorten');
const MODEL = 'hy3';
const MAX_CALLS = 3;
const WINDOW = 15;
const SAMPLES = [
  { queryId: 'Q075', round: 1, remainingMs: 14538 },
  { queryId: 'Q075', round: 2, remainingMs: 16419 },
  { queryId: 'Q043', round: 2, remainingMs: null },
];

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function safeError(error) {
  return String((error && error.message) || error).replace(/[A-Za-z0-9+/=_-]{24,}/g, '[redacted]').slice(0, 180);
}

function timeOf(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  if (value && typeof value === 'object') {
    if (value.$date != null) return timeOf(value.$date);
    if (typeof value.getTime === 'function') {
      const time = value.getTime();
      if (Number.isFinite(time)) return time;
    }
  }
  if (typeof value === 'string' && value.trim()) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) return asNumber;
  }
  return 0;
}

function textList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item == null ? '' : item));
}

function slimVideo(doc) {
  const entities = doc && doc.entities && typeof doc.entities === 'object' ? doc.entities : {};
  return {
    _id: String(doc && doc._id || ''),
    status: String(doc && doc.status || ''),
    contentHash: String(doc && doc.contentHash || ''),
    publishedAt: timeOf(doc && doc.publishedAt),
    title: String(doc && doc.title || ''),
    intro: String(doc && doc.intro || ''),
    searchAbstract: String(doc && doc.searchAbstract || ''),
    transcript: String(doc && doc.transcript || ''),
    transcriptSegments: Array.isArray(doc && doc.transcriptSegments)
      ? doc.transcriptSegments.map((item) => ({ text: String(item && item.text || '') }))
      : [],
    brandName: String(doc && doc.brandName || ''),
    brandId: String(doc && doc.brandId || ''),
    modelName: String(doc && doc.modelName || ''),
    tags: Array.isArray(doc && doc.tags) ? textList(doc.tags) : String(doc && doc.tags || ''),
    coverFileId: String(doc && doc.coverFileId || ''),
    entities: Array.isArray(doc && doc.entities)
      ? textList(doc.entities)
      : {
        models: textList(entities.models),
        actions: textList(entities.actions),
        menus: textList(entities.menus),
        aliases: textList(entities.aliases),
      },
    searchBlob: doc && doc.searchBlob == null ? null : String(doc.searchBlob),
  };
}

function loadSnapshot() {
  const rows = readTable(path.join(__dirname, '../datasets/120data/baseline-v2/video-snapshot.csv'));
  const byId = new Map();
  const ids = [];
  for (const row of rows) {
    if (!row.video_id || byId.has(row.video_id)) continue;
    byId.set(row.video_id, row);
    ids.push(row.video_id);
  }
  return { ids, byId };
}

function loadRun(sample) {
  const file = path.join(HYBRID, 'recall-retest/runs', `${sample.queryId}-r${sample.round}.json`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function confirmationTurn(run) {
  return (run.turns || []).find((turn) => turn.turn === 2) || null;
}

function enteredConfirmation(run) {
  const turn = confirmationTurn(run);
  const calls = Array.isArray(run.tool_queries) ? run.tool_queries : [];
  if (!turn || !Number.isFinite(Number(turn.remaining_ms)) || Number(turn.remaining_ms) <= 0) return false;
  if (calls.length !== MAX_CALLS) return false;
  if (calls.some((call) => call.executed !== true)) return false;
  return (run.turns || []).some((item) => item.turn === 1 && item.outcome === 'OK');
}

function laneHits(pack, queryId) {
  const keyword = (pack.keywordByQuery.get(queryId) || []).map((hit) => ({
    video_id: String(hit.video_id),
    rank: Number(hit.rank),
    video_title: hit.video_title || '',
  }));
  const vector = (pack.ragByQuery.get(queryId) || []).map((hit) => ({
    video_id: String(hit.video_id),
    rank: Number(hit.rank),
    video_title: hit.video_title || '',
  }));
  return { keyword, vector };
}

function emptyLaneOrder(pack, queryId) {
  const lanes = laneHits(pack, queryId);
  return fuseQuery(lanes.keyword, lanes.vector, []).slice(0, WINDOW);
}

function requestBody(messages) {
  return {
    model: MODEL,
    messages,
    stream: false,
    tools: [VIDEO_SEARCH_TOOL],
    tool_choice: 'none',
  };
}

function constructedCall(queryId, round, index, toolQuery) {
  return {
    id: `constructed-${queryId}-r${round}-${index + 1}`,
    type: 'function',
    function: {
      name: 'find_videos',
      arguments: JSON.stringify({ query: toolQuery }),
    },
  };
}

function buildMessages(spec) {
  const calls = spec.calls.map((call, index) => ({
    toolCall: constructedCall(spec.queryId, spec.round, index, call.query),
    query: call.query,
    cards: call.cards,
  }));
  const full = [
    { role: 'system', content: VIDEO_SEARCH_SYSTEM },
    { role: 'user', content: spec.queryText },
    {
      role: 'assistant',
      content: '',
      tool_calls: calls.map((call) => call.toolCall),
    },
  ];
  for (const call of calls) {
    full.push({
      role: 'tool',
      tool_call_id: call.toolCall.id,
      content: JSON.stringify({ cards: call.cards }),
    });
  }
  const short = [
    { role: 'system', content: VIDEO_SEARCH_SYSTEM },
    { role: 'user', content: spec.queryText },
    {
      role: 'user',
      content: JSON.stringify({
        returned_calls: calls.map((call) => ({ query: call.query, cards: call.cards })),
      }),
    },
  ];
  return { full, short };
}

function protocolProblems(messages) {
  const problems = [];
  const unanswered = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || !['system', 'user', 'assistant', 'tool'].includes(message.role)) {
      problems.push('消息角色无效');
      continue;
    }
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
    const responses = [];
    for (let cursor = index + 1; cursor < messages.length; cursor += 1) {
      const next = messages[cursor];
      if (next.role === 'assistant' || next.role === 'user') break;
      if (next.role === 'tool') responses.push(next.tool_call_id);
    }
    for (const call of message.tool_calls) {
      if (!responses.includes(call && call.id)) unanswered.push((call && call.id) || '');
    }
  }
  if (unanswered.length) problems.push('工具调用没有对应响应');
  return problems;
}

function idsInText(value) {
  return String(value).match(/[0-9a-f]{32}/g) || [];
}

function validateArm(body, spec) {
  const problems = [];
  if (body.model !== MODEL || body.stream !== false || body.tool_choice !== 'none') problems.push('请求参数不一致');
  if (JSON.stringify(body.tools) !== JSON.stringify([VIDEO_SEARCH_TOOL])) problems.push('工具定义不一致');
  if (!body.messages.length || body.messages[0].content !== VIDEO_SEARCH_SYSTEM) problems.push('系统要求不一致');
  if (!body.messages[1] || body.messages[1].role !== 'user' || body.messages[1].content !== spec.queryText) problems.push('用户原问不一致');
  problems.push(...protocolProblems(body.messages));
  const text = JSON.stringify(body.messages);
  for (const banned of ['final_grade', 'accepted_ids', 'tool_found', 'model_selected', 'gained_relevant', '标注', '目标视频']) {
    if (text.includes(banned)) problems.push(`输入含有 ${banned}`);
  }
  const cardPayload = JSON.stringify({
    returned_calls: spec.calls.map((call) => ({ query: call.query, cards: call.cards })),
  });
  const outside = [body.messages[0] && body.messages[0].content, body.messages[1] && body.messages[1].content];
  for (const message of body.messages.slice(2)) {
    if (message.role === 'tool') continue;
    if (message.role === 'user') {
      if (message.content !== cardPayload) outside.push(message.content);
      continue;
    }
    outside.push(message.content || '');
    for (const call of message.tool_calls || []) {
      outside.push(call.id || '');
      let args = (call.function && call.function.arguments) || '';
      for (const item of spec.calls) args = args.split(item.query).join('');
      outside.push(args);
    }
  }
  for (const id of idsInText(outside.join('\n'))) {
    problems.push(`输入出现卡片以外的编号 ${id}`);
  }
  return problems;
}

function cardsFromFull(messages) {
  return messages.filter((message) => message.role === 'tool').map((message) => JSON.parse(message.content).cards);
}

function cardsFromShort(messages) {
  const payload = JSON.parse(messages[2].content);
  return payload.returned_calls.map((call) => call.cards);
}

function sameCards(full, short) {
  return JSON.stringify(cardsFromFull(full)) === JSON.stringify(cardsFromShort(short));
}

function replayCalls(videos, toolQueries) {
  return toolQueries.map((call) => ({
    query: call.query,
    executed: call.executed === true,
    cards: findVideos(videos, call.query, []),
  }));
}

function replayProblem(saved, replayed) {
  if (!Array.isArray(saved) || saved.length !== replayed.length) return '工具调用次数不一致';
  for (let index = 0; index < saved.length; index += 1) {
    if (saved[index].query !== replayed[index].query) return `第 ${index + 1} 个工具词不一致`;
    if (saved[index].executed !== true || replayed[index].executed !== true) return `第 ${index + 1} 个调用不是已执行`;
    const savedIds = (saved[index].video_ids || []).map((id) => String(id));
    const replayIds = replayed[index].cards.map((card) => String(card.id));
    if (savedIds.join('\n') !== replayIds.join('\n')) return `第 ${index + 1} 个调用的卡片编号或顺序不一致`;
  }
  return '';
}

function targetProblem(run, replayed) {
  const found = new Set();
  for (const call of replayed) {
    for (const card of call.cards) found.add(String(card.id));
  }
  for (const target of run.targets || []) {
    const present = found.has(String(target.video_id));
    if (Boolean(target.tool_found) !== present) {
      return `目标 ${target.video_id} 的出现情况与原记录不一致`;
    }
  }
  return '';
}

function fieldNotes(videos, cards) {
  const byId = new Map(videos.map((video) => [video._id, video]));
  const outside = [];
  const seen = new Set();
  for (const card of cards) {
    if (seen.has(card.id)) continue;
    seen.add(card.id);
    const video = byId.get(card.id);
    if (card.brandId) outside.push(`${card.id} 的 brandId 不在内容哈希内`);
    if (card.coverFileId) outside.push(`${card.id} 的 coverFileId 不在内容哈希内`);
    if (!String(video && video.intro || '').trim()) outside.push(`${card.id} 的 summary 不是 intro`);
  }
  return outside;
}

function publicCard(card) {
  return {
    id: card.id,
    title: card.title || '',
    brandName: card.brandName || '',
    brandId: card.brandId || '',
    modelName: card.modelName || '',
    tags: Array.isArray(card.tags) ? card.tags : [],
    summary: card.summary || '',
    coverFileId: card.coverFileId || '',
  };
}

function constructionNotes() {
  return {
    label: '当前核验快照上的新构造配对实验',
    assistant_content: '复测没有保存 assistant 正文。结构化工具调用在评测协议里写入空字符串，这里同样用空字符串。',
    tool_call_id: '历史接口编号没有保存。编号按 constructed-<查询>-r<轮次>-<序号> 新造，同一对两份请求使用同一批编号。',
    function_arguments: '历史 arguments 原文没有保存。工具参数只有 query，这里用 JSON.stringify({ query: 已记录的工具词 })。',
    reasoning_content: '评测协议不会把 reasoning_content 放进下一轮 messages，因此不构造。',
    short_history: '系统要求和第一条用户原问与完整历史组相同。第二条用户消息只放 returned_calls，按原调用顺序保留每次的工具词、卡片字段、内容和重复项。',
  };
}

function sendPlan(pairs) {
  const byKey = new Map(pairs.map((pair) => [`${pair.queryId}-r${pair.round}`, pair]));
  const order = [
    ['Q075', 1, 'full'],
    ['Q075', 1, 'short'],
    ['Q075', 2, 'short'],
    ['Q075', 2, 'full'],
    ['Q043', 2, 'full'],
    ['Q043', 2, 'short'],
  ];
  const steps = [];
  for (const [queryId, round, arm] of order) {
    if (!byKey.has(`${queryId}-r${round}`)) continue;
    steps.push({ query_id: queryId, round, arm, stage: `${queryId}:r${round}:${arm}` });
  }
  return steps;
}

function scoreEmpty(pack, sample, run) {
  const order = emptyLaneOrder(pack, sample.queryId);
  const query = pack.tables.queries.find((item) => item.query_id === sample.queryId);
  const gold = pack.tables.gold.get(sample.queryId) || [];
  const scored = scoreArm(query, order, gold, false);
  const targets = (run.targets || []).map((target) => ({
    video_id: target.video_id,
    in_empty_top15: order.includes(String(target.video_id)),
  }));
  return {
    query_id: sample.queryId,
    round: sample.round,
    keyword_ids: laneHits(pack, sample.queryId).keyword.map((hit) => hit.video_id),
    vector_ids: laneHits(pack, sample.queryId).vector.map((hit) => hit.video_id),
    empty_llm_top15: order,
    metrics: scored,
    targets,
    historical_accepted_ids: run.accepted_ids || [],
    historical_top15: run.top15 || [],
    historical_top15_first: (run.top15 || [])[0] || '',
    same_accepted_under_0600: fuseQuery(
      laneHits(pack, sample.queryId).keyword,
      laneHits(pack, sample.queryId).vector,
      run.accepted_ids || [],
    ).slice(0, WINDOW),
  };
}

function prepareLocal() {
  const tables = loadTables();
  const keyword = readTable(path.join(HYBRID, 'keyword-results.csv'));
  const rag = readTable(path.join(HYBRID, 'rag-results.csv'));
  const keywordByQuery = new Map();
  const ragByQuery = new Map();
  for (const row of keyword) {
    if (!row.video_id) continue;
    if (!keywordByQuery.has(row.query_id)) keywordByQuery.set(row.query_id, []);
    keywordByQuery.get(row.query_id).push(row);
  }
  for (const row of rag) {
    if (!row.video_id) continue;
    if (!ragByQuery.has(row.query_id)) ragByQuery.set(row.query_id, []);
    ragByQuery.get(row.query_id).push(row);
  }
  for (const rows of ragByQuery.values()) rows.sort((left, right) => Number(left.rank) - Number(right.rank));
  return { tables, keywordByQuery, ragByQuery };
}

function checkVideos(found, snapshot) {
  const problems = [];
  if (found.size !== snapshot.ids.length) problems.push(`读到 ${found.size} 条，快照是 ${snapshot.ids.length} 条`);
  for (const id of snapshot.ids) {
    const video = found.get(id);
    const expected = snapshot.byId.get(id);
    if (!video) {
      problems.push(`快照视频缺失 ${id}`);
      continue;
    }
    if (video.status !== 'published') problems.push(`不是已发布 ${id}`);
    if (contentHash(video) !== String(expected.content_hash || '')) problems.push(`内容哈希变化 ${id}`);
    if (video.publishedAt !== Number(expected.published_at)) problems.push(`上架时间变化 ${id}`);
    const rebuilt = buildSearchBlob(video);
    if (!video.searchBlob || video.searchBlob !== rebuilt) problems.push(`检索正文无法核验 ${id}`);
  }
  return problems;
}

async function readSnapshotVideos(ids) {
  const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
  const app = cloudbase.init({
    env: String(process.env.TCB_ENV_ID).trim(),
    secretId: String(process.env.TCB_SECRET_ID).trim(),
    secretKey: String(process.env.TCB_SECRET_KEY).trim(),
  });
  const db = app.database();
  const found = new Map();
  for (let offset = 0; offset < ids.length; offset += 10) {
    const batch = ids.slice(offset, offset + 10);
    const loaded = await db.collection('videos').where({ _id: db.command.in(batch) }).limit(10).get();
    for (const doc of (loaded && loaded.data) || []) {
      const slim = slimVideo(doc);
      if (!slim._id || found.has(slim._id)) throw new Error('只读结果出现空编号或重复编号');
      found.set(slim._id, slim);
    }
  }
  return found;
}

function playbackVideos(found) {
  return Array.from(found.values()).sort((left, right) => left._id.localeCompare(right._id));
}

function renderReport(summary) {
  const lines = [];
  lines.push('# 确认消息缩短预检');
  lines.push('');
  lines.push('这是当前核验快照上的新构造配对实验。历史确认请求正文没有保存。本轮没有发送模型请求。');
  lines.push('');
  lines.push('完整历史组按当前评测协议排列：系统要求、用户原问、一条含三个 `find_videos` 调用的 assistant 消息，以及三条 `{ cards }` 工具响应。`tool_choice` 为 `none`。');
  lines.push('');
  lines.push('简短确认组保留同一段系统要求和同一条用户原问。第三条消息改为用户消息，内容是 `returned_calls`，按原调用顺序放进同样的卡片。模型、`stream`、`tools`、`tool_choice` 和剩余时限不变。');
  lines.push('');
  lines.push('新构造的调用编号是 `constructed-<查询>-r<轮次>-<序号>`。assistant 正文用空字符串。`arguments` 用已记录工具词重新序列化。`reasoning_content` 本来就不会进入下一轮消息。');
  lines.push('');
  lines.push(`可运行样本 ${summary.runnable} 对。下一轮确认请求硬上限 ${summary.request_cap} 次。Embedding、Reranker 和完整主动召回均为 0。`);
  lines.push('');
  lines.push('费用按 hy3 列表价折算时，输入每百万 Token ¥1，输出每百万 Token ¥4。这三对还没有新请求的用量。Q075 两次历史确认都超时且没有 Token，Q043 第 2 轮那次历史确认是另一份未保存的请求体。因此这 6 次的预计费用标为未知，不是账单。');
  lines.push('');
  lines.push('计分使用冻结的 `0.600` 关键词名单、向量名单和 A 组 RRF。目标若已在双路 Top-15 里，即使被模型选中也不记为救回。可运行时把空名单参考写入 `reference-empty-llm.json`。');
  lines.push('');
  lines.push('| 样本 | 剩余时限 | 是否可运行 | 说明 |');
  lines.push('| --- | ---: | --- | --- |');
  for (const row of summary.samples) {
    lines.push(`| ${row.query_id} 第 ${row.round} 轮 | ${row.remaining_ms} | ${row.runnable ? '是' : '否'} | ${row.reason} |`);
  }
  lines.push('');
  if (summary.runnable) {
    lines.push('确认预算后的命令：');
    lines.push('');
    lines.push('```');
    lines.push('Set-Location F:\\HQHagent\\HQH');
    lines.push('node eval/search/scripts/hybrid-confirm-shorten.js --run --confirmed');
    lines.push('```');
    lines.push('');
    lines.push('请求串行。Q075 第 1 轮先完整历史、后简短确认；第 2 轮对调。Q043 第 2 轮先完整历史、后简短确认。超时和中断占用预算，不补发。');
  }
  return lines.join('\n');
}

async function prepare() {
  const pack = prepareLocal();
  const snapshot = loadSnapshot();
  const loaded = SAMPLES.map((sample) => {
    const run = loadRun(sample);
    const turn = confirmationTurn(run);
    const remaining = turn ? Number(turn.remaining_ms) : null;
    const query = pack.tables.queries.find((item) => item.query_id === sample.queryId);
    return { sample, run, remaining, queryText: query ? query.query : '' };
  });
  for (const item of loaded) {
    if (item.sample.remainingMs != null && item.remaining !== item.sample.remainingMs) {
      throw new Error(`${item.sample.queryId} 第 ${item.sample.round} 轮剩余时限与记录不一致`);
    }
    if (!item.queryText) throw new Error(`${item.sample.queryId} 缺少原问`);
  }
  const references = loaded.map((item) => scoreEmpty(pack, item.sample, item.run));
  const missing = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY'].filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    console.error('当前终端没有云端只读凭证。请在已有凭证的终端运行：');
    console.error('Set-Location F:\\HQHagent\\HQH');
    console.error('node eval/search/scripts/hybrid-confirm-shorten.js');
    process.exitCode = 2;
    return;
  }
  console.log(`正在只读快照中的 ${snapshot.ids.length} 个视频，只取重建卡片所需字段。不写数据库，不调用模型。`);
  const found = await readSnapshotVideos(snapshot.ids);
  const videoProblems = checkVideos(found, snapshot);
  if (videoProblems.length) {
    const summary = {
      runnable: 0,
      request_cap: 0,
      stopped: true,
      samples: loaded.map((item) => ({
        query_id: item.sample.queryId,
        round: item.sample.round,
        remaining_ms: item.remaining,
        runnable: false,
        reason: '快照视频无法核验，两对 Q075 都未构造',
      })),
    };
    writeJson(path.join(OUT_DIR, 'summary.json'), { video_problems: videoProblems.slice(0, 8), samples: summary.samples });
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, 'report.md'), `${renderReport(summary)}\n`);
    console.error(videoProblems.slice(0, 8).join('；'));
    process.exitCode = 2;
    return;
  }
  const videos = playbackVideos(found);
  const pairs = [];
  const sampleRows = [];
  for (const item of loaded) {
    const base = {
      query_id: item.sample.queryId,
      round: item.sample.round,
      remaining_ms: item.remaining,
      runnable: false,
    };
    if (!enteredConfirmation(item.run)) {
      sampleRows.push(Object.assign(base, { reason: '原记录没有进入最终选片' }));
      continue;
    }
    const replayed = replayCalls(videos, item.run.tool_queries);
    const problem = replayProblem(item.run.tool_queries, replayed) || targetProblem(item.run, replayed);
    if (problem) {
      sampleRows.push(Object.assign(base, { reason: problem }));
      continue;
    }
    const calls = replayed.map((call) => ({
      query: call.query,
      cards: call.cards.map(publicCard),
    }));
    const annotated = replayed.flatMap((call) => call.cards);
    const messages = buildMessages({
      queryId: item.sample.queryId,
      round: item.sample.round,
      queryText: item.queryText,
      calls,
    });
    if (!sameCards(messages.full, messages.short)) {
      sampleRows.push(Object.assign(base, { reason: '两份请求的卡片不一致' }));
      continue;
    }
    const built = {};
    let armProblem = '';
    for (const arm of ['full', 'short']) {
      const body = requestBody(messages[arm]);
      const foundProblems = validateArm(body, { queryText: item.queryText, calls });
      if (foundProblems.length) {
        armProblem = foundProblems.join('；');
        break;
      }
      built[arm] = {
        query_id: item.sample.queryId,
        round: item.sample.round,
        arm,
        timeout_ms: item.remaining,
        input_sha256: sha256(JSON.stringify(body)),
        body,
      };
    }
    if (armProblem) {
      sampleRows.push(Object.assign(base, { reason: armProblem }));
      continue;
    }
    pairs.push({
      queryId: item.sample.queryId,
      round: item.sample.round,
      remaining: item.remaining,
      calls,
      notes: fieldNotes(videos, annotated),
      built,
    });
    sampleRows.push(Object.assign(base, { runnable: true, reason: '卡片编号、顺序和目标出现情况与原记录一致' }));
  }
  const q075 = pairs.filter((pair) => pair.queryId === 'Q075');
  if (!q075.length) {
    const summary = { runnable: 0, request_cap: 0, stopped: true, samples: sampleRows };
    writeJson(path.join(OUT_DIR, 'summary.json'), summary);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, 'report.md'), `${renderReport(summary)}\n`);
    console.log(JSON.stringify({ runnable: 0, request_cap: 0, stopped: true }));
    process.exitCode = 2;
    return;
  }
  for (const pair of pairs) {
    writeJson(path.join(OUT_DIR, 'cards', `${pair.queryId}-r${pair.round}.json`), {
      query_id: pair.queryId,
      round: pair.round,
      calls: pair.calls,
      outside_hash: pair.notes,
    });
    for (const arm of ['full', 'short']) {
      writeJson(path.join(OUT_DIR, 'inputs', `${pair.queryId}-r${pair.round}-${arm}.json`), pair.built[arm]);
    }
  }
  const steps = sendPlan(pairs);
  const summary = {
    label: '当前核验快照上的新构造配对实验',
    model_calls_sent: 0,
    runnable: pairs.length,
    request_cap: pairs.length * 2,
    embedding_calls: 0,
    reranker_calls: 0,
    recall_reruns: 0,
    list_price_cny: null,
    price_basis: 'hy3 输入 ¥1/百万 Token，输出 ¥4/百万 Token。新请求尚无用量，费用未知，不是账单。',
    auto_retry: false,
    samples: sampleRows,
    send_order: steps,
    notes: constructionNotes(),
  };
  writeJson(path.join(OUT_DIR, 'reference-empty-llm.json'), {
    threshold: '0.600',
    top_k: 30,
    source: 'keyword-results.csv + rag-results.csv + A 组 RRF',
    queries: references,
  });
  writeJson(path.join(OUT_DIR, 'summary.json'), summary);
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), `${renderReport(summary)}\n`);
  console.log(JSON.stringify({
    runnable: summary.runnable,
    request_cap: summary.request_cap,
    samples: sampleRows.map((row) => ({
      id: `${row.query_id}-r${row.round}`,
      runnable: row.runnable,
      remaining_ms: row.remaining_ms,
    })),
  }));
}

function acceptSaved(text, calls) {
  const cardById = {};
  for (const call of calls) {
    for (const card of call.cards) {
      if (card && card.id) cardById[String(card.id)] = card;
    }
  }
  const parsed = parseRecallIds(text);
  if (!parsed.jsonOk) return { status: 'FAILED', reason: 'FINAL_FORMAT', accepted: [] };
  const decision = classifyFinalArray(parsed.order, cardById);
  return {
    status: decision.reason === 'OK_EMPTY' || decision.reason === 'OK_NONEMPTY' ? 'OK' : 'FAILED',
    reason: decision.reason,
    accepted: decision.reason === 'OK_NONEMPTY' ? decision.accepted : [],
  };
}

async function postConfirm(body, timeoutMs) {
  let response;
  try {
    response = await fetch(`https://${String(process.env.TCB_ENV_ID).trim()}.api.tcloudbasegateway.com/v1/ai/cloudbase/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${String(process.env.TCB_API_KEY).trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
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
  if (response.status < 200 || response.status >= 300 || !parsed || !parsed.choices || !parsed.choices[0] || !parsed.choices[0].message) {
    const wrapped = new Error('UNAVAILABLE');
    wrapped.code = 'UNAVAILABLE';
    throw wrapped;
  }
  const usage = parsed.usage || {};
  return {
    message: parsed.choices[0].message,
    usage: {
      input: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : null,
      output: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : null,
    },
    request_id: parsed.id || parsed.request_id || response.headers.get('x-request-id') || null,
  };
}

async function runConfirmed() {
  if (!process.argv.includes('--confirmed')) {
    console.error('预算尚未确认。预检命令不带 --run。');
    process.exitCode = 2;
    return;
  }
  const summary = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'summary.json'), 'utf8'));
  if (!summary.request_cap) {
    console.error('没有可运行样本。');
    process.exitCode = 2;
    return;
  }
  const missing = ['TCB_ENV_ID', 'TCB_API_KEY'].filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    console.error('当前终端没有模型凭证。请在已有凭证的终端运行确认后的命令。');
    process.exitCode = 2;
    return;
  }
  const ledger = openLedger(path.join(OUT_DIR, 'attempt-ledger.json'), { confirm: summary.request_cap });
  for (const step of summary.send_order) {
    const input = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'inputs', `${step.query_id}-r${step.round}-${step.arm}.json`), 'utf8'));
    const gate = ledger.begin({ query_id: step.query_id, stage: step.stage, kind: 'confirm' });
    if (gate.action === 'skip') continue;
    if (gate.action !== 'send') {
      console.error(`${step.stage} 已占用预算，不补发。`);
      process.exitCode = 2;
      return;
    }
    const started = process.hrtime.bigint();
    try {
      const reply = await postConfirm(input.body, input.timeout_ms);
      ledger.finish(gate.attempt.id, {
        status: 'completed',
        latency_ms: elapsedMs(started),
        request_id: reply.request_id,
        input_tokens: reply.usage.input,
        output_tokens: reply.usage.output,
        list_price_cny: listPriceCny(reply.usage.input, reply.usage.output),
      });
      const cards = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'cards', `${step.query_id}-r${step.round}.json`), 'utf8'));
      const content = reply.message && typeof reply.message.content === 'string' ? reply.message.content : '';
      const judged = acceptSaved(content, cards.calls);
      writeJson(path.join(OUT_DIR, 'results', `${step.stage.replace(/:/g, '-')}.json`), {
        query_id: step.query_id,
        round: step.round,
        arm: step.arm,
        timed_out: false,
        latency_ms: elapsedMs(started),
        content,
        judged,
      });
    } catch (error) {
      const code = (error && error.code) || 'UNAVAILABLE';
      ledger.finish(gate.attempt.id, {
        status: code === 'TIMEOUT' ? 'timeout' : 'failed',
        latency_ms: elapsedMs(started),
        request_id: null,
        input_tokens: null,
        output_tokens: null,
        list_price_cny: null,
      });
      writeJson(path.join(OUT_DIR, 'results', `${step.stage.replace(/:/g, '-')}.json`), {
        query_id: step.query_id,
        round: step.round,
        arm: step.arm,
        timed_out: code === 'TIMEOUT',
        latency_ms: elapsedMs(started),
        failure: code,
      });
    }
  }
}

async function main() {
  try {
    if (process.argv.includes('--run')) await runConfirmed();
    else await prepare();
  } catch (error) {
    console.error(safeError(error));
    process.exitCode = 2;
  }
}

module.exports = {
  MAX_CALLS,
  buildMessages,
  cardsFromFull,
  cardsFromShort,
  emptyLaneOrder,
  enteredConfirmation,
  prepareLocal,
  replayProblem,
  requestBody,
  sameCards,
  sendPlan,
  validateArm,
};

if (require.main === module) main();

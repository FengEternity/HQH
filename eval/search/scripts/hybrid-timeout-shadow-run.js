'use strict';

const fs = require('fs');
const path = require('path');
const { resolveTextModel } = require('../../../cloudfunctions/agent/lib/ai-runtime');
const { findVideos } = require('../../../cloudfunctions/search/lib/findVideos');
const { snapshotProblems } = require('./hybrid-fuse');
const { readTable } = require('./hybrid-pilot-select');
const { liveHy3 } = require('./hybrid-recall-retest');
const { runEvalRecall } = require('./hybrid-recall-loop');
const { listPriceCny } = require('./hybrid-official-common');
const { loadCollection, loadTables } = require('./rag-baseline');
const { elapsedMs, openLedger } = require('./hybrid-timing-ledger');
const {
  BUDGET_MS,
  KNOWN_UNRELATED,
  MAX_CALLS,
  REQUEST_CAP,
  appearingOpinions,
  decisionTable,
  observe,
} = require('./hybrid-timeout-shadow');

const HYBRID = path.join(__dirname, '../datasets/120data/hybrid');
const OUT_DIR = path.join(HYBRID, 'timeout-shadow-run');
const SNAPSHOT = path.join(__dirname, '../datasets/120data/baseline-v2/video-snapshot.csv');

function fixed(value) {
  return value == null ? '空' : Number(value).toFixed(6);
}

function bindChat(ledger, queryId, transport) {
  let seq = 0;
  return async function chat(input) {
    seq += 1;
    const gate = ledger.begin({
      query_id: queryId,
      stage: `${queryId}:r1:${seq}`,
      kind: 'recall',
    });
    if (gate.action !== 'send') {
      const blocked = new Error(gate.action === 'budget_exhausted' ? 'BUDGET' : 'PENDING_ATTEMPT');
      blocked.code = blocked.message;
      throw blocked;
    }
    const started = process.hrtime.bigint();
    try {
      const reply = await transport(input);
      const inputTokens = reply && reply.usage && typeof reply.usage.input === 'number' ? reply.usage.input : null;
      const outputTokens = reply && reply.usage && typeof reply.usage.output === 'number' ? reply.usage.output : null;
      ledger.finish(gate.attempt.id, {
        status: 'completed',
        latency_ms: elapsedMs(started),
        request_id: (reply && reply.request_id) || null,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        list_price_cny: listPriceCny(inputTokens, outputTokens),
      });
      return reply;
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
      if (error && error.code) throw error;
      const wrapped = new Error(code);
      wrapped.code = code;
      throw wrapped;
    }
  };
}

function laneMap(rows) {
  const byQuery = new Map();
  for (const row of rows) {
    if (!row.video_id) continue;
    if (!byQuery.has(row.query_id)) byQuery.set(row.query_id, []);
    byQuery.get(row.query_id).push({
      video_id: String(row.video_id),
      video_title: row.video_title || '',
      rank: Number(row.rank),
    });
  }
  for (const list of byQuery.values()) list.sort((left, right) => left.rank - right.rank);
  return byQuery;
}

function reportText(table, opinions, stopped) {
  const lines = [];
  lines.push('# 超时回退影子试运行');
  lines.push('');
  lines.push('入口是 `runEvalRecall`。对照和回退使用同一次主动召回轨迹，关键词和向量用冻结的 0.600 / Top-30 名单。小程序现行处理不同：确认超时但已有卡片时，全部卡片编号参加合并，不是空名单。');
  lines.push('');
  if (stopped) lines.push(`窗口未完成：${stopped}。`);
  lines.push('');
  lines.push('## 108 条有答案查询');
  lines.push('');
  lines.push('| 组 | Recall@15 | Hit@10 | 非空覆盖 | Precision@Returned | 精确率有效分母 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
  for (const [name, arm] of [['对照', table.control], ['回退', table.shadow]]) {
    lines.push(`| ${name} | ${fixed(arm.recall_at_15)} | ${fixed(arm.hit_at_10)} | ${arm.nonempty}/${arm.queries} | ${fixed(arm.precision_returned)} | ${arm.precision_defined} |`);
  }
  lines.push('');
  lines.push(`两组最终返回都非空的查询有 ${table.both_nonempty.queries} 条。这同一批的对照精确率 ${fixed(table.both_nonempty.control_precision)}，回退精确率 ${fixed(table.both_nonempty.shadow_precision)}。`);
  lines.push('');
  lines.push(`历史参照是正式 A 的 ${HISTORICAL(table)}。它不是这次对照，两次模型运行之间的波动不计为回退收益。`);
  lines.push('');
  lines.push('## 12 条无匹配查询');
  lines.push('');
  lines.push(`触发 ${table.no_match.triggered}，空变非空 ${table.no_match.empty_to_nonempty}，新增视频 ${table.no_match.added_videos}。`);
  if (table.no_match.triggered === 0) {
    lines.push('');
    lines.push('无匹配组触发为 0。按实记录，到窗口结束即停。');
  }
  lines.push('');
  lines.push('## 人工意见');
  lines.push('');
  lines.push('v16 仍按冻结标注计算。下列视频是此前对话中确认的不相关，只在本轮名单里再次出现时列出，不改精确率分子。');
  lines.push('');
  if (!opinions.length) {
    lines.push('本轮两份名单都没有再次出现这 5 对。');
  } else {
    lines.push('| 查询 | 视频 | 视频 ID | 意见 |');
    lines.push('| --- | --- | --- | --- |');
    for (const pair of opinions) {
      lines.push(`| ${pair.query_id} | ${pair.title} | ${pair.video_id} | ${pair.judgment} |`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function HISTORICAL(table) {
  return `${table.historical_reference.recall_at_15.toFixed(6)} / ${table.historical_reference.precision_returned.toFixed(6)}`;
}

function writeReport(records, stopped) {
  const table = decisionTable(records);
  const opinions = appearingOpinions(records);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'decision.json'), `${JSON.stringify({ stopped: stopped || '', table, opinions }, null, 2)}\n`);
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText(table, opinions, stopped));
  return table;
}

async function runConfirmed() {
  const missing = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY', 'TCB_API_KEY'].filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    console.error('当前终端没有模型凭证。未调用模型。');
    process.exitCode = 2;
    return;
  }
  const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
  const app = cloudbase.init({
    env: String(process.env.TCB_ENV_ID).trim(),
    secretId: String(process.env.TCB_SECRET_ID).trim(),
    secretKey: String(process.env.TCB_SECRET_KEY).trim(),
  });
  const db = app.database();
  const snapshot = readTable(SNAPSHOT);
  const ids = snapshot.map((row) => row.video_id).filter(Boolean);
  console.log(`正在只读快照中的 ${ids.length} 个视频。不写数据库。`);
  const videos = [];
  for (let offset = 0; offset < ids.length; offset += 10) {
    const batch = ids.slice(offset, offset + 10);
    const loaded = await db.collection('videos').where({ _id: db.command.in(batch) }).limit(10).get();
    videos.push(...((loaded && loaded.data) || []));
  }
  const problems = snapshotProblems(snapshot, videos);
  for (const video of videos) {
    if (String(video.status || '') !== 'published') problems.push(`不是已发布 ${video._id}`);
  }
  const synonyms = await loadCollection(db, 'synonyms');
  if (synonyms.length) problems.push(`同义词 ${synonyms.length} 条`);
  const config = await db.collection('admin_config').doc('agent_models').get();
  const model = resolveTextModel({ place: 'video_search', stored: config && config.data, env: process.env });
  if (model !== 'hy3') problems.push(`video_search 解析为 ${model}`);
  if (problems.length) {
    console.error(`目录不一致：${problems.slice(0, 8).join('；')}。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const tables = loadTables();
  const keyword = laneMap(readTable(path.join(HYBRID, 'keyword-results.csv')));
  const vector = laneMap(readTable(path.join(HYBRID, 'rag-results.csv')));
  const ledger = openLedger(path.join(OUT_DIR, 'attempt-ledger.json'), { recall: REQUEST_CAP });
  const sorted = videos.slice().sort((left, right) => String(left._id).localeCompare(String(right._id)));
  fs.mkdirSync(path.join(OUT_DIR, 'runs'), { recursive: true });
  const records = [];
  let stopped = '';
  for (const query of tables.queries) {
    const file = path.join(OUT_DIR, 'runs', `${query.query_id}.json`);
    if (fs.existsSync(file)) {
      records.push(JSON.parse(fs.readFileSync(file, 'utf8')));
      continue;
    }
    let recall;
    try {
      recall = await runEvalRecall({
        chat: bindChat(ledger, query.query_id, liveHy3),
        model,
        query: query.query,
        findVideos: (toolQuery) => findVideos(sorted, toolQuery, []),
        now: Date.now,
        budgetMs: BUDGET_MS,
        maxCalls: MAX_CALLS,
      });
    } catch (error) {
      const code = (error && error.code) || 'UNAVAILABLE';
      if (code === 'BUDGET' || code === 'PENDING_ATTEMPT') {
        stopped = code;
        break;
      }
      recall = { reason: code, status: 'FAILED', stages: [], tool_calls: [], acceptedIds: [] };
    }
    const row = observe({
      queryId: query.query_id,
      expectedMatch: query.expected_match,
      role: 'window',
      keywordHits: keyword.get(query.query_id) || [],
      vectorHits: vector.get(query.query_id) || [],
      goldRows: tables.gold.get(query.query_id) || [],
      trace: recall,
    });
    fs.writeFileSync(file, `${JSON.stringify(row, null, 2)}\n`);
    records.push(row);
    console.log(JSON.stringify({ query_id: query.query_id, reason: row.reason, triggered: row.triggered }));
  }
  const table = writeReport(records, stopped);
  console.log(JSON.stringify({
    written: records.length,
    stopped,
    yes: table.yes_queries,
    no_match_triggered: table.no_match.triggered,
    request_cap: REQUEST_CAP,
    known_opinions_kept: KNOWN_UNRELATED.length,
  }));
}

async function main() {
  if (!process.argv.includes('--confirmed')) {
    console.log(JSON.stringify({
      launch_started: false,
      request_cap: REQUEST_CAP,
      command: 'node eval/search/scripts/hybrid-timeout-shadow-run.js --confirmed',
    }));
    process.exitCode = 2;
    return;
  }
  await runConfirmed();
}

if (require.main === module) {
  main().catch((error) => {
    console.error(String((error && error.message) || error));
    process.exitCode = 1;
  });
}

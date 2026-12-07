'use strict';

const fs = require('fs');
const path = require('path');
const { loadTables } = require('./rag-baseline');
const { readTable } = require('./hybrid-pilot-select');
const { scoreArm } = require('./hybrid-official-common');
const { fuseQuery } = require('./hybrid-threshold-scan');
const { fallbackCandidates } = require('./hybrid-timeout-fallback');
const { parseRecallIds } = require('./hybrid-llm');
const { snapshotProblems } = require('./hybrid-fuse');
const { runEvalRecall } = require('./hybrid-recall-loop');
const { openLedger } = require('./hybrid-timing-ledger');
const { acceptedIds, bindChat, liveHy3 } = require('./hybrid-recall-retest');
const { resolveTextModel } = require('../../../cloudfunctions/agent/lib/ai-runtime');
const { findVideos } = require('../../../cloudfunctions/search/lib/findVideos');

const HYBRID = path.join(__dirname, '../datasets/120data/hybrid');
const OUT_DIR = path.join(HYBRID, 'timeout-fallback-nomatch');
const QUERIES = ['Q077', 'Q118'];
const HTTP_TOTAL = 6;

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function safeError(error) {
  return String((error && error.message) || error).replace(/[A-Za-z0-9+/=_-]{24,}/g, '[redacted]').slice(0, 180);
}

function lanes() {
  const keywordByQuery = new Map();
  const ragByQuery = new Map();
  for (const row of readTable(path.join(HYBRID, 'keyword-results.csv'))) {
    if (!row.video_id) continue;
    if (!keywordByQuery.has(row.query_id)) keywordByQuery.set(row.query_id, []);
    keywordByQuery.get(row.query_id).push({ video_id: String(row.video_id), rank: Number(row.rank) });
  }
  for (const row of readTable(path.join(HYBRID, 'rag-results.csv'))) {
    if (!row.video_id) continue;
    if (!ragByQuery.has(row.query_id)) ragByQuery.set(row.query_id, []);
    ragByQuery.get(row.query_id).push({ video_id: String(row.video_id), rank: Number(row.rank) });
  }
  for (const rows of ragByQuery.values()) rows.sort((left, right) => left.rank - right.rank);
  return { keywordByQuery, ragByQuery };
}

function titlesOf() {
  const titles = new Map();
  for (const row of readTable(path.join(__dirname, '../datasets/120data/baseline-v2/video-snapshot.csv'))) {
    if (row.video_id) titles.set(String(row.video_id), row.video_title || '');
  }
  return titles;
}

function toolFragment(text) {
  const raw = String(text || '');
  if (!raw.includes('<tool_call')) return false;
  return !parseRecallIds(raw).jsonOk;
}

function enteredConfirmation(stages) {
  return (stages || []).some((stage) => stage.phase === 'model_request' && stage.turn === 2);
}

function savedCalls(toolCalls) {
  return (toolCalls || []).map((call) => ({
    query: call.query,
    executed: call.executed === true,
    video_ids: (call.cards || call.video_ids || []).map((card) => String(card.id || card)),
  }));
}

function hasCards(calls) {
  return calls.some((call) => call.executed && call.video_ids.length > 0);
}

function classifyRun(run) {
  const calls = savedCalls(run.tool_calls || run.tool_queries);
  const entered = enteredConfirmation(run.stages || run.turns);
  const cards = hasCards(calls);
  const legal = run.reason === 'OK_EMPTY' || run.reason === 'OK_NONEMPTY';
  const fragment = (run.traces || []).some((trace) => toolFragment(trace.content)) || toolFragment(run.content);
  let trigger = 'none';
  if (!legal && entered && cards && run.reason === 'TIMEOUT') trigger = 'timeout';
  else if (!legal && entered && cards && fragment) trigger = 'tool_fragment';
  else if (!legal) trigger = 'other';
  return { calls, entered, cards, legal, trigger, apply: trigger === 'timeout' || trigger === 'tool_fragment' };
}

function fuseTop(keyword, vector, llmIds) {
  return fuseQuery(keyword, vector, llmIds).slice(0, 15);
}

function pairLists(run, keyword, vector) {
  const decision = classifyRun(run);
  const accepted = acceptedIds(run).length ? acceptedIds(run) : (run.accepted_ids || []).map((id) => String(id));
  const controlIds = run.reason === 'OK_NONEMPTY' ? accepted : [];
  const experimentIds = decision.apply ? fallbackCandidates(decision.calls, 3) : controlIds.slice();
  const control = fuseTop(keyword, vector, controlIds);
  const experiment = fuseTop(keyword, vector, experimentIds);
  const controlSet = new Set(control);
  return {
    trigger: decision.trigger,
    triggered: decision.apply,
    other_reason: decision.trigger === 'other' ? (run.reason || '') : '',
    control_top15: control,
    experiment_top15: experiment,
    empty_to_nonempty: control.length === 0 && experiment.length > 0,
    added_to_nonempty: control.length ? experiment.filter((id) => !controlSet.has(id)) : [],
    first_changed: (experiment[0] || '') !== (control[0] || ''),
    fallback_ids: decision.apply ? experimentIds : [],
  };
}

function officialMatches() {
  const tables = loadTables();
  const yes = tables.queries.filter((query) => query.expected_match === 'Yes');
  const recalls = [];
  for (const query of yes) {
    const saved = JSON.parse(fs.readFileSync(path.join(HYBRID, 'official/e2e', `${query.query_id}.json`), 'utf8'));
    recalls.push(scoreArm(query, saved.A.order || [], tables.gold.get(query.query_id), false).end_to_end.recall);
  }
  const mean = recalls.reduce((sum, value) => sum + value, 0) / recalls.length;
  return mean.toFixed(6) === '0.665950';
}

function render(rows) {
  const lines = [];
  lines.push('# Q077 与 Q118 的配对采集');
  lines.push('');
  lines.push('沿用 0.600 / Top-30 的冻结关键词名单、向量名单和 A 组 RRF，以及原来的确认流程。确认失败时，对照交回空的主动召回名单，实验按已锁定规则回退最多 3 张。没有重试。');
  lines.push('');
  const triggered = rows.filter((row) => row.triggered);
  if (!triggered.length) {
    lines.push('本轮未观察到触发，风险仍未知。');
    lines.push('');
  } else {
    lines.push('下面只列出实际展示差异，不用这两个样本估计发生率。');
    lines.push('');
  }
  lines.push('| 查询 | 结果 | 回退触发 | 空变非空 | 原本非空时新增 | 首条改变 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const row of rows) {
    const added = row.control_top15.length
      ? (row.added_to_nonempty.map((item) => item.title || item).join('、') || '无')
      : '不适用';
    lines.push(`| ${row.query_id} | ${row.reason || row.other_reason || ''} | ${row.triggered ? '是' : '否'} | ${row.empty_to_nonempty ? '是' : '否'} | ${added} | ${row.first_changed ? '是' : '否'} |`);
  }
  lines.push('');
  for (const row of triggered) {
    lines.push(`## ${row.query_id}`);
    lines.push('');
    lines.push(`触发原因是${row.trigger === 'timeout' ? '确认超时' : '工具片段'}。`);
    lines.push('');
    lines.push(`确认失败交回空名单：${row.control_top15.map((item) => item.title || item).join('、') || '空'}`);
    lines.push('');
    lines.push(`确认失败回退最多 3 张：${row.experiment_top15.map((item) => item.title || item).join('、') || '空'}`);
    lines.push('');
  }
  return lines.join('\n');
}

function named(ids, titles) {
  return ids.map((id) => ({ video_id: id, title: titles.get(id) || '' }));
}

function writePlan() {
  const plan = {
    queries: QUERIES,
    runs_per_query: 1,
    http_cap: HTTP_TOTAL,
    auto_retry: false,
    embedding_calls: 0,
    reranker_calls: 0,
    model_calls_sent: 0,
    threshold: '0.600',
    top_k: 30,
    command: 'node eval/search/scripts/hybrid-timeout-fallback-nomatch.js --run --confirmed',
  };
  writeJson(path.join(OUT_DIR, 'plan.json'), plan);
  fs.writeFileSync(path.join(OUT_DIR, 'plan.md'), [
    '# Q077 与 Q118 采集准备',
    '',
    '还没有发送模型请求。',
    '',
    '每条只跑一次主动召回。工具只走冻结快照里的 78 个视频，不读取快照以外的已发布视频。从同一次轨迹离线生成两份 Top-15：确认失败交回空名单，以及确认失败回退最多 3 张。',
    '',
    '两条合计最多 6 次模型往返，不重试。Embedding 和 Reranker 为 0。',
    '',
    '若两条都没有触发，结论写“本轮未观察到触发，风险仍未知”，到此停止。若触发，只列出实际展示差异，不用两个样本估计发生率。',
    '',
    '确认后运行：',
    '',
    '```',
    'Set-Location F:\\HQHagent\\HQH',
    'node eval/search/scripts/hybrid-timeout-fallback-nomatch.js --run --confirmed',
    '```',
    '',
  ].join('\n'));
}

async function runConfirmed() {
  if (!officialMatches()) {
    console.error('正式 A 组 Recall@15 不是 0.665950，未调用模型。');
    process.exitCode = 2;
    return;
  }
  const missing = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY', 'TCB_API_KEY'].filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    console.error('当前终端没有模型凭证。请在已有凭证的终端运行计划中的命令。');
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
  const snapshot = readTable(path.join(__dirname, '../datasets/120data/baseline-v2/video-snapshot.csv'));
  const ids = snapshot.map((row) => row.video_id).filter(Boolean);
  console.log(`正在只读快照中的 ${ids.length} 个视频。快照以外的已发布视频不读取。不写数据库。`);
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
  const config = await db.collection('admin_config').doc('agent_models').get();
  const model = resolveTextModel({ place: 'video_search', stored: config && config.data, env: process.env });
  if (model !== 'hy3') problems.push(`video_search 解析为 ${model}`);
  if (problems.length) {
    console.error(`目录不一致：${problems.slice(0, 8).join('；')}。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const tables = loadTables();
  const { keywordByQuery, ragByQuery } = lanes();
  const titles = titlesOf();
  const ledger = openLedger(path.join(OUT_DIR, 'attempt-ledger.json'), { recall: HTTP_TOTAL });
  const sorted = videos.slice().sort((left, right) => String(left._id).localeCompare(String(right._id)));
  const rows = [];
  for (const queryId of QUERIES) {
    const query = tables.queries.find((item) => item.query_id === queryId);
    if (!query || query.expected_match === 'Yes') throw new Error(`${queryId} 不是无匹配查询`);
    let recall;
    try {
      recall = await runEvalRecall({
        chat: bindChat(ledger, { queryId, round: 1 }, liveHy3),
        model,
        query: query.query,
        findVideos: (toolQuery) => findVideos(sorted, toolQuery, []),
        budgetMs: 20000,
        maxCalls: 3,
      });
    } catch (error) {
      const code = (error && error.code) || 'UNAVAILABLE';
      rows.push({
        query_id: queryId,
        reason: code,
        triggered: false,
        other_reason: code,
        control_top15: [],
        experiment_top15: [],
        empty_to_nonempty: false,
        added_to_nonempty: [],
        first_changed: false,
        resend: false,
      });
      continue;
    }
    const paired = pairLists(recall, keywordByQuery.get(queryId) || [], ragByQuery.get(queryId) || []);
    const row = {
      query_id: queryId,
      reason: recall.reason,
      trigger: paired.trigger,
      triggered: paired.triggered,
      other_reason: paired.other_reason,
      control_top15: named(paired.control_top15, titles),
      experiment_top15: named(paired.experiment_top15, titles),
      empty_to_nonempty: paired.empty_to_nonempty,
      added_to_nonempty: named(paired.added_to_nonempty, titles),
      first_changed: paired.first_changed,
      fallback_ids: paired.fallback_ids,
      tool_queries: savedCalls(recall.tool_calls),
    };
    writeJson(path.join(OUT_DIR, 'runs', `${queryId}.json`), row);
    rows.push(row);
    console.log(`${queryId} ${row.reason} 触发 ${row.triggered ? '是' : '否'}`);
  }
  const summary = {
    model_calls_cap: HTTP_TOTAL,
    auto_retry: false,
    triggered_queries: rows.filter((row) => row.triggered).length,
    neither_triggered: rows.every((row) => !row.triggered),
  };
  writeJson(path.join(OUT_DIR, 'summary.json'), summary);
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), `${render(rows)}\n`);
  if (summary.neither_triggered) console.log('本轮未观察到触发，风险仍未知');
}

async function main() {
  try {
    if (!process.argv.includes('--run')) {
      writePlan();
      console.log(JSON.stringify({ prepared: true, request_cap: HTTP_TOTAL, model_calls_sent: 0 }));
      return;
    }
    if (!process.argv.includes('--confirmed')) {
      console.error('预算尚未确认。准备命令不带 --run。');
      process.exitCode = 2;
      return;
    }
    await runConfirmed();
  } catch (error) {
    console.error(safeError(error));
    process.exitCode = 2;
  }
}

module.exports = {
  classifyRun,
  pairLists,
  toolFragment,
};

if (require.main === module) main();

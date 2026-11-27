'use strict';

const fs = require('fs');
const path = require('path');
const { loadTables } = require('./rag-baseline');

const HYBRID = path.join(__dirname, '../datasets/120data/hybrid');
const OUT_DIR = path.join(HYBRID, 'timeout-fallback-precheck');
const ARCHITECTURES = ['A', 'C1', 'C2'];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function hasReplayCards(value) {
  const hits = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === 'video_ids' || key === 'tool_queries' || key === 'cards') hits.add(key);
      walk(node[key]);
    }
  };
  walk(value);
  return hits.has('tool_queries') && hits.has('video_ids');
}

function timingRecall(architecture, queryId) {
  const file = path.join(HYBRID, 'timing-e2e-120/queries', architecture, `${queryId}.json`);
  if (!fs.existsSync(file)) return { reason: '缺失', cards: false };
  const row = readJson(file);
  return {
    reason: (row.recall && row.recall.reason) || row.outcome || '',
    cards: hasReplayCards(row),
    calls: row.recall && Array.isArray(row.recall.calls) ? row.recall.calls.length : 0,
  };
}

function officialRecall(queryId) {
  const file = path.join(HYBRID, 'official/e2e', `${queryId}.json`);
  const row = readJson(file);
  return {
    reason: row.recall && row.recall.reason,
    cards: hasReplayCards(row),
  };
}

function evidence(queryId) {
  const official = officialRecall(queryId);
  const timing = {};
  for (const architecture of ARCHITECTURES) timing[architecture] = timingRecall(architecture, queryId);
  const savedCards = [official, ...Object.values(timing)].some((item) => item.cards);
  return {
    query_id: queryId,
    official: official.reason,
    timing,
    replay: savedCards ? '可回放' : '历史回放证据不足',
  };
}

function deduped(rows) {
  const gained = new Set();
  const displaced = new Set();
  const unlabeled = new Set();
  let gainedRuns = 0;
  let displacedRuns = 0;
  let unlabeledRuns = 0;
  for (const row of rows) {
    gainedRuns += row.gained_relevant.length;
    displacedRuns += row.displaced_relevant.length;
    unlabeledRuns += row.new_unlabeled.length;
    for (const id of row.gained_relevant) gained.add(`${row.query_id}:${id}`);
    for (const id of row.displaced_relevant) displaced.add(`${row.query_id}:${id}`);
    for (const id of row.new_unlabeled) unlabeled.add(`${row.query_id}:${id}`);
  }
  return {
    gained_runs: gainedRuns,
    gained_unique: gained.size,
    displaced_runs: displacedRuns,
    displaced_unique: displaced.size,
    unlabeled_runs: unlabeledRuns,
    unlabeled_unique: unlabeled.size,
  };
}

function costEstimate(queryIds) {
  const ledger = readJson(path.join(HYBRID, 'timing-e2e-120/attempt-ledger.json'));
  const attempts = ledger.attempts.filter((attempt) => queryIds.includes(attempt.query_id) && String(attempt.kind).startsWith('recall'));
  const runs = new Set();
  let input = 0;
  let output = 0;
  let priced = 0;
  let unpriced = 0;
  const perRun = {};
  for (const attempt of attempts) {
    const key = `${attempt.query_id}:${attempt.kind}`;
    runs.add(key);
    perRun[key] = (perRun[key] || 0) + 1;
    if (typeof attempt.input_tokens === 'number' && typeof attempt.output_tokens === 'number') {
      input += attempt.input_tokens;
      output += attempt.output_tokens;
      priced += 1;
    } else {
      unpriced += 1;
    }
  }
  const historical = input / 1000000 + (output / 1000000) * 4;
  const counts = Object.values(perRun);
  return {
    historical_runs: runs.size,
    historical_http: attempts.length,
    priced_http: priced,
    unpriced_http: unpriced,
    max_http_per_run: counts.length ? Math.max(...counts) : 0,
    historical_list_price_cny: historical,
    one_run_estimate_cny: runs.size ? historical / runs.size * queryIds.length : null,
    cost_is_bill: false,
  };
}

function report(sample) {
  const lines = [];
  lines.push('# 超时回退扩大验证预检');
  lines.push('');
  lines.push('没有调用模型，也没有改生产配置。回退规则仍是已执行工具查询按原顺序轮流取卡、按视频 ID 去重、最多 3 个。阈值、关键词和 RRF 不变。');
  lines.push('');
  lines.push('## 样本');
  lines.push('');
  lines.push(`无匹配查询 12 条：${sample.no_match.map((row) => row.query_id).join('、')}。`);
  lines.push('');
  lines.push(`有答案对照取自成功名单回放里净增相关对为 0 的查询，共 ${sample.yes_controls.length} 条：${sample.yes_controls.map((row) => row.query_id).join('、')}。此前定向复测的四条有历史增益，不放进这组对照。`);
  lines.push('');
  lines.push('## 证据');
  lines.push('');
  lines.push('全量计时保存了召回状态、耗时和 Token，没有保存当次执行的工具查询、卡片 ID 和顺序。正式结果同样只有工具调用次数和模型原文，没有卡片顺序。这些记录都标为历史回放证据不足。');
  lines.push('');
  lines.push('Q077、Q118 在 C1 和 C2 都是主动召回超时。Q077 正式结果和 A 组计时是正常空返回。Q118 正式结果是非空，A 组计时是正常空返回。两边都没有可回放的卡片。');
  lines.push('');
  lines.push('| 查询 | 组别 | 正式召回 | A | C1 | C2 | 回放 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const row of sample.no_match.concat(sample.yes_controls)) {
    lines.push(`| ${row.query_id} | ${row.group} | ${row.official} | ${row.timing.A.reason} | ${row.timing.C1.reason} | ${row.timing.C2.reason} | ${row.replay} |`);
  }
  lines.push('');
  lines.push('## 已经能够配对的记录');
  lines.push('');
  lines.push('只有定向复测保存的 8 次运行带有工具查询和卡片顺序。其中 6 次超时已按同一批卡片做过配对：空名单对照，以及最多 3 张卡片的回退。Q043 两次不是超时，沿用原名单。');
  lines.push('');
  const stats = sample.completed;
  lines.push(`逐次合计：净增相关 ${stats.gained_runs}，挤出相关 ${stats.displaced_runs}，新未标注 ${stats.unlabeled_runs}。跨两轮去重后：净增相关 ${stats.gained_unique}，挤出相关 ${stats.displaced_unique}，新未标注 ${stats.unlabeled_unique}。`);
  lines.push('');
  lines.push('这 8 次都不覆盖 12 条无匹配查询，也不能代表净增为 0 的有答案对照。Q093 第 2 轮是其中唯一净增相关为 0 的超时，回退引入 2 个候选，新进入 1 条未标注视频。');
  lines.push('');
  lines.push('## 前瞻采集');
  lines.push('');
  const cost = sample.cost;
  lines.push(`需要新采集的是上面 20 条。每条只跑一次主动召回，用同一份轨迹离线比较空名单和回退。正常完成、实际超时、完全没有工具卡片的运行都保留。`);
  lines.push('');
  lines.push(`请求上限按全量计时里这些查询的单次最大往返数，定为每条 3 次、合计 60 次。已知标价约 ¥${cost.one_run_estimate_cny.toFixed(6)}，来自 ${cost.historical_runs} 次历史运行里 ${cost.priced_http} 次有 Token 的调用；另有 ${cost.unpriced_http} 次超时没有 Token，不记为 0 元。这不是账单。`);
  lines.push('');
  lines.push('全量计时里这 20 条只有 Q077 和 Q118 在 C1、C2 超时，超时样本很少。新采集若仍然很少超时，就按实际超时次数报告，不把正常完成改记成超时。');
  lines.push('');
  lines.push('这一轮不发请求。确认后再采集。');
  lines.push('');
  return lines.join('\n');
}

function main() {
  const tables = loadTables();
  const noMatch = tables.queries.filter((query) => query.expected_match !== 'Yes').map((query) => query.query_id);
  const replays = readJson(path.join(HYBRID, 'threshold-contrast/replays.json'));
  const gained = {};
  for (const row of replays) {
    gained[row.query_id] = (gained[row.query_id] || 0) + (row.gained_relevant || []).length;
  }
  const yesControls = Object.keys(gained).filter((queryId) => gained[queryId] === 0).sort();
  const noRows = noMatch.map((queryId) => Object.assign({ group: '无匹配' }, evidence(queryId)));
  const yesRows = yesControls.map((queryId) => Object.assign({ group: '有答案对照' }, evidence(queryId)));
  const fallback = readJson(path.join(HYBRID, 'timeout-fallback/replay.json'));
  const completed = deduped(fallback.rows.filter((row) => row.timeout));
  const planned = noMatch.concat(yesControls);
  const payload = {
    no_match: noRows,
    yes_controls: yesRows,
    completed,
    cost: costEstimate(planned),
    planned_queries: planned,
    rounds_per_query: 1,
    http_per_query: 3,
    http_total: planned.length * 3,
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'sample.json'), JSON.stringify(payload, null, 2));
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), report(payload));
  console.log(JSON.stringify({
    no_match: noRows.length,
    yes_controls: yesControls,
    insufficient: noRows.concat(yesRows).filter((row) => row.replay !== '可回放').length,
    q077: noRows.find((row) => row.query_id === 'Q077').timing,
    q118: noRows.find((row) => row.query_id === 'Q118').timing,
    completed,
    estimate_cny: payload.cost.one_run_estimate_cny,
    http_total: payload.http_total,
  }, null, 2));
}

if (require.main === module) {
  main();
}

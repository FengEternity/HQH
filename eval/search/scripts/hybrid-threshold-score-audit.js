'use strict';

const fs = require('fs');
const path = require('path');

const HYBRID = path.join(__dirname, '../datasets/120data/hybrid');
const OUT_DIR = path.join(HYBRID, 'threshold-score-audit');
const LEVELS = ['DIRECT', 'HIGH', 'PARTIAL', 'WEAK', 'UNRELATED'];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sameIds(left, right) {
  const a = (left || []).map(String);
  const b = (right || []).map(String);
  if (a.length !== b.length) return false;
  const rightSet = new Set(b);
  return a.every((id) => rightSet.has(id));
}

function auditC1(pool, run) {
  const ids = pool.candidate_ids || [];
  if (pool.c1_plan === 'skip_empty') {
    return { plan: 'skip_empty', valid: false, reason: '空池没有候选，也没有等级' };
  }
  if (pool.c1_plan === 'new') {
    const keys = Object.keys(run).filter((key) => /rating|raw|content|level/i.test(key));
    return {
      plan: 'new',
      valid: false,
      reason: '同次结果只保存了 order，没有逐视频等级',
      present_keys: keys,
    };
  }
  const official = readJson(path.join(HYBRID, 'official/e2e', `${pool.query_id}.json`));
  const c1 = official.C1 || {};
  let rating = c1.rating;
  let field = 'official/e2e C1.rating.ratings';
  if (!(rating && rating.ratings) && c1.reused_b_rating === true) {
    const fixed = readJson(path.join(HYBRID, 'official/fixed-b', `${pool.query_id}.json`));
    if (fixed.input_sha256 && fixed.input_sha256 === c1.input_sha256) {
      rating = fixed.B ? fixed.B.rating : fixed.rating;
      field = 'official/fixed-b B.rating.ratings';
    }
  }
  const ratings = rating && rating.ratings;
  const hash = c1.input_sha256 || (rating && rating.input_sha256) || '';
  const officialIds = c1.candidate_ids || [];
  const problems = [];
  if (run.plan !== 'reuse' || run.call_count !== 0) problems.push('本轮文件不是零调用复用');
  if (hash !== pool.c1_input_sha256) problems.push('输入哈希与冻结池不一致');
  if (!sameIds(officialIds, ids)) problems.push('历史候选与冻结池不是同一组');
  if (!ratings || typeof ratings !== 'object') problems.push('历史记录没有 ratings');
  else {
    const keys = Object.keys(ratings);
    if (!sameIds(keys, ids)) problems.push('等级编号没有覆盖冻结池');
    if (keys.some((id) => !LEVELS.includes(ratings[id]))) problems.push('出现五档以外的等级');
  }
  if (!run.order || run.order.join('\n') !== (c1.order || []).join('\n')) {
    problems.push('本轮复用的顺序与历史顺序不一致');
  }
  return {
    plan: 'reuse',
    valid: problems.length === 0,
    reason: problems.join('；'),
    field,
    hash_matches: hash === pool.c1_input_sha256,
  };
}

function auditC2(pool, run) {
  const ids = pool.candidate_ids || [];
  if (pool.c2_plan === 'skip_empty') {
    return { plan: 'skip_empty', valid: false, reason: '空池没有候选，也没有分数' };
  }
  if (pool.c2_plan === 'new') {
    const keys = Object.keys(run).filter((key) => /score|raw|response/i.test(key));
    return {
      plan: 'new',
      valid: false,
      reason: '同次结果只保存了 order，没有逐视频分数',
      present_keys: keys,
    };
  }
  const official = readJson(path.join(HYBRID, 'official/c2', `${pool.query_id}.json`));
  const scores = official.relevance_scores || [];
  const problems = [];
  if (run.plan !== 'reuse' || run.call_count !== 0) problems.push('本轮文件不是零调用复用');
  if (official.input_sha256 !== pool.c2_input_sha256) problems.push('输入哈希与冻结池不一致');
  if (!sameIds(official.candidate_ids, ids)) problems.push('历史候选与冻结池不是同一组');
  const scoreIds = scores.map((row) => String(row.video_id));
  if (!sameIds(scoreIds, ids)) problems.push('分数编号没有覆盖冻结池');
  if (scores.some((row) => typeof row.relevance_score !== 'number' || !Number.isFinite(row.relevance_score))) {
    problems.push('存在无法使用的分数');
  }
  if (!run.order || run.order.join('\n') !== (official.final_order || []).join('\n')) {
    problems.push('本轮复用的顺序与历史顺序不一致');
  }
  return {
    plan: 'reuse',
    valid: problems.length === 0,
    reason: problems.join('；'),
    field: 'official/c2 relevance_scores[].relevance_score',
    hash_matches: official.input_sha256 === pool.c2_input_sha256,
  };
}

function summarize(rows) {
  const counts = { new: 0, reuse: 0, skip_empty: 0, valid: 0 };
  for (const row of rows) {
    counts[row.plan] += 1;
    if (row.valid) counts.valid += 1;
  }
  return counts;
}

function report(c1, c2) {
  const c1Counts = summarize(c1);
  const c2Counts = summarize(c2);
  const lines = [
    '# 重排等级和分数能否支持截断',
    '',
    '原始等级和分数都不能覆盖这 120 条。93 条新请求的同次结果只留下排序，20 条复用记录不能代表全部查询。简单截断规则因此没有执行。建议停止在当前低阈值方案上继续调截断。',
    '',
    `- 原始记录不可用：C1 可还原 ${c1Counts.valid}/120，C2 可还原 ${c2Counts.valid}/120，都只来自输入哈希一致的历史复用。`,
    '- 简单规则没有验证，所以不能给出精确率提高了多少。',
    '- 现有证据属于缺少记录、无法验证。不值得为当前低阈值方案再投入截断调参。',
    '',
    '本轮没有调用模型、Embedding 或 Reranker，没有读云索引，也没有重新打分。',
    '',
    '## C1',
    '',
    '同次补测文件是 `threshold-pool-compare/runs/C1/Qxxx.json`。新请求里实际写入的是 order、status、token 和指标，没有 `ratings`、`parsed_ratings` 或 `raw_content`。账本 `attempt-ledger.json` 只有 token、耗时和 request_id，C1 的 request_id 还是模型名 hy3，没有响应正文。',
    '',
    `新请求 ${c1Counts.new} 条，可还原 0 条。历史复用 ${c1Counts.reuse} 条，其中输入哈希、候选编号和五档等级都能对齐的有 ${c1Counts.valid} 条。等级在 C1.rating.ratings，或在 e2e 标明 reused_b_rating 且 fixed-b 的输入哈希完全相同时，取 B.rating.ratings。取值是 DIRECT、HIGH、PARTIAL、WEAK、UNRELATED。空池 ${c1Counts.skip_empty} 条，没有候选。`,
    '',
    `这 ${c1Counts.valid} 条是旧候选池上的同一次历史评分，只因本轮冻结输入哈希相同才复用。不能把它们的等级补到另外 ${c1Counts.new} 个新池上，也不能用这 ${c1Counts.valid} 条代替 120 条。C1 到此停止。`,
    '',
    '## C2',
    '',
    '同次补测文件是 `threshold-pool-compare/runs/C2/Qxxx.json`。新请求同样只保存了 order。账本里的 request_id 是供应商追踪号，本地没有对应的原始响应。现有 C2 实现只按 relevance_score 从高到低排序，没有约定一条可解释的分数线；由于新请求分数本身没有留下，这里也不再寻找分数线。',
    '',
    `新请求 ${c2Counts.new} 条，可还原 0 条。历史复用 ${c2Counts.reuse} 条，其中分数能按 video_id 覆盖冻结池、且输入哈希一致的有 ${c2Counts.valid} 条，字段是 official/c2 的 relevance_scores[].relevance_score，并与 raw_response.results[].relevance_score 对应。空池 ${c2Counts.skip_empty} 条，没有候选。`,
    '',
    `这 ${c2Counts.valid} 条同样不能代表全部 120 条。C2 到此停止。`,
    '',
    '## 去留',
    '',
    '缺少关键的逐视频等级和分数。停止在当前低阈值方案上继续调截断，不追加模型调用，也不再组合其他信号或搜索新参数。',
    '',
  ];
  return lines.join('\n');
}

function main() {
  const pools = readJson(path.join(HYBRID, 'threshold-pool-precheck/pools.json'));
  const c1 = [];
  const c2 = [];
  for (const pool of pools) {
    const c1Run = readJson(path.join(HYBRID, 'threshold-pool-compare/runs/C1', `${pool.query_id}.json`));
    const c2Run = readJson(path.join(HYBRID, 'threshold-pool-compare/runs/C2', `${pool.query_id}.json`));
    c1.push(Object.assign({ query_id: pool.query_id }, auditC1(pool, c1Run)));
    c2.push(Object.assign({ query_id: pool.query_id }, auditC2(pool, c2Run)));
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const summary = {
    label: '重排等级和分数的可还原性核查',
    model_calls: 0,
    rule_tested: false,
    recommendation: '停止在当前低阈值方案上继续调截断',
    c1: summarize(c1),
    c2: summarize(c2),
  };
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), report(c1, c2));
  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(OUT_DIR, 'coverage.csv'), [
    'arm,query_id,plan,valid,field,reason',
    ...c1.map((row) => ['C1', row.query_id, row.plan, row.valid ? '1' : '0', row.field || '', row.reason || ''].join(',')),
    ...c2.map((row) => ['C2', row.query_id, row.plan, row.valid ? '1' : '0', row.field || '', row.reason || ''].join(',')),
  ].join('\n') + '\n');
  if (summary.c1.valid !== 20 || summary.c2.valid !== 20 || summary.c1.new !== 93 || summary.c2.new !== 93) {
    console.error(JSON.stringify(summary));
    process.exitCode = 2;
    return;
  }
  console.log(JSON.stringify(summary));
}

if (require.main === module) main();

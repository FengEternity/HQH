'use strict';

const fs = require('fs');
const path = require('path');
const { loadTables } = require('./rag-baseline');
const { fuseQuery, relevantGold } = require('./hybrid-threshold-scan');

const RUNS = path.join(__dirname, '../datasets/120data/hybrid/recall-retest/runs');
const REFERENCE = path.join(__dirname, '../datasets/120data/hybrid/recall-retest/reference.json');
const OUT_DIR = path.join(__dirname, '../datasets/120data/hybrid/timeout-fallback');
const LIMIT = 3;
const WINDOW = 15;
const GOAL = '0.5180921763704607';

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function fallbackCandidates(toolQueries, limit) {
  const columns = (toolQueries || [])
    .filter((call) => call && call.executed)
    .map((call) => (call.video_ids || []).map((id) => String(id)));
  const picked = [];
  const seen = new Set();
  const depth = columns.reduce((max, column) => Math.max(max, column.length), 0);
  for (let index = 0; index < depth && picked.length < limit; index += 1) {
    for (const column of columns) {
      if (picked.length >= limit) break;
      const id = column[index];
      if (!id || seen.has(id)) continue;
      seen.add(id);
      picked.push(id);
    }
  }
  return picked;
}

function lane(ids) {
  return ids.map((id, index) => ({ video_id: id, rank: index + 1 }));
}

function judge(order, control, goldIds, goldSet) {
  const top = order.slice(0, WINDOW);
  const topSet = new Set(top);
  const controlSet = new Set(control);
  return {
    gained_relevant: top.filter((id) => goldSet.has(id) && !controlSet.has(id)),
    displaced_relevant: control.filter((id) => goldSet.has(id) && !topSet.has(id)),
    new_unlabeled: top.filter((id) => !goldSet.has(id) && !controlSet.has(id)),
    gold_ids: goldIds,
  };
}

function replay() {
  const reference = JSON.parse(fs.readFileSync(REFERENCE, 'utf8'));
  if (String(reference.threshold_raw) !== GOAL) {
    throw new Error(`阈值不是 ${GOAL}`);
  }
  const tables = loadTables();
  const files = fs.readdirSync(RUNS).filter((name) => name.endsWith('.json')).sort();
  const rows = [];
  for (const name of files) {
    const run = JSON.parse(fs.readFileSync(path.join(RUNS, name), 'utf8'));
    const fixed = reference.queries[run.query_id];
    const keyword = lane(fixed.keyword_ids);
    const vector = lane(fixed.vector_ids);
    const controlIds = run.reason === 'TIMEOUT' ? [] : (run.accepted_ids || []);
    const control = fuseQuery(keyword, vector, controlIds).slice(0, WINDOW);
    if (control.join(',') !== (run.top15 || []).join(',')) {
      throw new Error(`${run.query_id} 第 ${run.round} 轮对照 Top-15 与保存结果不同`);
    }
    const timeout = run.reason === 'TIMEOUT';
    const picked = timeout ? fallbackCandidates(run.tool_queries, LIMIT) : [];
    const experimentIds = timeout ? picked : (run.accepted_ids || []);
    const order = fuseQuery(keyword, vector, experimentIds);
    const goldIds = relevantGold(tables.gold.get(run.query_id));
    const goldSet = new Set(goldIds);
    const judged = judge(order, control, goldIds, goldSet);
    const targets = (fixed.targets || []).map((target) => ({
      video_id: target.video_id,
      grade: target.grade,
      in_cards: (run.tool_queries || []).some((call) => call.executed && (call.video_ids || []).includes(target.video_id)),
      in_fallback: picked.includes(target.video_id),
      in_top15: order.slice(0, WINDOW).includes(target.video_id),
    }));
    rows.push({
      query_id: run.query_id,
      round: run.round,
      reason: run.reason,
      timeout,
      fallback_ids: picked,
      fallback_count: picked.length,
      targets,
      gained_relevant: judged.gained_relevant,
      displaced_relevant: judged.displaced_relevant,
      new_unlabeled: judged.new_unlabeled,
      experiment_top15: order.slice(0, WINDOW),
    });
  }
  return rows;
}

function reportText(rows) {
  const timeouts = rows.filter((row) => row.timeout);
  const targetsInCards = timeouts.reduce((sum, row) => sum + row.targets.filter((target) => target.in_cards).length, 0);
  const targetsInTop = timeouts.reduce((sum, row) => sum + row.targets.filter((target) => target.in_top15).length, 0);
  const gained = timeouts.reduce((sum, row) => sum + row.gained_relevant.length, 0);
  const displaced = timeouts.reduce((sum, row) => sum + row.displaced_relevant.length, 0);
  const unlabeled = timeouts.reduce((sum, row) => sum + row.new_unlabeled.length, 0);
  const lines = [];
  lines.push('# 超时回退回放');
  lines.push('');
  lines.push('没有调用模型，也没有改生产配置。向量阈值、关键词、RRF 和 20 秒预算都保持复测时的记录。对照是超时后主动召回贡献空名单。');
  lines.push('');
  lines.push('回退规则在看结果之前写定，不使用相关性标注：只取已执行的工具查询，按原顺序轮流各取一张卡片，视频 ID 去重，最多 3 个，再按这个顺序进入原来的 RRF。正常完成和正常空返回仍用原名单。');
  lines.push('');
  lines.push(`六次超时里，目标出现在工具卡片中 ${targetsInCards} 次，规则把目标送进最终 Top-15 ${targetsInTop} 次。净增已标注相关对 ${gained}，挤出原有相关对 ${displaced}，新进入未标注视频 ${unlabeled}。`);
  lines.push('');
  lines.push('| 查询 | 轮次 | 回退候选数 | 卡片中的目标 | 送进前 15 的目标 | 净增相关 | 挤出相关 | 新未标注 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of timeouts) {
    const inCards = row.targets.filter((target) => target.in_cards).length;
    const inTop = row.targets.filter((target) => target.in_top15).length;
    lines.push(`| ${row.query_id} | ${row.round} | ${row.fallback_count} | ${inCards}/${row.targets.length} | ${inTop}/${row.targets.length} | ${row.gained_relevant.length} | ${row.displaced_relevant.length} | ${row.new_unlabeled.length} |`);
  }
  lines.push('');
  for (const row of timeouts) {
    lines.push(`### ${row.query_id} 第 ${row.round} 轮`);
    lines.push('');
    lines.push(`回退保留 ${row.fallback_count} 个：${row.fallback_ids.join('、') || '无'}。`);
    for (const target of row.targets) {
      lines.push(`${target.video_id}：卡片中${target.in_cards ? '有' : '没有'}，回退名单中${target.in_fallback ? '有' : '没有'}，最终${target.in_top15 ? '进入' : '没有进入'}前 15。`);
    }
    lines.push(`净增相关：${row.gained_relevant.join('、') || '无'}。挤出相关：${row.displaced_relevant.join('、') || '无'}。新未标注：${row.new_unlabeled.join('、') || '无'}。`);
    lines.push('');
  }
  const completed = rows.filter((row) => !row.timeout);
  lines.push('正常完成和正常空返回没有改名单：' + completed.map((row) => `${row.query_id} 第 ${row.round} 轮 ${row.reason}`).join('、') + '。');
  lines.push('');
  if (gained > displaced) {
    lines.push('这四条有答案查询上，回退相对空名单有净增相关对。下一步再纳入无匹配查询和没有历史增益的样本，检查误召回。这次结果只说明机制值得扩大验证。');
  } else {
    lines.push('按这条固定规则，确认超时后的现有卡片没有带来净增相关对。先不扩大到无匹配查询。');
  }
  lines.push('');
  return lines.join('\n');
}

function main() {
  const rows = replay();
  writeJson(path.join(OUT_DIR, 'replay.json'), {
    rule: '已执行工具查询按原顺序轮流取卡，视频 ID 去重，最多 3 个',
    threshold: GOAL,
    rows,
  });
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText(rows), 'utf8');
  const timeouts = rows.filter((row) => row.timeout);
  console.log(JSON.stringify({
    timeouts: timeouts.length,
    targets_in_cards: timeouts.reduce((sum, row) => sum + row.targets.filter((target) => target.in_cards).length, 0),
    targets_in_top15: timeouts.reduce((sum, row) => sum + row.targets.filter((target) => target.in_top15).length, 0),
    gained: timeouts.reduce((sum, row) => sum + row.gained_relevant.length, 0),
    displaced: timeouts.reduce((sum, row) => sum + row.displaced_relevant.length, 0),
    new_unlabeled: timeouts.reduce((sum, row) => sum + row.new_unlabeled.length, 0),
    fallback_counts: timeouts.map((row) => `${row.query_id}:r${row.round}:${row.fallback_count}`),
  }, null, 2));
}

module.exports = { fallbackCandidates, LIMIT };

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(String((error && error.message) || error));
    process.exitCode = 1;
  }
}

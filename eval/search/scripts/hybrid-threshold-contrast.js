'use strict';

const fs = require('fs');
const path = require('path');
const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
const { usableChunk } = require('../../../cloudfunctions/search/lib/vectorRank');
const { EMBEDDING_MODEL } = require('../../../cloudfunctions/search/lib/searchConfig');
const { loadCollection } = require('./rag-baseline');
const { CANDIDATE_LIMIT } = require('./rag-baseline-v2-rank');
const {
  BASELINE,
  TARGET,
  WINDOW,
  checkChunks,
  evaluateThreshold,
  fuseQuery,
  llmIdsOf,
  loadLocal,
  metricRow,
  relevantGold,
  round6,
  scoreAll,
  snapshotVideos,
} = require('./hybrid-threshold-scan');

const OUT_DIR = path.join(__dirname, '../datasets/120data/hybrid/threshold-contrast');
const TIMING = path.join(__dirname, '../datasets/120data/hybrid/timing-e2e-120/queries');
const ARCHITECTURES = ['A', 'C1', 'C2'];

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function floatHex(value) {
  const buffer = Buffer.alloc(8);
  buffer.writeDoubleBE(value);
  return buffer.toString('hex');
}

function selectVector(sorted, threshold) {
  const passing = threshold == null ? sorted : sorted.filter((hit) => hit.cosine >= threshold);
  return passing.slice(0, CANDIDATE_LIMIT);
}

function vectorKey(hits) {
  return hits.map((hit) => hit.video_id).join(',');
}

function timingOf(architecture, queryId) {
  const file = path.join(TIMING, architecture, `${queryId}.json`);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function successIds(record) {
  if (!record || record.outcome !== 'ok') return [];
  if (!record.recall || record.recall.reason !== 'OK_NONEMPTY' || record.recall.ranked_by !== 'model') return [];
  return (record.llm_ids || []).map((id) => String(id));
}

function breakpoints(scored) {
  const points = new Set([BASELINE]);
  for (const ranked of scored.values()) {
    ranked.slice(0, CANDIDATE_LIMIT).forEach((hit) => {
      if (hit.cosine < BASELINE) points.add(hit.cosine);
    });
  }
  return [BASELINE].concat(Array.from(points).filter((value) => value < BASELINE).sort((left, right) => right - left)).concat([null]);
}

function sameLists(scored, left, right) {
  const diffs = [];
  for (const [queryId, ranked] of scored) {
    if (vectorKey(selectVector(ranked, left)) !== vectorKey(selectVector(ranked, right))) diffs.push(queryId);
  }
  return diffs;
}

function signalRow(query, pack, scored, baselineEval, goalEval, goalRaw) {
  const ranked = scored.get(query.query_id);
  const keyword = pack.keywordByQuery.get(query.query_id) || [];
  const llm = llmIdsOf(pack.official.get(query.query_id).recall);
  const keywordSet = new Set(keyword.map((hit) => hit.video_id));
  const llmSet = new Set(llm);
  const goalHits = selectVector(ranked, goalRaw);
  const overlapKeyword = goalHits.filter((hit) => keywordSet.has(hit.video_id)).length;
  const overlapLlm = goalHits.filter((hit) => llmSet.has(hit.video_id)).length;
  const baseline = baselineEval.byQuery.get(query.query_id);
  const goal = goalEval.byQuery.get(query.query_id);
  const gold = new Set(relevantGold(pack.tables.gold.get(query.query_id)));
  const baselineTop = new Set((baselineEval.orders.get(query.query_id) || []).slice(0, WINDOW));
  const goalTop = (goalEval.orders.get(query.query_id) || []).slice(0, WINDOW);
  const addedRelevant = goalTop.filter((id) => gold.has(id) && !baselineTop.has(id));
  const unlabeled = goalTop.filter((id) => !gold.has(id));
  return {
    query_id: query.query_id,
    query: query.query,
    query_type: query.query_type,
    expected_match: query.expected_match,
    keyword_hits: keyword.length,
    llm_accepted: llm.length,
    vector_top1: ranked[0] ? ranked[0].cosine : null,
    vector_top2: ranked[1] ? ranked[1].cosine : null,
    score_gap: ranked[0] && ranked[1] ? ranked[0].cosine - ranked[1].cosine : null,
    vector_at_baseline: selectVector(ranked, BASELINE).length,
    overlap_keyword: overlapKeyword,
    overlap_llm: overlapLlm,
    baseline_returned: baseline.returned,
    goal_returned: goal.returned,
    posthoc_added_relevant: addedRelevant,
    posthoc_unlabeled_in_top15: unlabeled.length,
  };
}

function rangesOverlap(left, right) {
  if (!left.length || !right.length) return false;
  const leftMin = Math.min(...left);
  const leftMax = Math.max(...left);
  const rightMin = Math.min(...right);
  const rightMax = Math.max(...right);
  return leftMin <= rightMax && rightMin <= leftMax;
}

function evaluateRule(pack, scored, goalRaw, floor, baselineEval, goalEval) {
  let keptNew = 0;
  let goalNew = 0;
  let lostBaseline = 0;
  let unlabeled = 0;
  let ruleNo = 0;
  for (const query of pack.tables.queries) {
    const keyword = pack.keywordByQuery.get(query.query_id) || [];
    const llm = llmIdsOf(pack.official.get(query.query_id).recall);
    const ranked = scored.get(query.query_id);
    const top1 = ranked[0] ? ranked[0].cosine : 0;
    const threshold = keyword.length === 0 && llm.length === 0 && top1 < floor ? BASELINE : goalRaw;
    const vectorHits = selectVector(ranked, threshold).map((hit, index) => ({ video_id: hit.video_id, rank: index + 1 }));
    const order = fuseQuery(keyword, vectorHits, llm);
    const top = order.slice(0, WINDOW);
    const topSet = new Set(top);
    const gold = new Set(relevantGold(pack.tables.gold.get(query.query_id)));
    const baseTop = new Set((baselineEval.orders.get(query.query_id) || []).slice(0, WINDOW));
    const goalTop = goalEval.orders.get(query.query_id).slice(0, WINDOW);
    for (const id of goalTop) {
      if (gold.has(id) && !baseTop.has(id)) goalNew += 1;
    }
    for (const id of top) {
      if (gold.has(id) && !baseTop.has(id)) keptNew += 1;
      if (!gold.has(id)) unlabeled += 1;
    }
    for (const id of baseTop) {
      if (gold.has(id) && !topSet.has(id)) lostBaseline += 1;
    }
    if (query.expected_match !== 'Yes' && top.length > 0) ruleNo += 1;
  }
  return {
    floor,
    kept_new_relevant: keptNew,
    goal_new_relevant: goalNew,
    lost_baseline_relevant: lostBaseline,
    goal_no_match_nonempty: goalEval.summary.no_match_nonempty,
    rule_no_match_nonempty: ruleNo,
    unlabeled,
  };
}

function replayCases(pack, scored, goalRaw, goalEval) {
  const cases = [];
  for (const query of pack.tables.queries) {
    const gold = new Set(relevantGold(pack.tables.gold.get(query.query_id)));
    const keyword = pack.keywordByQuery.get(query.query_id) || [];
    const keywordSet = new Set(keyword.map((hit) => hit.video_id));
    const baselineVector = new Set((pack.ragByQuery.get(query.query_id) || []).map((row) => row.video_id));
    const goalVector = selectVector(scored.get(query.query_id), goalRaw).map((hit, index) => ({ video_id: hit.video_id, rank: index + 1 }));
    const goalVectorSet = new Set(goalVector.map((hit) => hit.video_id));
    const officialIds = llmIdsOf(pack.official.get(query.query_id).recall);
    const officialOrder = goalEval.orders.get(query.query_id) || [];
    const officialTop = new Set(officialOrder.slice(0, WINDOW));
    const records = ARCHITECTURES.map((architecture) => ({ architecture, record: timingOf(architecture, query.query_id) }));
    const timedOut = records.filter((item) => item.record && item.record.outcome === 'timeout').map((item) => item.architecture);
    for (const item of records) {
      const ids = successIds(item.record);
      if (!ids.length) continue;
      const beyondDual = ids.filter((id) => gold.has(id) && !keywordSet.has(id) && !baselineVector.has(id));
      if (!beyondDual.length || !timedOut.length) continue;
      const order = fuseQuery(keyword, goalVector, ids);
      const top = order.slice(0, WINDOW);
      const topSet = new Set(top);
      const gained = top.filter((id) => gold.has(id) && !officialTop.has(id));
      const displaced = Array.from(officialTop).filter((id) => gold.has(id) && !topSet.has(id));
      const unlabeled = top.filter((id) => !gold.has(id));
      cases.push({
        query_id: query.query_id,
        query: query.query,
        source: item.architecture,
        timed_out: timedOut.filter((architecture) => architecture !== item.architecture),
        llm_ids: ids,
        relevant_beyond_dual: beyondDual,
        beyond_goal_vector: beyondDual.filter((id) => !goalVectorSet.has(id)),
        entered_top15: beyondDual.filter((id) => topSet.has(id)),
        missed_top15: beyondDual.filter((id) => !topSet.has(id)),
        gained_relevant: gained,
        displaced_relevant: displaced,
        unlabeled_in_top15: unlabeled.length,
      });
    }
  }
  return cases;
}

function reportText(result) {
  const goal = result.goal;
  const lines = [];
  lines.push('# 达标档逐查询对照');
  lines.push('');
  lines.push('本轮没有调用模型，也没有改生产配置或 Reranker。关键词名次和正式实验的接受名单保持原样。阈值结果仍是同一冻结基准上的探索值。');
  lines.push('');
  lines.push('## 复现');
  lines.push('');
  lines.push(`比较规则：余弦大于或等于断点才进入候选，再按余弦从高到低、发布时间从新到旧、视频 ID 从小到大取前 30。达标档的六位显示是 ${goal.label}，完整浮点是 \`${goal.raw}\`，float64 是 \`${goal.hex}\`。它来自 ${goal.defined_by.map((item) => `${item.query_id} 的 ${item.video_id}`).join('、')}。`);
  lines.push('');
  lines.push(`用这个原始值复算，宏平均 Recall@15 是 ${round6(goal.recall)}，有效返回 ${goal.valid_returns}/108，无匹配非空 ${goal.no_match_nonempty}/12。把六位小数再转回数字后，向量候选名单与原始断点不同的查询有 ${goal.rounded_list_diffs} 条。回放用原始浮点，不用六位小数。`);
  lines.push('');
  lines.push(`同时保留的原始断点：基线 \`0.6\`，最佳召回档 \`${result.best.raw}\`（显示 ${result.best.label}，Recall@15 ${round6(result.best.recall)}）。`);
  lines.push('');
  lines.push('## 空返回转非空');
  lines.push('');
  lines.push(`达标档把 ${result.yes_flips.length} 条有答案查询和 ${result.no_flips.length} 条无匹配查询从空返回变成非空。这 ${result.yes_flips.length + result.no_flips.length} 条在检索时都没有关键词命中，正式接受名单也都是空的，达标档向量候选与这两路的重合都是 0。能分开它们的检索信号只剩向量第一名的绝对分数和前两名分差。`);
  lines.push('');
  lines.push('| 查询 | 类型 | 是否应有答案 | 第一名 | 前两名分差 | 事后新增相关 | 事后未判定 |');
  lines.push('| --- | --- | --- | ---: | ---: | ---: | ---: |');
  for (const row of result.flips) {
    lines.push(`| ${row.query_id} | ${row.query_type} | ${row.expected_match} | ${round6(row.vector_top1)} | ${round6(row.score_gap)} | ${row.posthoc_added_relevant.length} | ${row.posthoc_unlabeled_in_top15} |`);
  }
  lines.push('');
  if (result.separation.score_separable) {
    const rule = result.rule;
    lines.push(`这 18 条里，第一名分数没有重叠：有答案最低 ${round6(result.separation.yes_min)}，无匹配最高 ${round6(result.separation.no_max)}。可离线验证的一条规则是：关键词和正式接受名单都为空时，只有向量第一名大于或等于 ${round6(rule.floor)} 才沿用达标档，否则保持 0.600；其余查询仍用达标档。`);
    lines.push('');
    lines.push(`全局达标档新增相关对 ${rule.goal_new_relevant}。这条规则保住 ${rule.kept_new_relevant}，挤出原有命中 ${rule.lost_baseline_relevant}。无匹配非空返回从 ${rule.goal_no_match_nonempty} 减到 ${rule.rule_no_match_nonempty}。未标注视频仍记为未判定，Top-15 里出现 ${rule.unlabeled} 次。`);
    if (result.separation.populated_above_floor > 0) {
      lines.push(`全部 120 条里，第一名不低于这条线、但关键词或接受名单已经非空的还有 ${result.separation.populated_above_floor} 条。它们不靠这条空返回规则处理。`);
    }
  } else {
    const gapText = result.separation.gap_separable
      ? '前两名分差在这 18 条里没有重叠，但第一名已经叠在一起，不能单靠分差再加一条规则。'
      : `前两名分差同样重叠：有答案 ${round6(result.separation.yes_gap_min)} 到 ${round6(result.separation.yes_gap_max)}，无匹配 ${round6(result.separation.no_gap_min)} 到 ${round6(result.separation.no_gap_max)}。`;
    lines.push(`第一名分数重叠：有答案第一名落在 ${round6(result.separation.yes_min)} 到 ${round6(result.separation.yes_max)}，无匹配落在 ${round6(result.separation.no_min)} 到 ${round6(result.separation.no_max)}。${gapText}`);
    lines.push('');
    lines.push('信号相似、处理却应该不同的对照：');
    for (const pair of result.separation.closest) {
      lines.push(`- ${pair.no_match.query_id}（无匹配，第一名 ${round6(pair.no_match.vector_top1)}）与 ${pair.yes.query_id}（有答案，第一名 ${round6(pair.yes.vector_top1)}）只差 ${round6(pair.delta)}。`);
    }
    lines.push('');
    lines.push(`放到全部 120 条上，第一名落在这组无匹配分数区间里的还有 ${result.separation.others_in_no_band} 条，其中有答案 ${result.separation.yes_in_no_band} 条。不能用第一名或分差做逐查询放宽，也不能据此把空返回留住。这一轮不提出新的阈值或空返回规则。`);
  }
  lines.push('');
  lines.push('## Q084 与同类回放');
  lines.push('');
  lines.push('向量和关键词固定在达标档，只换上一次成功的主动召回名单，再用原来的 RRF 重算。这是单次成功的案例，不是稳定收益。');
  lines.push('');
  if (!result.replays.length) {
    lines.push('没有找到同类成功记录。');
  }
  for (const item of result.replays) {
    lines.push(`${item.query_id} 使用 ${item.source} 的名单，超时记录来自 ${item.timed_out.join('、') || '无'}。双路遗漏的相关视频 ${item.relevant_beyond_dual.length} 条，其中达标档向量里还没有的 ${item.beyond_goal_vector.length} 条。进入最终 Top-15 的是 ${item.entered_top15.join('、') || '无'}。净增相关对 ${item.gained_relevant.length}，被挤出的相关对 ${item.displaced_relevant.length}。未判定 ${item.unlabeled_in_top15} 条。`);
  }
  lines.push('');
  lines.push('## 下一轮');
  lines.push('');
  lines.push(result.next_step);
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const pack = loadLocal();
  if (pack.cacheErrors.length) {
    console.error('查询缓存不一致，已停止。');
    process.exitCode = 2;
    return;
  }
  const required = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY'];
  const missing = required.filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    console.error(`缺少只读索引凭证：${missing.join('、')}。未读取向量，也没有调用模型。`);
    process.exitCode = 2;
    return;
  }
  console.log('正在只读视频块。这一步可能超过 3 秒，不会调用模型。');
  const app = cloudbase.init({
    env: String(process.env.TCB_ENV_ID).trim(),
    secretId: String(process.env.TCB_SECRET_ID).trim(),
    secretKey: String(process.env.TCB_SECRET_KEY).trim(),
  });
  const chunks = await loadCollection(app.database(), 'search_chunks');
  const checked = checkChunks(pack.snapshot, chunks);
  if (checked.problems.length) {
    writeJson(path.join(OUT_DIR, 'stopped.json'), { problems: checked.problems });
    console.error(`索引与快照不一致 ${checked.problems.length} 项，已停止。`);
    process.exitCode = 2;
    return;
  }
  pack.videos = snapshotVideos(pack.snapshot);
  pack.chunks = checked.chunks;
  for (const video of pack.videos) {
    const chunk = pack.chunks.find((item) => String(item.sourceId) === video._id);
    if (!usableChunk(video, chunk, EMBEDDING_MODEL)) {
      console.error(`${video._id} 不能用于排名，已停止。`);
      process.exitCode = 2;
      return;
    }
  }
  const scored = scoreAll(pack.videos, pack.chunks, pack.tables.queries, pack.cache);
  const baselineEval = evaluateThreshold(pack, scored, BASELINE);
  if (round6(baselineEval.summary.recall_at_15) !== '0.665950') {
    console.error(`基线复算 ${round6(baselineEval.summary.recall_at_15)}，与 0.665950 不一致，已停止。`);
    process.exitCode = 2;
    return;
  }
  let goal = null;
  let best = null;
  for (const threshold of breakpoints(scored)) {
    const evaluated = threshold === BASELINE ? baselineEval : evaluateThreshold(pack, scored, threshold);
    if (!best || evaluated.summary.recall_at_15 > best.summary.recall_at_15 + 1e-12) {
      best = { threshold, summary: evaluated.summary };
    }
    if (!goal && evaluated.summary.recall_at_15 + 1e-12 >= TARGET) {
      goal = { threshold, evaluated };
    }
  }
  if (!goal || round6(goal.threshold) !== '0.518092') {
    console.error(`复算的达标档显示为 ${goal ? round6(goal.threshold) : '无'}，与 0.518092 不一致，已停止。`);
    process.exitCode = 2;
    return;
  }
  const goalRaw = goal.threshold;
  const definedBy = [];
  for (const [queryId, ranked] of scored) {
    ranked.forEach((hit) => {
      if (Object.is(hit.cosine, goalRaw)) definedBy.push({ query_id: queryId, video_id: hit.video_id, cosine: hit.cosine });
    });
  }
  const rounded = Number(round6(goalRaw));
  const signals = pack.tables.queries.map((query) => signalRow(query, pack, scored, baselineEval, goal.evaluated, goalRaw));
  const flips = signals.filter((row) => row.baseline_returned === 0 && row.goal_returned > 0);
  const yesFlips = flips.filter((row) => row.expected_match === 'Yes');
  const noFlips = flips.filter((row) => row.expected_match !== 'Yes');
  const yesScores = yesFlips.map((row) => row.vector_top1);
  const noScores = noFlips.map((row) => row.vector_top1);
  const yesGaps = yesFlips.map((row) => row.score_gap);
  const noGaps = noFlips.map((row) => row.score_gap);
  const noMin = Math.min(...noScores);
  const noMax = Math.max(...noScores);
  const others = signals.filter((row) => !flips.includes(row) && row.vector_top1 >= noMin && row.vector_top1 <= noMax);
  const closest = noFlips.map((noMatch) => {
    let yes = yesFlips[0];
    for (const candidate of yesFlips) {
      if (Math.abs(candidate.vector_top1 - noMatch.vector_top1) < Math.abs(yes.vector_top1 - noMatch.vector_top1)) yes = candidate;
    }
    return { no_match: noMatch, yes, delta: Math.abs(yes.vector_top1 - noMatch.vector_top1) };
  }).sort((left, right) => left.delta - right.delta);
  const scoreSeparable = !rangesOverlap(yesScores, noScores);
  const floor = scoreSeparable ? Math.min(...yesScores) : null;
  const ruleEval = scoreSeparable ? evaluateRule(pack, scored, goalRaw, floor, baselineEval, goal.evaluated) : null;
  const replays = replayCases(pack, scored, goalRaw, goal.evaluated);
  const q084Entered = replays.some((item) => item.query_id === 'Q084' && item.entered_top15.length > 0);
  let nextStep = '第一名分数和前两名分差都分不开这两组空返回。下一步不要做逐查询阈值。';
  if (scoreSeparable) {
    nextStep = `下一步只验证这一条规则：空关键词、空接受名单时，向量第一名达到 ${round6(floor)} 才使用达标档，否则保持 0.600。不要同时改主动召回。`;
  } else if (q084Entered) {
    nextStep = '检索信号重叠，不做逐查询阈值。下一步把向量阈值固定在原始达标档，关键词名单不动，只对有单次成功证据的查询替换主动召回名单并实测稳定性。Q084 的回放能进入 Top-15，但一次成功还不是稳定收益。';
  } else {
    nextStep = '第一名分数和分差都分不开有答案的空返回和无匹配的空返回。Q084 的成功名单在达标档没有把遗漏视频送进 Top-15。下一步先不要改阈值，也不要把这一次名单当成召回增益。';
  }
  const result = {
    goal: {
      label: round6(goalRaw),
      raw: goalRaw,
      hex: floatHex(goalRaw),
      comparison: 'cosine >= raw，然后按 cosine desc、publishedAt desc、video_id asc 取前 30',
      defined_by: definedBy,
      recall: goal.evaluated.summary.recall_at_15,
      valid_returns: goal.evaluated.summary.valid_returns,
      no_match_nonempty: goal.evaluated.summary.no_match_nonempty,
      rounded_list_diffs: sameLists(scored, goalRaw, rounded).length,
    },
    best: {
      label: best.threshold == null ? '无阈值' : round6(best.threshold),
      raw: best.threshold,
      hex: best.threshold == null ? null : floatHex(best.threshold),
      recall: best.summary.recall_at_15,
    },
    flips: flips.slice().sort((left, right) => right.vector_top1 - left.vector_top1),
    yes_flips: yesFlips,
    no_flips: noFlips,
    separation: {
      score_separable: scoreSeparable,
      gap_separable: !rangesOverlap(yesGaps, noGaps),
      yes_min: Math.min(...yesScores),
      yes_max: Math.max(...yesScores),
      no_min: noMin,
      no_max: noMax,
      yes_gap_min: Math.min(...yesGaps),
      yes_gap_max: Math.max(...yesGaps),
      no_gap_min: Math.min(...noGaps),
      no_gap_max: Math.max(...noGaps),
      closest,
      others_in_no_band: others.length,
      yes_in_no_band: others.filter((row) => row.expected_match === 'Yes').length,
      populated_above_floor: floor == null ? 0 : signals.filter((row) => row.vector_top1 >= floor && (row.keyword_hits > 0 || row.llm_accepted > 0)).length,
    },
    rule: ruleEval,
    replays,
    next_step: nextStep,
  };
  if (yesFlips.length !== 15 || noFlips.length !== 3) {
    result.next_step = `空返回转非空的数量是有答案 ${yesFlips.length}、无匹配 ${noFlips.length}，与上一轮的 15 和 3 不一致。先核对接线，不提出规则。`;
  }
  writeJson(path.join(OUT_DIR, 'breakpoint.json'), { baseline: 0.6, goal: result.goal, best: result.best });
  writeJson(path.join(OUT_DIR, 'signals.json'), signals);
  writeJson(path.join(OUT_DIR, 'flips.json'), result.flips);
  writeJson(path.join(OUT_DIR, 'replays.json'), replays);
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText(result), 'utf8');
  console.log(JSON.stringify({
    goal_raw: goalRaw,
    goal_hex: result.goal.hex,
    rounded_diffs: result.goal.rounded_list_diffs,
    yes_flips: yesFlips.length,
    no_flips: noFlips.length,
    separable: result.separation.separable,
    replays: replays.map((item) => ({ query_id: item.query_id, source: item.source, entered: item.entered_top15.length, gained: item.gained_relevant.length, displaced: item.displaced_relevant.length })),
  }, null, 2));
}

if (require.main === module) {
  Promise.resolve(main()).catch((error) => {
    console.error(String((error && error.message) || error).replace(/Bearer\s+\S+/gi, 'Bearer [redacted]'));
    process.exitCode = 1;
  });
}

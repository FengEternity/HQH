'use strict';

const fs = require('fs');
const path = require('path');
const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
const { EMBEDDING_DIM, EMBEDDING_MODEL } = require('../../../cloudfunctions/search/lib/searchConfig');
const { usableChunk } = require('../../../cloudfunctions/search/lib/vectorRank');
const { loadCollection, loadTables } = require('./rag-baseline');
const { readTable } = require('./hybrid-pilot-select');
const { fuseLanes, RRF_K } = require('./hybrid-fuse');
const { rankCandidates, verifyQueryCache, CANDIDATE_LIMIT, V2_THRESHOLD } = require('./rag-baseline-v2-rank');
const { scoreWindow } = require('./rag-baseline-v2-metrics');

const DATA = path.join(__dirname, '../datasets/120data');
const HYBRID = path.join(DATA, 'hybrid');
const OUT_DIR = path.join(HYBRID, 'threshold-scan');
const BASELINE = 0.6;
const WINDOW = 15;
const TARGET = 0.85;
const OFFICIAL_RECALL = 0.66595;

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function round6(value) {
  return Number(value).toFixed(6);
}

function mean(values) {
  const nums = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (!nums.length) return null;
  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

function llmIdsOf(recall) {
  if (!recall || recall.reason !== 'OK_NONEMPTY' || recall.ranked_by !== 'model') return [];
  return (recall.accepted_ids || []).map((id) => String(id));
}

function fuseQuery(keywordHits, vectorHits, llmIds) {
  const lanes = [
    { source: 'keyword', status: 'OK', hits: keywordHits },
    { source: 'rag', status: 'OK', hits: vectorHits },
    llmIds.length
      ? { source: 'llm', status: 'OK', hits: llmIds.map((id, index) => ({ video_id: id, rank: index + 1 })) }
      : { source: 'llm', status: 'FAILED', hits: [] },
  ];
  return fuseLanes(lanes, RRF_K).map((row) => row.video_id);
}

function idealRecall(goldIds, poolIds) {
  if (!goldIds.length) return null;
  let inside = 0;
  for (const id of goldIds) {
    if (poolIds.has(id)) inside += 1;
  }
  return Math.min(WINDOW, inside) / goldIds.length;
}

function metricRow(query, order, goldRows) {
  const yes = query.expected_match === 'Yes';
  const scored = scoreWindow(order.slice(0, WINDOW).map((videoId) => ({ video_id: videoId })), yes ? goldRows : []);
  return {
    recall: yes ? scored.recall : null,
    precision: yes && scored.returned > 0 ? scored.precision : null,
    ndcg: yes ? scored.ndcg : null,
    hit: yes ? scored.hitAt1 : null,
    returned: scored.returned,
  };
}

function summarizeArms(queries, byQuery) {
  const yes = queries.filter((query) => query.expected_match === 'Yes');
  const arms = yes.map((query) => byQuery.get(query.query_id));
  const types = {};
  for (const type of ['DIRECT', 'NATURAL_LANGUAGE', 'SEMANTIC_REWRITE']) {
    types[type] = mean(yes.filter((query) => query.query_type === type).map((query) => byQuery.get(query.query_id).recall));
  }
  const no = queries.filter((query) => query.expected_match !== 'Yes');
  const nonempty = no.filter((query) => byQuery.get(query.query_id).returned > 0);
  return {
    recall_at_15: mean(arms.map((row) => row.recall)),
    ndcg_at_15: mean(arms.map((row) => row.ndcg)),
    hit_at_1: mean(arms.map((row) => row.hit)),
    precision_returned: mean(arms.map((row) => row.precision)),
    valid_returns: arms.filter((row) => row.precision != null).length,
    yes_queries: yes.length,
    recall_by_type: types,
    no_match_queries: no.length,
    no_match_nonempty: nonempty.length,
    no_match_videos: nonempty.reduce((sum, query) => sum + byQuery.get(query.query_id).returned, 0),
  };
}

function relevantGold(rows) {
  return (rows || []).filter((row) => Number(row.final_grade) >= 2).map((row) => String(row.video_id));
}

function loadLocal() {
  const tables = loadTables();
  const snapshot = readTable(path.join(DATA, 'baseline-v2/video-snapshot.csv'));
  const keyword = readTable(path.join(HYBRID, 'keyword-results.csv'));
  const rag = readTable(path.join(HYBRID, 'rag-results.csv'));
  const cache = JSON.parse(fs.readFileSync(path.join(DATA, 'threshold-sweep/query-embeddings.json'), 'utf8'));
  const cacheErrors = verifyQueryCache(tables.queries, [], cache);
  const keywordByQuery = new Map();
  for (const row of keyword) {
    if (!row.video_id) continue;
    if (!keywordByQuery.has(row.query_id)) keywordByQuery.set(row.query_id, []);
    keywordByQuery.get(row.query_id).push({
      video_id: row.video_id,
      rank: Number(row.rank),
      video_title: row.video_title || '',
    });
  }
  const ragByQuery = new Map();
  for (const row of rag) {
    if (!row.video_id) continue;
    if (!ragByQuery.has(row.query_id)) ragByQuery.set(row.query_id, []);
    ragByQuery.get(row.query_id).push(row);
  }
  for (const rows of ragByQuery.values()) rows.sort((left, right) => Number(left.rank) - Number(right.rank));
  const official = new Map();
  for (const query of tables.queries) {
    official.set(query.query_id, JSON.parse(fs.readFileSync(path.join(HYBRID, 'official/e2e', `${query.query_id}.json`), 'utf8')));
  }
  return { tables, snapshot, cache, cacheErrors, keywordByQuery, ragByQuery, official };
}

function snapshotVideos(snapshot) {
  return snapshot.map((row) => ({
    _id: row.video_id,
    status: 'published',
    title: row.video_title || '',
    publishedAt: Number(row.published_at) || 0,
    contentHash: row.content_hash,
  }));
}

function checkChunks(snapshot, chunks) {
  const problems = [];
  const videoChunks = chunks.filter((chunk) => chunk && chunk.sourceType === 'video');
  const bySource = new Map();
  for (const chunk of videoChunks) {
    const id = String(chunk.sourceId || '');
    if (!id || bySource.has(id)) {
      problems.push(`视频块编号重复或为空：${id}`);
      continue;
    }
    bySource.set(id, chunk);
  }
  const snapIds = snapshot.map((row) => row.video_id);
  if (new Set(snapIds).size !== 78 || snapIds.length !== 78) problems.push(`快照视频数 ${snapIds.length}`);
  for (const row of snapshot) {
    const chunk = bySource.get(row.video_id);
    if (!chunk) {
      problems.push(`缺少视频块 ${row.video_id}`);
      continue;
    }
    if (chunk.status !== 'ready') problems.push(`${row.video_id} 块状态 ${chunk.status}`);
    if (String(chunk.contentHash || '') !== String(row.content_hash || '')) problems.push(`${row.video_id} 内容哈希不一致`);
    if (chunk.embeddingModel !== EMBEDDING_MODEL) problems.push(`${row.video_id} 模型 ${chunk.embeddingModel || ''}`);
    if (!Array.isArray(chunk.embedding) || chunk.embedding.length !== EMBEDDING_DIM) problems.push(`${row.video_id} 维度不符`);
  }
  const extras = [];
  for (const id of bySource.keys()) {
    if (!snapIds.includes(id)) extras.push(id);
  }
  if (extras.length) problems.push(`快照外还有 ${extras.length} 个视频块`);
  return { problems, extras, chunks: videoChunks };
}

function scoreAll(videos, chunks, queries, cache) {
  const scored = new Map();
  for (const query of queries) {
    const ranked = rankCandidates({
      videos,
      chunks,
      queryEmbedding: cache.items[query.query_id].embedding,
      model: EMBEDDING_MODEL,
      threshold: null,
      limit: videos.length,
    });
    scored.set(query.query_id, ranked);
  }
  return scored;
}

function compareBaseline(pack, scored) {
  const differences = [];
  const orders = new Map();
  for (const query of pack.tables.queries) {
    const fresh = rankCandidates({
      videos: pack.videos,
      chunks: pack.chunks,
      queryEmbedding: pack.cache.items[query.query_id].embedding,
      model: EMBEDDING_MODEL,
      threshold: BASELINE,
      limit: CANDIDATE_LIMIT,
    });
    const saved = pack.ragByQuery.get(query.query_id) || [];
    if (fresh.length !== saved.length) {
      differences.push(`${query.query_id} 向量条数 计算 ${fresh.length}，保存 ${saved.length}`);
    }
    const length = Math.max(fresh.length, saved.length);
    for (let index = 0; index < length; index += 1) {
      const left = fresh[index];
      const right = saved[index];
      if (!left || !right || left.video_id !== right.video_id) {
        differences.push(`${query.query_id} 第 ${index + 1} 名 ${left ? left.video_id : '无'} / ${right ? right.video_id : '无'}`);
        break;
      }
      if (round6(left.cosine) !== round6(right.cosine_score)) {
        differences.push(`${query.query_id} ${left.video_id} 分数 ${round6(left.cosine)} / ${round6(right.cosine_score)}`);
      }
    }
    const keywordHits = pack.keywordByQuery.get(query.query_id) || [];
    const vectorHits = fresh.map((hit, index) => ({ video_id: hit.video_id, rank: index + 1, video_title: hit.video_title }));
    const llmIds = llmIdsOf(pack.official.get(query.query_id).recall);
    const order = fuseQuery(keywordHits, vectorHits, llmIds);
    orders.set(query.query_id, order);
    const officialOrder = pack.official.get(query.query_id).A.order || [];
    const top = order.slice(0, WINDOW).join(',');
    const savedTop = officialOrder.slice(0, WINDOW).join(',');
    if (top !== savedTop) differences.push(`${query.query_id} A 的 Top-15 与正式结果不同`);
  }
  const yes = pack.tables.queries.filter((query) => query.expected_match === 'Yes');
  const recalls = yes.map((query) => metricRow(query, orders.get(query.query_id), pack.tables.gold.get(query.query_id)).recall);
  const macro = mean(recalls);
  if (round6(macro) !== round6(OFFICIAL_RECALL)) {
    differences.push(`宏平均 Recall@15 ${round6(macro)}，正式结果 ${round6(OFFICIAL_RECALL)}`);
  }
  return { differences, orders, macro, scoredCount: scored.size };
}

function evaluateThreshold(pack, scored, threshold) {
  const byQuery = new Map();
  const orders = new Map();
  for (const query of pack.tables.queries) {
    const sorted = scored.get(query.query_id);
    const selected = (threshold == null ? sorted : sorted.filter((hit) => hit.cosine >= threshold)).slice(0, CANDIDATE_LIMIT);
    const vectorHits = selected.map((hit, index) => ({ video_id: hit.video_id, rank: index + 1 }));
    const order = fuseQuery(pack.keywordByQuery.get(query.query_id) || [], vectorHits, llmIdsOf(pack.official.get(query.query_id).recall));
    orders.set(query.query_id, order);
    byQuery.set(query.query_id, metricRow(query, order, pack.tables.gold.get(query.query_id)));
  }
  return { summary: summarizeArms(pack.tables.queries, byQuery), orders, byQuery };
}

function upperBound(pack, scored) {
  const recalls = [];
  for (const query of pack.tables.queries) {
    if (query.expected_match !== 'Yes') continue;
    const goldIds = relevantGold(pack.tables.gold.get(query.query_id));
    const pool = new Set((pack.keywordByQuery.get(query.query_id) || []).map((hit) => hit.video_id));
    for (const hit of scored.get(query.query_id).slice(0, CANDIDATE_LIMIT)) pool.add(hit.video_id);
    for (const id of llmIdsOf(pack.official.get(query.query_id).recall)) pool.add(id);
    recalls.push(idealRecall(goldIds, pool));
  }
  return mean(recalls);
}

function movement(pack, baselineOrders, orders) {
  const entered = [];
  const parked = [];
  const absent = [];
  const displaced = [];
  const unlabeled = [];
  for (const query of pack.tables.queries) {
    if (query.expected_match !== 'Yes') continue;
    const goldIds = relevantGold(pack.tables.gold.get(query.query_id));
    const goldSet = new Set(goldIds);
    const before = baselineOrders.get(query.query_id) || [];
    const after = orders.get(query.query_id) || [];
    const beforeTop = new Set(before.slice(0, WINDOW));
    const afterTop = new Set(after.slice(0, WINDOW));
    const afterAll = new Map(after.map((id, index) => [id, index + 1]));
    for (const id of goldIds) {
      const wasTop = beforeTop.has(id);
      const rank = afterAll.get(id) || null;
      if (!wasTop && rank != null && rank <= WINDOW) entered.push({ query_id: query.query_id, video_id: id });
      else if (!wasTop && rank != null && rank > WINDOW) parked.push({ query_id: query.query_id, video_id: id, rank });
      else if (!wasTop && rank == null) absent.push({ query_id: query.query_id, video_id: id });
      if (wasTop && (rank == null || rank > WINDOW)) displaced.push({ query_id: query.query_id, video_id: id, rank });
    }
    after.slice(0, WINDOW).forEach((id) => {
      if (!goldSet.has(id)) unlabeled.push({ query_id: query.query_id, video_id: id });
    });
  }
  return { entered, parked, absent, displaced, unlabeled };
}

function recallEvidence(pack, scored, bestOrders) {
  const notes = [];
  for (const query of pack.tables.queries) {
    if (query.expected_match !== 'Yes') continue;
    const goldSet = new Set(relevantGold(pack.tables.gold.get(query.query_id)));
    const dual = new Set((pack.keywordByQuery.get(query.query_id) || []).map((hit) => hit.video_id));
    for (const hit of (pack.ragByQuery.get(query.query_id) || [])) {
      if (Number(hit.rank) >= 1 && Number(hit.rank) <= CANDIDATE_LIMIT) dual.add(hit.video_id);
    }
    const officialIds = llmIdsOf(pack.official.get(query.query_id).recall).filter((id) => goldSet.has(id) && !dual.has(id));
    const timing = ['A', 'C1', 'C2'].map((architecture) => {
      const file = path.join(HYBRID, 'timing-e2e-120/queries', architecture, `${query.query_id}.json`);
      if (!fs.existsSync(file)) return null;
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    }).filter(Boolean);
    const timedOut = timing.filter((row) => row.outcome === 'timeout' || (row.recall && row.recall.reason === 'TIMEOUT')).map((row) => row.architecture);
    const recovered = [];
    for (const row of timing) {
      for (const id of row.llm_ids || []) {
        if (goldSet.has(id) && !dual.has(id)) recovered.push({ architecture: row.architecture, video_id: id });
      }
    }
    const vectorRank = new Map(scored.get(query.query_id).map((hit, index) => [hit.video_id, index + 1]));
    const beyond30 = relevantGold(pack.tables.gold.get(query.query_id)).filter((id) => (vectorRank.get(id) || 999) > CANDIDATE_LIMIT && !dual.has(id));
    const still = relevantGold(pack.tables.gold.get(query.query_id)).filter((id) => !(bestOrders.get(query.query_id) || []).slice(0, WINDOW).includes(id));
    if (still.length && (officialIds.length || recovered.length || timedOut.length)) {
      notes.push({
        query_id: query.query_id,
        official_reason: pack.official.get(query.query_id).recall.reason,
        official_relevant_beyond_dual: officialIds,
        timing_timeout: timedOut,
        timing_recovered_beyond_dual: recovered,
        relevant_outside_vector_top30: beyond30,
        still_missing: still,
      });
    }
  }
  return notes;
}

function thresholdLabel(value) {
  return value == null ? '无阈值' : round6(value);
}

function reportText(result) {
  const lines = [];
  lines.push('# 向量阈值离线扫描');
  lines.push('');
  lines.push('本轮没有调用模型。关键词名次和主动召回的 `accepted_ids` 来自正式质量实验；空返回和超时没有召回编号。向量按冻结快照重新计算，RRF 的 k 是 60。阈值结果是同一冻结基准上的探索值。');
  lines.push('');
  lines.push(`基线 0.600 / Top-30 的宏平均 Recall@15 是 ${round6(result.baseline.macro)}。取消阈值、仍取向量前 30，并且池中的相关视频优先进入前 15 时，上限是 ${round6(result.upper)}。${result.upper + 1e-12 >= TARGET ? '只放宽阈值，在理想排序下可以达到 0.85。' : `即使排序理想，上限仍比 0.85 低 ${round6(TARGET - result.upper)}。`}`);
  lines.push('');
  const bestRecall = result.best.summary.recall_at_15;
  const gap = TARGET - bestRecall;
  lines.push(`A 的实际融合里，最佳档是 ${thresholdLabel(result.best.threshold)}，Recall@15 ${round6(bestRecall)}。${gap > 1e-12 ? `距离 0.85 还差 ${round6(gap)}。` : `它高于 0.85，高出 ${round6(bestRecall - TARGET)}。`}${result.goal ? `达到 0.85 的最高阈值是 ${thresholdLabel(result.goal.threshold)}。` : '没有任何一档达到 0.85。'}`);
  lines.push('');
  lines.push('## 关键阈值');
  lines.push('');
  lines.push('| 阈值 | Recall@15 | NDCG@15 | Hit@1 | Precision@Returned | 有效返回 | DIRECT | 自然语言 | 语义改写 | 无匹配非空 | 无匹配视频 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of result.keyRows) {
    const summary = row.summary;
    lines.push(`| ${thresholdLabel(row.threshold)} | ${round6(summary.recall_at_15)} | ${round6(summary.ndcg_at_15)} | ${round6(summary.hit_at_1)} | ${round6(summary.precision_returned)} | ${summary.valid_returns}/108 | ${round6(summary.recall_by_type.DIRECT)} | ${round6(summary.recall_by_type.NATURAL_LANGUAGE)} | ${round6(summary.recall_by_type.SEMANTIC_REWRITE)} | ${summary.no_match_nonempty}/12 | ${summary.no_match_videos} |`);
  }
  lines.push('');
  lines.push('## 195 个基线漏召回对');
  lines.push('');
  for (const row of result.keyRows) {
    const move = row.movement;
    lines.push(`${thresholdLabel(row.threshold)}：进入最终 Top-15 ${move.entered.length}，进入候选池但留在 Top-15 外 ${move.parked.length}，仍未进池 ${move.absent.length}。原本命中、这次被挤出 Top-15 的相关对 ${move.displaced.length}。未标注视频出现在 Top-15 的有 ${move.unlabeled.length} 条，单列为未判定。`);
  }
  lines.push('');
  lines.push(`最佳档剩下的 ${result.best.movement.parked.length + result.best.movement.absent.length} 对里，${result.best.movement.parked.length} 对已经在池中、排在第 15 名以外，${result.best.movement.absent.length} 对仍未进池。`);
  if (result.goal) {
    const goalRow = result.keyRows.find((row) => thresholdLabel(row.threshold) === thresholdLabel(result.goal.threshold));
    if (goalRow) {
      const left = goalRow.movement.parked.length + goalRow.movement.absent.length;
      lines.push(`若停在刚好达到 0.85 的 ${thresholdLabel(result.goal.threshold)}，剩下的 ${left} 对里有 ${goalRow.movement.absent.length} 对仍未进池，${goalRow.movement.parked.length} 对留在第 15 名以外。`);
    }
  }
  lines.push('');
  lines.push('## 下一轮');
  lines.push('');
  const priority = result.evidence.filter((row) => {
    const still = new Set(row.still_missing || []);
    const brought = (row.timing_recovered_beyond_dual || []).filter((item) => still.has(item.video_id));
    return brought.length && (row.timing_timeout || []).length;
  });
  lines.push(`仍漏召回、且某次计时成功带回过这些仍漏的双路遗漏视频、另一次超时的查询：${priority.map((row) => row.query_id).join('、') || '无'}。`);
  lines.push('');
  lines.push('全部断点在 `thresholds.csv`。逐查询差异在 `query-diffs.json`。');
  lines.push('');
  return lines.join('\n');
}

function localFusionCheck(pack) {
  let fullDiff = 0;
  const recalls = [];
  const differences = [];
  for (const query of pack.tables.queries) {
    const saved = (pack.ragByQuery.get(query.query_id) || []).map((row) => ({
      video_id: row.video_id,
      rank: Number(row.rank),
    }));
    const order = fuseQuery(pack.keywordByQuery.get(query.query_id) || [], saved, llmIdsOf(pack.official.get(query.query_id).recall));
    const officialOrder = pack.official.get(query.query_id).A.order || [];
    if (order.join(',') !== officialOrder.join(',')) {
      fullDiff += 1;
      if (differences.length < 20) differences.push(`${query.query_id} 用保存的向量名单融合后，A 的顺序与正式结果不同`);
    }
    if (query.expected_match === 'Yes') {
      recalls.push(metricRow(query, order, pack.tables.gold.get(query.query_id)).recall);
    }
  }
  const macro = mean(recalls);
  if (round6(macro) !== round6(OFFICIAL_RECALL)) differences.push(`保存名单融合后的宏平均 ${round6(macro)}`);
  return { differences, fullDiff, macro };
}

async function main() {
  const pack = loadLocal();
  const local = localFusionCheck(pack);
  if (pack.cacheErrors.length || local.differences.length) {
    writeJson(path.join(OUT_DIR, 'baseline-check.json'), {
      stopped: true,
      cache_errors: pack.cacheErrors,
      saved_lane_differences: local.differences,
    });
    console.error('本地对照没有通过，未读取索引。');
    process.exitCode = 2;
    return;
  }
  console.log(`保存的关键词、向量和接受名单已复现 A 组顺序，宏平均 Recall@15 ${round6(local.macro)}。查询缓存一致。本轮模型调用预算 0。`);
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
  pack.videos = snapshotVideos(pack.snapshot);
  pack.chunks = checked.chunks;
  if (checked.problems.length) {
    writeJson(path.join(OUT_DIR, 'baseline-check.json'), { stopped: true, problems: checked.problems, extra_chunk_source_ids: checked.extras });
    console.error(`索引与快照不一致 ${checked.problems.length} 项，已停止，未重新嵌入。`);
    process.exitCode = 2;
    return;
  }
  for (const video of pack.videos) {
    const chunk = pack.chunks.find((item) => String(item.sourceId) === video._id);
    if (!usableChunk(video, chunk, EMBEDDING_MODEL)) {
      writeJson(path.join(OUT_DIR, 'baseline-check.json'), { stopped: true, problems: [`${video._id} 不能用于排名`] });
      process.exitCode = 2;
      return;
    }
  }
  const scored = scoreAll(pack.videos, pack.chunks, pack.tables.queries, pack.cache);
  const baseline = compareBaseline(pack, scored);
  if (baseline.differences.length) {
    writeJson(path.join(OUT_DIR, 'baseline-check.json'), { stopped: true, macro: baseline.macro, differences: baseline.differences });
    fs.writeFileSync(path.join(OUT_DIR, 'report.md'), `# 向量阈值离线扫描\n\n基线对照不一致，扫描没有开始。\n\n${baseline.differences.slice(0, 40).map((line) => `- ${line}`).join('\n')}\n`, 'utf8');
    console.error(`基线不一致 ${baseline.differences.length} 项，已停止扫描。`);
    process.exitCode = 2;
    return;
  }
  const points = new Set([BASELINE]);
  for (const ranked of scored.values()) {
    ranked.slice(0, CANDIDATE_LIMIT).forEach((hit) => {
      if (hit.cosine < BASELINE) points.add(hit.cosine);
    });
  }
  const thresholds = [BASELINE].concat(Array.from(points).filter((value) => value < BASELINE).sort((left, right) => right - left)).concat([null]);
  const rows = [];
  let best = null;
  let goal = null;
  const baselineEval = evaluateThreshold(pack, scored, BASELINE);
  const pathDiffs = [];
  for (const query of pack.tables.queries) {
    const left = baseline.orders.get(query.query_id).join(',');
    const right = baselineEval.orders.get(query.query_id).join(',');
    if (left !== right) pathDiffs.push(`${query.query_id} 重新计算的融合顺序与阈值过滤结果不同`);
  }
  if (pathDiffs.length) {
    writeJson(path.join(OUT_DIR, 'baseline-check.json'), { stopped: true, differences: pathDiffs });
    console.error('基线两条计算路径不一致，已停止扫描。');
    process.exitCode = 2;
    return;
  }
  for (const threshold of thresholds) {
    const evaluated = threshold === BASELINE ? baselineEval : evaluateThreshold(pack, scored, threshold);
    const record = { threshold, summary: evaluated.summary, orders: evaluated.orders };
    rows.push(record);
    if (!best || record.summary.recall_at_15 > best.summary.recall_at_15 + 1e-12) best = record;
    if (record.summary.recall_at_15 + 1e-12 >= TARGET && !goal) goal = record;
  }
  const upper = upperBound(pack, scored);
  const keyThresholds = [BASELINE, best.threshold, goal && goal.threshold, null];
  const seen = new Set();
  const keyRows = [];
  for (const threshold of keyThresholds) {
    const label = thresholdLabel(threshold);
    if (seen.has(label)) continue;
    seen.add(label);
    const found = rows.find((row) => thresholdLabel(row.threshold) === label);
    keyRows.push({ threshold: found.threshold, summary: found.summary, movement: movement(pack, baselineEval.orders, found.orders) });
  }
  const bestRow = keyRows.find((row) => thresholdLabel(row.threshold) === thresholdLabel(best.threshold));
  const openEval = rows[rows.length - 1];
  const queryDiffs = pack.tables.queries.map((query) => {
    const goldIds = query.expected_match === 'Yes' ? relevantGold(pack.tables.gold.get(query.query_id)) : [];
    const baselineTop = baselineEval.orders.get(query.query_id).slice(0, WINDOW);
    const bestTop = best.orders.get(query.query_id).slice(0, WINDOW);
    const baselineSet = new Set(baselineTop);
    const bestSet = new Set(bestTop);
    return {
      query_id: query.query_id,
      query_type: query.query_type,
      expected_match: query.expected_match,
      baseline_recall: baselineEval.byQuery.get(query.query_id).recall,
      best_recall: metricRow(query, best.orders.get(query.query_id), pack.tables.gold.get(query.query_id)).recall,
      open_recall: metricRow(query, openEval.orders.get(query.query_id), pack.tables.gold.get(query.query_id)).recall,
      baseline_top15: baselineTop,
      best_top15: bestTop,
      added_relevant: goldIds.filter((id) => !baselineSet.has(id) && bestSet.has(id)),
      displaced_relevant: goldIds.filter((id) => baselineSet.has(id) && !bestSet.has(id)),
      still_missing: goldIds.filter((id) => !bestSet.has(id)),
    };
  });
  const header = ['threshold', 'recall_at_15', 'ndcg_at_15', 'hit_at_1', 'precision_returned', 'valid_returns', 'recall_direct', 'recall_natural_language', 'recall_semantic_rewrite', 'no_match_nonempty', 'no_match_videos'];
  const csv = [header.join(',')];
  for (const row of rows) {
    const summary = row.summary;
    csv.push([
      thresholdLabel(row.threshold),
      summary.recall_at_15,
      summary.ndcg_at_15,
      summary.hit_at_1,
      summary.precision_returned,
      summary.valid_returns,
      summary.recall_by_type.DIRECT,
      summary.recall_by_type.NATURAL_LANGUAGE,
      summary.recall_by_type.SEMANTIC_REWRITE,
      summary.no_match_nonempty,
      summary.no_match_videos,
    ].join(','));
  }
  const result = {
    baseline,
    upper,
    best: { threshold: best.threshold, summary: best.summary, movement: bestRow.movement },
    goal: goal ? { threshold: goal.threshold, summary: goal.summary } : null,
    keyRows,
    evidence: recallEvidence(pack, scored, best.orders),
  };
  writeJson(path.join(OUT_DIR, 'baseline-check.json'), { stopped: false, macro: baseline.macro, differences: [] });
  writeJson(path.join(OUT_DIR, 'summary.json'), {
    baseline_recall_at_15: baseline.macro,
    upper_recall_at_15: upper,
    best_threshold: thresholdLabel(best.threshold),
    best_recall_at_15: best.summary.recall_at_15,
    goal_threshold: goal ? thresholdLabel(goal.threshold) : null,
    scanned_thresholds: rows.length,
    extra_chunk_source_ids: checked.extras,
  });
  writeJson(path.join(OUT_DIR, 'query-diffs.json'), queryDiffs);
  writeJson(path.join(OUT_DIR, 'pair-movement.json'), Object.fromEntries(keyRows.map((row) => [thresholdLabel(row.threshold), row.movement])));
  fs.writeFileSync(path.join(OUT_DIR, 'thresholds.csv'), `\uFEFF${csv.join('\r\n')}\r\n`);
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText(result), 'utf8');
  console.log(JSON.stringify({
    baseline: round6(baseline.macro),
    upper: round6(upper),
    best: thresholdLabel(best.threshold),
    best_recall: round6(best.summary.recall_at_15),
    goal: goal ? thresholdLabel(goal.threshold) : null,
    scanned: rows.length,
  }, null, 2));
}

module.exports = {
  BASELINE,
  TARGET,
  WINDOW,
  checkChunks,
  evaluateThreshold,
  fuseQuery,
  idealRecall,
  llmIdsOf,
  loadLocal,
  metricRow,
  relevantGold,
  round6,
  scoreAll,
  snapshotVideos,
};

if (require.main === module) {
  Promise.resolve(main()).catch((error) => {
    console.error(String((error && error.message) || error).replace(/Bearer\s+\S+/gi, 'Bearer [redacted]'));
    process.exitCode = 1;
  });
}

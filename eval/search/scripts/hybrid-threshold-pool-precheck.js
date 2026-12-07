'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
const { EMBEDDING_MODEL } = require('../../../cloudfunctions/search/lib/searchConfig');
const { usableChunk } = require('../../../cloudfunctions/search/lib/vectorRank');
const { loadCollection } = require('./rag-baseline');
const { CANDIDATE_LIMIT, EVAL_WINDOW } = require('./rag-baseline-v2-rank');
const {
  EXPECTED_SHA,
  inputSha,
  listPriceCny,
  loadFrozenPrompt,
  scoreArm,
} = require('./hybrid-official-common');
const { ratingSchema } = require('./hybrid-rerank-v21');
const {
  PUBLISHED_EXAMPLE_MAX_LENGTH,
  requestBody,
  wireBody,
} = require('./hybrid-official-c2');
const {
  BASELINE,
  WINDOW,
  checkChunks,
  evaluateThreshold,
  fuseQuery,
  loadLocal,
  llmIdsOf,
  metricRow,
  round6,
  scoreAll,
  snapshotVideos,
} = require('./hybrid-threshold-scan');

const OUT_DIR = path.join(__dirname, '../datasets/120data/hybrid/threshold-pool-precheck');
const HYBRID = path.join(__dirname, '../datasets/120data/hybrid');
const GOAL_HEX = '3fe094360b3a6310';
const C2_SERIALIZATION = 'title-brand-model-tags-intro-v1';
const OFFICIAL_BASELINES = {
  A: { recall_at_15: 0.665950, precision_returned: 0.786511, ndcg_at_15: 0.676359, hit_at_1: 0.750000, valid_returns: '93/108' },
  C1: { recall_at_15: 0.663635, precision_returned: 0.785794, ndcg_at_15: 0.690617, hit_at_1: 0.796296, valid_returns: '93/108' },
  C2: { recall_at_15: 0.665950, precision_returned: 0.786511, ndcg_at_15: 0.682473, hit_at_1: 0.777778, valid_returns: '93/108' },
};

function goalThreshold() {
  return Buffer.from(GOAL_HEX, 'hex').readDoubleBE(0);
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function c2InputSha(query, documents) {
  return sha256(JSON.stringify({
    serialization: C2_SERIALIZATION,
    request: wireBody(requestBody(query, documents)),
  }));
}

function mean(values) {
  const nums = (values || []).filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (!nums.length) return null;
  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function gradeOf(goldRows, videoId) {
  const row = (goldRows || []).find((item) => String(item.video_id) === String(videoId));
  if (!row) return null;
  const grade = Number(row.final_grade);
  return Number.isFinite(grade) ? grade : null;
}

function idealOrder(ids, goldRows) {
  return (ids || []).slice().sort((left, right) => {
    const leftGrade = gradeOf(goldRows, left);
    const rightGrade = gradeOf(goldRows, right);
    const leftScore = leftGrade == null ? -1 : leftGrade;
    const rightScore = rightGrade == null ? -1 : rightGrade;
    if (rightScore !== leftScore) return rightScore - leftScore;
    return String(left).localeCompare(String(right));
  });
}

function bucketOf(size) {
  if (size <= 0) return '0';
  if (size <= EVAL_WINDOW) return '1-15';
  return '>15';
}

function fitLine(points) {
  const rows = points.filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y));
  if (rows.length < 2) return null;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  for (const point of rows) {
    sumX += point.x;
    sumY += point.y;
    sumXX += point.x * point.x;
    sumXY += point.x * point.y;
  }
  const denominator = rows.length * sumXX - sumX * sumX;
  if (denominator === 0) return null;
  const slope = (rows.length * sumXY - sumX * sumY) / denominator;
  const intercept = (sumY - slope * sumX) / rows.length;
  return { slope, intercept, samples: rows.length, max_x: Math.max(...rows.map((point) => point.x)) };
}

function estimateTokens(fit, count) {
  if (!fit) return null;
  return Math.max(0, fit.intercept + fit.slope * count);
}

function macroOf(queries, orders, gold) {
  const yes = queries.filter((query) => query.expected_match === 'Yes');
  const arms = yes.map((query) => scoreArm(
    query,
    (orders.get(query.query_id) || []).slice(0, WINDOW),
    gold.get(query.query_id),
    false,
  ));
  const no = queries.filter((query) => query.expected_match !== 'Yes');
  const noArms = no.map((query) => scoreArm(query, (orders.get(query.query_id) || []).slice(0, WINDOW), [], false));
  return {
    queries: yes.length,
    recall_at_15: mean(arms.map((arm) => arm.ranking.recall)),
    precision_returned: mean(arms.map((arm) => arm.ranking.precision)),
    ndcg_at_15: mean(arms.map((arm) => arm.ranking.ndcg)),
    hit_at_1: mean(arms.map((arm) => arm.ranking.hit_at_1)),
    valid_returns: arms.filter((arm) => arm.precision_defined).length,
    no_match_queries: no.length,
    no_match_nonempty: noArms.filter((arm) => arm.returned > 0).length,
    no_match_videos: noArms.reduce((sum, arm) => sum + arm.returned, 0),
  };
}

function schemaCovers(ids) {
  const schema = ratingSchema(ids);
  const ratings = schema.json_schema.schema.properties.ratings;
  const required = ratings.required || [];
  const keys = Object.keys(ratings.properties || {});
  const sameRequired = required.length === ids.length && required.every((id, index) => id === ids[index]);
  const sameKeys = keys.length === ids.length && ids.every((id) => keys.includes(id));
  return schema.json_schema.strict === true && ratings.additionalProperties === false && sameRequired && sameKeys;
}

function requestClass({ ids, historicalIds, rebuiltHash, historicalHash, promptOk, schemaOk, metadataOk }) {
  if (!ids.length) return 'skip_empty';
  if (!metadataOk) return 'blocked_metadata';
  if (!promptOk || !schemaOk) return 'blocked_prompt_or_schema';
  const sameOrder = ids.length === historicalIds.length && ids.every((id, index) => id === historicalIds[index]);
  if (sameOrder && rebuiltHash && historicalHash && rebuiltHash === historicalHash) return 'reuse';
  if (sameOrder && rebuiltHash !== historicalHash) return 'blocked_metadata';
  return 'new';
}

function countPlans(rows, field) {
  const values = rows.map((row) => row[field]);
  return {
    skip_empty: values.filter((value) => value === 'skip_empty').length,
    reuse: values.filter((value) => value === 'reuse').length,
    new: values.filter((value) => value === 'new').length,
    blocked_metadata: values.filter((value) => value === 'blocked_metadata').length,
    blocked_prompt_or_schema: values.filter((value) => value === 'blocked_prompt_or_schema').length,
    blocked_length: values.filter((value) => value === 'blocked_length').length,
  };
}

function addFields(catalog, conflicts, fields, source) {
  if (!fields || !fields.id) return;
  const saved = {
    id: String(fields.id),
    title: String(fields.title || ''),
    brand: String(fields.brand || ''),
    model: String(fields.model || ''),
    tags: String(fields.tags || ''),
    intro: String(fields.intro || ''),
  };
  const previous = catalog.get(saved.id);
  if (!previous) catalog.set(saved.id, saved);
  else if (JSON.stringify(previous) !== JSON.stringify(saved)) conflicts.push(`${saved.id} 在 ${source} 的字段与已保存字段不同`);
}

function ingestMessage(catalog, conflicts, message, source) {
  if (!message) return;
  const parsed = JSON.parse(message);
  for (const candidate of parsed.candidates || []) addFields(catalog, conflicts, candidate, source);
}

function loadFieldCatalog() {
  const catalog = new Map();
  const conflicts = [];
  for (const name of ['e2e', 'fixed-b']) {
    const dir = path.join(HYBRID, 'official', name);
    for (const file of fs.readdirSync(dir).filter((item) => /^Q\d{3}\.json$/.test(item))) {
      const record = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      const nodes = [record.C1, record.B, record];
      for (const node of nodes) {
        if (!node) continue;
        ingestMessage(catalog, conflicts, node.user_message, `${name}/${file}`);
        if (node.rating) ingestMessage(catalog, conflicts, node.rating.user_message, `${name}/${file}`);
      }
    }
  }
  return { catalog, conflicts };
}

function candidateMessage(queryText, ids, catalog) {
  const candidates = [];
  const missing = [];
  for (const id of ids) {
    const fields = catalog.get(id);
    if (!fields) missing.push(id);
    else candidates.push(fields);
  }
  return {
    missing,
    message: missing.length ? '' : JSON.stringify({ query: queryText, candidates }),
  };
}

function c2Documents(ids, catalog) {
  const documents = [];
  const missing = [];
  for (const id of ids) {
    const fields = catalog.get(id);
    if (!fields) {
      missing.push(id);
      continue;
    }
    documents.push([
      `标题：${fields.title}`,
      `品牌：${fields.brand}`,
      `型号：${fields.model}`,
      `标签：${fields.tags}`,
      `简介：${fields.intro}`,
    ].join('\n'));
  }
  return { missing, documents };
}

function historicalC1(record) {
  const c1 = record.C1 || {};
  return {
    ids: (c1.candidate_ids || []).slice(),
    hash: c1.input_sha256 || '',
  };
}

function savedMessageOf(record) {
  if (record.C1 && record.C1.user_message) return record.C1.user_message;
  if (record.C1 && record.C1.rating && record.C1.rating.user_message) return record.C1.rating.user_message;
  if (record.B && record.B.user_message) return record.B.user_message;
  if (record.B && record.B.rating && record.B.rating.user_message) return record.B.rating.user_message;
  return '';
}

function collectTokenSamples() {
  const c1 = [];
  const seen = new Set();
  for (const name of ['fixed-b', 'e2e']) {
    const dir = path.join(HYBRID, 'official', name);
    for (const file of fs.readdirSync(dir).filter((item) => /^Q\d{3}\.json$/.test(item))) {
      const record = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      const rating = name === 'fixed-b' ? record.B && record.B.rating : record.C1 && record.C1.rating;
      const ids = name === 'fixed-b' ? record.candidate_ids : record.C1 && record.C1.candidate_ids;
      const calls = name === 'fixed-b' ? record.B && record.B.call_count : record.C1 && record.C1.call_count;
      if (!rating || !calls || record.C1 && record.C1.reused_b_rating === true) continue;
      const key = `${record.query_id}:${name}`;
      if (seen.has(key)) continue;
      if (typeof rating.prompt_tokens !== 'number' || typeof rating.completion_tokens !== 'number') continue;
      seen.add(key);
      c1.push({ x: (ids || []).length, input: rating.prompt_tokens, output: rating.completion_tokens });
    }
  }
  const c2 = [];
  const c2Dir = path.join(HYBRID, 'official', 'c2');
  for (const file of fs.readdirSync(c2Dir).filter((item) => /^Q\d{3}\.json$/.test(item))) {
    const record = JSON.parse(fs.readFileSync(path.join(c2Dir, file), 'utf8'));
    if (typeof record.input_tokens !== 'number') continue;
    c2.push({ x: (record.candidate_ids || []).length, input: record.input_tokens, output: 0 });
  }
  return { c1, c2 };
}

function selectVector(ranked, threshold) {
  const passing = ranked.filter((hit) => hit.cosine >= threshold);
  return passing.slice(0, CANDIDATE_LIMIT);
}

function laneCounts(pack, scored, query, threshold) {
  return {
    keyword: (pack.keywordByQuery.get(query.query_id) || []).length,
    vector: selectVector(scored.get(query.query_id), threshold).length,
    llm: llmIdsOf(pack.official.get(query.query_id).recall).length,
  };
}

function fixed6(value) {
  return value == null ? '' : Number(value).toFixed(6);
}

function signed(value) {
  if (value == null || !Number.isFinite(value)) return '';
  const text = Number(value).toFixed(6);
  return value > 0 ? `+${text}` : text;
}

function reportText(result) {
  const goal = result.goal;
  const ceiling = result.ceiling;
  const lines = [];
  lines.push('# 降阈值同候选池预检');
  lines.push('');
  lines.push('本轮没有调用 LLM、Embedding 或 Reranker。向量阈值使用原始浮点 `0.5180921763704607`。关键词名次、正式接受名单、RRF 和 v16 标注保持冻结。人工等级只用于离线上限，不进入请求。');
  lines.push('');
  lines.push('## 达标档复现');
  lines.push('');
  lines.push(`A 的 Top-15：Recall@15 ${fixed6(goal.recall_at_15)}，Precision@Returned ${fixed6(goal.precision_returned)}，NDCG@15 ${fixed6(goal.ndcg_at_15)}，Hit@1 ${fixed6(goal.hit_at_1)}，有效返回 ${goal.valid_returns}/${goal.queries}，无匹配非空 ${goal.no_match_nonempty}/${goal.no_match_queries}。`);
  lines.push('');
  lines.push('## 候选池');
  lines.push('');
  lines.push('| 组别 | 候选数 0 | 1–15 | 大于 15 |');
  lines.push('| --- | ---: | ---: | ---: |');
  for (const group of ['有答案', '无匹配']) {
    const row = result.buckets[group];
    lines.push(`| ${group} | ${row['0']} | ${row['1-15']} | ${row['>15']} |`);
  }
  lines.push('');
  lines.push(`最大池 ${result.max_pool} 条。历史正式池最大 ${result.historical_max_pool} 条。C1 的实现没有单独的候选数上限，Schema 按本池全部编号重建。C2 的 top_n 等于候选数，max_chunks_per_doc 为 1。`);
  lines.push('');
  lines.push('## 只重排的上限');
  lines.push('');
  lines.push('上限把池内候选按 v16 等级从高到低排列，同等级再按视频编号排序，没有等级的放在最后。重排不删除候选，返回条数仍是池大小和 15 的较小值。');
  lines.push('');
  lines.push('| 范围 | 查询 | Recall@15 | Precision@Returned | NDCG@15 | Hit@1 | 有效返回 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of [result.goalRow, result.ceilingRow, result.keptGoal, result.keptCeiling, result.addedGoal, result.addedCeiling]) {
    lines.push(`| ${row.label} | ${row.queries} | ${fixed6(row.recall_at_15)} | ${fixed6(row.precision_returned)} | ${fixed6(row.ndcg_at_15)} | ${fixed6(row.hit_at_1)} | ${row.valid_returns}/${row.queries} |`);
  }
  lines.push('');
  lines.push(`A 当前精确率 ${fixed6(goal.precision_returned)}。只靠重排、不删候选，精确率最高到 ${fixed6(ceiling.precision_returned)}。`);
  lines.push('');
  lines.push('## C1 / C2 请求');
  lines.push('');
  lines.push('| 方案 | 空池跳过 | 历史输入可复用 | 必须新请求 | 硬上限 |');
  lines.push('| --- | ---: | ---: | ---: | ---: |');
  lines.push(`| C1 | ${result.c1.skip_empty} | ${result.c1.reuse} | ${result.c1.new} | ${result.c1.new} |`);
  lines.push(`| C2 | ${result.c2.skip_empty} | ${result.c2.reuse} | ${result.c2.new} | ${result.c2.new} |`);
  lines.push('');
  lines.push(result.costText);
  lines.push('');
  lines.push(result.lengthText);
  lines.push('');
  lines.push('## 补测对照表');
  lines.push('');
  lines.push('0.600 一档是正式结果。达标档的 C1、C2 留空，等实际请求后再填。变化是相对该方案自己的 0.600 结果。');
  lines.push('');
  lines.push('| 阈值 | 方案 | Recall@15 | 变化 | Precision@Returned | 变化 | NDCG@15 | 变化 | Hit@1 | 变化 | 有效返回 |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of result.template) {
    lines.push(`| ${row.threshold} | ${row.arm} | ${row.recall} | ${row.recall_delta} | ${row.precision} | ${row.precision_delta} | ${row.ndcg} | ${row.ndcg_delta} | ${row.hit} | ${row.hit_delta} | ${row.valid} |`);
  }
  lines.push('');
  lines.push('确认 C1、C2 的实际请求预算之前，不发请求。');
  lines.push('');
  return lines.join('\n');
}

function templateRows(goal) {
  const rows = [];
  for (const arm of ['A', 'C1', 'C2']) {
    const base = OFFICIAL_BASELINES[arm];
    rows.push({
      threshold: '0.600',
      arm,
      recall: fixed6(base.recall_at_15),
      recall_delta: '—',
      precision: fixed6(base.precision_returned),
      precision_delta: '—',
      ndcg: fixed6(base.ndcg_at_15),
      ndcg_delta: '—',
      hit: fixed6(base.hit_at_1),
      hit_delta: '—',
      valid: base.valid_returns,
    });
  }
  const baseA = OFFICIAL_BASELINES.A;
  rows.push({
    threshold: '0.5180921763704607',
    arm: 'A',
    recall: fixed6(goal.recall_at_15),
    recall_delta: signed(goal.recall_at_15 - baseA.recall_at_15),
    precision: fixed6(goal.precision_returned),
    precision_delta: signed(goal.precision_returned - baseA.precision_returned),
    ndcg: fixed6(goal.ndcg_at_15),
    ndcg_delta: signed(goal.ndcg_at_15 - baseA.ndcg_at_15),
    hit: fixed6(goal.hit_at_1),
    hit_delta: signed(goal.hit_at_1 - baseA.hit_at_1),
    valid: `${goal.valid_returns}/${goal.queries}`,
  });
  for (const arm of ['C1', 'C2']) {
    rows.push({
      threshold: '0.5180921763704607',
      arm,
      recall: '',
      recall_delta: '',
      precision: '',
      precision_delta: '',
      ndcg: '',
      ndcg_delta: '',
      hit: '',
      hit_delta: '',
      valid: '',
    });
  }
  return rows;
}

function subsetMacro(queries, orders, gold, ids) {
  const selected = queries.filter((query) => ids.has(query.query_id));
  const summary = macroOf(selected, orders, gold);
  return summary;
}

function savedLaneCheck(pack) {
  const differences = [];
  const recalls = [];
  for (const query of pack.tables.queries) {
    const saved = (pack.ragByQuery.get(query.query_id) || []).map((row) => ({
      video_id: row.video_id,
      rank: Number(row.rank),
    }));
    const order = fuseQuery(pack.keywordByQuery.get(query.query_id) || [], saved, llmIdsOf(pack.official.get(query.query_id).recall));
    const officialOrder = pack.official.get(query.query_id).A.order || [];
    if (order.join(',') !== officialOrder.join(',')) differences.push(`${query.query_id} 用保存的向量名单融合后，A 的顺序与正式结果不同`);
    if (query.expected_match === 'Yes') recalls.push(metricRow(query, order, pack.tables.gold.get(query.query_id)).recall);
  }
  const macro = recalls.reduce((sum, value) => sum + value, 0) / recalls.length;
  if (round6(macro) !== '0.665950') differences.push(`保存名单融合后的宏平均 ${round6(macro)}`);
  return { differences, macro };
}

function auditSavedHashes() {
  const { catalog, conflicts } = loadFieldCatalog();
  if (conflicts.length) return { ok: false, reason: conflicts[0] };
  const prompt = loadFrozenPrompt();
  const dir = path.join(HYBRID, 'official', 'e2e');
  for (const file of fs.readdirSync(dir).filter((item) => /^Q\d{3}\.json$/.test(item)).sort()) {
    const record = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    const ids = (record.C1 && record.C1.candidate_ids) || [];
    if (!ids.length) continue;
    const built = candidateMessage(record.query, ids, catalog);
    if (built.missing.length) return { ok: false, reason: `${record.query_id} 缺少 ${built.missing[0]} 的字段` };
    const hash = inputSha(prompt, built.message);
    if (hash !== record.C1.input_sha256) return { ok: false, reason: `${record.query_id} 的 C1 输入哈希与正式记录不同` };
    const c2File = path.join(HYBRID, 'official', 'c2', file);
    if (!fs.existsSync(c2File)) return { ok: false, reason: `${record.query_id} 没有 C2 记录` };
    const c2 = JSON.parse(fs.readFileSync(c2File, 'utf8'));
    const documents = c2Documents(ids, catalog);
    if (c2InputSha(record.query, documents.documents) !== c2.input_sha256) {
      return { ok: false, reason: `${record.query_id} 的 C2 输入哈希与正式记录不同` };
    }
  }
  return { ok: true, videos: catalog.size };
}

async function main() {
  const pack = loadLocal();
  const goldRows = [];
  for (const rows of pack.tables.gold.values()) goldRows.push(...rows);
  if (goldRows.length !== 445 || pack.tables.queries.length !== 120 || pack.snapshot.length !== 78) {
    console.error(`冻结材料数量不符：标注 ${goldRows.length}，查询 ${pack.tables.queries.length}，快照 ${pack.snapshot.length}。未读取索引。`);
    process.exitCode = 2;
    return;
  }
  const hashes = auditSavedHashes();
  if (!hashes.ok) {
    writeJson(path.join(OUT_DIR, 'stopped.json'), { stopped: true, reason: hashes.reason });
    console.error(`${hashes.reason}。未读取索引。`);
    process.exitCode = 2;
    return;
  }
  const local = savedLaneCheck(pack);
  if (pack.cacheErrors.length || local.differences.length) {
    writeJson(path.join(OUT_DIR, 'stopped.json'), { stopped: true, cache_errors: pack.cacheErrors, differences: local.differences });
    console.error(`本地正式融合不一致：${local.differences[0] || pack.cacheErrors[0]}。未读取索引。`);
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
  console.log('正在只读视频块。计数超过 3 秒会打印警告，这还不是模型调用。');
  const app = cloudbase.init({
    env: String(process.env.TCB_ENV_ID).trim(),
    secretId: String(process.env.TCB_SECRET_ID).trim(),
    secretKey: String(process.env.TCB_SECRET_KEY).trim(),
  });
  const chunks = await loadCollection(app.database(), 'search_chunks');
  const checked = checkChunks(pack.snapshot, chunks);
  if (checked.problems.length) {
    writeJson(path.join(OUT_DIR, 'stopped.json'), { stopped: true, problems: checked.problems.slice(0, 20) });
    console.error(`索引与快照不一致：${checked.problems[0]}。已停止，未重新嵌入。`);
    process.exitCode = 2;
    return;
  }
  pack.videos = snapshotVideos(pack.snapshot);
  pack.chunks = checked.chunks;
  for (const video of pack.videos) {
    const chunk = pack.chunks.find((item) => String(item.sourceId) === video._id);
    if (!usableChunk(video, chunk, EMBEDDING_MODEL)) {
      writeJson(path.join(OUT_DIR, 'stopped.json'), { stopped: true, problems: [`${video._id} 不能用于排名`] });
      process.exitCode = 2;
      return;
    }
  }
  const scored = scoreAll(pack.videos, pack.chunks, pack.tables.queries, pack.cache);
  const baselineEval = evaluateThreshold(pack, scored, BASELINE);
  for (const query of pack.tables.queries) {
    const fresh = (baselineEval.orders.get(query.query_id) || []).slice(0, WINDOW).join(',');
    const saved = (pack.official.get(query.query_id).A.order || []).slice(0, WINDOW).join(',');
    if (fresh !== saved) {
      writeJson(path.join(OUT_DIR, 'stopped.json'), { stopped: true, query_id: query.query_id, reason: '重新计算的基线 Top-15 与正式 A 组不同' });
      console.error(`${query.query_id} 的基线 Top-15 与正式结果不同。已停止。`);
      process.exitCode = 2;
      return;
    }
  }
  const threshold = goalThreshold();
  if (round6(threshold) !== '0.518092') {
    console.error(`达标档显示为 ${round6(threshold)}，与 0.518092 不一致。已停止。`);
    process.exitCode = 2;
    return;
  }
  const goalEval = evaluateThreshold(pack, scored, threshold);
  const signals = JSON.parse(fs.readFileSync(path.join(HYBRID, 'threshold-contrast/signals.json'), 'utf8'));
  const signalById = new Map(signals.map((row) => [row.query_id, row]));
  for (const query of pack.tables.queries) {
    const got = Math.min(WINDOW, (goalEval.orders.get(query.query_id) || []).length);
    const expected = signalById.get(query.query_id).goal_returned;
    if (got !== expected) {
      writeJson(path.join(OUT_DIR, 'stopped.json'), {
        stopped: true,
        query_id: query.query_id,
        reason: `达标档返回 ${got} 条，已保存对照 ${expected} 条`,
      });
      console.error(`${query.query_id} 达标档返回 ${got} 条，已保存对照 ${expected} 条。已停止。`);
      process.exitCode = 2;
      return;
    }
  }
  const goal = macroOf(pack.tables.queries, goalEval.orders, pack.tables.gold);
  const checks = [
    [round6(goal.recall_at_15), '0.850977', 'Recall@15'],
    [round6(goal.precision_returned), '0.554416', 'Precision@Returned'],
    [round6(goal.ndcg_at_15), '0.834772', 'NDCG@15'],
    [round6(goal.hit_at_1), '0.870370', 'Hit@1'],
    [`${goal.valid_returns}/${goal.queries}`, '108/108', '有效返回'],
    [`${goal.no_match_nonempty}/${goal.no_match_queries}`, '5/12', '无匹配非空'],
  ];
  const failed = checks.find((item) => item[0] !== item[1]);
  if (failed) {
    writeJson(path.join(OUT_DIR, 'stopped.json'), { stopped: true, metric: failed[2], got: failed[0], expected: failed[1] });
    console.error(`${failed[2]} 为 ${failed[0]}，对照是 ${failed[1]}。已停止。`);
    process.exitCode = 2;
    return;
  }
  const { catalog, conflicts } = loadFieldCatalog();
  const missingBefore = new Set();
  for (const query of pack.tables.queries) {
    for (const id of goalEval.orders.get(query.query_id) || []) {
      if (!catalog.has(id)) missingBefore.add(id);
    }
  }
  let filledFromVideos = 0;
  if (missingBefore.size) {
    const videos = await loadCollection(app.database(), 'videos', { status: 'published' });
    for (const video of videos) {
      const id = String(video._id || '');
      if (!missingBefore.has(id) || catalog.has(id)) continue;
      const tags = Array.isArray(video.tags) ? video.tags.join(' ') : String(video.tags || '');
      catalog.set(id, {
        id,
        title: String(video.title || ''),
        brand: String(video.brandName || ''),
        model: String(video.modelName || ''),
        tags,
        intro: String(video.intro || ''),
      });
      filledFromVideos += 1;
    }
  }
  if (conflicts.length) {
    writeJson(path.join(OUT_DIR, 'stopped.json'), { stopped: true, reason: conflicts[0] });
    console.error(`${conflicts[0]}。已停止。`);
    process.exitCode = 2;
    return;
  }
  const prompt = loadFrozenPrompt();
  const promptOk = sha256(prompt) === EXPECTED_SHA;
  const idealOrders = new Map();
  const rows = [];
  let maxPool = 0;
  let historicalMax = 0;
  let maxC1Chars = 0;
  let maxSchemaChars = 0;
  let maxC2Pair = 0;
  const overLength = [];
  for (const query of pack.tables.queries) {
    const order = goalEval.orders.get(query.query_id) || [];
    const ids = order.slice().sort((left, right) => left.localeCompare(right));
    const lanes = laneCounts(pack, scored, query, threshold);
    maxPool = Math.max(maxPool, ids.length);
    const official = pack.official.get(query.query_id);
    historicalMax = Math.max(historicalMax, (official.C1.candidate_ids || []).length);
    const c1Built = candidateMessage(query.query, ids, catalog);
    const c2Built = c2Documents(ids, catalog);
    const metadataOk = c1Built.missing.length === 0 && c2Built.missing.length === 0;
    const c1Hash = metadataOk && ids.length ? inputSha(prompt, c1Built.message) : '';
    const c2Hash = metadataOk && ids.length ? c2InputSha(query.query, c2Built.documents) : '';
    const schemaOk = !ids.length || schemaCovers(ids);
    const historical = historicalC1(official);
    const c2File = path.join(HYBRID, 'official', 'c2', `${query.query_id}.json`);
    const c2Record = fs.existsSync(c2File) ? JSON.parse(fs.readFileSync(c2File, 'utf8')) : { candidate_ids: [], input_sha256: '' };
    const c1Plan = requestClass({
      ids,
      historicalIds: historical.ids,
      rebuiltHash: c1Hash,
      historicalHash: historical.hash,
      promptOk,
      schemaOk,
      metadataOk,
    });
    let c2Plan = requestClass({
      ids,
      historicalIds: c2Record.candidate_ids || [],
      rebuiltHash: c2Hash,
      historicalHash: c2Record.input_sha256 || '',
      promptOk: true,
      schemaOk: true,
      metadataOk,
    });
    if (c2Plan === 'new' && c2Built.documents.some((document) => query.query.length + document.length > PUBLISHED_EXAMPLE_MAX_LENGTH)) {
      c2Plan = 'blocked_length';
    }
    if (metadataOk && ids.length) {
      maxC1Chars = Math.max(maxC1Chars, c1Built.message.length + prompt.length);
      maxSchemaChars = Math.max(maxSchemaChars, JSON.stringify(ratingSchema(ids)).length);
      c2Built.documents.forEach((document) => {
        const pair = query.query.length + document.length;
        maxC2Pair = Math.max(maxC2Pair, pair);
        if (pair > PUBLISHED_EXAMPLE_MAX_LENGTH) overLength.push({ query_id: query.query_id, pair_chars: pair });
      });
    }
    idealOrders.set(query.query_id, idealOrder(ids, pack.tables.gold.get(query.query_id)));
    rows.push({
      query_id: query.query_id,
      expected_match: query.expected_match,
      pool_size: ids.length,
      bucket: bucketOf(ids.length),
      pool_sha256: sha256(ids.join('\n')),
      rrf_sha256: sha256(order.join('\n')),
      candidate_ids: ids,
      rrf_order: order,
      lanes,
      c1_plan: c1Plan,
      c2_plan: c2Plan,
      c1_input_sha256: c1Hash,
      c2_input_sha256: c2Hash,
      missing_fields: c1Built.missing.concat(c2Built.missing.filter((id) => !c1Built.missing.includes(id))),
    });
  }
  const ceiling = macroOf(pack.tables.queries, idealOrders, pack.tables.gold);
  const keptIds = new Set();
  const addedIds = new Set();
  for (const query of pack.tables.queries) {
    if (query.expected_match !== 'Yes') continue;
    const baseReturned = Math.min(WINDOW, (baselineEval.orders.get(query.query_id) || []).length);
    const goalReturned = Math.min(WINDOW, (goalEval.orders.get(query.query_id) || []).length);
    if (baseReturned > 0) keptIds.add(query.query_id);
    else if (goalReturned > 0) addedIds.add(query.query_id);
  }
  const buckets = { 有答案: { '0': 0, '1-15': 0, '>15': 0 }, 无匹配: { '0': 0, '1-15': 0, '>15': 0 } };
  for (const row of rows) {
    const group = row.expected_match === 'Yes' ? '有答案' : '无匹配';
    buckets[group][row.bucket] += 1;
  }
  const samples = collectTokenSamples();
  const c1InputFit = fitLine(samples.c1.map((point) => ({ x: point.x, y: point.input })));
  const c1OutputFit = fitLine(samples.c1.map((point) => ({ x: point.x, y: point.output })));
  const c2InputFit = fitLine(samples.c2.map((point) => ({ x: point.x, y: point.input })));
  const c1Counts = countPlans(rows, 'c1_plan');
  const c2Counts = countPlans(rows, 'c2_plan');
  let c1Input = 0;
  let c1Output = 0;
  let c2Input = 0;
  for (const row of rows) {
    if (row.c1_plan === 'new') {
      c1Input += estimateTokens(c1InputFit, row.pool_size);
      c1Output += estimateTokens(c1OutputFit, row.pool_size);
    }
    if (row.c2_plan === 'new') c2Input += estimateTokens(c2InputFit, row.pool_size);
  }
  const c1Price = listPriceCny(c1Input, c1Output);
  const blocked = c1Counts.blocked_metadata + c1Counts.blocked_prompt_or_schema
    + c2Counts.blocked_metadata + c2Counts.blocked_length;
  const costText = `${blocked ? `有 ${blocked} 项阻塞，不计入下面的新请求。` : ''}C1 新请求按正式 hy3 调用拟合：输入约 ${c1InputFit.intercept.toFixed(1)} + ${c1InputFit.slope.toFixed(1)} × 候选数，输出约 ${c1OutputFit.intercept.toFixed(1)} + ${c1OutputFit.slope.toFixed(1)} × 候选数，样本 ${c1InputFit.samples} 次。估计输入 ${Math.round(c1Input)}、输出 ${Math.round(c1Output)}，目录价 ¥${c1Price.toFixed(6)}。历史最大池 ${c1InputFit.max_x}，本次最大池 ${maxPool}。C2 输入约 ${c2InputFit.intercept.toFixed(1)} + ${c2InputFit.slope.toFixed(1)} × 候选数，样本 ${c2InputFit.samples} 次，估计输入 ${Math.round(c2Input)}。C2 的人民币价格未知。${filledFromVideos ? `新出现的 ${filledFromVideos} 条视频字段来自当前已发布文档。` : ''}复用不再计价。这不是账单。`;
  const lengthText = overLength.length
    ? `C2 有 ${overLength.length} 条候选的查询加文档超过 ${PUBLISHED_EXAMPLE_MAX_LENGTH} 字，超出原实现的保守长度。最长配对 ${maxC2Pair} 字。`
    : `C2 最长的查询加文档是 ${maxC2Pair} 字，不超过原实现的 ${PUBLISHED_EXAMPLE_MAX_LENGTH} 字。C1 重建消息加冻结 Prompt 最长 ${maxC1Chars} 字，Schema 最长 ${maxSchemaChars} 字。原请求没有另设字数上限。`;
  const rowMacro = (label, summary) => Object.assign({ label }, summary);
  const result = {
    goal,
    ceiling,
    buckets,
    max_pool: maxPool,
    historical_max_pool: historicalMax,
    c1: c1Counts,
    c2: c2Counts,
    costText,
    lengthText,
    goalRow: rowMacro('达标档 A', goal),
    ceilingRow: rowMacro('全组理想排序', ceiling),
    keptGoal: rowMacro('基线已有返回的 A', subsetMacro(pack.tables.queries, goalEval.orders, pack.tables.gold, keptIds)),
    keptCeiling: rowMacro('基线已有返回的理想排序', subsetMacro(pack.tables.queries, idealOrders, pack.tables.gold, keptIds)),
    addedGoal: rowMacro('降阈值新增覆盖的 A', subsetMacro(pack.tables.queries, goalEval.orders, pack.tables.gold, addedIds)),
    addedCeiling: rowMacro('降阈值新增覆盖的理想排序', subsetMacro(pack.tables.queries, idealOrders, pack.tables.gold, addedIds)),
    template: templateRows(goal),
  };
  writeJson(path.join(OUT_DIR, 'pools.json'), rows);
  writeJson(path.join(OUT_DIR, 'ceiling.json'), {
    all: ceiling,
    baseline_kept: result.keptCeiling,
    newly_covered: result.addedCeiling,
    a_goal_all: goal,
    a_goal_baseline_kept: result.keptGoal,
    a_goal_newly_covered: result.addedGoal,
    kept_queries: keptIds.size,
    added_queries: addedIds.size,
  });
  writeJson(path.join(OUT_DIR, 'request-plan.json'), {
    model_calls: 0,
    embedding_calls: 0,
    rerank_calls: 0,
    c1: c1Counts,
    c2: c2Counts,
    hard_cap: { c1: c1Counts.new, c2: c2Counts.new, retry: 0 },
    over_length: overLength,
    max_pool: maxPool,
    historical_max_pool: historicalMax,
    max_c2_pair_chars: maxC2Pair,
    published_example_max_length: PUBLISHED_EXAMPLE_MAX_LENGTH,
    cost_is_bill: false,
    c2_list_price_cny: null,
  });
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText(result), 'utf8');
  console.log(JSON.stringify({
    written: rows.length,
    recall: round6(goal.recall_at_15),
    precision: round6(goal.precision_returned),
    ceiling_precision: round6(ceiling.precision_returned),
    kept: keptIds.size,
    added: addedIds.size,
    c1_new: c1Counts.new,
    c2_new: c2Counts.new,
    c1_reuse: c1Counts.reuse,
    c2_reuse: c2Counts.reuse,
  }, null, 2));
}

module.exports = {
  GOAL_HEX,
  bucketOf,
  c2InputSha,
  estimateTokens,
  fitLine,
  goalThreshold,
  auditSavedHashes,
  candidateMessage,
  c2Documents,
  idealOrder,
  loadFieldCatalog,
  requestClass,
  schemaCovers,
};

if (require.main === module) {
  Promise.resolve(main()).catch((error) => {
    console.error(error && error.stack ? error.stack : 'threshold_pool_precheck_failed');
    process.exitCode = 1;
  });
}

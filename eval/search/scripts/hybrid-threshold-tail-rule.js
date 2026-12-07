'use strict';

const fs = require('fs');
const path = require('path');
const { loadTables } = require('./rag-baseline');
const { scoreArm } = require('./hybrid-official-common');
const { llmIdsOf } = require('./hybrid-threshold-scan');
const { readTable } = require('./hybrid-pilot-select');

const HYBRID = path.join(__dirname, '../datasets/120data/hybrid');
const OUT_DIR = path.join(HYBRID, 'threshold-tail-rule');
const ARMS = ['A', 'C1', 'C2'];
const SPLIT_SEED = 20261125;
const EXPECTED = {
  A: { precision: '0.554416', recall: '0.850977', hit10: 105 },
  C1: { precision: '0.556268', recall: '0.855916', hit10: 107 },
  C2: { precision: '0.556268', recall: '0.854758', hit10: 106 },
};

function fixed(value) {
  return value == null || !Number.isFinite(value) ? '' : Number(value).toFixed(6);
}

function signed(value) {
  if (value == null || !Number.isFinite(value)) return '';
  const text = Number(value).toFixed(6);
  return value > 0 ? `+${text}` : text;
}

function mean(values) {
  const nums = (values || []).filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (!nums.length) return null;
  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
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

function shuffle(items, rng) {
  const copy = items.slice();
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rng() * (index + 1));
    const held = copy[index];
    copy[index] = copy[swap];
    copy[swap] = held;
  }
  return copy;
}

function stratify(records, seed) {
  const rng = mulberry32(seed);
  const groups = new Map();
  for (const record of records) {
    const key = `${record.query_type}|${record.cohort}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record.query_id);
  }
  const rows = [];
  for (const key of Array.from(groups.keys()).sort()) {
    const ids = shuffle(groups.get(key).slice().sort(), rng);
    const validationCount = Math.round(ids.length / 3);
    ids.forEach((queryId, index) => {
      const source = records.find((record) => record.query_id === queryId);
      rows.push({
        query_id: queryId,
        split: index < validationCount ? 'validation' : 'development',
        stratum: key,
        query_type: source.query_type,
        cohort: source.cohort,
        expected_match: source.expected_match,
      });
    });
  }
  return rows.sort((left, right) => left.query_id.localeCompare(right.query_id));
}

function idsOf(order) {
  return (order || []).map((item) => String(item)).filter(Boolean).slice(0, 15);
}

function gradeMap(rows) {
  const grades = new Map();
  for (const row of rows || []) grades.set(String(row.video_id), Number(row.final_grade));
  return grades;
}

function isRelevant(grades, id) {
  return grades.has(id) && grades.get(id) >= 2;
}

function hitAt10(ids, grades) {
  return ids.slice(0, 10).some((id) => isRelevant(grades, id)) ? 1 : 0;
}

function slotKind(grades, id) {
  if (!grades.has(id)) return 'unlabeled';
  return grades.get(id) >= 2 ? 'relevant' : 'labeled_low';
}

function applyTail(ids, eligible, m) {
  const shown = (ids || []).slice(0, 15);
  if (!m || !shown.length) return shown.slice();
  let run = 0;
  for (let index = shown.length - 1; index >= 0; index -= 1) {
    if (!eligible(shown[index])) break;
    run += 1;
  }
  if (run < m) return shown.slice();
  const keep = Math.max(1, shown.length - run);
  return shown.slice(0, keep);
}

function loadSignals(tables) {
  const pools = JSON.parse(fs.readFileSync(path.join(HYBRID, 'threshold-pool-precheck/pools.json'), 'utf8'));
  const byPool = new Map(pools.map((row) => [row.query_id, row]));
  const keyword = new Map();
  const rag = new Map();
  let minCosine = Infinity;
  let ragRows = 0;
  for (const row of readTable(path.join(HYBRID, 'keyword-results.csv'))) {
    if (!row.video_id) continue;
    if (!keyword.has(row.query_id)) keyword.set(row.query_id, new Set());
    keyword.get(row.query_id).add(row.video_id);
  }
  for (const row of readTable(path.join(HYBRID, 'rag-results.csv'))) {
    if (!row.video_id) continue;
    ragRows += 1;
    const cosine = Number(row.cosine_score);
    if (Number.isFinite(cosine)) minCosine = Math.min(minCosine, cosine);
    if (!rag.has(row.query_id)) rag.set(row.query_id, new Set());
    rag.get(row.query_id).add(row.video_id);
  }
  const llm = new Map();
  const llmKnown = new Map();
  const orders = { A: new Map(), C1: new Map(), C2: new Map() };
  const problems = [];
  for (const query of tables.queries) {
    const pool = byPool.get(query.query_id);
    if (!pool) problems.push(`${query.query_id} 没有冻结候选池`);
    const official = JSON.parse(fs.readFileSync(path.join(HYBRID, 'official/e2e', `${query.query_id}.json`), 'utf8'));
    const recall = official.recall || {};
    const known = Array.isArray(recall.accepted_ids) && (recall.reason != null);
    llmKnown.set(query.query_id, known);
    llm.set(query.query_id, new Set(known ? llmIdsOf(recall) : []));
    if (!known) problems.push(`${query.query_id} 的主动召回接受名单缺失`);
    orders.A.set(query.query_id, pool ? pool.rrf_order || [] : []);
    for (const arm of ['C1', 'C2']) {
      const saved = JSON.parse(fs.readFileSync(path.join(HYBRID, 'threshold-pool-compare/runs', arm, `${query.query_id}.json`), 'utf8'));
      orders[arm].set(query.query_id, saved.order || []);
    }
    const poolIds = new Set((pool && pool.candidate_ids) || []);
    const keywordIds = keyword.get(query.query_id) || new Set();
    const ragIds = rag.get(query.query_id) || new Set();
    const llmIds = llm.get(query.query_id) || new Set();
    for (const id of keywordIds) if (!poolIds.has(id)) problems.push(`${query.query_id} 关键词 ${id} 不在冻结池`);
    for (const id of llmIds) if (!poolIds.has(id)) problems.push(`${query.query_id} 主动召回 ${id} 不在冻结池`);
    for (const id of ragIds) if (!poolIds.has(id)) problems.push(`${query.query_id} 的 0.600 向量 ${id} 不在冻结池`);
    for (const arm of ARMS) {
      for (const id of idsOf(orders[arm].get(query.query_id))) {
        if (!poolIds.has(id)) problems.push(`${query.query_id} ${arm} 展示了池外视频 ${id}`);
      }
    }
    if (pool && ragIds.size > Number(pool.lanes && pool.lanes.vector)) {
      problems.push(`${query.query_id} 的 0.600 向量名单长于达标档向量数`);
    }
  }
  if (minCosine < 0.6) problems.push(`0.600 向量名单出现低于阈值的余弦 ${minCosine}`);
  return {
    byPool,
    keyword,
    rag,
    llm,
    llmKnown,
    orders,
    problems: problems.slice(0, 12),
    problemCount: problems.length,
    ragRows,
    minCosine,
  };
}

function signalOf(queryId, videoId, signals) {
  const pool = new Set(signals.byPool.get(queryId).candidate_ids || []);
  const keyword = (signals.keyword.get(queryId) || new Set()).has(videoId);
  const llmKnown = signals.llmKnown.get(queryId) === true;
  const llm = llmKnown ? (signals.llm.get(queryId) || new Set()).has(videoId) : null;
  const inBaselineVector = (signals.rag.get(queryId) || new Set()).has(videoId);
  let vectorNew = null;
  if (!llmKnown) vectorNew = null;
  else if (inBaselineVector) vectorNew = false;
  else if (!keyword && llm === false && pool.has(videoId)) vectorNew = true;
  const eligible = vectorNew === true && keyword === false && llm === false;
  return { keyword, llm, vectorNew, eligible };
}

function scoreIds(query, ids, goldRows, grades) {
  const shown = ids.slice(0, 15);
  const scored = scoreArm(query, shown, goldRows, false);
  return {
    scored,
    hit10: query.expected_match === 'Yes' ? hitAt10(shown, grades) : null,
    shown,
  };
}

function macroOf(queries, byId) {
  const recalls = [];
  const precisions = [];
  let hits = 0;
  let nonempty = 0;
  let display = 0;
  for (const query of queries) {
    const item = byId.get(query.query_id);
    recalls.push(item.scored.end_to_end.recall);
    if (item.scored.end_to_end.precision != null) precisions.push(item.scored.end_to_end.precision);
    hits += item.hit10 || 0;
    if (item.scored.returned > 0) nonempty += 1;
    display += item.scored.returned;
  }
  return {
    queries: queries.length,
    precision: mean(precisions),
    recall: mean(recalls),
    hit10: hits,
    nonempty,
    display,
    average: queries.length ? display / queries.length : null,
  };
}

function evaluateArm(queries, arm, signals, tables, m) {
  const byId = new Map();
  const rows = [];
  for (const query of queries) {
    const grades = gradeMap(tables.gold.get(query.query_id));
    const originalIds = idsOf(signals.orders[arm].get(query.query_id));
    const eligible = (videoId) => signalOf(query.query_id, videoId, signals).eligible;
    const kept = applyTail(originalIds, eligible, m);
    const before = scoreIds(query, originalIds, tables.gold.get(query.query_id), grades);
    const after = scoreIds(query, kept, tables.gold.get(query.query_id), grades);
    byId.set(query.query_id, after);
    const removed = { relevant: 0, unlabeled: 0, labeled_low: 0 };
    for (const id of originalIds.slice(kept.length)) removed[slotKind(grades, id)] += 1;
    rows.push({
      arm,
      query_id: query.query_id,
      expected_match: query.expected_match,
      original_length: originalIds.length,
      k: kept.length,
      triggered: kept.length < originalIds.length ? 1 : 0,
      removed_relevant: removed.relevant,
      removed_unlabeled: removed.unlabeled,
      removed_labeled_low: removed.labeled_low,
      hit10_before: before.hit10 == null ? '' : before.hit10,
      hit10_after: after.hit10 == null ? '' : after.hit10,
      recall_before: before.scored.end_to_end.recall,
      recall_after: after.scored.end_to_end.recall,
      precision_before: before.scored.end_to_end.precision,
      precision_after: after.scored.end_to_end.precision,
      before,
    });
  }
  return { byId, rows };
}

function yesQueries(queries) {
  return queries.filter((query) => query.expected_match === 'Yes');
}

function chooseM(devQueries, signals, tables) {
  const yes = yesQueries(devQueries);
  const original = evaluateArm(yes, 'C1', signals, tables, 0);
  const originalMacro = macroOf(yes, original.byId);
  if (!(originalMacro.recall >= 0.85)) {
    return { locked: null, reason: 'development_recall_below_0_85', original: originalMacro, candidates: [] };
  }
  const candidates = [0, 1, 2, 3].map((m) => {
    const evaluated = evaluateArm(devQueries, 'C1', signals, tables, m);
    const yesEval = evaluateArm(yes, 'C1', signals, tables, m);
    const macro = macroOf(yes, yesEval.byId);
    const lost = yesEval.rows.filter((row) => row.hit10_before === 1 && row.hit10_after === 0).map((row) => row.query_id);
    const removed = evaluated.rows.reduce((sum, row) => sum + row.original_length - row.k, 0);
    const feasible = macro.recall >= 0.85 && lost.length === 0;
    return { m, macro, lost, removed, feasible };
  });
  const feasible = candidates.filter((item) => item.feasible);
  feasible.sort((left, right) => {
    if (left.macro.precision !== right.macro.precision) return right.macro.precision - left.macro.precision;
    if (left.removed !== right.removed) return left.removed - right.removed;
    return left.m - right.m;
  });
  return { locked: feasible[0], original: originalMacro, candidates };
}

function cohortOf(query, signals, tables) {
  if (query.expected_match !== 'Yes') return 'nomatch';
  const official = JSON.parse(fs.readFileSync(path.join(HYBRID, 'official/e2e', `${query.query_id}.json`), 'utf8'));
  const returned = scoreArm(query, official.A.order || [], tables.gold.get(query.query_id), false).returned;
  return returned > 0 ? 'kept' : 'added';
}

function tableBlock(title, queries, beforeMacro, afterMacro) {
  const lines = [
    `### ${title}`,
    '',
    '| 组别 | 样本 | 方案 | Precision@Returned | 变化 | Recall@15 | 变化 | Hit@10 | 变化 | 非空覆盖 | 平均展示条数 |',
    '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const arm of ARMS) {
    const before = beforeMacro[arm];
    const after = afterMacro[arm];
    lines.push(`| ${arm} | ${queries.length} | 原始 | ${fixed(before.precision)} | — | ${fixed(before.recall)} | — | ${before.hit10}/${before.queries} | — | ${before.nonempty}/${before.queries} | ${fixed(before.average)} |`);
    lines.push(`| ${arm} | ${queries.length} | 截断 | ${fixed(after.precision)} | ${signed(after.precision - before.precision)} | ${fixed(after.recall)} | ${signed(after.recall - before.recall)} | ${after.hit10}/${after.queries} | ${after.hit10 - before.hit10} | ${after.nonempty}/${after.queries} | ${fixed(after.average)} |`);
  }
  return lines;
}

function removalText(rows, label) {
  const triggered = rows.filter((row) => row.triggered === 1);
  const relevant = rows.reduce((sum, row) => sum + row.removed_relevant, 0);
  const unlabeled = rows.reduce((sum, row) => sum + row.removed_unlabeled, 0);
  const low = rows.reduce((sum, row) => sum + row.removed_labeled_low, 0);
  const lost = rows.filter((row) => row.hit10_before === 1 && row.hit10_after === 0).map((row) => row.query_id);
  return { label, triggered: triggered.length, relevant, unlabeled, low, lost, queries: rows.length };
}

function reportText(payload) {
  const lines = ['# 按新增向量尾部截短', ''];
  lines.push('本轮只读本地冻结结果，没有读取云索引，也没有调用模型、Embedding 或 Reranker。向量阈值沿用已在整套基准上选定的 0.5180921763704607，因此这里的验证是内部验证。人工标注、查询是否有答案和理想切点都没有参与单条查询的截断。');
  lines.push('');
  if (payload.signals.problemCount) {
    lines.push('必要信号没有可靠对齐，截断没有执行。');
    lines.push('');
    payload.signals.problems.forEach((problem) => lines.push(`- ${problem}`));
    if (payload.signals.problemCount > payload.signals.problems.length) {
      lines.push(`- 另有 ${payload.signals.problemCount - payload.signals.problems.length} 条同类差异`);
    }
    lines.push('');
    return lines.join('\n');
  }
  if (payload.reproduction.length) {
    lines.push('原始对照没有复现，后续没有选参数。');
    lines.push('');
    payload.reproduction.forEach((problem) => lines.push(`- ${problem}`));
    lines.push('');
    return lines.join('\n');
  }
  lines.push('## 结论');
  lines.push('');
  for (const arm of ARMS) {
    const before = payload.validation.before[arm];
    const after = payload.validation.after[arm];
    const precisionGap = 0.65 - after.precision;
    const recallGap = 0.85 - after.recall;
    const lost = payload.validation.removals[arm].lost;
    const reached = after.precision >= 0.65 && after.recall >= 0.85 && lost.length === 0;
    const parts = [`验证集 ${arm} 在锁定规则下 Precision@Returned ${fixed(after.precision)}，Recall@15 ${fixed(after.recall)}，Hit@10 ${after.hit10}/${after.queries}。`];
    if (reached) parts.push('三项同时达到。');
    else {
      if (precisionGap > 0) parts.push(`精确率还差 ${fixed(precisionGap)}。`);
      else parts.push('精确率达到 0.65。');
      if (recallGap > 0) parts.push(`召回还差 ${fixed(recallGap)}。`);
      else parts.push('召回达到 0.85。');
      parts.push(lost.length ? `失去前十命中：${lost.join('、')}。` : '原有前十命中都保住了。');
    }
    if (!(before.precision >= 0.65)) parts.push(`原始验证集精确率 ${fixed(before.precision)}，已经低于 0.65。`);
    if (!(before.recall >= 0.85)) parts.push(`原始验证集召回 ${fixed(before.recall)}，已经低于 0.85。`);
    lines.push(`- ${parts.join('')}`);
  }
  lines.push('');
  const rejected = (payload.locked.candidates || []).filter((item) => item.m !== 0 && !item.feasible);
  if (payload.locked.m === 0 && rejected.length) {
    const lost = Array.from(new Set(rejected.flatMap((item) => item.lost)));
    lines.push(`开发集上 m=1、2、3 都不可用：它们的 C1 Recall@15 低于 0.85${lost.length ? `，失去前十命中的查询是 ${lost.join('、')}` : ''}。锁定结果是不截断。`);
  }
  lines.push(`验证集有答案查询 ${payload.validation.yes.length} 条，开发集 ${payload.development.yes.length} 条。验证集规模小，单个查询会明显拉动宏平均。`);
  lines.push('');
  lines.push('## 字段');
  lines.push('');
  lines.push(`最终名次来自达标档冻结排序：A 用 pools.json 的 rrf_order，C1 和 C2 用同池补测 runs 的 order，展示列表取前 15 条。关键词命中来自 keyword-results.csv 中有视频编号的行。0.600 向量名单来自 rag-results.csv 中有视频编号和余弦的行，最低余弦是 ${payload.signals.minCosine}，共 ${payload.signals.ragRows} 行。主动召回使用正式 e2e 的 accepted_ids，并且只在 reason 为 OK_NONEMPTY、ranked_by 为 model 时算命中；空返回和超时的接受名单是空列表，不是缺失。`);
  lines.push('');
  lines.push('达标档没有单独保存向量编号。冻结候选池是关键词、达标档向量 Top-30 和正式接受名单的并集。核对结果是：关键词、0.600 向量和正式接受名单都落在池内，三组展示视频也都在池内。因此，池内一个既无关键词命中、也无主动召回命中、又不在 0.600 向量名单中的视频，就是因阈值放宽才进入向量名单的视频。只被关键词或主动召回覆盖、同时又不在 0.600 名单中的视频，无法单靠这些文件判断它是否也进入了低阈值向量名单，记为未知；规则不会因为未知而把它当成可裁视频。');
  lines.push('');
  lines.push('## 规则和划分');
  lines.push('');
  lines.push('从展示列表末尾向前，遇到连续且全部可裁的视频才形成尾部。可裁指新增向量候选，并且没有关键词命中，也没有主动召回命中。尾部短于 m 时整份保留。尾部覆盖整份非空列表时保留原第 1 条。中间不删除，顺序不变。候选只有不截断和 m=1、2、3。');
  lines.push('');
  lines.push(`划分在计算任何 m 的得分之前完成。种子是 ${SPLIT_SEED}，按查询类型和“0.600 已有返回、降阈值新增返回、无匹配”分层，每层约三分之一进入验证集。同一查询在三个架构上使用同一侧。`);
  lines.push('');
  if (payload.locked.reason === 'development_recall_below_0_85') {
    lines.push(`C1 开发集原始 Recall@15 是 ${fixed(payload.locked.original.recall)}，低于 0.85。这个划分下截断无法满足约束，没有重新抽样。`);
    lines.push('');
    return lines.join('\n');
  }
  lines.push('| m | 开发集精确率 | 开发集召回 | 删掉条数 | 失去前十命中 | 是否可用 |');
  lines.push('| ---: | ---: | ---: | ---: | ---: | --- |');
  for (const item of payload.locked.candidates) {
    lines.push(`| ${item.m === 0 ? '不截断' : item.m} | ${fixed(item.macro.precision)} | ${fixed(item.macro.recall)} | ${item.removed} | ${item.lost.length} | ${item.feasible ? '是' : '否'} |`);
  }
  lines.push('');
  lines.push(`锁定 m=${payload.locked.m}。可用规则里它的开发集精确率最高；精确率相同时保留删得更少的，仍相同则取更小的 m。`);
  lines.push('');
  lines.push(...tableBlock('验证集', payload.validation.yes, payload.validation.before, payload.validation.after));
  lines.push('');
  const valRemoval = payload.validation.removals.C1;
  lines.push('## 验证集上的删除');
  lines.push('');
  for (const arm of ARMS) {
    const item = payload.validation.removals[arm];
    const added = payload.validation.added[arm];
    lines.push(`- ${arm} 触发 ${item.triggered}/${item.queries} 条有答案查询，删掉已标注相关 ${item.relevant} 条、未标注 ${item.unlabeled} 条。失去前十命中：${item.lost.length ? item.lost.join('、') : '无'}。新增覆盖查询中展示变短的有：${added.triggered.length ? added.triggered.join('、') : '没有'}。`);
  }
  lines.push('');
  lines.push('## 无匹配查询');
  lines.push('');
  lines.push('规则至少保留原第 1 条，所以原本非空的无匹配查询截断后仍非空。下面的减少条数是列表变短，不是变成空返回。');
  lines.push('');
  lines.push('| 范围 | 组别 | 原始非空 | 截断后非空 | 原始条数 | 截断后条数 | 减少条数 |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const scope of ['validation', 'all']) {
    for (const arm of ARMS) {
      const item = payload.noMatch[scope][arm];
      lines.push(`| ${scope === 'all' ? '全部 12 条' : '验证集'} | ${arm} | ${item.beforeNonempty}/${item.queries} | ${item.afterNonempty}/${item.queries} | ${item.beforeVideos} | ${item.afterVideos} | ${item.beforeVideos - item.afterVideos} |`);
    }
  }
  lines.push('');
  lines.push('## 全量描述性回放');
  lines.push('');
  lines.push('下表使用锁定后的同一 m，没有再调参数。统一最多 13 条只作为并列描述。结论以上面的验证集为准。');
  lines.push('');
  lines.push('| 组别 | 方案 | Precision@Returned | Recall@15 | Hit@10 | 非空覆盖 | 平均展示条数 |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const arm of ARMS) {
    lines.push(`| ${arm} | 原始最多 15 条 | ${fixed(payload.full.original[arm].precision)} | ${fixed(payload.full.original[arm].recall)} | ${payload.full.original[arm].hit10}/108 | ${payload.full.original[arm].nonempty}/108 | ${fixed(payload.full.original[arm].average)} |`);
    lines.push(`| ${arm} | 统一最多 13 条 | ${fixed(payload.full.cap13[arm].precision)} | ${fixed(payload.full.cap13[arm].recall)} | ${payload.full.cap13[arm].hit10}/108 | ${payload.full.cap13[arm].nonempty}/108 | ${fixed(payload.full.cap13[arm].average)} |`);
    lines.push(`| ${arm} | 锁定尾部规则 | ${fixed(payload.full.rule[arm].precision)} | ${fixed(payload.full.rule[arm].recall)} | ${payload.full.rule[arm].hit10}/108 | ${payload.full.rule[arm].nonempty}/108 | ${fixed(payload.full.rule[arm].average)} |`);
  }
  lines.push('');
  const fullRemoval = removalText(payload.full.rows.filter((row) => row.arm === 'C1' && row.expected_match === 'Yes'));
  lines.push(`全量回放里 C1 触发 ${fullRemoval.triggered} 条有答案查询，删掉已标注相关 ${fullRemoval.relevant} 条、未标注 ${fullRemoval.unlabeled} 条。这组数字包含已经用来选 m 的开发集，不作为规则是否有效的结论。`);
  lines.push('');
  return lines.join('\n');
}

function noMatchSummary(queries, rows) {
  const summary = {};
  for (const arm of ARMS) {
    const armRows = rows.filter((row) => row.arm === arm && queries.some((query) => query.query_id === row.query_id));
    summary[arm] = {
      queries: armRows.length,
      beforeNonempty: armRows.filter((row) => row.original_length > 0).length,
      afterNonempty: armRows.filter((row) => row.k > 0).length,
      beforeVideos: armRows.reduce((sum, row) => sum + row.original_length, 0),
      afterVideos: armRows.reduce((sum, row) => sum + row.k, 0),
    };
  }
  return summary;
}

function main() {
  const tables = loadTables();
  const signals = loadSignals(tables);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (signals.problemCount || signals.minCosine < 0.6) {
    fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText({ signals, reproduction: [] }));
    console.error(signals.problems.join('；'));
    process.exitCode = 2;
    return;
  }
  const reproduction = [];
  const fullOriginal = {};
  for (const arm of ARMS) {
    const evaluated = evaluateArm(yesQueries(tables.queries), arm, signals, tables, 0);
    const macro = macroOf(yesQueries(tables.queries), evaluated.byId);
    fullOriginal[arm] = macro;
    const no = evaluateArm(tables.queries.filter((query) => query.expected_match === 'No'), arm, signals, tables, 0);
    const videos = no.rows.reduce((sum, row) => sum + row.original_length, 0);
    const nonempty = no.rows.filter((row) => row.original_length > 0).length;
    if (fixed(macro.precision) !== EXPECTED[arm].precision || fixed(macro.recall) !== EXPECTED[arm].recall || macro.hit10 !== EXPECTED[arm].hit10) {
      reproduction.push(`${arm} 复算为 ${fixed(macro.precision)} / ${fixed(macro.recall)} / ${macro.hit10}/108`);
    }
    if (nonempty !== 5 || videos !== 35) reproduction.push(`${arm} 无匹配复算为 ${nonempty}/12、${videos} 条`);
  }
  if (reproduction.length) {
    fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText({ signals, reproduction }));
    console.error(reproduction.join('；'));
    process.exitCode = 2;
    return;
  }
  const splitRecords = tables.queries.map((query) => ({
    query_id: query.query_id,
    query_type: query.query_type,
    expected_match: query.expected_match,
    cohort: cohortOf(query, signals, tables),
  }));
  const split = stratify(splitRecords, SPLIT_SEED);
  fs.writeFileSync(path.join(OUT_DIR, 'split.json'), JSON.stringify({
    seed: SPLIT_SEED,
    method: '按查询类型和覆盖分组，组内用固定种子打乱后取约三分之一做验证集',
    queries: split,
  }, null, 2));
  const bySplit = new Map(split.map((row) => [row.query_id, row]));
  const dev = tables.queries.filter((query) => bySplit.get(query.query_id).split === 'development');
  const val = tables.queries.filter((query) => bySplit.get(query.query_id).split === 'validation');
  const decision = chooseM(dev, signals, tables);
  const lockedM = decision.locked ? decision.locked.m : null;
  fs.writeFileSync(path.join(OUT_DIR, 'locked-parameter.json'), JSON.stringify({
    m: lockedM,
    reason: decision.reason || 'highest_development_precision',
    development_recall: decision.original.recall,
    candidates: (decision.candidates || []).map((item) => ({
      m: item.m,
      precision: item.macro.precision,
      recall: item.macro.recall,
      removed: item.removed,
      lost_hit10: item.lost,
      feasible: item.feasible,
    })),
  }, null, 2));
  if (decision.reason === 'development_recall_below_0_85') {
    fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText({
      signals,
      reproduction,
      locked: decision,
      development: { yes: yesQueries(dev) },
      validation: { yes: yesQueries(val) },
    }));
    console.log(JSON.stringify({ locked: null, reason: decision.reason }));
    return;
  }
  const validation = { yes: yesQueries(val), before: {}, after: {}, removals: {}, added: {} };
  const full = { original: fullOriginal, cap13: {}, rule: {}, rows: [] };
  const detailRows = [];
  for (const arm of ARMS) {
    const before = evaluateArm(validation.yes, arm, signals, tables, 0);
    const after = evaluateArm(validation.yes, arm, signals, tables, lockedM);
    validation.before[arm] = macroOf(validation.yes, before.byId);
    validation.after[arm] = macroOf(validation.yes, after.byId);
    validation.removals[arm] = removalText(after.rows, arm);
    validation.added[arm] = {
      triggered: after.rows.filter((row) => bySplit.get(row.query_id).cohort === 'added' && row.triggered === 1).map((row) => row.query_id),
    };
    const cap = new Map();
    for (const query of yesQueries(tables.queries)) {
      const grades = gradeMap(tables.gold.get(query.query_id));
      cap.set(query.query_id, scoreIds(query, idsOf(signals.orders[arm].get(query.query_id)).slice(0, 13), tables.gold.get(query.query_id), grades));
    }
    full.cap13[arm] = macroOf(yesQueries(tables.queries), cap);
    const ruled = evaluateArm(tables.queries, arm, signals, tables, lockedM);
    full.rule[arm] = macroOf(yesQueries(tables.queries), ruled.byId);
    for (const row of ruled.rows) {
      const meta = bySplit.get(row.query_id);
      detailRows.push(Object.assign({
        split: meta.split,
        cohort: meta.cohort,
        query_type: meta.query_type,
      }, row, { before: undefined }));
    }
    full.rows = full.rows.concat(ruled.rows);
  }
  const noMatch = {
    validation: noMatchSummary(val.filter((query) => query.expected_match === 'No'), detailRows),
    all: noMatchSummary(tables.queries.filter((query) => query.expected_match === 'No'), detailRows),
  };
  const payload = {
    signals,
    reproduction,
    locked: { m: lockedM, candidates: decision.candidates, original: decision.original },
    development: { yes: yesQueries(dev) },
    validation,
    noMatch,
    full,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText(payload));
  const header = ['arm', 'split', 'cohort', 'query_type', 'query_id', 'expected_match', 'original_length', 'k', 'triggered', 'removed_relevant', 'removed_unlabeled', 'removed_labeled_low', 'hit10_before', 'hit10_after', 'recall_before', 'recall_after', 'precision_before', 'precision_after'];
  const csv = [header.join(',')].concat(detailRows.map((row) => header.map((key) => row[key] == null ? '' : row[key]).join(',')));
  fs.writeFileSync(path.join(OUT_DIR, 'query-details.csv'), `${csv.join('\n')}\n`);
  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify({
    label: '新增向量尾部截短的内部验证',
    threshold: '0.5180921763704607',
    model_calls: 0,
    m: lockedM,
    validation: Object.fromEntries(ARMS.map((arm) => [arm, {
      precision: fixed(validation.after[arm].precision),
      recall: fixed(validation.after[arm].recall),
      hit10: `${validation.after[arm].hit10}/${validation.after[arm].queries}`,
      reaches_precision: validation.after[arm].precision >= 0.65,
      reaches_recall: validation.after[arm].recall >= 0.85,
      lost_hit10: validation.removals[arm].lost,
    }])),
  }, null, 2));
  console.log(JSON.stringify({ m: lockedM, validation: Object.fromEntries(ARMS.map((arm) => [arm, {
    precision: fixed(validation.after[arm].precision),
    recall: fixed(validation.after[arm].recall),
    hit10: `${validation.after[arm].hit10}/${validation.after[arm].queries}`,
  }])) }));
}

module.exports = {
  SPLIT_SEED,
  applyTail,
  stratify,
};

if (require.main === module) main();

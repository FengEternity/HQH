'use strict';

const fs = require('fs');
const path = require('path');
const { loadTables } = require('./rag-baseline');
const { EVAL_WINDOW } = require('./rag-baseline-v2-rank');
const {
  candidatePayload,
  inputSha,
  listPriceCny,
  loadFrozenPrompt,
  ratePool,
  scoreArm,
} = require('./hybrid-official-common');
const { evalChat } = require('./hybrid-eval-chat');
const { openLedger } = require('./hybrid-timing-ledger');
const {
  API_KEY_ENV,
  MODEL_ID,
  liveTransport,
  rerankPool,
  serializeCandidate,
} = require('./hybrid-official-c2');
const {
  candidateMessage,
  c2Documents,
  c2InputSha,
  loadFieldCatalog,
  schemaCovers,
} = require('./hybrid-threshold-pool-precheck');

const HYBRID = path.join(__dirname, '../datasets/120data/hybrid');
const PLAN_DIR = path.join(HYBRID, 'threshold-pool-precheck');
const OUT_DIR = path.join(HYBRID, 'threshold-pool-compare');
const GOAL = '0.5180921763704607';
const ARMS = ['A', 'C1', 'C2'];

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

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

function videoMap(ids, catalog) {
  const map = new Map();
  for (const id of ids) {
    const fields = catalog.get(id);
    if (!fields) return null;
    map.set(id, {
      title: fields.title,
      brandName: fields.brand,
      modelName: fields.model,
      tags: fields.tags,
      intro: fields.intro,
    });
  }
  return map;
}

function officialMessage(queryText, ids, catalog) {
  const videos = videoMap(ids, catalog);
  if (!videos) return '';
  return JSON.stringify({ query: queryText, candidates: candidatePayload(videos, ids) });
}

function hitOf(order, goldRows) {
  const top = (order || [])[0];
  if (!top) return 0;
  const row = (goldRows || []).find((item) => String(item.video_id) === String(top));
  return row && Number(row.final_grade) >= 2 ? 1 : 0;
}

function relevantTop(order, goldRows) {
  const grades = new Map((goldRows || []).map((row) => [String(row.video_id), Number(row.final_grade)]));
  const ids = [];
  for (const id of (order || []).slice(0, EVAL_WINDOW)) {
    if (grades.get(String(id)) >= 2) ids.push(String(id));
  }
  return ids;
}

function hitFlips(left, right) {
  const missToHit = [];
  const hitToMiss = [];
  for (const [queryId, before] of left) {
    const after = right.get(queryId);
    if (before === 0 && after === 1) missToHit.push(queryId);
    if (before === 1 && after === 0) hitToMiss.push(queryId);
  }
  return { miss_to_hit: missToHit, hit_to_miss: hitToMiss };
}

function relevantMoves(reference, other) {
  const ref = new Set(reference);
  const alt = new Set(other);
  return {
    entered: other.filter((id) => !ref.has(id)),
    dropped: reference.filter((id) => !alt.has(id)),
  };
}

function summarize(queries, rows, gold) {
  const byId = new Map(rows.map((row) => [row.query_id, row]));
  const yes = queries.filter((query) => query.expected_match === 'Yes');
  const no = queries.filter((query) => query.expected_match !== 'Yes');
  const yesArms = yes.map((query) => byId.get(query.query_id).metrics);
  const noArms = no.map((query) => byId.get(query.query_id).metrics);
  return {
    queries: yes.length,
    recall_at_15: mean(yesArms.map((arm) => arm.end_to_end.recall)),
    precision_returned: mean(yesArms.map((arm) => arm.end_to_end.precision)),
    ndcg_at_15: mean(yesArms.map((arm) => arm.end_to_end.ndcg)),
    hit_at_1: mean(yesArms.map((arm) => arm.end_to_end.hit_at_1)),
    valid_returns: yesArms.filter((arm) => arm.precision_defined).length,
    failures: rows.filter((row) => row.metrics.technical_failure).length,
    no_match_queries: no.length,
    no_match_nonempty: noArms.filter((arm) => arm.returned > 0).length,
    no_match_videos: noArms.reduce((sum, arm) => sum + arm.returned, 0),
    reaches_0_85: mean(yesArms.map((arm) => arm.end_to_end.recall)) + 1e-12 >= 0.85,
  };
}

function scoreOrder(query, order, goldRows, failed) {
  return scoreArm(query, order || [], goldRows, Boolean(failed));
}

function checkFrozenPlan(pools, plan) {
  const problems = [];
  if (!Array.isArray(pools) || pools.length !== 120) problems.push('候选池不是 120 条');
  if (!plan || plan.hard_cap.c1 !== 93 || plan.hard_cap.c2 !== 93 || plan.hard_cap.retry !== 0) problems.push('请求硬上限不是各 93 次、重试 0');
  const counts = { skip_empty: 0, reuse: 0, new: 0 };
  for (const row of pools) {
    if (row.c1_plan !== row.c2_plan) problems.push(`${row.query_id} 的两组计划不同`);
    counts[row.c1_plan] = (counts[row.c1_plan] || 0) + 1;
    if (row.c1_plan === 'new' && (!row.c1_input_sha256 || !row.c2_input_sha256)) problems.push(`${row.query_id} 缺少冻结哈希`);
  }
  if (counts.skip_empty !== 7 || counts.reuse !== 20 || counts.new !== 93) {
    problems.push(`计划计数是 ${counts.skip_empty}/${counts.reuse}/${counts.new}`);
  }
  return problems;
}

function preflight(row, queryText, catalog, prompt) {
  const ids = row.candidate_ids || [];
  if (ids.join('\n') !== ids.slice().sort((left, right) => left.localeCompare(right)).join('\n')) {
    return `${row.query_id} 的冻结候选顺序不是正式输入顺序`;
  }
  if (row.c1_plan === 'skip_empty') return ids.length ? `${row.query_id} 空池计划里仍有候选` : '';
  const built = candidateMessage(queryText, ids, catalog);
  const documents = c2Documents(ids, catalog);
  if (built.missing.length || documents.missing.length) return `${row.query_id} 缺少候选字段 ${built.missing[0] || documents.missing[0]}`;
  const videos = videoMap(ids, catalog);
  const message = officialMessage(queryText, ids, catalog);
  if (message !== built.message) return `${row.query_id} 的 C1 候选文本与正式构造不一致`;
  if (documents.documents.join('\n---\n') !== ids.map((id) => serializeCandidate(catalog.get(id))).join('\n---\n')) {
    return `${row.query_id} 的 C2 候选文本与正式序列化不一致`;
  }
  if (inputSha(prompt, message) !== row.c1_input_sha256) return `${row.query_id} 的 C1 请求哈希与冻结清单不一致`;
  if (c2InputSha(queryText, documents.documents) !== row.c2_input_sha256) return `${row.query_id} 的 C2 请求哈希与冻结清单不一致`;
  if (!schemaCovers(ids)) return `${row.query_id} 的 C1 Schema 没有覆盖全部候选`;
  if (!videos) return `${row.query_id} 无法还原候选文本`;
  return '';
}

function ledgerStatus(reason) {
  if (reason === 'TIMEOUT') return 'timeout';
  return 'failed';
}

function usageNumbers(promptTokens, completionTokens) {
  return {
    input_tokens: typeof promptTokens === 'number' ? promptTokens : null,
    output_tokens: typeof completionTokens === 'number' ? completionTokens : null,
  };
}

async function runC1(spec) {
  const gate = spec.ledger.begin({ query_id: spec.queryId, stage: 'c1', kind: 'c1' });
  if (gate.action === 'budget_exhausted') {
    const error = new Error('BUDGET');
    error.code = 'BUDGET';
    throw error;
  }
  if (gate.action === 'blocked') {
    const error = new Error('PENDING_ATTEMPT');
    error.code = 'PENDING_ATTEMPT';
    throw error;
  }
  if (gate.action === 'skip') return { already: true };
  const rating = await ratePool({
    chat: spec.chat,
    systemPrompt: spec.prompt,
    queryText: spec.queryText,
    ids: spec.ids,
    videosById: spec.videosById,
  });
  const failed = rating.status !== 'OK';
  const reason = failed ? (rating.reason || 'FAILED') : '';
  const usage = usageNumbers(rating.prompt_tokens, rating.completion_tokens);
  spec.ledger.finish(gate.attempt.id, {
    status: failed ? ledgerStatus(reason) : 'completed',
    latency_ms: rating.latency_ms,
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    request_id: rating.response_model || '',
    list_price_cny: listPriceCny(usage.input_tokens, usage.output_tokens),
  });
  return { rating, reason, usage, call_count: 1 };
}

async function runC2(spec) {
  const gate = spec.ledger.begin({ query_id: spec.queryId, stage: 'c2', kind: 'c2' });
  if (gate.action === 'budget_exhausted') {
    const error = new Error('BUDGET');
    error.code = 'BUDGET';
    throw error;
  }
  if (gate.action === 'blocked') {
    const error = new Error('PENDING_ATTEMPT');
    error.code = 'PENDING_ATTEMPT';
    throw error;
  }
  if (gate.action === 'skip') return { already: true };
  const saved = await rerankPool({
    pool: spec.pool,
    transport: spec.transport,
    goldRows: spec.goldRows,
    maxAttempts: 1,
  });
  const usage = usageNumbers(saved.input_tokens, saved.output_tokens);
  spec.ledger.finish(gate.attempt.id, {
    status: saved.status === 'OK' ? 'completed' : ledgerStatus(saved.failure_reason),
    latency_ms: saved.request_latency_ms,
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    request_id: saved.request_id || '',
    list_price_cny: null,
  });
  return saved;
}

function resultFile(arm, queryId) {
  return path.join(OUT_DIR, 'runs', arm, `${queryId}.json`);
}

function loadOfficialOrders() {
  const orders = { A: new Map(), C1: new Map(), C2: new Map() };
  const dir = path.join(HYBRID, 'official', 'e2e');
  for (const name of fs.readdirSync(dir).filter((item) => /^Q\d{3}\.json$/.test(item))) {
    const record = readJson(path.join(dir, name));
    orders.A.set(record.query_id, record.A.order || []);
    orders.C1.set(record.query_id, { ids: record.C1.candidate_ids || [], order: record.C1.order || [], status: record.C1.status });
    const c2 = readJson(path.join(HYBRID, 'official', 'c2', name));
    orders.C2.set(record.query_id, { ids: c2.candidate_ids || [], order: c2.final_order || [], status: c2.status });
  }
  return orders;
}

function isPermutation(ids, order) {
  if (!order || order.length !== ids.length) return false;
  const seen = new Set(order);
  return seen.size === ids.length && ids.every((id) => seen.has(id));
}

function pricedTotal(attempts, kind) {
  let input = 0;
  let output = 0;
  let priced = 0;
  let unpriced = 0;
  for (const attempt of attempts) {
    if (attempt.kind !== kind) continue;
    if (attempt.status !== 'completed' && attempt.status !== 'failed' && attempt.status !== 'timeout') continue;
    if (typeof attempt.input_tokens === 'number' && typeof attempt.output_tokens === 'number') {
      input += attempt.input_tokens;
      output += attempt.output_tokens;
      priced += 1;
    } else unpriced += 1;
  }
  return {
    calls: priced + unpriced,
    priced,
    unpriced,
    input_tokens: priced ? input : null,
    output_tokens: priced ? output : null,
    list_price_cny: kind === 'c2' ? null : listPriceCny(priced ? input : null, priced ? output : null),
  };
}

function reportText(payload) {
  const lines = [];
  lines.push('# 同候选池架构比较');
  lines.push('');
  lines.push(`本轮是冻结基准上、A 组选定阈值 ${GOAL} 的同池比较。正式结果没有改写。Embedding 和主动召回没有调用。C1、C2 各跳过 7 条空池、复用 20 条历史结果，新输入整池重排且自动重试关闭。`);
  lines.push('');
  lines.push('## 是否达到 0.85');
  lines.push('');
  for (const row of payload.table) {
    lines.push(`- ${row.threshold} ${row.arm}：Recall@15 ${row.recall}，${row.reaches === '是' ? '达到' : '未达到'} 0.85。`);
  }
  lines.push('');
  lines.push('## 对照');
  lines.push('');
  lines.push('| 阈值 | 方案 | Recall@15 | 变化 | Hit@1 | 变化 | NDCG@15 | 变化 | Precision@Returned | 变化 | 有效返回 | 无匹配非空 |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of payload.table) {
    lines.push(`| ${row.threshold} | ${row.arm} | ${row.recall} | ${row.recall_delta} | ${row.hit} | ${row.hit_delta} | ${row.ndcg} | ${row.ndcg_delta} | ${row.precision} | ${row.precision_delta} | ${row.valid} | ${row.no_match} |`);
  }
  lines.push('');
  lines.push('## 同阈值首条变化');
  lines.push('');
  lines.push('| 阈值 | 比较 | 未命中变为命中 | 命中变为未命中 |');
  lines.push('| --- | --- | ---: | ---: |');
  for (const row of payload.flips) {
    lines.push(`| ${row.threshold} | ${row.pair} | ${row.miss_to_hit} | ${row.hit_to_miss} |`);
  }
  lines.push('');
  lines.push('## 池大于 15 的有答案查询');
  lines.push('');
  lines.push('变化相对同一条的 A 组 Top-15。进入表示重排后新出现的相关视频，跌出表示 A 组里的相关视频不再留在前 15。');
  lines.push('');
  lines.push('| 查询 | 池大小 | C1 进入 | C1 跌出 | C2 进入 | C2 跌出 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
  for (const row of payload.wide) {
    lines.push(`| ${row.query_id} | ${row.pool_size} | ${row.c1_entered} | ${row.c1_dropped} | ${row.c2_entered} | ${row.c2_dropped} |`);
  }
  lines.push('');
  lines.push('## 调用');
  lines.push('');
  lines.push(payload.costText);
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const pools = readJson(path.join(PLAN_DIR, 'pools.json'));
  const plan = readJson(path.join(PLAN_DIR, 'request-plan.json'));
  const problems = checkFrozenPlan(pools, plan);
  if (problems.length) {
    console.error(`${problems[0]}。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const tables = loadTables();
  const queries = new Map(tables.queries.map((query) => [query.query_id, query]));
  const { catalog, conflicts } = loadFieldCatalog();
  if (conflicts.length) {
    console.error(`${conflicts[0]}。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const prompt = loadFrozenPrompt();
  for (const row of pools) {
    const query = queries.get(row.query_id);
    const reason = preflight(row, query.query, catalog, prompt);
    if (reason) {
      writeJson(path.join(OUT_DIR, 'stopped.json'), { stopped: true, reason, calls: 0 });
      console.error(`${reason}。未调用模型。`);
      process.exitCode = 2;
      return;
    }
  }
  const official = loadOfficialOrders();
  for (const row of pools.filter((item) => item.c1_plan === 'reuse')) {
    const c1 = official.C1.get(row.query_id);
    const c2 = official.C2.get(row.query_id);
    if (c1.ids.join('\n') !== row.candidate_ids.join('\n') || c2.ids.join('\n') !== row.candidate_ids.join('\n')) {
      console.error(`${row.query_id} 的历史候选与冻结池不一致。未调用模型。`);
      process.exitCode = 2;
      return;
    }
    if (!isPermutation(row.candidate_ids, c1.order) || !isPermutation(row.candidate_ids, c2.order)) {
      console.error(`${row.query_id} 的历史排序不是完整候选排列。未调用模型。`);
      process.exitCode = 2;
      return;
    }
  }
  const goalOrders = new Map(pools.map((row) => [row.query_id, row.rrf_order || []]));
  const goalA = [];
  for (const query of tables.queries) {
    goalA.push({ query_id: query.query_id, metrics: scoreOrder(query, goalOrders.get(query.query_id), tables.gold.get(query.query_id), false) });
  }
  const goalSummary = summarize(tables.queries, goalA, tables.gold);
  const baselineA = summarize(tables.queries, tables.queries.map((query) => ({
    query_id: query.query_id,
    metrics: scoreOrder(query, official.A.get(query.query_id), tables.gold.get(query.query_id), false),
  })), tables.gold);
  const wideCount = pools.filter((row) => row.expected_match === 'Yes' && row.pool_size > 15).length;
  if (fixed(goalSummary.recall_at_15) !== '0.850977' || fixed(goalSummary.precision_returned) !== '0.554416') {
    console.error('冻结池的 A 组没有复现达标档指标。未调用模型。');
    process.exitCode = 2;
    return;
  }
  if (fixed(baselineA.recall_at_15) !== '0.665950' || wideCount !== 20) {
    console.error(`正式 A 组 Recall@15 ${fixed(baselineA.recall_at_15)}，池大于 15 的有答案查询 ${wideCount}。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const missingKey = ['TCB_ENV_ID', 'TCB_API_KEY', API_KEY_ENV].filter((name) => !String(process.env[name] || '').trim());
  if (missingKey.length) {
    console.error(`缺少凭证：${missingKey.join('、')}。候选已核对，未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const ledger = openLedger(path.join(OUT_DIR, 'attempt-ledger.json'), { c1: 93, c2: 93 });
  const chat = evalChat;
  const transport = liveTransport(String(process.env[API_KEY_ENV]).trim());
  let stopC2 = false;
  for (const row of pools) {
    const query = queries.get(row.query_id);
    const goldRows = tables.gold.get(row.query_id) || [];
    const ids = row.candidate_ids;
    for (const arm of ['C1', 'C2']) {
      const file = resultFile(arm, row.query_id);
      if (fs.existsSync(file) && readJson(file).complete === true) continue;
      if (row.c1_plan === 'skip_empty') {
        writeJson(file, {
          complete: true,
          arm,
          query_id: row.query_id,
          plan: 'skip_empty',
          status: 'NO_CANDIDATES',
          order: [],
          call_count: 0,
          metrics: scoreOrder(query, [], goldRows, false),
        });
        continue;
      }
      if (row.c1_plan === 'reuse') {
        const saved = arm === 'C1' ? official.C1.get(row.query_id) : official.C2.get(row.query_id);
        writeJson(file, {
          complete: true,
          arm,
          query_id: row.query_id,
          plan: 'reuse',
          status: 'OK',
          order: saved.order,
          call_count: 0,
          metrics: scoreOrder(query, saved.order, goldRows, false),
        });
        continue;
      }
      if (arm === 'C2' && stopC2) continue;
      const prior = ledger.attempts().filter((attempt) => attempt.key === `${row.query_id}:${arm.toLowerCase()}`);
      if (prior.length && !fs.existsSync(file)) {
        const error = new Error('PENDING_ATTEMPT');
        error.code = 'PENDING_ATTEMPT';
        throw error;
      }
      if (arm === 'C1') {
        const ran = await runC1({
          ledger,
          chat,
          prompt,
          queryId: row.query_id,
          queryText: query.query,
          ids,
          videosById: videoMap(ids, catalog),
        });
        if (ran.already) continue;
        const failed = ran.rating.status !== 'OK';
        writeJson(file, {
          complete: true,
          arm,
          query_id: row.query_id,
          plan: 'new',
          status: ran.rating.status,
          reason: ran.reason,
          order: failed ? [] : ran.rating.order,
          call_count: 1,
          input_tokens: ran.usage.input_tokens,
          output_tokens: ran.usage.output_tokens,
          list_price_cny: listPriceCny(ran.usage.input_tokens, ran.usage.output_tokens),
          metrics: scoreOrder(query, failed ? [] : ran.rating.order, goldRows, failed),
        });
        console.log(`${row.query_id} C1 ${ran.rating.status} 候选 ${ids.length}`);
        if (ran.reason === 'AUTH' || ran.reason === 'SCHEMA_REJECTED') {
          writeJson(path.join(OUT_DIR, 'stopped.json'), { stopped: true, query_id: row.query_id, arm: 'C1', reason: ran.reason });
          console.error(`${row.query_id} C1 ${ran.reason}。已停止后续 C1。`);
          process.exitCode = 2;
          return;
        }
      } else {
        const candidates = ids.map((id) => catalog.get(id));
        const saved = await runC2({
          ledger,
          queryId: row.query_id,
          goldRows,
          pool: {
            query_id: row.query_id,
            query: query.query,
            expected_match: query.expected_match,
            candidate_ids: ids,
            candidates,
            metadata_source: 'threshold-pool-precheck',
          },
          transport,
        });
        if (saved.already) continue;
        writeJson(file, {
          complete: true,
          arm,
          query_id: row.query_id,
          plan: 'new',
          status: saved.status,
          reason: saved.failure_reason || '',
          order: saved.final_order || [],
          call_count: saved.request_count,
          input_tokens: saved.input_tokens,
          output_tokens: saved.output_tokens,
          abort: Boolean(saved.abort),
          metrics: saved.metrics,
        });
        console.log(`${row.query_id} C2 ${saved.status} 候选 ${ids.length}`);
        if (saved.abort) {
          stopC2 = true;
          writeJson(path.join(OUT_DIR, 'stopped.json'), { stopped: true, query_id: row.query_id, arm: 'C2', reason: saved.failure_reason });
          console.error(`${row.query_id} C2 ${saved.failure_reason}。已停止后续 C2。`);
        }
      }
    }
  }
  const missing = [];
  for (const row of pools) {
    for (const arm of ['C1', 'C2']) {
      if (!fs.existsSync(resultFile(arm, row.query_id))) missing.push(`${row.query_id} ${arm}`);
    }
  }
  if (missing.length) {
    console.error(`还有 ${missing.length} 条没有结果，对照表先不闭合。`);
    process.exitCode = 2;
    return;
  }
  const baseline = {};
  const goal = { A: goalSummary };
  for (const arm of ARMS) {
    const rows = tables.queries.map((query) => {
      if (arm === 'A') {
        return { query_id: query.query_id, metrics: scoreOrder(query, official.A.get(query.query_id), tables.gold.get(query.query_id), false) };
      }
      return readJson(resultFile(arm, query.query_id));
    });
    if (arm === 'A') baseline.A = summarize(tables.queries, rows, tables.gold);
    else {
      baseline[arm] = summarize(tables.queries, tables.queries.map((query) => {
        const saved = arm === 'C1' ? official.C1.get(query.query_id) : official.C2.get(query.query_id);
        const failed = saved.status && saved.status !== 'OK' && saved.status !== 'NO_CANDIDATES';
        return { query_id: query.query_id, metrics: scoreOrder(query, saved.order, tables.gold.get(query.query_id), failed) };
      }), tables.gold);
      goal[arm] = summarize(tables.queries, rows, tables.gold);
    }
  }
  const table = [];
  for (const threshold of ['0.600', GOAL]) {
    const source = threshold === '0.600' ? baseline : goal;
    for (const arm of ARMS) {
      const current = source[arm];
      const own = baseline[arm];
      table.push({
        threshold,
        arm,
        recall: fixed(current.recall_at_15),
        recall_delta: threshold === '0.600' ? '—' : signed(current.recall_at_15 - own.recall_at_15),
        hit: fixed(current.hit_at_1),
        hit_delta: threshold === '0.600' ? '—' : signed(current.hit_at_1 - own.hit_at_1),
        ndcg: fixed(current.ndcg_at_15),
        ndcg_delta: threshold === '0.600' ? '—' : signed(current.ndcg_at_15 - own.ndcg_at_15),
        precision: fixed(current.precision_returned),
        precision_delta: threshold === '0.600' ? '—' : signed(current.precision_returned - own.precision_returned),
        valid: `${current.valid_returns}/108`,
        no_match: `${current.no_match_nonempty}/12`,
        reaches: current.reaches_0_85 ? '是' : '否',
      });
    }
  }
  function hitsFor(orderOf) {
    const map = new Map();
    for (const query of tables.queries) {
      if (query.expected_match !== 'Yes') continue;
      map.set(query.query_id, hitOf(orderOf(query), tables.gold.get(query.query_id)));
    }
    return map;
  }
  const flips = [];
  for (const threshold of ['0.600', GOAL]) {
    const orderOf = {
      A: (query) => (threshold === '0.600' ? official.A.get(query.query_id) : goalOrders.get(query.query_id)),
      C1: (query) => (threshold === '0.600' ? official.C1.get(query.query_id).order : readJson(resultFile('C1', query.query_id)).order),
      C2: (query) => (threshold === '0.600' ? official.C2.get(query.query_id).order : readJson(resultFile('C2', query.query_id)).order),
    };
    const hits = { A: hitsFor(orderOf.A), C1: hitsFor(orderOf.C1), C2: hitsFor(orderOf.C2) };
    for (const [pair, left, right] of [['C1 相对 A', hits.A, hits.C1], ['C2 相对 A', hits.A, hits.C2], ['C2 相对 C1', hits.C1, hits.C2]]) {
      const flip = hitFlips(left, right);
      flips.push({ threshold, pair, miss_to_hit: flip.miss_to_hit.length, hit_to_miss: flip.hit_to_miss.length, detail: flip });
    }
  }
  const wide = [];
  for (const row of pools.filter((item) => item.expected_match === 'Yes' && item.pool_size > 15)) {
    const goldRows = tables.gold.get(row.query_id) || [];
    const base = relevantTop(row.rrf_order, goldRows);
    const c1 = relevantMoves(base, relevantTop(readJson(resultFile('C1', row.query_id)).order, goldRows));
    const c2 = relevantMoves(base, relevantTop(readJson(resultFile('C2', row.query_id)).order, goldRows));
    wide.push({
      query_id: row.query_id,
      pool_size: row.pool_size,
      c1_entered: c1.entered.length,
      c1_dropped: c1.dropped.length,
      c2_entered: c2.entered.length,
      c2_dropped: c2.dropped.length,
      c1_entered_ids: c1.entered,
      c1_dropped_ids: c1.dropped,
      c2_entered_ids: c2.entered,
      c2_dropped_ids: c2.dropped,
    });
  }
  const attempts = ledger.attempts();
  const c1Cost = pricedTotal(attempts, 'c1');
  const c2Cost = pricedTotal(attempts, 'c2');
  const failures = attempts.filter((attempt) => attempt.status === 'failed' || attempt.status === 'timeout');
  const costText = `C1 实际 ${c1Cost.calls} 次，已计价 ${c1Cost.priced} 次，输入 ${c1Cost.input_tokens == null ? '未知' : c1Cost.input_tokens}，输出 ${c1Cost.output_tokens == null ? '未知' : c1Cost.output_tokens}，目录价 ${c1Cost.list_price_cny == null ? '未知' : `¥${c1Cost.list_price_cny.toFixed(6)}`}。C2 实际 ${c2Cost.calls} 次，输入 ${c2Cost.input_tokens == null ? '未知' : c2Cost.input_tokens}，输出 ${c2Cost.output_tokens == null ? '未知' : c2Cost.output_tokens}，人民币价格未知。缺 Token 的调用 ${c1Cost.unpriced + c2Cost.unpriced} 次，不记为 0 元。失败或超时 ${failures.length} 次。账本上限各 93，合计 ${ledger.used('c1') + ledger.used('c2')}。这不是账单。`;
  const payload = { table, flips: flips.map((row) => ({ threshold: row.threshold, pair: row.pair, miss_to_hit: row.miss_to_hit, hit_to_miss: row.hit_to_miss })), wide, costText };
  writeJson(path.join(OUT_DIR, 'summary.json'), {
    label: '冻结基准上、A 组选定阈值的同池架构比较',
    threshold: GOAL,
    official_results_unchanged: true,
    embedding_calls: 0,
    recall_calls: 0,
    table,
    flips,
    wide,
    c1: c1Cost,
    c2: c2Cost,
    failures: failures.length,
    cost_is_bill: false,
  });
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText(payload), 'utf8');
  console.log(JSON.stringify({
    written: 120,
    c1_calls: c1Cost.calls,
    c2_calls: c2Cost.calls,
    failures: failures.length,
    c1_list_price_cny: c1Cost.list_price_cny,
    reaches: table.filter((row) => row.threshold === GOAL).map((row) => ({ arm: row.arm, recall: row.recall, reaches: row.reaches })),
  }, null, 2));
}

module.exports = {
  checkFrozenPlan,
  hitFlips,
  hitOf,
  preflight,
  relevantMoves,
  relevantTop,
  summarize,
};

if (require.main === module) {
  Promise.resolve(main()).catch((error) => {
    const code = error && error.code;
    if (code === 'PENDING_ATTEMPT') {
      console.error('有请求已发出但结果文件不完整。未自动重发。');
      process.exitCode = 2;
      return;
    }
    if (code === 'BUDGET') {
      console.error('请求达到 93 次上限。已停止。');
      process.exitCode = 2;
      return;
    }
    console.error(String((error && error.stack) || error).replace(/Bearer\s+\S+/gi, 'Bearer [redacted]'));
    process.exitCode = 1;
  });
}

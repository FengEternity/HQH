'use strict';

const fs = require('fs');
const path = require('path');
const { readTable } = require('./hybrid-pilot-select');
const { rankCandidates } = require('./rag-baseline-v2-rank');
const {
  PARAMS,
  candidatePayload,
  inputSha,
  loadFrozenPrompt,
} = require('./hybrid-official-common');
const { programOrder } = require('./hybrid-rerank-v21');
const {
  GOAL,
  checkIndex,
  compareRag,
  idealMetrics,
  poolOf,
  prepareLocal,
  readChunks,
  readVideos,
  recoverLlmExtra,
  selectVector,
  signature,
} = require('./hybrid-c1-threshold-screen');

const HYBRID = path.join(__dirname, '../datasets/120data/hybrid');
const OUT_DIR = path.join(HYBRID, 'c1-pair-precheck');
const SCREEN = path.join(HYBRID, 'c1-threshold-screen/breakpoints.json');
const SCHEME2_SIGNATURE = 'b66dbdccdabb41e4a324079cae2817a86a8e1fd197b4d7d77bd5c938b5d8c78e';
const SCHEME2_EXPECT = {
  recall: 0.8155753968253969,
  precision: 0.6129820912839784,
  hit10: 104,
  nonempty: 106,
  nomatch_nonempty: 4,
};

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function round6(value) {
  return Number(value).toFixed(6);
}

function scheme2Threshold() {
  const rows = JSON.parse(fs.readFileSync(SCREEN, 'utf8'));
  const row = rows.find((item) => item.signature === SCHEME2_SIGNATURE && item.high === 0.5367256683736744);
  if (!row) throw new Error('方案二阈值不在已扫描的断点里');
  return row.high;
}

function llmExtra(run, keywordIds, vectorIds, useFallback) {
  if (!useFallback && run.triggered) {
    return recoverLlmExtra(Object.assign({}, run, { triggered: false, reason: 'TIMEOUT' }), keywordIds, vectorIds);
  }
  return recoverLlmExtra(run, keywordIds, vectorIds);
}

function buildPools(pack, rankedByQuery, threshold, useFallback) {
  return pack.recovered.map((item) => {
    const run = pack.runs.find((row) => row.query_id === item.query_id);
    const vector600 = (pack.rag.get(item.query_id) || []).map((hit) => hit.video_id);
    const llm = llmExtra(run, item.keyword, vector600, useFallback);
    const vector = selectVector(rankedByQuery.get(item.query_id) || [], threshold);
    return {
      query_id: item.query_id,
      expected_match: item.expected_match,
      goldRows: item.goldRows,
      pool: poolOf(item.keyword, vector, llm.extra),
      llm_ok: llm.ok,
    };
  });
}

function samePermutation(order, ids) {
  if (!Array.isArray(order) || order.length !== ids.length) return false;
  const seen = new Set(order.map(String));
  return seen.size === ids.length && ids.every((id) => seen.has(String(id)));
}

function historicalOrders() {
  const byHash = new Map();
  const conflict = new Set();
  const add = (sha, order, status) => {
    if (!sha || status !== 'OK' || !Array.isArray(order)) return;
    if (conflict.has(sha)) return;
    const previous = byHash.get(sha);
    if (previous && previous.join(',') !== order.map(String).join(',')) {
      conflict.add(sha);
      byHash.delete(sha);
      return;
    }
    byHash.set(sha, order.map(String));
  };
  const e2e = path.join(HYBRID, 'official/e2e');
  for (const name of fs.readdirSync(e2e)) {
    if (!name.endsWith('.json')) continue;
    const saved = JSON.parse(fs.readFileSync(path.join(e2e, name), 'utf8'));
    if (saved.C1) add(saved.C1.input_sha256, saved.C1.order, saved.C1.status);
  }
  const precheck = JSON.parse(fs.readFileSync(path.join(HYBRID, 'threshold-pool-precheck/pools.json'), 'utf8'));
  for (const row of precheck) {
    const file = path.join(HYBRID, 'threshold-pool-compare/runs/C1', `${row.query_id}.json`);
    if (!row.c1_input_sha256 || !fs.existsSync(file)) continue;
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    add(row.c1_input_sha256, saved.order, saved.status);
  }
  return { byHash, conflict };
}

function historicalUnit() {
  const ledger = JSON.parse(fs.readFileSync(path.join(HYBRID, 'threshold-pool-compare/attempt-ledger.json'), 'utf8'));
  const rows = ledger.attempts.filter((row) => row.kind === 'c1'
    && typeof row.input_tokens === 'number'
    && typeof row.output_tokens === 'number'
    && row.list_price_cny != null);
  const price = rows.reduce((sum, row) => sum + row.list_price_cny, 0);
  return {
    calls: rows.length,
    input_tokens: rows.reduce((sum, row) => sum + row.input_tokens, 0),
    output_tokens: rows.reduce((sum, row) => sum + row.output_tokens, 0),
    list_price_cny: Number(price.toFixed(6)),
    unit_cny: rows.length ? price / rows.length : null,
  };
}

function account(rows, prompt, videosById, history) {
  let skip = 0;
  let reuse = 0;
  let fresh = 0;
  const frozen = [];
  for (const row of rows) {
    const query = row.query_text;
    const ids = row.pool.slice().sort((left, right) => left.localeCompare(right));
    if (!ids.length) {
      skip += 1;
      frozen.push({ query_id: row.query_id, candidate_ids: [], plan: 'skip_empty', input_sha256: '' });
      continue;
    }
    const message = JSON.stringify({ query, candidates: candidatePayload(videosById, ids) });
    const sha = inputSha(prompt, message);
    const order = history.byHash.get(sha);
    const reusable = Boolean(order) && !history.conflict.has(sha) && samePermutation(order, ids);
    if (reusable) reuse += 1;
    else fresh += 1;
    frozen.push({
      query_id: row.query_id,
      candidate_ids: ids,
      plan: reusable ? 'reuse' : 'new',
      input_sha256: sha,
      reused_order: reusable ? order : [],
      ratings_available: false,
    });
  }
  return { skip, reuse, fresh, frozen };
}

function checkSerialization() {
  const problems = [];
  if (PARAMS.model !== 'hy3' || PARAMS.temperature !== 0 || PARAMS.thinking.type !== 'disabled' || PARAMS.response_format !== 'json_schema') {
    problems.push('正式请求参数与冻结 C1 不一致');
  }
  const ordered = programOrder(['b', 'a', 'c'], { a: 'DIRECT', b: 'DIRECT', c: 'WEAK' });
  if (ordered.join(',') !== 'b,a,c') problems.push('同等级没有保持正式输入顺序');
  const prompt = loadFrozenPrompt();
  const sample = JSON.stringify({
    query: '样例',
    candidates: candidatePayload(new Map([['a', { title: '甲', brandName: '南', modelName: 'M', tags: ['一'], intro: '简介' }]]), ['a']),
  });
  if (inputSha(prompt, sample).length !== 64) problems.push('请求哈希长度不对');
  return { ok: problems.length === 0, problems, prompt };
}

function metricsOf(rows) {
  return idealMetrics(rows.map((row) => ({
    expected_match: row.expected_match,
    pool: row.pool,
    goldRows: row.goldRows,
  })));
}

function reportText(summary) {
  const lines = [];
  lines.push('# 两套 C1 方案预检');
  lines.push('');
  lines.push('方案一在确认超时时不带入回退卡片。方案二使用 timeout-shadow-run 已保存的触发判断和最多 3 张回退卡片。两组共用同一批主动召回轨迹。C1 输入按视频编号排序，与正式 ratePool 相同；32 条只恢复了候选集合的查询因此可以构造输入。没有用融合列表冒充接受顺序。');
  lines.push('');
  lines.push('| 方案 | 阈值 | 理想 Recall@15 | 理想 Precision@Returned | 理想 Hit@10 | 有答案非空 | 无匹配非空 | 空池 | 可复用 | 新请求 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const arm of summary.arms) {
    lines.push(`| ${arm.name} | ${arm.threshold} | ${round6(arm.metrics.recall)} | ${round6(arm.metrics.precision)} | ${arm.metrics.hit10}/108 | ${arm.metrics.nonempty}/108 | ${arm.metrics.nomatch_nonempty}/12 | ${arm.account.skip} | ${arm.account.reuse} | ${arm.account.fresh} |`);
  }
  lines.push('');
  lines.push(`去重后的新请求硬上限是 ${summary.deduped_new_requests}。不自动重试，所以这就是真实请求上限。按上次 ${summary.unit.calls} 次 C1 的平均目录价估算 ¥${summary.estimate_cny}，已知目录价合计 ¥${summary.unit.list_price_cny.toFixed(6)}。这不是账单。`);
  lines.push('');
  lines.push('历史参照是另一批轨迹上的低阈值 C1：Hit@10 107/108，Recall@15 0.855916，Precision@Returned 0.556268。方案一不复制这组数字。');
  lines.push('');
  lines.push('尚未发起 C1。确认后再运行 `node eval/search/scripts/hybrid-c1-pair-run.js --confirmed`。');
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const serial = checkSerialization();
  if (!serial.ok) {
    console.error(serial.problems.join('；'));
    process.exitCode = 2;
    return;
  }
  const pack = prepareLocal();
  if (!pack.storedOk || pack.blocked.length || pack.cacheErrors.length) {
    console.error('候选集合恢复或 0.600 保存结果没有通过。');
    process.exitCode = 2;
    return;
  }
  const missing = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY'].filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    console.log(JSON.stringify({
      local_serialization: 'passed',
      need_index: true,
      command: 'node eval/search/scripts/hybrid-c1-pair-precheck.js',
    }));
    process.exitCode = 2;
    return;
  }
  const threshold = scheme2Threshold();
  const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
  const app = cloudbase.init({
    env: String(process.env.TCB_ENV_ID).trim(),
    secretId: String(process.env.TCB_SECRET_ID).trim(),
    secretKey: String(process.env.TCB_SECRET_KEY).trim(),
  });
  const snapshot = readTable(path.join(__dirname, '../datasets/120data/baseline-v2/video-snapshot.csv'));
  console.log(`正在只读已核验的 ${snapshot.length} 个视频块和题名简介。不写数据库，不调用模型。`);
  const chunks = await readChunks(app.database(), snapshot.map((row) => row.video_id));
  const index = checkIndex(snapshot, chunks);
  if (index.problems.length || index.chunks.length !== 78) {
    console.error(`索引不一致 ${index.problems.length} 项，已停止。`);
    process.exitCode = 2;
    return;
  }
  const videos = snapshot.map((row) => ({
    _id: row.video_id,
    status: 'published',
    title: row.video_title || '',
    publishedAt: Number(row.published_at) || 0,
    contentHash: row.content_hash,
  }));
  const rankedByQuery = new Map();
  for (const query of pack.tables.queries) {
    rankedByQuery.set(query.query_id, rankCandidates({
      videos,
      chunks: index.chunks,
      queryEmbedding: pack.cache.items[query.query_id].embedding,
      model: 'kinfra-text-embedding-0.6b',
      threshold: null,
      limit: videos.length,
    }));
  }
  const ragDiffs = compareRag(pack, rankedByQuery);
  if (ragDiffs.length) {
    console.error('0.600 向量名单与冻结结果不一致，已停止。');
    process.exitCode = 2;
    return;
  }
  const docs = await readVideos(app.database(), snapshot.map((row) => row.video_id));
  if (docs.size !== 78) {
    console.error('视频文本没有齐，已停止。');
    process.exitCode = 2;
    return;
  }
  const videosById = new Map();
  for (const [id, video] of docs) videosById.set(id, video);
  const queryText = new Map(pack.tables.queries.map((query) => [query.query_id, query.query]));
  const built = [
    { name: '方案一', key: 'scheme1', threshold: GOAL, useFallback: false },
    { name: '方案二', key: 'scheme2', threshold, useFallback: true },
  ].map((spec) => {
    const rows = buildPools(pack, rankedByQuery, spec.threshold, spec.useFallback).map((row) => Object.assign(row, {
      query_text: queryText.get(row.query_id) || '',
    }));
    return Object.assign(spec, { rows, metrics: metricsOf(rows), sign: signature(rows.map((row) => row.pool)) });
  });
  const scheme2 = built[1];
  const mismatches = [];
  if (scheme2.sign !== SCHEME2_SIGNATURE) mismatches.push(`签名 ${scheme2.sign}`);
  if (round6(scheme2.metrics.recall) !== round6(SCHEME2_EXPECT.recall)) mismatches.push(`召回 ${scheme2.metrics.recall}`);
  if (round6(scheme2.metrics.precision) !== round6(SCHEME2_EXPECT.precision)) mismatches.push(`精确率 ${scheme2.metrics.precision}`);
  if (scheme2.metrics.hit10 !== SCHEME2_EXPECT.hit10) mismatches.push(`Hit@10 ${scheme2.metrics.hit10}`);
  if (scheme2.metrics.nonempty !== SCHEME2_EXPECT.nonempty) mismatches.push(`有答案非空 ${scheme2.metrics.nonempty}`);
  if (scheme2.metrics.nomatch_nonempty !== SCHEME2_EXPECT.nomatch_nonempty) mismatches.push(`无匹配非空 ${scheme2.metrics.nomatch_nonempty}`);
  if (built.some((arm) => arm.rows.some((row) => !row.llm_ok))) mismatches.push('有查询的候选集合不能恢复');
  if (mismatches.length) {
    writeJson(path.join(OUT_DIR, 'mismatch.json'), { mismatches, scheme2: scheme2.metrics, signature: scheme2.sign });
    console.error(`方案二核对不一致：${mismatches.join('；')}。未冻结输入。`);
    process.exitCode = 2;
    return;
  }
  const history = historicalOrders();
  const accounts = built.map((arm) => Object.assign(arm, { account: account(arm.rows, serial.prompt, videosById, history) }));
  const seen = new Set();
  let deduped = 0;
  for (const arm of accounts) {
    for (const row of arm.account.frozen) {
      if (row.plan !== 'new' || seen.has(row.input_sha256)) continue;
      seen.add(row.input_sha256);
      deduped += 1;
    }
  }
  const unit = historicalUnit();
  const summary = {
    arms: accounts.map((arm) => ({
      name: arm.name,
      threshold: arm.threshold,
      metrics: arm.metrics,
      account: { skip: arm.account.skip, reuse: arm.account.reuse, fresh: arm.account.fresh },
    })),
    deduped_new_requests: deduped,
    estimate_cny: unit.unit_cny == null ? null : Number((deduped * unit.unit_cny).toFixed(6)),
    unit,
    conflicts: history.conflict.size,
    c1_started: false,
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const arm of accounts) {
    writeJson(path.join(OUT_DIR, `${arm.key}.json`), {
      name: arm.name,
      threshold: arm.threshold,
      use_fallback: arm.useFallback,
      signature: arm.sign,
      metrics: arm.metrics,
      queries: arm.account.frozen,
    });
  }
  writeJson(path.join(OUT_DIR, 'summary.json'), summary);
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText(summary));
  console.log(JSON.stringify({
    scheme2_signature: scheme2.sign,
    scheme2_recall: round6(scheme2.metrics.recall),
    scheme2_precision: round6(scheme2.metrics.precision),
    deduped_new_requests: deduped,
    estimate_cny: summary.estimate_cny,
    c1_started: false,
  }));
}

module.exports = { llmExtra, samePermutation };

if (require.main === module) {
  main().catch((error) => {
    console.error(String((error && error.message) || error));
    process.exitCode = 1;
  });
}

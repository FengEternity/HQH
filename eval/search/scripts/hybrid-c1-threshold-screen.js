'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { readTable } = require('./hybrid-pilot-select');
const { loadTables } = require('./rag-baseline');
const { scoreWindow } = require('./rag-baseline-v2-metrics');
const { CANDIDATE_LIMIT, rankCandidates, verifyQueryCache } = require('./rag-baseline-v2-rank');
const { inputSha, loadFrozenPrompt } = require('./hybrid-official-common');

const DATA = path.join(__dirname, '../datasets/120data');
const HYBRID = path.join(DATA, 'hybrid');
const RUNS = path.join(HYBRID, 'timeout-shadow-run/runs');
const OUT_DIR = path.join(HYBRID, 'c1-threshold-screen');
const GOAL = Buffer.from('3fe094360b3a6310', 'hex').readDoubleBE(0);
const HIGH = 0.6;
const WINDOW = 15;
const STORED = {
  recall: 0.673824,
  precision: 0.720301,
  hit10: 95,
  nonempty: 101,
};
const OLD_IDEAL_PRECISION = 0.557502;

function round6(value) {
  return Number(value).toFixed(6);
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

function laneMap(rows) {
  const byQuery = new Map();
  for (const row of rows) {
    if (!row.video_id) continue;
    if (!byQuery.has(row.query_id)) byQuery.set(row.query_id, []);
    byQuery.get(row.query_id).push({
      video_id: String(row.video_id),
      video_title: row.video_title || '',
      rank: Number(row.rank),
      cosine_score: row.cosine_score || '',
    });
  }
  for (const list of byQuery.values()) list.sort((left, right) => left.rank - right.rank);
  return byQuery;
}

function cardIds(run) {
  const ids = [];
  const seen = new Set();
  for (const call of run.calls || []) {
    if (!call.executed) continue;
    for (const id of call.video_ids || []) {
      const key = String(id);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      ids.push(key);
    }
  }
  return ids;
}

function recoverLlmExtra(run, keywordIds, vectorIds) {
  const base = new Set([].concat(keywordIds || [], vectorIds || []));
  const outside = (ids) => ids.filter((id) => !base.has(String(id))).map(String);
  if (run.triggered) {
    return {
      ok: true,
      extra: outside(run.fallback_ids || []),
      order_known: true,
      basis: '确认超时回退名单',
    };
  }
  if (run.reason === 'OK_NONEMPTY') {
    const shadow = (run.shadow_top15 || []).map(String);
    const definite = outside(shadow);
    const possible = outside(cardIds(run)).filter((id) => !shadow.includes(id));
    if (shadow.length < WINDOW) {
      return { ok: true, extra: definite, order_known: false, basis: '融合结果短于 15，接受名单里的新增视频都在保存列表中' };
    }
    if (!possible.length) {
      return { ok: true, extra: definite, order_known: false, basis: '工具卡片里没有落在关键词、0.600 向量和保存列表之外的视频' };
    }
    return {
      ok: false,
      extra: definite,
      possible,
      order_known: false,
      basis: '保存的融合列表已满 15 条，工具卡片里还有未出现的视频，不能确定模型是否接受',
    };
  }
  return { ok: true, extra: [], order_known: true, basis: '本轮原处理不贡献主动召回候选' };
}

function poolOf(keywordIds, vectorHits, extra) {
  const ids = [];
  const seen = new Set();
  for (const id of [].concat(keywordIds || [], (vectorHits || []).map((hit) => hit.video_id), extra || [])) {
    const key = String(id || '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    ids.push(key);
  }
  return ids;
}

function idealOrder(pool, goldRows) {
  const relevant = new Set();
  for (const row of goldRows || []) {
    if (Number(row.final_grade) >= 2) relevant.add(String(row.video_id));
  }
  const front = [];
  const back = [];
  for (const id of pool) {
    if (relevant.has(id)) front.push(id);
    else back.push(id);
  }
  return front.concat(back).slice(0, WINDOW);
}

function idealMetrics(records) {
  const yes = records.filter((row) => row.expected_match === 'Yes');
  const scored = yes.map((row) => {
    const order = idealOrder(row.pool, row.goldRows);
    const metrics = scoreWindow(order.map((id) => ({ video_id: id })), row.goldRows);
    const relevant = new Set((row.goldRows || []).filter((item) => Number(item.final_grade) >= 2).map((item) => String(item.video_id)));
    return {
      recall: metrics.recall,
      precision: order.length ? metrics.precision : null,
      hit10: order.slice(0, 10).some((id) => relevant.has(id)) ? 1 : 0,
      returned: order.length,
    };
  });
  const nonempty = scored.filter((row) => row.returned > 0);
  const no = records.filter((row) => row.expected_match === 'No');
  return {
    recall: mean(scored.map((row) => row.recall)),
    precision: mean(nonempty.map((row) => row.precision)),
    precision_defined: nonempty.length,
    hit10: scored.filter((row) => row.hit10 === 1).length,
    nonempty: nonempty.length,
    nomatch_nonempty: no.filter((row) => row.pool.length > 0).length,
    wide: records.filter((row) => row.pool.length > WINDOW).length,
  };
}

function storedShadow(runs) {
  const yes = runs.filter((row) => row.expected_match === 'Yes');
  const nonempty = yes.filter((row) => row.shadow.returned > 0);
  return {
    recall: mean(yes.map((row) => row.shadow.recall)),
    precision: mean(nonempty.map((row) => row.shadow.precision)),
    precision_defined: nonempty.length,
    hit10: yes.filter((row) => row.shadow.hit10 === 1).length,
    nonempty: nonempty.length,
  };
}

function loadRuns() {
  return fs.readdirSync(RUNS).filter((name) => name.endsWith('.json')).sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(RUNS, name), 'utf8')));
}

function prepareLocal() {
  const tables = loadTables();
  const keyword = laneMap(readTable(path.join(HYBRID, 'keyword-results.csv')));
  const rag = laneMap(readTable(path.join(HYBRID, 'rag-results.csv')));
  const cache = JSON.parse(fs.readFileSync(path.join(DATA, 'threshold-sweep/query-embeddings.json'), 'utf8'));
  const cacheErrors = verifyQueryCache(tables.queries, [], cache);
  const runs = loadRuns();
  const stored = storedShadow(runs);
  const storedOk = round6(stored.recall) === round6(STORED.recall)
    && round6(stored.precision) === round6(STORED.precision)
    && stored.hit10 === STORED.hit10
    && stored.nonempty === STORED.nonempty;
  const recovered = [];
  for (const run of runs) {
    const query = tables.queries.find((item) => item.query_id === run.query_id);
    const keywordHits = keyword.get(run.query_id) || [];
    const vectorHits = rag.get(run.query_id) || [];
    const llm = recoverLlmExtra(run, keywordHits.map((hit) => hit.video_id), vectorHits.map((hit) => hit.video_id));
    recovered.push({
      query_id: run.query_id,
      expected_match: query && query.expected_match,
      reason: run.reason,
      ok: llm.ok,
      basis: llm.basis,
      order_known: llm.order_known,
      extra: llm.extra || [],
      possible: llm.possible || [],
      keyword: keywordHits.map((hit) => hit.video_id),
      goldRows: tables.gold.get(run.query_id) || [],
    });
  }
  const blocked = recovered.filter((row) => !row.ok);
  return { tables, keyword, rag, cache, cacheErrors, runs, stored, storedOk, recovered, blocked };
}

function selectVector(ranked, threshold) {
  return ranked.filter((hit) => hit.cosine >= threshold).slice(0, CANDIDATE_LIMIT);
}

function signature(pools) {
  return crypto.createHash('sha256').update(JSON.stringify(pools)).digest('hex');
}

function scanThresholds(pack, rankedByQuery) {
  const events = new Set([HIGH, GOAL]);
  for (const ranked of rankedByQuery.values()) {
    const eligible = ranked.filter((hit) => hit.cosine >= GOAL);
    eligible.slice(0, CANDIDATE_LIMIT).forEach((hit) => {
      if (hit.cosine < HIGH) events.add(hit.cosine);
    });
  }
  const thresholds = Array.from(events).sort((left, right) => right - left);
  const rows = [];
  let previous = '';
  for (const threshold of thresholds) {
    const pools = pack.recovered.map((item) => {
      const vector = selectVector(rankedByQuery.get(item.query_id) || [], threshold);
      return poolOf(item.keyword, vector, item.extra);
    });
    const sign = signature(pools);
    const records = pack.recovered.map((item, index) => ({
      expected_match: item.expected_match,
      pool: pools[index],
      goldRows: item.goldRows,
    }));
    const metrics = idealMetrics(records);
    const same = sign === previous;
    rows.push({ threshold, signature: sign, same_pool_as_previous: same, metrics, pools });
    previous = sign;
  }
  return { events: thresholds.length, distinct: groupPlateaus(rows) };
}

function groupPlateaus(rows) {
  const distinct = [];
  rows.forEach((row, index) => {
    if (row.same_pool_as_previous && distinct.length) {
      const next = rows[index + 1];
      distinct[distinct.length - 1].low = next ? next.threshold : row.threshold;
      distinct[distinct.length - 1].closed_low = !next;
      return;
    }
    const next = rows[index + 1];
    distinct.push({
      high: row.threshold,
      low: next ? next.threshold : row.threshold,
      closed_low: !next,
      signature: row.signature,
      metrics: row.metrics,
      pools: row.pools,
    });
  });
  return distinct;
}

function decide(distinct) {
  const floors = [0.7, 0.65, 0.6];
  const lines = floors.map((floor) => {
    const eligible = distinct.filter((row) => row.metrics.precision >= floor);
    const best = eligible.slice().sort((left, right) => right.metrics.recall - left.metrics.recall
      || right.metrics.precision - left.metrics.precision)[0] || null;
    const both = eligible.filter((row) => row.metrics.recall >= 0.85);
    const bestBoth = both.slice().sort((left, right) => right.metrics.recall - left.metrics.recall
      || right.metrics.precision - left.metrics.precision)[0] || null;
    return { floor, best, both: bestBoth, count: both.length };
  });
  const recallOk = distinct.filter((row) => row.metrics.recall >= 0.85);
  const bestPrecision = recallOk.slice().sort((left, right) => right.metrics.precision - left.metrics.precision
    || right.metrics.recall - left.metrics.recall)[0] || null;
  const recommended = [];
  for (const line of lines) {
    if (!line.both) continue;
    if (recommended.some((row) => row.signature === line.both.signature)) continue;
    recommended.push(line.both);
    if (recommended.length === 3) break;
  }
  return { lines, bestPrecision, recommended, excluded: !lines[2].both };
}

function candidatePayload(videosById, ids) {
  return ids.map((id) => {
    const video = videosById.get(id);
    if (!video) throw new Error(`候选 ${id} 不在快照中`);
    const tags = Array.isArray(video.tags) ? video.tags.join(' ') : String(video.tags || '');
    return {
      id,
      title: String(video.title || ''),
      brand: String(video.brandName || ''),
      model: String(video.modelName || ''),
      tags,
      intro: String(video.intro || ''),
    };
  });
}

function reuseIndex() {
  const found = new Map();
  const conflict = new Set();
  const add = (sha, order) => {
    if (!sha || !Array.isArray(order)) return;
    const previous = found.get(sha);
    if (previous && previous.join(',') !== order.join(',')) {
      conflict.add(sha);
      found.delete(sha);
      return;
    }
    if (!conflict.has(sha)) found.set(sha, order);
  };
  const e2e = path.join(HYBRID, 'official/e2e');
  if (fs.existsSync(e2e)) {
    for (const name of fs.readdirSync(e2e)) {
      if (!name.endsWith('.json')) continue;
      const saved = JSON.parse(fs.readFileSync(path.join(e2e, name), 'utf8'));
      if (saved.C1 && saved.C1.status === 'OK') add(saved.C1.input_sha256, saved.C1.order);
    }
  }
  const precheck = path.join(HYBRID, 'threshold-pool-precheck/pools.json');
  if (fs.existsSync(precheck)) {
    for (const row of JSON.parse(fs.readFileSync(precheck, 'utf8'))) {
      const file = path.join(HYBRID, 'threshold-pool-compare/runs/C1', `${row.query_id}.json`);
      if (!fs.existsSync(file)) continue;
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      add(row.c1_input_sha256, saved.order);
    }
  }
  return found;
}

function historicalUnitPrice() {
  const ledger = JSON.parse(fs.readFileSync(path.join(HYBRID, 'threshold-pool-compare/attempt-ledger.json'), 'utf8'));
  const rows = ledger.attempts.filter((row) => row.kind === 'c1' && typeof row.input_tokens === 'number' && typeof row.output_tokens === 'number' && row.list_price_cny != null);
  const input = rows.reduce((sum, row) => sum + row.input_tokens, 0);
  const output = rows.reduce((sum, row) => sum + row.output_tokens, 0);
  return {
    calls: rows.length,
    input,
    output,
    list_price_cny: Number(rows.reduce((sum, row) => sum + row.list_price_cny, 0).toFixed(6)),
    unit_cny: rows.length ? rows.reduce((sum, row) => sum + row.list_price_cny, 0) / rows.length : null,
  };
}

function planRequests(pack, tiers, videosById) {
  const prompt = loadFrozenPrompt();
  const known = reuseIndex();
  const queries = pack.tables.queries;
  const seen = new Set();
  const plans = tiers.map((tier) => {
    let skip = 0;
    let reuse = 0;
    let fresh = 0;
    const hashes = [];
    tier.pools.forEach((pool, index) => {
      const query = queries[index];
      if (!pool.length) {
        skip += 1;
        return;
      }
      const ids = pool.slice().sort((left, right) => left.localeCompare(right));
      const message = JSON.stringify({ query: query.query, candidates: candidatePayload(videosById, ids) });
      const sha = inputSha(prompt, message);
      hashes.push(sha);
      if (known.has(sha)) reuse += 1;
      else fresh += 1;
    });
    hashes.forEach((sha) => seen.add(sha));
    return {
      high: tier.high,
      low: tier.low,
      skip,
      reuse,
      fresh,
      nonempty: tier.metrics.nonempty,
      nomatch_nonempty: tier.metrics.nomatch_nonempty,
      wide: tier.metrics.wide,
    };
  });
  let dedupedFresh = 0;
  const counted = new Set();
  for (const tier of tiers) {
    tier.pools.forEach((pool, index) => {
      if (!pool.length) return;
      const query = queries[index];
      const ids = pool.slice().sort((left, right) => left.localeCompare(right));
      const sha = inputSha(prompt, JSON.stringify({ query: query.query, candidates: candidatePayload(videosById, ids) }));
      if (known.has(sha) || counted.has(sha)) return;
      counted.add(sha);
      dedupedFresh += 1;
    });
  }
  const unit = historicalUnitPrice();
  return {
    tiers: plans,
    deduped_new_requests: dedupedFresh,
    estimate_cny: unit.unit_cny == null ? null : Number((dedupedFresh * unit.unit_cny).toFixed(6)),
    unit,
    cost_is_bill: false,
  };
}

async function readVideos(db, ids) {
  const videos = new Map();
  for (let offset = 0; offset < ids.length; offset += 10) {
    const batch = ids.slice(offset, offset + 10);
    const loaded = await db.collection('videos').where({ _id: db.command.in(batch) }).limit(10).get();
    for (const video of (loaded && loaded.data) || []) {
      videos.set(String(video._id), {
        title: video.title || '',
        brandName: video.brandName || '',
        modelName: video.modelName || '',
        tags: video.tags || [],
        intro: video.intro || '',
      });
    }
  }
  return videos;
}

function intervalText(row) {
  if (row.high === row.low) return String(row.high);
  return row.closed_low ? `(${row.low}, ${row.high}] 含下端` : `(${row.low}, ${row.high}]`;
}

function reportText(local, scan, decision) {
  const lines = [];
  lines.push('# C1 阈值预筛');
  lines.push('');
  lines.push(`120 条候选集合都已确定。其中 ${local.recovered.filter((row) => row.order_known).length} 条主动召回顺序已知；其余只能确定集合，对应的 RRF 顺序不能复现，也不用来淘汰 C1。`);
  lines.push('');
  lines.push(`0.600 回退 A 的保存结果：Recall@15 ${round6(local.stored.recall)}，Precision@Returned ${round6(local.stored.precision)}，Hit@10 ${local.stored.hit10}/108，非空 ${local.stored.nonempty}/108。`);
  if (!scan) {
    lines.push('');
    lines.push(local.blocked.length
      ? `有 ${local.blocked.length} 条查询的候选集合不能精确恢复，已停止，没有读取索引。`
      : '本地预检通过。当前终端没有只读索引凭证，尚未扫描阈值。');
    return lines.join('\n');
  }
  const high = scan.distinct.find((row) => row.high === HIGH) || scan.distinct[0];
  const low = scan.distinct[scan.distinct.length - 1];
  lines.push(`该档理想重排上限：Recall@15 ${round6(high.metrics.recall)}，Precision@Returned ${round6(high.metrics.precision)}，精确率有效分母 ${high.metrics.precision_defined}。`);
  lines.push('');
  lines.push(`低端 ${GOAL} 的理想上限：Recall@15 ${round6(low.metrics.recall)}，Precision@Returned ${round6(low.metrics.precision)}。此前另一批主动召回的理想精确率是 ${round6(OLD_IDEAL_PRECISION)}。两边使用的接受名单不同，所以这个数字只作交叉检查，不是本轮校验值。历史 C1 的 0.556268 同样来自另一批轨迹。`);
  lines.push('');
  lines.push(`两个端点之间会改变向量前 30 的原始断点有 ${scan.events} 个，去重后的候选池档位有 ${scan.distinct.length} 个。`);
  lines.push('');
  lines.push('| 精确率底线 | 满足底线时的最高理想 Recall@15 | 是否同时达到 0.85 | 可行区间 | 最值得实测的一档 |');
  lines.push('| --- | ---: | --- | --- | --- |');
  for (const line of decision.lines) {
    const recall = line.best ? round6(line.best.metrics.recall) : '无';
    const feasible = line.both ? '理论可行，尚待 C1 实测' : '理论上已排除';
    const span = line.both ? intervalText(line.both) : '无';
    const picked = line.both && decision.recommended.some((row) => row.signature === line.both.signature)
      ? intervalText(line.both)
      : '不单列';
    lines.push(`| ${line.floor.toFixed(2)} | ${recall} | ${feasible} | ${span} | ${picked} |`);
  }
  lines.push('');
  if (decision.bestPrecision) {
    lines.push(`理想 Recall@15 不低于 0.85 的档位里，最高理想 Precision@Returned 是 ${round6(decision.bestPrecision.metrics.precision)}，区间 ${intervalText(decision.bestPrecision)}。`);
  } else {
    lines.push('没有任何档位的理想 Recall@15 达到 0.85。');
  }
  lines.push('');
  if (decision.excluded) {
    lines.push('本区间三档目标全部排除。C1 新请求预算为 0。到此停止，没有发起实测。');
  } else {
    lines.push('推荐档位只说明理论上限有余量。这里只有候选池，不声称保住此前 95 条前十命中。本轮没有发起 C1 实测。');
    if (decision.plan) {
      lines.push('');
      lines.push(`推荐档位去重后的新请求上限是 ${decision.plan.deduped_new_requests}。按上次 93 次 C1 实测的单次平均目录价估算 ¥${decision.plan.estimate_cny}，不是账单。`);
      for (const tier of decision.plan.tiers) {
        lines.push(`${intervalText(tier)}：空池跳过 ${tier.skip}，可复用 ${tier.reuse}，新请求 ${tier.fresh}。非空覆盖 ${tier.nonempty}/108，无匹配非空 ${tier.nomatch_nonempty}，候选池大于 15 的查询 ${tier.wide}。`);
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}

async function readChunks(db, ids) {
  const chunks = [];
  for (let offset = 0; offset < ids.length; offset += 10) {
    const batch = ids.slice(offset, offset + 10);
    const loaded = await db.collection('search_chunks').where({ sourceId: db.command.in(batch) }).limit(100).get();
    chunks.push(...((loaded && loaded.data) || []));
  }
  return chunks;
}

function checkIndex(snapshot, chunks) {
  const problems = [];
  const bySource = new Map();
  for (const chunk of chunks) {
    if (!chunk || chunk.sourceType !== 'video') continue;
    const id = String(chunk.sourceId || '');
    if (!id || bySource.has(id)) {
      problems.push(`视频块编号重复或为空：${id}`);
      continue;
    }
    bySource.set(id, chunk);
  }
  for (const row of snapshot) {
    const chunk = bySource.get(row.video_id);
    if (!chunk) {
      problems.push(`缺少视频块 ${row.video_id}`);
      continue;
    }
    if (chunk.status !== 'ready') problems.push(`${row.video_id} 块状态 ${chunk.status}`);
    if (String(chunk.contentHash || '') !== String(row.content_hash || '')) problems.push(`${row.video_id} 内容哈希不一致`);
    if (chunk.embeddingModel !== 'kinfra-text-embedding-0.6b') problems.push(`${row.video_id} 模型不符`);
    if (!Array.isArray(chunk.embedding) || chunk.embedding.length !== 1024) problems.push(`${row.video_id} 维度不符`);
  }
  return { problems, chunks: snapshot.map((row) => bySource.get(row.video_id)).filter(Boolean) };
}

function compareRag(pack, rankedByQuery) {
  const differences = [];
  for (const query of pack.tables.queries) {
    const fresh = selectVector(rankedByQuery.get(query.query_id) || [], HIGH);
    const saved = pack.rag.get(query.query_id) || [];
    if (fresh.length !== saved.length) differences.push(`${query.query_id} 条数 ${fresh.length}/${saved.length}`);
    const length = Math.max(fresh.length, saved.length);
    for (let index = 0; index < length; index += 1) {
      const left = fresh[index];
      const right = saved[index];
      if (!left || !right || left.video_id !== right.video_id) {
        differences.push(`${query.query_id} 第 ${index + 1} 名不一致`);
        break;
      }
      if (round6(left.cosine) !== round6(right.cosine_score)) {
        differences.push(`${query.query_id} ${left.video_id} 分数 ${round6(left.cosine)}/${round6(right.cosine_score)}`);
        break;
      }
    }
  }
  return differences;
}

async function main() {
  const local = prepareLocal();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  writeJson(path.join(OUT_DIR, 'recovery.json'), {
    queries: local.recovered.length,
    blocked: local.blocked.map((row) => ({ query_id: row.query_id, possible: row.possible, basis: row.basis })),
    order_known: local.recovered.filter((row) => row.order_known).length,
    stored: local.stored,
    stored_ok: local.storedOk,
    cache_errors: local.cacheErrors,
    goal: GOAL,
  });
  if (!local.storedOk || local.cacheErrors.length || local.blocked.length) {
    fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText(local, null, null));
    console.error(JSON.stringify({
      stored_ok: local.storedOk,
      cache_errors: local.cacheErrors.length,
      blocked: local.blocked.length,
    }));
    process.exitCode = 2;
    return;
  }
  const missing = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY'].filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText(local, null, null));
    console.log(JSON.stringify({
      local_precheck: 'passed',
      blocked_queries: 0,
      stored_recall: round6(local.stored.recall),
      need_index: true,
      command: 'node eval/search/scripts/hybrid-c1-threshold-screen.js',
    }));
    process.exitCode = 2;
    return;
  }
  const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
  const app = cloudbase.init({
    env: String(process.env.TCB_ENV_ID).trim(),
    secretId: String(process.env.TCB_SECRET_ID).trim(),
    secretKey: String(process.env.TCB_SECRET_KEY).trim(),
  });
  const snapshot = readTable(path.join(DATA, 'baseline-v2/video-snapshot.csv'));
  console.log(`正在只读快照中的 ${snapshot.length} 个视频块。不写数据库，不调用模型。`);
  const chunks = await readChunks(app.database(), snapshot.map((row) => row.video_id));
  const index = checkIndex(snapshot, chunks);
  if (index.problems.length || index.chunks.length !== 78) {
    writeJson(path.join(OUT_DIR, 'index-check.json'), { stopped: true, problems: index.problems, chunks: index.chunks.length });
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
  for (const query of local.tables.queries) {
    rankedByQuery.set(query.query_id, rankCandidates({
      videos,
      chunks: index.chunks,
      queryEmbedding: local.cache.items[query.query_id].embedding,
      model: 'kinfra-text-embedding-0.6b',
      threshold: null,
      limit: videos.length,
    }));
  }
  const ragDiffs = compareRag(local, rankedByQuery);
  if (ragDiffs.length) {
    writeJson(path.join(OUT_DIR, 'index-check.json'), { stopped: true, differences: ragDiffs.slice(0, 20) });
    console.error('0.600 向量名单与冻结结果不一致，已停止。');
    process.exitCode = 2;
    return;
  }
  const scan = scanThresholds(local, rankedByQuery);
  const decision = decide(scan.distinct);
  let plan = null;
  if (!decision.excluded) {
    console.log('正在只读 78 个视频的题名和简介，用于核对 C1 请求哈希。不写数据库。');
    const docs = await readVideos(app.database(), snapshot.map((row) => row.video_id));
    if (docs.size !== 78) {
      writeJson(path.join(OUT_DIR, 'index-check.json'), { stopped: true, videos: docs.size });
      console.error('视频文本没有齐，已停止，未发起 C1。');
      process.exitCode = 2;
      return;
    }
    plan = planRequests(local, decision.recommended, docs);
    decision.plan = plan;
  }
  const table = scan.distinct.map((row) => ({
    high: row.high,
    low: row.low,
    closed_low: row.closed_low,
    signature: row.signature,
    recall: row.metrics.recall,
    precision: row.metrics.precision,
    precision_defined: row.metrics.precision_defined,
    nonempty: row.metrics.nonempty,
    nomatch_nonempty: row.metrics.nomatch_nonempty,
    wide: row.metrics.wide,
    hit10_ideal: row.metrics.hit10,
  }));
  writeJson(path.join(OUT_DIR, 'breakpoints.json'), table);
  writeJson(path.join(OUT_DIR, 'decision.json'), {
    lines: decision.lines.map((line) => ({
      floor: line.floor,
      best_recall: line.best ? line.best.metrics.recall : null,
      both: Boolean(line.both),
      interval: line.both ? { high: line.both.high, low: line.both.low } : null,
    })),
    best_precision_when_recall_at_least_085: decision.bestPrecision ? decision.bestPrecision.metrics.precision : null,
    excluded: decision.excluded,
    recommended: decision.recommended.map((row) => ({
      high: row.high,
      low: row.low,
      recall: row.metrics.recall,
      precision: row.metrics.precision,
      nonempty: row.metrics.nonempty,
      nomatch_nonempty: row.metrics.nomatch_nonempty,
      wide: row.metrics.wide,
    })),
    new_requests: decision.excluded ? 0 : plan.deduped_new_requests,
    estimate_cny: plan ? plan.estimate_cny : 0,
    c1_started: false,
  });
  if (plan) writeJson(path.join(OUT_DIR, 'request-plan.json'), plan);
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText(local, scan, decision));
  console.log(JSON.stringify({
    distinct: scan.distinct.length,
    excluded: decision.excluded,
    best_precision: decision.bestPrecision ? round6(decision.bestPrecision.metrics.precision) : null,
    c1_started: false,
  }));
}

module.exports = {
  GOAL,
  checkIndex,
  compareRag,
  decide,
  groupPlateaus,
  idealMetrics,
  poolOf,
  prepareLocal,
  readChunks,
  readVideos,
  recoverLlmExtra,
  selectVector,
  signature,
  storedShadow,
};

if (require.main === module) {
  main().catch((error) => {
    console.error(String((error && error.message) || error));
    process.exitCode = 1;
  });
}

'use strict';

const fs = require('fs');
const path = require('path');
const { loadTables } = require('./rag-baseline');
const { scoreWindow } = require('./rag-baseline-v2-metrics');
const { evalChat } = require('./hybrid-eval-chat');
const { inputSha, listPriceCny, loadFrozenPrompt, ratePool } = require('./hybrid-official-common');
const { candidatePayload } = require('./hybrid-official-common');
const { openLedger } = require('./hybrid-timing-ledger');
const { readVideos } = require('./hybrid-c1-threshold-screen');

const HYBRID = path.join(__dirname, '../datasets/120data/hybrid');
const PRECHECK = path.join(HYBRID, 'c1-pair-precheck');
const OUT_DIR = path.join(HYBRID, 'c1-pair-run');
const KNOWN = [
  { query_id: 'Q002', video_id: '37138adf6aa900e00235378612b8a0e1', title: '南方面测量' },
  { query_id: 'Q013', video_id: '025756256ac9de0f0000fb366d2a10bf', title: '南方RTK点放样' },
  { query_id: 'Q051', video_id: '5ff1e8726ac704a2010a438a43fa1155', title: '中海达仪器一键固定设置' },
  { query_id: 'Q100', video_id: '025756256aca38fc001b486954fdf2ef', title: '司南仪器如何注册' },
  { query_id: 'Q100', video_id: '2612439e6aa90205033aa34c4b823fe4', title: '南方主机有线升级' },
];

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function mean(values) {
  const nums = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (!nums.length) return null;
  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

function relevantIds(goldRows) {
  return new Set((goldRows || []).filter((row) => Number(row.final_grade) >= 2).map((row) => String(row.video_id)));
}

function firstRank(order, relevant) {
  const index = order.slice(0, 15).findIndex((id) => relevant.has(id));
  return index < 0 ? null : index + 1;
}

async function callOnce(spec) {
  const gate = spec.ledger.begin({ query_id: spec.queryId, stage: spec.sha, kind: 'c1' });
  if (gate.action === 'budget_exhausted') {
    const error = new Error('BUDGET');
    error.code = 'BUDGET';
    throw error;
  }
  if (gate.action !== 'send') {
    const saved = path.join(OUT_DIR, 'calls', `${spec.sha}.json`);
    if (fs.existsSync(saved)) return JSON.parse(fs.readFileSync(saved, 'utf8'));
    return { status: 'FAILED', reason: gate.action, ratings: {}, order: [], ratings_available: false, request_id: '' };
  }
  const rating = await ratePool({
    chat: evalChat,
    systemPrompt: spec.prompt,
    queryText: spec.queryText,
    ids: spec.ids,
    videosById: spec.videosById,
  });
  const record = {
    status: rating.status,
    reason: rating.reason || '',
    ratings: rating.ratings || {},
    order: rating.order || [],
    ratings_available: rating.status === 'OK',
    input_sha256: rating.input_sha256,
    request_id: rating.request_id || '',
    prompt_tokens: rating.prompt_tokens,
    completion_tokens: rating.completion_tokens,
    reused: false,
  };
  spec.ledger.finish(gate.attempt.id, {
    status: rating.status === 'OK' ? 'completed' : 'failed',
    latency_ms: rating.latency_ms,
    input_tokens: typeof rating.prompt_tokens === 'number' ? rating.prompt_tokens : null,
    output_tokens: typeof rating.completion_tokens === 'number' ? rating.completion_tokens : null,
    request_id: record.request_id,
    list_price_cny: listPriceCny(rating.prompt_tokens, rating.completion_tokens),
  });
  writeJson(path.join(OUT_DIR, 'calls', `${spec.sha}.json`), record);
  return record;
}

function scoreSide(query, order, goldRows, failed) {
  const shown = failed ? [] : (order || []).slice(0, 15);
  const scored = scoreWindow(shown.map((id) => ({ video_id: id })), query.expected_match === 'Yes' ? goldRows : []);
  const relevant = relevantIds(goldRows);
  return {
    order: shown,
    failed,
    returned: shown.length,
    recall: query.expected_match === 'Yes' ? (failed ? 0 : scored.recall) : null,
    precision: query.expected_match === 'Yes' && shown.length && !failed ? scored.precision : null,
    ndcg: query.expected_match === 'Yes' ? (failed ? 0 : scored.ndcg) : null,
    hit1: query.expected_match === 'Yes' && !failed && shown.length ? (relevant.has(shown[0]) ? 1 : 0) : (query.expected_match === 'Yes' ? 0 : null),
    hit10: query.expected_match === 'Yes' && !failed && shown.slice(0, 10).some((id) => relevant.has(id)) ? 1 : (query.expected_match === 'Yes' ? 0 : null),
    first: failed ? null : firstRank(shown, relevant),
    relevant_top10: shown.slice(0, 10).filter((id) => relevant.has(id)),
  };
}

function fmt(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(6) : '—';
}

function armLine(name, rows) {
  const yes = rows.filter((row) => row.expected_match === 'Yes');
  const nonempty = yes.filter((row) => row.returned > 0 && row.precision != null);
  const no = rows.filter((row) => row.expected_match === 'No');
  return `| ${name} | ${fmt(mean(yes.map((row) => row.recall)))} | ${fmt(mean(nonempty.map((row) => row.precision)))} | ${nonempty.length} | ${fmt(mean(yes.map((row) => row.hit1)))} | ${yes.filter((row) => row.hit10 === 1).length}/108 | ${fmt(mean(yes.map((row) => row.ndcg)))} | ${yes.filter((row) => row.returned > 0).length}/108 | ${no.filter((row) => row.returned > 0).length}/12 | ${fmt(mean(rows.map((row) => row.returned)))} |`;
}

function decisionReport(scored) {
  const left = scored[0];
  const right = scored[1];
  const rightById = new Map(right.map((row) => [row.query_id, row]));
  const yes = left.filter((row) => row.expected_match === 'Yes');
  let both = 0;
  let only1 = 0;
  let only2 = 0;
  let neither = 0;
  const changed = [];
  const shifted = [];
  const bothRows = [];
  yes.forEach((row) => {
    const other = rightById.get(row.query_id);
    const a = row.hit10 === 1;
    const b = other.hit10 === 1;
    if (a && b) both += 1;
    else if (a) only1 += 1;
    else if (b) only2 += 1;
    else neither += 1;
    if (a !== b) changed.push({ row, other });
    if (a && b && row.first != null && row.first <= 3 && other.first != null && other.first >= 4) shifted.push({ row, other });
    if (row.returned > 0 && other.returned > 0 && row.precision != null && other.precision != null) bothRows.push({ row, other });
  });
  const lines = [];
  lines.push('# 两套 C1 方案实测');
  lines.push('');
  lines.push('这是评测入口上的同轨迹配对，不是线上效果。');
  lines.push('');
  lines.push('| 方案 | Recall@15 | Precision@Returned | 精确率分母 | Hit@1 | Hit@10 | NDCG@15 | 有答案非空 | 无匹配非空 | 平均展示条数 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  lines.push(armLine('方案一', left));
  lines.push(armLine('方案二', right));
  lines.push('');
  lines.push(`两组都非空的有答案查询 ${bothRows.length} 条，精确率方案一 ${fmt(mean(bothRows.map((item) => item.row.precision)))}，方案二 ${fmt(mean(bothRows.map((item) => item.other.precision)))}。`);
  lines.push(`前十命中：两组都有 ${both}，仅方案一 ${only1}，仅方案二 ${only2}，两组都没有 ${neither}。合计 ${both + only1 + only2 + neither}。`);
  lines.push('');
  for (const item of changed) {
    const gained = (item.other.relevant_top10 || []).filter((id) => !(item.row.relevant_top10 || []).includes(id));
    const lost = (item.row.relevant_top10 || []).filter((id) => !(item.other.relevant_top10 || []).includes(id));
    lines.push(`${item.row.query_id} ${item.row.query}：方案一首个相关 ${item.row.first == null ? '无' : item.row.first}，方案二 ${item.other.first == null ? '无' : item.other.first}。方案二前十得到相关视频 ${gained.join('、') || '无'}，失去 ${lost.join('、') || '无'}。`);
  }
  if (shifted.length) {
    lines.push('');
    lines.push('两组都命中，但方案二的首个相关从前三移到第 4–10 位：');
    for (const item of shifted) lines.push(`${item.row.query_id} ${item.row.query}：第 ${item.row.first} 到第 ${item.other.first}。`);
  }
  lines.push('');
  const noLeft = left.filter((row) => row.expected_match === 'No');
  const noRight = noLeft.map((row) => rightById.get(row.query_id));
  noLeft.forEach((row, index) => {
    const other = noRight[index];
    if ((row.returned === 0) !== (other.returned === 0)) {
      lines.push(`${row.query_id}：方案一${row.returned ? '非空' : '空'}，方案二${other.returned ? '非空' : '空'}。`);
    }
  });
  const failed = left.filter((row) => row.failed).length + right.filter((row) => row.failed).length;
  const reused = left.filter((row) => row.reused).length + right.filter((row) => row.reused).length;
  lines.push('');
  lines.push(`请求失败 ${failed} 条。失败的有答案查询按未命中、召回 0 计入，不进入精确率分母。历史复用 ${reused} 条只保存了排序，没有逐视频等级。`);
  for (const item of KNOWN) {
    const shown = [left, right].some((side) => side.some((row) => row.query_id === item.query_id && (row.order || []).includes(item.video_id)));
    if (shown) lines.push(`${item.query_id} ${item.title}（${item.video_id}）再次出现，仍按此前确认的不相关处理。`);
  }
  lines.push('其余未标注的查询–视频对维持未标注。');
  lines.push('');
  return lines.join('\n');
}

async function main() {
  if (!process.argv.includes('--confirmed')) {
    console.log(JSON.stringify({ c1_started: false, command: 'node eval/search/scripts/hybrid-c1-pair-run.js --confirmed' }));
    process.exitCode = 2;
    return;
  }
  const summary = JSON.parse(fs.readFileSync(path.join(PRECHECK, 'summary.json'), 'utf8'));
  const scheme1 = JSON.parse(fs.readFileSync(path.join(PRECHECK, 'scheme1.json'), 'utf8'));
  const scheme2 = JSON.parse(fs.readFileSync(path.join(PRECHECK, 'scheme2.json'), 'utf8'));
  const missing = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY', 'TCB_API_KEY'].filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    console.error('当前终端没有模型凭证。未调用模型。');
    process.exitCode = 2;
    return;
  }
  const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
  const app = cloudbase.init({
    env: String(process.env.TCB_ENV_ID).trim(),
    secretId: String(process.env.TCB_SECRET_ID).trim(),
    secretKey: String(process.env.TCB_SECRET_KEY).trim(),
  });
  const ids = scheme1.queries.flatMap((row) => row.candidate_ids);
  const docs = await readVideos(app.database(), Array.from(new Set(ids)));
  const videosById = docs;
  const tables = loadTables();
  const text = new Map(tables.queries.map((query) => [query.query_id, query.query]));
  const prompt = loadFrozenPrompt();
  for (const scheme of [scheme1, scheme2]) {
    for (const row of scheme.queries) {
      if (!row.candidate_ids.length) continue;
      const message = JSON.stringify({ query: text.get(row.query_id), candidates: candidatePayload(videosById, row.candidate_ids) });
      if (inputSha(prompt, message) !== row.input_sha256) {
        console.error(`${scheme.key || scheme.name} ${row.query_id} 的冻结哈希对不上，未调用模型。`);
        process.exitCode = 2;
        return;
      }
    }
  }
  const ledger = openLedger(path.join(OUT_DIR, 'attempt-ledger.json'), { c1: summary.deduped_new_requests });
  const calls = new Map();
  const jobs = [];
  for (const scheme of [scheme1, scheme2]) {
    for (const row of scheme.queries) {
      if (row.plan !== 'new') continue;
      if (calls.has(row.input_sha256) || jobs.some((job) => job.sha === row.input_sha256)) continue;
      jobs.push({ sha: row.input_sha256, queryId: row.query_id, ids: row.candidate_ids, queryText: text.get(row.query_id) });
    }
  }
  for (const job of jobs) {
    const record = await callOnce({
      ledger,
      sha: job.sha,
      queryId: job.queryId,
      ids: job.ids,
      queryText: job.queryText,
      prompt,
      videosById,
    });
    calls.set(job.sha, record);
  }
  const sides = [scheme1, scheme2].map((scheme) => scheme.queries.map((row) => {
    if (row.plan === 'skip_empty') return { query_id: row.query_id, order: [], failed: false, ratings_available: false, reused: false };
    if (row.plan === 'reuse') return { query_id: row.query_id, order: row.reused_order, failed: false, ratings_available: false, reused: true };
    const record = calls.get(row.input_sha256) || { status: 'FAILED', order: [], ratings: {} };
    return {
      query_id: row.query_id,
      order: record.order || [],
      failed: record.status !== 'OK',
      ratings: record.ratings || {},
      ratings_available: Boolean(record.ratings_available),
      reused: false,
      request_id: record.request_id || '',
    };
  }));
  writeJson(path.join(OUT_DIR, 'sides.json'), { scheme1: sides[0], scheme2: sides[1] });
  const scored = [scheme1, scheme2].map((scheme, index) => sides[index].map((row) => {
    const query = tables.queries.find((item) => item.query_id === row.query_id);
    const goldRows = tables.gold.get(row.query_id) || [];
    return Object.assign({
      query_id: row.query_id,
      query: query.query,
      expected_match: query.expected_match,
      ratings_available: row.ratings_available,
      reused: row.reused,
      failed: row.failed,
    }, scoreSide(query, row.order, goldRows, row.failed));
  }));
  writeJson(path.join(OUT_DIR, 'scored.json'), { scheme1: scored[0], scheme2: scored[1] });
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), decisionReport(scored, tables));
  console.log(JSON.stringify({
    c1_started: true,
    calls: jobs.length,
    cap: summary.deduped_new_requests,
    failures: sides[0].concat(sides[1]).filter((row) => row.failed).length,
  }));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(String((error && error.message) || error));
    process.exitCode = 1;
  });
}

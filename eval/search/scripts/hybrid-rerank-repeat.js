'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { acceptRerank } = require('./hybrid-llm');
const { messageText, rerankSchema } = require('./hybrid-hy3-message');
const { evalChat } = require('./hybrid-eval-chat');
const { readTable } = require('./hybrid-pilot-select');
const { writeCsv } = require('./rag-baseline');

const DATA_DIR = path.join(__dirname, '../datasets/120data');
const SOURCE_FILE = path.join(DATA_DIR, 'hybrid/rerank-v2/details.json');
const GOLD_FILE = path.join(DATA_DIR, 'benchmark-relevance.csv');
const OUT_DIR = path.join(DATA_DIR, 'hybrid/rerank-v2-repeatability');
const EXPECTED_SHA = 'addfd266d14d5852a86a3a8b1b6c0254ae7635a0d80d8555042616153bd52c7b';
const QUERY_IDS = ['Q006', 'Q019', 'Q059'];
const Q059_DISPLACED = 'd32b92d06aa9003801f5167547131844';

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function inputSha(systemPrompt, userMessage, params) {
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userMessage },
  ];
  return sha256(JSON.stringify({ messages, params }));
}

function kendallTauB(orderA, orderB) {
  const rankA = new Map(orderA.map((id, index) => [id, index]));
  const rankB = new Map(orderB.map((id, index) => [id, index]));
  let concordant = 0;
  let discordant = 0;
  let tieA = 0;
  let tieB = 0;
  for (let left = 0; left < orderA.length; left += 1) {
    for (let right = left + 1; right < orderA.length; right += 1) {
      const first = Math.sign(rankA.get(orderA[right]) - rankA.get(orderA[left]));
      const second = Math.sign(rankB.get(orderA[right]) - rankB.get(orderA[left]));
      if (first === 0 && second === 0) continue;
      if (first === 0) tieA += 1;
      else if (second === 0) tieB += 1;
      else if (first === second) concordant += 1;
      else discordant += 1;
    }
  }
  const denominator = Math.sqrt((concordant + discordant + tieA) * (concordant + discordant + tieB));
  if (!denominator) return 1;
  return (concordant - discordant) / denominator;
}

function pairs(runs) {
  const out = [];
  for (let left = 0; left < runs.length; left += 1) {
    for (let right = left + 1; right < runs.length; right += 1) out.push([runs[left], runs[right]]);
  }
  return out;
}

function mean(values) {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function round(value) {
  return value == null ? null : Number(value.toFixed(6));
}

function checkKendall() {
  const same = kendallTauB(['a', 'b', 'c'], ['a', 'b', 'c']);
  const reverse = kendallTauB(['a', 'b', 'c'], ['c', 'b', 'a']);
  const swap = kendallTauB(['a', 'b', 'c'], ['a', 'c', 'b']);
  if (same !== 1 || reverse !== -1 || Math.abs(swap - (1 / 3)) > 1e-12) {
    throw new Error('Kendall tau-b 自检未通过');
  }
}

function savedRun(detail) {
  const result = detail.result;
  const params = result.calls[0].params;
  const digest = inputSha(result.system_prompt, result.user_message, params);
  if (result.prompt_sha256 !== EXPECTED_SHA) throw new Error(`${detail.query_id} 的 Prompt 哈希与 rerank-v2 不一致`);
  if (sha256(result.system_prompt) !== EXPECTED_SHA) throw new Error(`${detail.query_id} 的 System Prompt 原文哈希不一致`);
  if (digest !== result.calls[0].input_sha256) throw new Error(`${detail.query_id} 的输入哈希无法由已保存文本复原`);
  const parsed = JSON.parse(result.user_message);
  const fields = Object.keys(parsed.candidates[0] || {});
  if (JSON.stringify(fields) !== JSON.stringify(['id', 'title', 'brand', 'model', 'tags', 'intro'])) {
    throw new Error(`${detail.query_id} 的候选字段与规定不一致`);
  }
  if (JSON.stringify(parsed.candidates.map((item) => item.id)) !== JSON.stringify(detail.input_ids)) {
    throw new Error(`${detail.query_id} 的候选顺序无法复原`);
  }
  return {
    run: 1,
    source: 'rerank-v2',
    query_id: detail.query_id,
    query: detail.query,
    system_prompt: result.system_prompt,
    user_message: result.user_message,
    params,
    input_sha256: digest,
    prompt_version: result.prompt_version,
    prompt_sha256: result.prompt_sha256,
    response_format: 'json_schema',
    status: result.status,
    reason: result.reason || '',
    json_ok: result.json_ok,
    coverage: result.coverage,
    order: result.order,
    raw_content: result.raw_content,
    prompt_tokens: result.prompt_tokens,
    completion_tokens: result.completion_tokens,
    latency_ms: result.latency_ms,
    call_count: result.call_count,
  };
}

async function repeatRun(base, run) {
  const ids = JSON.parse(base.user_message).candidates.map((item) => item.id);
  const messages = [
    { role: 'system', content: base.system_prompt },
    { role: 'user', content: base.user_message },
  ];
  const digest = inputSha(base.system_prompt, base.user_message, base.params);
  if (digest !== base.input_sha256) throw new Error(`${base.query_id} 第 ${run} 次输入哈希与第一次不一致，未调用模型`);
  const mark = process.hrtime.bigint();
  let reply;
  try {
    reply = await evalChat({
      model: base.params.model,
      messages,
      temperature: base.params.temperature,
      thinking: base.params.thinking,
      response_format: rerankSchema(ids),
      timeoutMs: 60000,
    });
  } catch (error) {
    return {
      run,
      source: 'new_call',
      query_id: base.query_id,
      query: base.query,
      system_prompt: base.system_prompt,
      user_message: base.user_message,
      params: base.params,
      input_sha256: digest,
      prompt_version: base.prompt_version,
      prompt_sha256: base.prompt_sha256,
      response_format: 'json_schema',
      status: 'FAILED',
      reason: (error && error.code) || 'UNAVAILABLE',
      json_ok: false,
      coverage: 0,
      order: [],
      raw_content: '',
      error_excerpt: (error && error.excerpt) || '',
      prompt_tokens: '',
      completion_tokens: '',
      latency_ms: Number((process.hrtime.bigint() - mark) / 1000000n),
      call_count: 1,
    };
  }
  const text = messageText(reply.message);
  const decision = acceptRerank(text, ids);
  return {
    run,
    source: 'new_call',
    query_id: base.query_id,
    query: base.query,
    system_prompt: base.system_prompt,
    user_message: base.user_message,
    params: base.params,
    input_sha256: digest,
    prompt_version: base.prompt_version,
    prompt_sha256: base.prompt_sha256,
    response_format: 'json_schema',
    response_model: reply.model || base.params.model,
    status: decision.ok ? 'OK' : 'FAILED',
    reason: decision.ok ? '' : 'FINAL_FORMAT',
    json_ok: decision.jsonOk,
    coverage: decision.coverage,
    order: decision.ok ? decision.order : [],
    raw_content: text,
    prompt_tokens: reply.usage && reply.usage.input != null ? reply.usage.input : '',
    completion_tokens: reply.usage && reply.usage.output != null ? reply.usage.output : '',
    latency_ms: Number((process.hrtime.bigint() - mark) / 1000000n),
    call_count: 1,
  };
}

function stability(runs) {
  const ok = runs.filter((run) => run.status === 'OK' && run.order.length);
  const compared = pairs(ok);
  const identical = compared.filter(([left, right]) => JSON.stringify(left.order) === JSON.stringify(right.order));
  const top1 = compared.filter(([left, right]) => left.order[0] === right.order[0]);
  const top5 = compared.map(([left, right]) => {
    const rightSet = new Set(right.order.slice(0, 5));
    const shared = left.order.slice(0, 5).filter((id) => rightSet.has(id)).length;
    return shared / 5;
  });
  const tau = compared.map(([left, right]) => kendallTauB(left.order, right.order));
  const byId = new Map();
  for (const run of ok) {
    run.order.forEach((id, index) => {
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push({ run: run.run, rank: index + 1 });
    });
  }
  const videos = Array.from(byId.entries()).map(([videoId, ranks]) => {
    const values = ranks.map((item) => item.rank);
    return {
      video_id: videoId,
      ranks,
      best_rank: Math.min(...values),
      worst_rank: Math.max(...values),
      max_shift: Math.max(...values) - Math.min(...values),
    };
  }).sort((left, right) => right.max_shift - left.max_shift || left.best_rank - right.best_rank);
  return {
    runs: runs.length,
    successful_runs: ok.length,
    all_orders_identical: ok.length === runs.length && identical.length === compared.length && compared.length > 0,
    pairwise_count: compared.length,
    pairwise_identical: identical.length,
    full_order_agreement: compared.length ? identical.length / compared.length : null,
    identical_run_count: identical.length ? Math.max(...countGroups(ok)) : (ok.length ? 1 : 0),
    top1_agreement: compared.length ? top1.length / compared.length : null,
    top5_overlap_mean: round(mean(top5)),
    top5_overlap_pairs: top5.map((value) => round(value)),
    kendall_tau_b_pairs: tau.map((value) => round(value)),
    kendall_tau_b_mean: round(mean(tau)),
    videos,
  };
}

function countGroups(runs) {
  const counts = new Map();
  for (const run of runs) {
    const key = JSON.stringify(run.order);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return Array.from(counts.values());
}

function gradeMap(queryId) {
  const rows = readTable(GOLD_FILE).filter((row) => row.query_id === queryId);
  return new Map(rows.map((row) => [row.video_id, Number(row.final_grade)]));
}

function gradeOf(map, videoId) {
  return map.has(videoId) ? map.get(videoId) : 0;
}

function gradeNotes(queryId, runs) {
  const grades = gradeMap(queryId);
  return runs.filter((run) => run.status === 'OK').map((run) => {
    const sequence = run.order.map((id) => gradeOf(grades, id));
    const zeroBeforeRelevant = [];
    run.order.forEach((id, index) => {
      if (gradeOf(grades, id) !== 0) return;
      const later = run.order.slice(index + 1).filter((other) => gradeOf(grades, other) >= 2);
      if (later.length) zeroBeforeRelevant.push({ video_id: id, rank: index + 1, later_relevant: later.length });
    });
    return {
      run: run.run,
      grade_sequence: sequence,
      zero_before_relevant: zeroBeforeRelevant,
      displaced_rank: run.order.indexOf(Q059_DISPLACED) + 1,
    };
  });
}

function report(payload) {
  const lines = [
    '# rerank-v2 重复调用稳定性',
    '',
    '第一次结果直接来自 `hybrid/rerank-v2/details.json`。第二次和第三次使用其中保存的 System Prompt、User Prompt、候选顺序和请求参数各调用一次。没有重新查询视频库，没有重建候选，也没有在输出不合法时再次请求。',
    `Prompt 版本 rerank-v2，SHA-256 \`${EXPECTED_SHA}\`。模型 hy3，温度 0，思考关闭，输出约束 json_schema。`,
    '人工等级只在调用结束后用于对照 Q006 和 Q059，没有进入模型输入。标准答案未收录的候选记为 0 分。',
    '',
  ];
  for (const item of payload.queries) {
    const metric = item.stability;
    lines.push(`## ${item.query_id} ${item.query}`);
    lines.push('');
    lines.push(`成功 ${metric.successful_runs}/${metric.runs} 次。三次完整顺序一致：${metric.all_orders_identical ? '是' : '否'}。两两完整一致 ${metric.pairwise_identical}/${metric.pairwise_count}，比例 ${metric.full_order_agreement == null ? '' : metric.full_order_agreement.toFixed(6)}。`);
    lines.push(`最大相同顺序的次数 ${metric.identical_run_count}。Top-1 两两一致比例 ${metric.top1_agreement == null ? '' : metric.top1_agreement.toFixed(6)}。Top-5 集合重合率平均值 ${metric.top5_overlap_mean == null ? '' : metric.top5_overlap_mean.toFixed(6)}。`);
    lines.push(`Kendall's Tau-b：${metric.kendall_tau_b_pairs.join('、') || '无'}。平均值 ${metric.kendall_tau_b_mean == null ? '' : metric.kendall_tau_b_mean.toFixed(6)}。`);
    lines.push('');
    lines.push('| 次数 | 状态 | 原因 | 覆盖率 | 输入 Token | 输出 Token | 延迟毫秒 | 输入 SHA-256 |');
    lines.push('| --- | --- | --- | ---: | ---: | ---: | ---: | --- |');
    for (const run of item.runs) {
      lines.push(`| ${run.run} | ${run.status} | ${run.reason || ''} | ${run.coverage} | ${run.prompt_tokens} | ${run.completion_tokens} | ${run.latency_ms} | ${run.input_sha256} |`);
    }
    lines.push('');
    const movers = metric.videos.filter((video) => video.max_shift > 0).slice(0, 8);
    if (movers.length) {
      lines.push('名次变化最大的视频：');
      for (const video of movers) {
        const ranks = video.ranks.map((rank) => `第${rank.run}次第${rank.rank}名`).join('，');
        lines.push(`- \`${video.video_id}\`：最好第 ${video.best_rank} 名，最差第 ${video.worst_rank} 名，幅度 ${video.max_shift}。${ranks}。`);
      }
      lines.push('');
    }
    if (item.query_id === 'Q006' || item.query_id === 'Q059') {
      lines.push('与人工等级对照：');
      for (const note of item.grade_notes) {
        lines.push(`- 第 ${note.run} 次等级序列：${note.grade_sequence.join('、')}。0 分排在 2 分或 3 分之前 ${note.zero_before_relevant.length} 条。`);
        if (item.query_id === 'Q059') lines.push(`  视频 \`${Q059_DISPLACED}\` 的名次是第 ${note.displaced_rank || '未出现'} 名。`);
      }
      lines.push('');
    }
  }
  return lines.join('\n');
}

async function main() {
  checkKendall();
  if (!String(process.env.TCB_ENV_ID || '').trim() || !String(process.env.TCB_API_KEY || '').trim()) {
    console.error('缺少 TCB_ENV_ID 或 TCB_API_KEY。已保存输入可以复原，未调用模型。');
    process.exitCode = 1;
    return;
  }
  const source = JSON.parse(fs.readFileSync(SOURCE_FILE, 'utf8'));
  const selected = QUERY_IDS.map((id) => source.details.find((item) => item.query_id === id));
  if (selected.some((item) => !item)) throw new Error('rerank-v2 缺少指定查询，未调用模型');
  const queries = [];
  for (const detail of selected) {
    const first = savedRun(detail);
    const second = await repeatRun(first, 2);
    const third = await repeatRun(first, 3);
    const runs = [first, second, third];
    const item = {
      query_id: detail.query_id,
      query: detail.query,
      runs,
      stability: stability(runs),
      grade_notes: detail.query_id === 'Q019' ? [] : gradeNotes(detail.query_id, runs),
    };
    queries.push(item);
    console.log(JSON.stringify({
      query_id: detail.query_id,
      runs: runs.map((run) => ({ run: run.run, status: run.status, reason: run.reason, coverage: run.coverage })),
      full_order_agreement: item.stability.full_order_agreement,
      top1_agreement: item.stability.top1_agreement,
      kendall_tau_b_mean: item.stability.kendall_tau_b_mean,
    }));
  }
  const payload = { prompt_sha256: EXPECTED_SHA, queries };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'repeat-details.json'), JSON.stringify(payload, null, 2), 'utf8');
  const ranking = [];
  for (const item of queries) {
    for (const run of item.runs) {
      run.order.forEach((videoId, index) => ranking.push({
        query_id: item.query_id,
        run: run.run,
        rank: index + 1,
        video_id: videoId,
        status: run.status,
        input_sha256: run.input_sha256,
      }));
    }
  }
  writeCsv(path.join(OUT_DIR, 'repeat-ranking.csv'), ['query_id', 'run', 'rank', 'video_id', 'status', 'input_sha256'], ranking);
  fs.writeFileSync(path.join(OUT_DIR, 'repeat-stability.json'), JSON.stringify({
    prompt_sha256: EXPECTED_SHA,
    queries: queries.map((item) => ({
      query_id: item.query_id,
      stability: Object.assign({}, item.stability, { videos: item.stability.videos }),
    })),
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, 'repeat-report.md'), report(payload), 'utf8');
  console.log(JSON.stringify({ complete: true, queries: queries.length, results: OUT_DIR }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.stack ? error.stack : 'hybrid_rerank_repeat_failed');
    process.exitCode = 1;
  });
}

module.exports = { kendallTauB };

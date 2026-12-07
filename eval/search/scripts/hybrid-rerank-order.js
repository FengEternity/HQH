'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { acceptRerank, parseRerankOrder } = require('./hybrid-llm');
const { messageText, rerankSchema } = require('./hybrid-hy3-message');
const { evalChat } = require('./hybrid-eval-chat');
const { writeCsv } = require('./rag-baseline');

const DATA_DIR = path.join(__dirname, '../datasets/120data');
const SOURCE_FILE = path.join(DATA_DIR, 'hybrid/rerank-v2/details.json');
const GOLD_FILE = path.join(DATA_DIR, 'benchmark-relevance.csv');
const OUT_DIR = path.join(DATA_DIR, 'hybrid/rerank-v2-order-sensitivity');
const EXPECTED_SHA = 'addfd266d14d5852a86a3a8b1b6c0254ae7635a0d80d8555042616153bd52c7b';
const QUERY_IDS = ['Q006', 'Q059', 'Q019'];
const SEED_LABEL = 'hqh-rerank-v2-order-sensitivity';
const CONDITIONS = ['original', 'reversed', 'random'];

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

function round(value) {
  return value == null || Number.isNaN(value) ? null : Number(value.toFixed(6));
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

function seedNumber(label) {
  return crypto.createHash('sha256').update(label).digest().readUInt32BE(0);
}

function shuffleIds(ids, label) {
  const random = mulberry32(seedNumber(label));
  const copy = ids.slice();
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    const held = copy[index];
    copy[index] = copy[swap];
    copy[swap] = held;
  }
  return copy;
}

function sameIds(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function isPermutation(ids, order) {
  if (order.length !== ids.length) return false;
  const seen = new Set(order);
  return seen.size === ids.length && ids.every((id) => seen.has(id));
}

function chooseRandomOrder(ids, queryId) {
  const base = `${SEED_LABEL}:${queryId}`;
  const reversed = ids.slice().reverse();
  for (let salt = 1; salt <= 5; salt += 1) {
    const label = salt === 1 ? base : `${base}:salt${salt}`;
    const order = shuffleIds(ids, label);
    if (!sameIds(order, ids) && !sameIds(order, reversed) && isPermutation(ids, order)) {
      return { label, seed: seedNumber(label), order };
    }
  }
  throw new Error(`${queryId} 的随机顺序与原始或倒序重合，未调用模型`);
}

function arrange(candidates, idOrder) {
  const byId = new Map(candidates.map((item) => [item.id, item]));
  return idOrder.map((id) => {
    const item = byId.get(id);
    if (!item) throw new Error('候选编号无法对应到已保存字段');
    return {
      id: item.id,
      title: item.title,
      brand: item.brand,
      model: item.model,
      tags: item.tags,
      intro: item.intro,
    };
  });
}

function userMessage(query, candidates) {
  return JSON.stringify({ query, candidates });
}

function orderIssues(order, ids) {
  const expected = new Set(ids);
  const seen = new Set();
  const duplicate = [];
  const extra = [];
  for (const id of order) {
    if (!expected.has(id)) extra.push(id);
    else if (seen.has(id)) duplicate.push(id);
    else seen.add(id);
  }
  return {
    missing: ids.filter((id) => !seen.has(id)),
    duplicate,
    extra,
    coverage: ids.length ? seen.size / ids.length : 1,
  };
}

function selfCheck() {
  const same = kendallTauB(['a', 'b', 'c'], ['a', 'b', 'c']);
  const reverse = kendallTauB(['a', 'b', 'c'], ['c', 'b', 'a']);
  const swap = kendallTauB(['a', 'b', 'c'], ['a', 'c', 'b']);
  if (same !== 1 || reverse !== -1 || Math.abs(swap - (1 / 3)) > 1e-12) throw new Error('Kendall tau-b 自检未通过');
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const reversed = ids.slice().reverse();
  if (!sameIds(reversed, ['e', 'd', 'c', 'b', 'a'])) throw new Error('倒序自检未通过');
  const first = chooseRandomOrder(ids, 'Q000');
  const second = chooseRandomOrder(ids, 'Q000');
  if (!sameIds(first.order, second.order) || !isPermutation(ids, first.order)) throw new Error('随机顺序自检未通过');
  const candidates = ids.map((id) => ({ id, title: id, brand: '', model: '', tags: '', intro: '' }));
  const moved = userMessage('查询', arrange(candidates, reversed));
  if (moved.includes('grade') || moved.includes('final_grade')) throw new Error('输入自检发现等级字段');
  const schema = JSON.stringify(rerankSchema(ids));
  if (schema !== JSON.stringify(rerankSchema(ids.slice())) || schema.includes('uniqueItems')) throw new Error('JSON Schema 自检未通过');
}

function loadGold() {
  const text = fs.readFileSync(GOLD_FILE, 'utf8').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter(Boolean).slice(1);
  const byQuery = new Map();
  for (const line of lines) {
    const cols = line.split(',');
    const queryId = cols[0];
    const videoId = cols[1];
    const grade = Number(cols[cols.length - 1]);
    if (!byQuery.has(queryId)) byQuery.set(queryId, new Map());
    byQuery.get(queryId).set(videoId, grade);
  }
  return byQuery;
}

function savedBase(detail) {
  const result = detail.result;
  const params = result.calls && result.calls[0] && result.calls[0].params;
  if (!params) throw new Error(`${detail.query_id} 缺少已保存请求参数，未调用模型`);
  if (result.status !== 'OK' || !Array.isArray(result.order) || !result.order.length) {
    throw new Error(`${detail.query_id} 的原始结果不合法，不能作为原始顺序参照`);
  }
  const digest = inputSha(result.system_prompt, result.user_message, params);
  if (result.prompt_sha256 !== EXPECTED_SHA || sha256(result.system_prompt) !== EXPECTED_SHA) {
    throw new Error(`${detail.query_id} 的 Prompt 与 rerank-v2 不一致，未调用模型`);
  }
  if (digest !== result.calls[0].input_sha256) throw new Error(`${detail.query_id} 的输入哈希无法复原，未调用模型`);
  const parsed = JSON.parse(result.user_message);
  const fields = Object.keys(parsed.candidates[0] || {});
  if (JSON.stringify(fields) !== JSON.stringify(['id', 'title', 'brand', 'model', 'tags', 'intro'])) {
    throw new Error(`${detail.query_id} 的候选字段与规定不一致，未调用模型`);
  }
  const ids = parsed.candidates.map((item) => item.id);
  if (!sameIds(ids, detail.input_ids)) throw new Error(`${detail.query_id} 的候选顺序无法复原，未调用模型`);
  if (userMessage(parsed.query, parsed.candidates) !== result.user_message) {
    throw new Error(`${detail.query_id} 的 User Prompt 重新序列化后与原文不同，未调用模型`);
  }
  const accepted = acceptRerank(result.raw_content, ids);
  if (!accepted.ok || !sameIds(accepted.order, result.order)) {
    throw new Error(`${detail.query_id} 的原始输出不能再次通过完整排列校验，未调用模型`);
  }
  return {
    query_id: detail.query_id,
    query: parsed.query,
    system_prompt: result.system_prompt,
    params,
    prompt_version: result.prompt_version,
    prompt_sha256: result.prompt_sha256,
    candidates: parsed.candidates,
    ids,
    schema: rerankSchema(ids),
    schema_sha256: sha256(JSON.stringify(rerankSchema(ids))),
    original: {
      condition: 'original',
      source: 'rerank-v2',
      candidate_ids: ids,
      user_message: result.user_message,
      input_sha256: digest,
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
      issues: orderIssues(result.order, ids),
    },
  };
}

function conditionPlan(base) {
  const reversed = base.ids.slice().reverse();
  const random = chooseRandomOrder(base.ids, base.query_id);
  return [
    { condition: 'reversed', candidate_ids: reversed, seed_label: '', seed: null },
    { condition: 'random', candidate_ids: random.order, seed_label: random.label, seed: random.seed },
  ].map((item) => {
    const candidates = arrange(base.candidates, item.candidate_ids);
    const message = userMessage(base.query, candidates);
    const digest = inputSha(base.system_prompt, message, base.params);
    if (digest === base.original.input_sha256) throw new Error(`${base.query_id} 的 ${item.condition} 输入哈希与原始顺序相同，未调用模型`);
    if (JSON.stringify(base.schema) !== JSON.stringify(rerankSchema(base.ids))) throw new Error('JSON Schema 被改动，未调用模型');
    return Object.assign({}, item, { user_message: message, input_sha256: digest, candidates });
  });
}

async function callOnce(base, plan) {
  const messages = [
    { role: 'system', content: base.system_prompt },
    { role: 'user', content: plan.user_message },
  ];
  const mark = process.hrtime.bigint();
  let reply;
  try {
    reply = await evalChat({
      model: base.params.model,
      messages,
      temperature: base.params.temperature,
      thinking: base.params.thinking,
      response_format: base.schema,
      timeoutMs: 60000,
    });
  } catch (error) {
    return {
      condition: plan.condition,
      source: 'new_call',
      candidate_ids: plan.candidate_ids,
      seed_label: plan.seed_label,
      seed: plan.seed,
      user_message: plan.user_message,
      input_sha256: plan.input_sha256,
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
      issues: { missing: base.ids.slice(), duplicate: [], extra: [], coverage: 0 },
    };
  }
  const text = messageText(reply.message);
  const parsed = parseRerankOrder(text);
  const decision = acceptRerank(text, base.ids);
  const issues = orderIssues(parsed.order, base.ids);
  return {
    condition: plan.condition,
    source: 'new_call',
    candidate_ids: plan.candidate_ids,
    seed_label: plan.seed_label,
    seed: plan.seed,
    user_message: plan.user_message,
    input_sha256: plan.input_sha256,
    response_model: reply.model || base.params.model,
    status: decision.ok ? 'OK' : 'FAILED',
    reason: decision.ok ? '' : 'FINAL_FORMAT',
    json_ok: decision.jsonOk,
    coverage: decision.coverage,
    order: decision.ok ? decision.order : [],
    parsed_order: parsed.order,
    raw_content: text,
    prompt_tokens: reply.usage && reply.usage.input != null ? reply.usage.input : '',
    completion_tokens: reply.usage && reply.usage.output != null ? reply.usage.output : '',
    latency_ms: Number((process.hrtime.bigint() - mark) / 1000000n),
    call_count: 1,
    issues,
  };
}

function titleOf(base, videoId) {
  const found = base.candidates.find((item) => item.id === videoId);
  return found ? found.title : '';
}

function gradeLabel(queryId, grades, videoId) {
  if (grades.has(videoId)) return String(grades.get(videoId));
  if (queryId === 'Q006') return '0';
  return '未标注';
}

function rankOf(order, videoId) {
  const index = order.indexOf(videoId);
  return index < 0 ? null : index + 1;
}

function analyzeQuery(base, runs, gold) {
  const grades = gold.get(base.query_id) || new Map();
  const byCondition = new Map(runs.map((run) => [run.condition, run]));
  const videos = base.ids.map((videoId) => {
    const row = {
      video_id: videoId,
      title: titleOf(base, videoId),
      grade: gradeLabel(base.query_id, grades, videoId),
    };
    for (const condition of CONDITIONS) {
      const run = byCondition.get(condition);
      row[`${condition}_input`] = run.candidate_ids.indexOf(videoId) + 1;
      row[`${condition}_rank`] = run.status === 'OK' ? rankOf(run.order, videoId) : null;
    }
    const ranks = CONDITIONS.map((condition) => row[`${condition}_rank`]).filter((rank) => rank != null);
    row.max_shift = ranks.length ? Math.max(...ranks) - Math.min(...ranks) : null;
    return row;
  });
  const ok = runs.filter((run) => run.status === 'OK');
  const inputTaus = ok.map((run) => ({
    condition: run.condition,
    tau: round(kendallTauB(run.candidate_ids, run.order)),
    equals_input: sameIds(run.candidate_ids, run.order),
  }));
  const outputPairs = [];
  for (let left = 0; left < ok.length; left += 1) {
    for (let right = left + 1; right < ok.length; right += 1) {
      outputPairs.push({
        left: ok[left].condition,
        right: ok[right].condition,
        tau: round(kendallTauB(ok[left].order, ok[right].order)),
        same_order: sameIds(ok[left].order, ok[right].order),
      });
    }
  }
  const labeled = videos.filter((video) => video.grade !== '未标注' && video.grade !== '0');
  const grade3 = videos.filter((video) => video.grade === '3');
  const grade2 = videos.filter((video) => video.grade === '2');
  const zeros = videos.filter((video) => video.grade === '0');
  const placement = {};
  for (const condition of CONDITIONS) {
    const run = byCondition.get(condition);
    if (run.status !== 'OK') {
      placement[condition] = null;
      continue;
    }
    const relevantRanks = labeled.map((video) => video[`${condition}_rank`]);
    const zeroRanks = zeros.map((video) => video[`${condition}_rank`]);
    placement[condition] = {
      grade3: grade3.map((video) => video[`${condition}_rank`]),
      grade2: grade2.map((video) => video[`${condition}_rank`]),
      relevant_before_all_zeros: zeroRanks.length
        ? Math.max(...relevantRanks) < Math.min(...zeroRanks)
        : null,
      top5: run.order.slice(0, 5).map((id) => ({ video_id: id, title: titleOf(base, id), grade: gradeLabel(base.query_id, grades, id) })),
    };
  }
  return { videos, inputTaus, outputPairs, placement, grade3, grade2 };
}

function conditionName(condition) {
  if (condition === 'original') return '原始顺序';
  if (condition === 'reversed') return '倒序';
  return '随机顺序';
}

function rankText(value) {
  return value == null ? '' : String(value);
}

function report(payload) {
  const lines = [
    '# rerank-v2 输入顺序敏感性',
    '',
    '原始顺序直接使用 `hybrid/rerank-v2/details.json` 里已经合法的第一次结果，没有为了凑次数再次调用。倒序和随机顺序各调用一次。候选集合、字段、System Prompt、模型、温度、思考开关和 JSON Schema 都与该次保存输入相同。JSON Schema 的编号枚举保持原始候选顺序，不随本次排列改变。',
    `Prompt 版本 rerank-v2，SHA-256 \`${EXPECTED_SHA}\`。模型 hy3，温度 0，思考关闭，输出约束 json_schema。随机顺序的种子文本是 \`${SEED_LABEL}\` 加查询编号，取 SHA-256 的前四个字节，再用 Fisher-Yates 打乱。`,
    '人工等级没有进入模型输入。Q006 沿用核查规则，标准答案未收录的候选记为 0。Q059、Q019 的未收录候选记为未标注，不记 0 分。失败没有重试，也没有补编号。',
    '',
  ];
  for (const item of payload.queries) {
    lines.push(`## ${item.query_id} ${item.query}`);
    lines.push('');
    lines.push('| 条件 | 状态 | 原因 | 覆盖率 | 输出与输入的 Tau-b | 输出是否等于输入 | 输入 Token | 输出 Token | 延迟毫秒 | 输入 SHA-256 |');
    lines.push('| --- | --- | --- | ---: | ---: | --- | ---: | ---: | ---: | --- |');
    for (const run of item.runs) {
      const tau = item.analysis.inputTaus.find((row) => row.condition === run.condition);
      lines.push(`| ${conditionName(run.condition)} | ${run.status} | ${run.reason || ''} | ${run.coverage} | ${tau ? tau.tau : ''} | ${tau ? (tau.equals_input ? '是' : '否') : ''} | ${run.prompt_tokens} | ${run.completion_tokens} | ${run.latency_ms} | ${run.input_sha256} |`);
    }
    lines.push('');
    if (item.analysis.outputPairs.length) {
      lines.push(`合法输出之间的 Tau-b：${item.analysis.outputPairs.map((pair) => `${conditionName(pair.left)}对${conditionName(pair.right)} ${pair.tau}`).join('；')}。`);
      lines.push('');
    }
    lines.push('| 视频 | 等级 | 原始输入位 | 原始名次 | 倒序输入位 | 倒序名次 | 随机输入位 | 随机名次 | 名次幅度 |');
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    const ordered = item.analysis.videos.slice().sort((left, right) => (left.original_rank || 999) - (right.original_rank || 999));
    for (const video of ordered) {
      lines.push(`| ${video.title} | ${video.grade} | ${video.original_input} | ${rankText(video.original_rank)} | ${video.reversed_input} | ${rankText(video.reversed_rank)} | ${video.random_input} | ${rankText(video.random_rank)} | ${rankText(video.max_shift)} |`);
    }
    lines.push('');
    if (item.query_id === 'Q006') {
      for (const condition of CONDITIONS) {
        const place = item.analysis.placement[condition];
        const run = item.runs.find((row) => row.condition === condition);
        if (!place) {
          lines.push(`${conditionName(condition)}没有合法顺序。`);
          continue;
        }
        lines.push(`${conditionName(condition)}：3 分名次 ${place.grade3.join('、') || '无'}，2 分名次 ${place.grade2.join('、') || '无'}，3 分和 2 分都排在全部 0 分之前：${place.relevant_before_all_zeros ? '是' : '否'}。输出等于该次输入：${run.candidate_ids.join(',') === run.order.join(',') ? '是' : '否'}。`);
      }
      lines.push('');
    }
    if (item.query_id === 'Q059') {
      for (const condition of CONDITIONS) {
        const place = item.analysis.placement[condition];
        if (!place) {
          lines.push(`${conditionName(condition)}没有合法顺序。`);
          continue;
        }
        lines.push(`${conditionName(condition)}前五名：${place.top5.map((item) => `${item.title}（${item.grade}）`).join('；')}。`);
        lines.push(`3 分视频名次：${item.analysis.grade3.map((video) => `${video.title} 第 ${rankText(video[`${condition}_rank`])} 名`).join('；')}。`);
      }
      const movers = item.analysis.videos.filter((video) => video.max_shift > 0).sort((left, right) => right.max_shift - left.max_shift);
      lines.push('');
      lines.push(`名次有变化的视频 ${movers.length} 条。幅度最大的是：${movers.slice(0, 5).map((video) => `${video.title}（${video.grade}）幅度 ${video.max_shift}`).join('；') || '无'}。`);
      lines.push('');
    }
    if (item.query_id === 'Q019') {
      for (const run of item.runs) {
        if (run.status === 'OK') {
          const ranks = item.analysis.grade3
            .map((video) => ({ title: video.title, rank: video[`${run.condition}_rank`] }))
            .sort((left, right) => left.rank - right.rank);
          lines.push(`${conditionName(run.condition)}四条 3 分视频的相对顺序：${ranks.map((video) => `${video.title}（第 ${video.rank} 名）`).join('，')}。`);
        } else {
          const missing = (run.issues.missing || []).map((id) => titleOf(baseFrom(item), id)).filter(Boolean);
          const duplicate = (run.issues.duplicate || []).map((id) => titleOf(baseFrom(item), id)).filter(Boolean);
          lines.push(`${conditionName(run.condition)}不合法：${run.reason}。重复：${duplicate.join('、') || '无'}。遗漏：${missing.join('、') || '无'}。`);
        }
      }
      lines.push('');
    }
  }
  lines.push('## 输入位置和语义稳定性');
  lines.push('');
  lines.push('输出与该次输入的 Tau-b 接近 1，表示名次跟着这次候选位置走。合法输出彼此的 Tau-b 接近 1，表示换了输入顺序以后排序仍然接近。阈值只用于下面的归类：0.8 及以上记为高度一致。');
  lines.push('');
  const altered = [];
  const pairs = [];
  for (const item of payload.queries) {
    for (const tau of item.analysis.inputTaus) {
      if (tau.condition !== 'original') altered.push(Object.assign({ query_id: item.query_id }, tau));
    }
    pairs.push.apply(pairs, item.analysis.outputPairs.map((pair) => Object.assign({ query_id: item.query_id }, pair)));
  }
  const follow = altered.filter((row) => row.tau >= 0.8);
  const stable = pairs.filter((row) => row.tau >= 0.8);
  lines.push(`倒序和随机顺序的合法输出共 ${altered.length} 次，其中 ${follow.length} 次与当时的输入高度一致。合法输出两两比较 ${pairs.length} 次，其中 ${stable.length} 次高度一致。`);
  lines.push('');
  lines.push('## 是否转向逐条评分加程序排序');
  lines.push('');
  lines.push(advice(follow.length, altered.length, stable.length, pairs.length));
  lines.push('');
  lines.push('局限：每条查询的倒序和随机顺序只有一次；温度 0 在相同输入下仍会波动，原始组又只取了已保存的一次合法结果，所以不能把同输入波动和顺序影响完全拆开。Q019 的未标注候选不能用来判断语义对错。这次没有让模型输出档位，因此不能证明逐条评分会更接近人工等级，也不能证明它会消除漏号。');
  lines.push('');
  return lines.join('\n');
}

function baseFrom(item) {
  return { candidates: item.candidates };
}

function advice(followCount, alteredCount, stableCount, pairCount) {
  if (!alteredCount) return '倒序和随机顺序没有合法输出，无法判断输入位置是否影响名次。先不根据这次试验转向逐条评分。';
  const followShare = followCount / alteredCount;
  const stableShare = pairCount ? stableCount / pairCount : 0;
  if (followShare >= 0.5 && stableShare < 0.5) {
    return '有必要转向「模型逐条给出相关性档位，程序再按档位、查询中写明的品牌或型号、输入顺序做确定性排序」。证据是倒序或随机顺序的合法输出有一半及以上与当时的输入位置高度一致，而不同输入顺序的输出彼此多数并不高度一致。这只能说明整表排列会把候选位置写进名次。';
  }
  if (stableShare >= 0.5 && followShare < 0.5) {
    return '这次结果不足以单独支持转向逐条评分。多数合法输出彼此高度一致，倒序和随机顺序也没有一半及以上跟着输入位置走。输入位置不是这三次排列里的主要因素。若仍要去掉「无法区分时保留输入顺序」，需要另一次试验证明逐条档位比整表排列更稳。';
  }
  return '位置影响和跨顺序稳定性同时存在，不能把名次变化全部归到输入位置。逐条评分加程序排序可以去掉输入位置直接成为名次的通道，但这次一次倒序、一次随机顺序还不能说明评分一定更稳或更接近人工等级。';
}

function rankingRows(payload) {
  const rows = [];
  for (const item of payload.queries) {
    for (const run of item.runs) {
      const order = run.status === 'OK' ? run.order : [];
      order.forEach((videoId, index) => rows.push({
        query_id: item.query_id,
        condition: run.condition,
        rank: index + 1,
        video_id: videoId,
        input_position: run.candidate_ids.indexOf(videoId) + 1,
        status: run.status,
        input_sha256: run.input_sha256,
      }));
    }
  }
  return rows;
}

async function main() {
  selfCheck();
  if (!String(process.env.TCB_ENV_ID || '').trim() || !String(process.env.TCB_API_KEY || '').trim()) {
    console.error('缺少 TCB_ENV_ID 或 TCB_API_KEY。已保存输入可以复原，未调用模型，未写入结果。');
    process.exitCode = 1;
    return;
  }
  if (fs.existsSync(OUT_DIR) && fs.readdirSync(OUT_DIR).length) {
    console.error(`结果目录已存在：${OUT_DIR}。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const source = JSON.parse(fs.readFileSync(SOURCE_FILE, 'utf8'));
  const selected = QUERY_IDS.map((id) => source.details.find((item) => item.query_id === id));
  if (selected.some((item) => !item)) throw new Error('rerank-v2 缺少指定查询，未调用模型');
  const bases = selected.map(savedBase);
  const plans = bases.map((base) => conditionPlan(base));
  const gold = loadGold();
  const queries = [];
  for (let index = 0; index < bases.length; index += 1) {
    const base = bases[index];
    const runs = [Object.assign({}, base.original, { seed_label: '', seed: null })];
    for (const plan of plans[index]) runs.push(await callOnce(base, plan));
    const item = {
      query_id: base.query_id,
      query: base.query,
      prompt_version: base.prompt_version,
      prompt_sha256: base.prompt_sha256,
      system_prompt: base.system_prompt,
      params: base.params,
      schema_sha256: base.schema_sha256,
      candidates: base.candidates,
      runs,
      analysis: analyzeQuery(base, runs, gold),
    };
    queries.push(item);
    console.log(JSON.stringify({
      query_id: base.query_id,
      runs: runs.map((run) => ({
        condition: run.condition,
        status: run.status,
        reason: run.reason,
        coverage: run.coverage,
        input_sha256: run.input_sha256,
      })),
    }));
  }
  const payload = {
    prompt_sha256: EXPECTED_SHA,
    schema_note: 'json_schema enum 保持 rerank-v2 原始候选顺序',
    seed_label: SEED_LABEL,
    queries,
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'order-details.json'), JSON.stringify(payload, null, 2), 'utf8');
  writeCsv(
    path.join(OUT_DIR, 'order-ranking.csv'),
    ['query_id', 'condition', 'rank', 'video_id', 'input_position', 'status', 'input_sha256'],
    rankingRows(payload),
  );
  fs.writeFileSync(path.join(OUT_DIR, 'order-report.md'), report(payload), 'utf8');
  console.log(JSON.stringify({ complete: true, queries: queries.length, results: OUT_DIR }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.stack ? error.stack : 'hybrid_rerank_order_failed');
    process.exitCode = 1;
  });
}

module.exports = { kendallTauB, selfCheck };

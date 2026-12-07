'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { acceptRatings, programOrder, ratingSchema } = require('./hybrid-rerank-v21');
const { evalChat } = require('./hybrid-eval-chat');
const { messageText } = require('./hybrid-hy3-message');
const { writeCsv } = require('./rag-baseline');

const DATA_DIR = path.join(__dirname, '../datasets/120data');
const SOURCE_FILE = path.join(DATA_DIR, 'hybrid/rerank-v2.1-pilot/pilot-details.json');
const GOLD_FILE = path.join(DATA_DIR, 'benchmark-relevance.csv');
const OUT_DIR = path.join(DATA_DIR, 'hybrid/rerank-v2.1-repeatability');
const QUERY_IDS = ['Q006', 'Q059', 'Q019'];
const PARAMS = {
  model: 'hy3',
  temperature: 0,
  max_tokens: null,
  thinking: { type: 'disabled' },
  response_format: 'json_schema',
};

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function inputSha(systemPrompt, userMessage, params) {
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userMessage },
  ];
  return sha256(JSON.stringify({ messages, params }));
}

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function loadGold() {
  const lines = fs.readFileSync(GOLD_FILE, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).slice(1);
  const byQuery = new Map();
  for (const line of lines) {
    const cols = line.split(',');
    if (!byQuery.has(cols[0])) byQuery.set(cols[0], new Map());
    byQuery.get(cols[0]).set(cols[1], Number(cols[cols.length - 1]));
  }
  return byQuery;
}

function recover(saved, query) {
  const run = (query.runs || []).find((item) => item.condition === 'original');
  if (!run || run.status !== 'OK') throw new Error(`${query.query_id} 没有可复用的 original 合法结果，未调用模型`);
  if (sha256(saved.system_prompt) !== saved.prompt_sha256) throw new Error('已保存 System Prompt 与其哈希不一致，未调用模型');
  const parsed = JSON.parse(run.user_message);
  const ids = parsed.candidates.map((item) => item.id);
  if (!sameJson(ids, run.candidate_ids) || !sameJson(ids, query.ids)) {
    throw new Error(`${query.query_id} 的候选顺序无法由已保存 User Message 复原，未调用模型`);
  }
  const schema = ratingSchema(ids);
  if (sha256(JSON.stringify(schema)) !== query.schema_sha256) {
    throw new Error(`${query.query_id} 的 JSON Schema 无法由已保存编号复原，未调用模型`);
  }
  const digest = inputSha(saved.system_prompt, run.user_message, PARAMS);
  if (digest !== run.input_sha256) throw new Error(`${query.query_id} 的输入哈希与 original 不一致，未调用模型`);
  const accepted = acceptRatings(run.raw_content, ids);
  if (!accepted.ok || !sameJson(accepted.ratings, run.ratings) || !sameJson(programOrder(ids, accepted.ratings), run.order)) {
    throw new Error(`${query.query_id} 的 original 输出无法再次通过校验，未调用模型`);
  }
  return {
    query_id: query.query_id,
    query: query.query,
    ids,
    candidates: parsed.candidates,
    system_prompt: saved.system_prompt,
    user_message: run.user_message,
    schema,
    params: PARAMS,
    input_sha256: digest,
    prompt_sha256: saved.prompt_sha256,
    original: Object.assign({ run: 1, source: 'rerank-v2.1-pilot' }, run),
  };
}

function titles(base) {
  return new Map(base.candidates.map((item) => [item.id, item.title]));
}

async function repeatOnce(base, runNumber) {
  const before = inputSha(base.system_prompt, base.user_message, base.params);
  if (before !== base.input_sha256) throw new Error(`${base.query_id} 第 ${runNumber} 次调用前输入哈希不一致，未调用模型`);
  const messages = [
    { role: 'system', content: base.system_prompt },
    { role: 'user', content: base.user_message },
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
    const after = inputSha(base.system_prompt, base.user_message, base.params);
    if (after !== before) throw new Error(`${base.query_id} 第 ${runNumber} 次调用后输入哈希变化，已停止`);
    return {
      run: runNumber,
      source: 'new_call',
      status: 'FAILED',
      reason: (error && error.code) || 'UNAVAILABLE',
      json_ok: false,
      coverage: 0,
      ratings: {},
      missing: base.ids.slice(),
      extra: [],
      illegal: [],
      order: [],
      raw_content: '',
      error_excerpt: (error && error.excerpt) || '',
      input_sha256: after,
      prompt_sha256: base.prompt_sha256,
      params: base.params,
      prompt_tokens: '',
      completion_tokens: '',
      latency_ms: Number((process.hrtime.bigint() - mark) / 1000000n),
      call_count: 1,
    };
  }
  const after = inputSha(base.system_prompt, base.user_message, base.params);
  if (after !== before) throw new Error(`${base.query_id} 第 ${runNumber} 次调用后输入哈希变化，已停止`);
  const text = messageText(reply.message);
  const decision = acceptRatings(text, base.ids);
  return {
    run: runNumber,
    source: 'new_call',
    status: decision.ok ? 'OK' : 'FAILED',
    reason: decision.ok ? '' : decision.code,
    json_ok: decision.jsonOk,
    coverage: decision.coverage,
    ratings: decision.ok ? decision.ratings : {},
    parsed_ratings: decision.parsedRatings || {},
    missing: decision.missing,
    extra: decision.extra,
    illegal: decision.illegal,
    order: decision.ok ? programOrder(base.ids, decision.ratings) : [],
    raw_content: text,
    response_model: reply.model || base.params.model,
    input_sha256: after,
    prompt_sha256: base.prompt_sha256,
    params: base.params,
    prompt_tokens: reply.usage && reply.usage.input != null ? reply.usage.input : '',
    completion_tokens: reply.usage && reply.usage.output != null ? reply.usage.output : '',
    latency_ms: Number((process.hrtime.bigint() - mark) / 1000000n),
    call_count: 1,
  };
}

function gradeOf(gold, queryId, videoId) {
  const grades = gold.get(queryId) || new Map();
  if (grades.has(videoId)) return grades.get(videoId);
  if (queryId === 'Q006' || queryId === 'Q059') return 0;
  return null;
}

function analyze(base, runs, gold) {
  const ok = runs.filter((run) => run.status === 'OK');
  const name = titles(base);
  const videos = base.ids.map((videoId) => {
    const ratings = ok.map((run) => run.ratings[videoId]);
    const ranks = ok.map((run) => run.order.indexOf(videoId) + 1);
    return {
      video_id: videoId,
      title: name.get(videoId) || videoId,
      grade: gradeOf(gold, base.query_id, videoId),
      ratings: runs.map((run) => (run.status === 'OK' ? run.ratings[videoId] : '')),
      ranks: runs.map((run) => (run.status === 'OK' ? run.order.indexOf(videoId) + 1 : null)),
      same_rating: ok.length === runs.length && new Set(ratings).size === 1,
      same_rank: ok.length === runs.length && new Set(ranks).size === 1,
    };
  });
  const ratingIdentical = ok.length === runs.length && videos.every((video) => video.same_rating);
  const orderIdentical = ok.length === runs.length && videos.every((video) => video.same_rank);
  return { videos, ratingIdentical, orderIdentical, successful: ok.length };
}

function report(payload) {
  const lines = [
    '# rerank-v2.1 相同输入重复性',
    '',
    '每条查询的第 1 次直接来自 `rerank-v2.1-pilot/pilot-details.json` 的 original。第 2 次和第 3 次发送其中保存的 System Prompt 原文和 User Message 原文。JSON Schema 没有单独保存对象，只保存了哈希；本次用已保存的候选编号重新生成 Schema，并在调用前确认哈希与 original 相同。候选字段和顺序没有从视频库重新构造。',
    `Prompt SHA-256 \`${payload.prompt_sha256}\`。模型 hy3，温度 0，思考关闭，输出约束 json_schema。失败没有重试，也没有补评分。`,
    '人工等级没有进入模型输入，只在调用结束后对照 Q006、Q059、Q019 的指定问题。Q006 和 Q059 沿用核查规则，标准答案未收录的候选记为 0。Q019 未收录的候选不参与这三项对照。',
    '',
  ];
  const allVideos = [];
  for (const item of payload.queries) {
    allVideos.push.apply(allVideos, item.analysis.videos);
    lines.push(`## ${item.query_id} ${item.query}`);
    lines.push('');
    lines.push(`三次评分完全一致：${item.analysis.ratingIdentical ? '是' : '否'}。三次程序排序完全一致：${item.analysis.orderIdentical ? '是' : '否'}。成功 ${item.analysis.successful}/3。`);
    lines.push('');
    lines.push('| 次数 | 状态 | 原因 | 覆盖率 | JSON 可解析 | 输入 Token | 输出 Token | 延迟毫秒 | 输入 SHA-256 |');
    lines.push('| --- | --- | --- | ---: | --- | ---: | ---: | ---: | --- |');
    for (const run of item.runs) {
      lines.push(`| ${run.run} | ${run.status} | ${run.reason || ''} | ${run.coverage} | ${run.json_ok ? '是' : '否'} | ${run.prompt_tokens} | ${run.completion_tokens} | ${run.latency_ms} | ${run.input_sha256} |`);
    }
    lines.push('');
    const changed = item.analysis.videos.filter((video) => !video.same_rating);
    lines.push(changed.length ? `评分有变化的视频 ${changed.length} 条：` : '没有视频的三次评分发生变化。');
    for (const video of changed) lines.push(`- ${video.title}：${video.ratings.join('、')}`);
    lines.push('');
  }
  const stable = allVideos.filter((video) => video.same_rating).length;
  lines.push('## 42 条候选的逐条评分');
  lines.push('');
  lines.push(`三次评分都相同的视频 ${stable}/${allVideos.length}。这是相同输入下的重复性，不是三种输入顺序之间的一致性，也不是与人工标准的一致率。`);
  lines.push('');
  lines.push('## 指定视频');
  lines.push('');
  for (const item of payload.queries) {
    if (item.query_id === 'Q006') {
      const grade2 = item.analysis.videos.filter((video) => video.grade === 2);
      const zeros = item.analysis.videos.filter((video) => video.grade === 0);
      lines.push('Q006 的 2 分与按核查规则记为 0 分的视频：');
      for (const run of item.runs) {
        if (run.status !== 'OK') {
          lines.push(`- 第 ${run.run} 次没有合法排序。`);
          continue;
        }
        const pairs = [];
        for (const higher of grade2) {
          for (const lower of zeros) {
            const higherRank = run.order.indexOf(higher.video_id);
            const lowerRank = run.order.indexOf(lower.video_id);
            pairs.push(`${higher.title}在${lower.title}${higherRank < lowerRank ? '之前' : '之后'}`);
          }
        }
        lines.push(`- 第 ${run.run} 次：${pairs.join('；')}。`);
      }
      lines.push('');
    }
    if (item.query_id === 'Q059') {
      const targets = item.analysis.videos.filter((video) => video.grade === 3);
      const allDirect = item.runs.every((run) => run.status === 'OK' && targets.every((video) => run.ratings[video.video_id] === 'DIRECT'));
      lines.push(`Q059 的 ${targets.length} 条 3 分视频在三次合法输出中都保持 DIRECT：${allDirect ? '是' : '否'}。`);
      for (const video of targets) lines.push(`- ${video.title}：${video.ratings.join('、')}`);
      lines.push('');
    }
    if (item.query_id === 'Q019') {
      const targets = item.analysis.videos.filter((video) => video.grade === 3);
      const allDirect = item.runs.every((run) => run.status === 'OK' && targets.every((video) => run.ratings[video.video_id] === 'DIRECT'));
      lines.push(`Q019 的 ${targets.length} 条 3 分点测量视频在三次合法输出中都保持 DIRECT：${allDirect ? '是' : '否'}。`);
      for (const video of targets) lines.push(`- ${video.title}：${video.ratings.join('、')}`);
      lines.push('');
    }
  }
  const formatFailures = payload.queries.reduce((count, item) => count + item.runs.filter((run) => run.status !== 'OK').length, 0);
  lines.push('## 格式与编号完整性');
  lines.push('');
  lines.push(formatFailures ? `新增和原有调用中有 ${formatFailures} 次未通过完整评分校验。` : '三次查询的三次调用都通过了 JSON 和编号完整性校验，没有缺失、重复或候选池外编号。');
  lines.push('');
  lines.push('## 三个指标不要混用');
  lines.push('');
  lines.push('相同输入重复性只回答：同一份请求连发三次，评分和程序排序变不变。上一轮原始、倒序、随机是不同输入，当时 42 条里有 15 条评分完全相同，那个数字不能当作本次重复性。与人工标准的对照只用来检查上面列出的 2 分、0 分和 3 分视频，不能概括成排序质量。');
  lines.push('');
  lines.push('## 结论');
  lines.push('');
  lines.push(conclusion(payload.queries, stable, allVideos.length, formatFailures));
  lines.push('');
  lines.push('本次不修改 Prompt。重复性结果也不作为进入正式 120 条评测的决定。');
  lines.push('');
  return lines.join('\n');
}

function conclusion(queries, stable, total, formatFailures) {
  const ratingsSame = queries.every((item) => item.analysis.ratingIdentical);
  const ordersSame = queries.every((item) => item.analysis.orderIdentical);
  if (formatFailures === 0 && ratingsSame && ordersSame && stable === total) {
    return '相同输入下，这三条查询的三次评分和三次程序排序都完全一致，6 次新增调用也都完整。就这次重复性而言，v2.1 在这三份 original 输入上是稳定的。这不表示排序质量已经足够，也不表示可以据此修改 Prompt 或开始正式 120 条评测。';
  }
  return `相同输入下的重复性还不够作为下一步的依据。三次评分完全一致的查询不是全部，42 条里有 ${stable} 条三次评分相同，格式失败 ${formatFailures} 次。这仍然只是重复性结论，不据此修改 Prompt，也不据此判断排序质量。`;
}

function ratingRows(payload) {
  const rows = [];
  for (const item of payload.queries) {
    for (const run of item.runs) {
      item.ids.forEach((videoId) => rows.push({
        query_id: item.query_id,
        run: run.run,
        video_id: videoId,
        rating: run.status === 'OK' ? run.ratings[videoId] : '',
        program_rank: run.status === 'OK' ? run.order.indexOf(videoId) + 1 : '',
        status: run.status,
        input_sha256: run.input_sha256,
      }));
    }
  }
  return rows;
}

async function main() {
  if (!fs.existsSync(SOURCE_FILE)) throw new Error('找不到 rerank-v2.1-pilot/pilot-details.json，未调用模型');
  const saved = JSON.parse(fs.readFileSync(SOURCE_FILE, 'utf8'));
  const bases = QUERY_IDS.map((id) => {
    const query = (saved.queries || []).find((item) => item.query_id === id);
    if (!query) throw new Error(`已保存结果缺少 ${id}，未调用模型`);
    return recover(saved, query);
  });
  if (!String(process.env.TCB_ENV_ID || '').trim() || !String(process.env.TCB_API_KEY || '').trim()) {
    console.error('缺少 TCB_ENV_ID 或 TCB_API_KEY。original 输入可以复原，未调用模型，未写入结果。');
    process.exitCode = 1;
    return;
  }
  if (fs.existsSync(OUT_DIR) && fs.readdirSync(OUT_DIR).length) {
    console.error(`结果目录已存在：${OUT_DIR}。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const queries = [];
  for (const base of bases) {
    const second = await repeatOnce(base, 2);
    const third = await repeatOnce(base, 3);
    const runs = [base.original, second, third];
    if (runs.some((run) => run.input_sha256 !== base.input_sha256)) {
      throw new Error(`${base.query_id} 的三次输入哈希不一致，已停止`);
    }
    queries.push({
      query_id: base.query_id,
      query: base.query,
      ids: base.ids,
      system_prompt: base.system_prompt,
      user_message: base.user_message,
      schema: base.schema,
      runs,
      analysis: null,
    });
    console.log(JSON.stringify({
      query_id: base.query_id,
      runs: runs.map((run) => ({ run: run.run, status: run.status, reason: run.reason, coverage: run.coverage, input_sha256: run.input_sha256 })),
    }));
  }
  const gold = loadGold();
  for (const item of queries) {
    const base = bases.find((entry) => entry.query_id === item.query_id);
    item.analysis = analyze(base, item.runs, gold);
  }
  const payload = { prompt_sha256: saved.prompt_sha256, queries };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'repeat-details.json'), JSON.stringify(payload, null, 2), 'utf8');
  writeCsv(path.join(OUT_DIR, 'repeat-ratings.csv'), ['query_id', 'run', 'video_id', 'rating', 'program_rank', 'status', 'input_sha256'], ratingRows(payload));
  fs.writeFileSync(path.join(OUT_DIR, 'repeat-report.md'), report(payload), 'utf8');
  console.log(JSON.stringify({ complete: true, queries: queries.length, results: OUT_DIR }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.stack ? error.stack : 'hybrid_rerank_v21_repeat_failed');
    process.exitCode = 1;
  });
}

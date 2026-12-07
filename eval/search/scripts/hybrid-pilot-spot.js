'use strict';

const fs = require('fs');
const path = require('path');
const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
const { resolveTextModel } = require('../../../cloudfunctions/agent/lib/ai-runtime');
const { findVideos, FIND_VIDEOS_CARD_CAP } = require('../../../cloudfunctions/search/lib/findVideos');
const { loadCollection, loadTables, writeCsv } = require('./rag-baseline');
const { keywordRank, snapshotProblems } = require('./hybrid-fuse');
const {
  auditVideos,
  hashCoveredBlob,
  keywordResultDiffs,
  rebuiltBlob,
} = require('./hybrid-blob-audit');
const { readTable } = require('./hybrid-pilot-select');
const { parseRerankOrder } = require('./hybrid-llm');
const { runEvalRecall } = require('./hybrid-recall-loop');
const { rerankWithConstraint } = require('./hybrid-rerank-fix');
const { evalChat } = require('./hybrid-eval-chat');
const { probeGateway } = require('./hybrid-format-probe');

const DATA_DIR = path.join(__dirname, '../datasets/120data');
const HYBRID_DIR = path.join(DATA_DIR, 'hybrid');
const PRIOR_DIR = path.join(HYBRID_DIR, 'pilot');
const FIX_DIR = path.join(HYBRID_DIR, 'pilot-fix');
const OUT_DIR = path.join(HYBRID_DIR, 'pilot-spot');
const SNAPSHOT_FILE = path.join(DATA_DIR, 'baseline-v2/video-snapshot.csv');
const BUDGET_MS = 20000;
const MAX_CALLS = 3;
const RECALL_IDS = ['Q019', 'Q042', 'Q074', 'Q059', 'Q084', 'Q092', 'Q037', 'Q079', 'Q077'];
const RERANK_IDS = new Set(['Q019', 'Q059']);
const EMPTY_IDS = ['Q042', 'Q074', 'Q037', 'Q079', 'Q077'];

function keywordDiffs(queries, actualVideos, coveredVideos, synonyms) {
  const diffs = [];
  for (const query of queries) {
    const actual = keywordRank(actualVideos, query.query, synonyms).map((hit) => hit.video_id).join('|');
    const covered = keywordRank(coveredVideos, query.query, synonyms).map((hit) => hit.video_id).join('|');
    if (actual !== covered) diffs.push(query.query_id);
  }
  return diffs;
}

function idsFor(rows, queryId) {
  const ids = [];
  const seen = new Set();
  for (const row of rows) {
    if (row.query_id !== queryId || !row.video_id || seen.has(row.video_id)) continue;
    seen.add(row.video_id);
    ids.push(row.video_id);
  }
  return ids;
}

function candidatePayload(videosById, ids) {
  return ids.slice().sort((left, right) => left.localeCompare(right)).map((id) => {
    const video = videosById.get(id) || {};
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

function skipped() {
  const row = noCandidates();
  row.status = 'SKIPPED';
  row.reason = 'SKIPPED';
  return row;
}

function noCandidates() {
  return {
    status: 'NO_CANDIDATES',
    reason: 'NO_CANDIDATES',
    json_ok: false,
    coverage: '',
    order: [],
    call_count: 0,
    calls: [],
    prompt_tokens: 0,
    completion_tokens: 0,
    latency_ms: 0,
    response_model: '',
    content_excerpt: '',
    raw_content: '',
    candidate_ids: [],
  };
}

function sumCalls(calls, key) {
  if (!calls.length) return 0;
  if (calls.some((call) => call[key] === '' || call[key] == null)) return '';
  return calls.reduce((sum, call) => sum + Number(call[key]), 0);
}

function rerankGap(text, ids) {
  const parsed = parseRerankOrder(text);
  const expected = new Set(ids || []);
  const seen = new Set();
  const extra = [];
  const duplicate = [];
  for (const id of parsed.order) {
    if (!expected.has(id)) extra.push(id);
    else if (seen.has(id)) duplicate.push(id);
    else seen.add(id);
  }
  return {
    json_ok: parsed.jsonOk,
    missing: (ids || []).filter((id) => !seen.has(id)),
    extra,
    duplicate,
  };
}

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function compareRerank(left, right) {
  const fields = ['response_model', 'temperature', 'max_tokens', 'thinking', 'constraint', 'system_prompt', 'user_message', 'candidate_ids'];
  const rows = fields.map((name) => ({ name, equal: sameJson(left[name], right[name]) }));
  const firstLeft = (left.calls || []).find((call) => call.input_sha256);
  const firstRight = (right.calls || []).find((call) => call.input_sha256);
  rows.push({
    name: 'first_input_sha256',
    equal: Boolean(firstLeft && firstRight && firstLeft.input_sha256 === firstRight.input_sha256),
  });
  return { equal: rows.every((row) => row.equal), fields: rows };
}

function priorBatch(detail) {
  const turns = (detail.recall && detail.recall.calls) || [];
  const structured = turns.reduce((sum, turn) => sum + Number(turn.structured_tool_calls || 0), 0);
  const markup = turns.reduce((sum, turn) => sum + Number(turn.markup_tool_calls || 0), 0);
  const executed = ((detail.recall && detail.recall.tool_calls) || []).length;
  return {
    query_id: detail.query.query_id,
    reason: detail.recall.reason,
    json_ok: detail.recall.json_ok,
    parsed_ids: detail.recall.model_ids || [],
    raw_saved: turns.some((turn) => typeof turn.content === 'string'),
    structured,
    markup,
    executed,
    unanswered_estimate: Math.max(0, structured + markup - executed),
  };
}

function listPrice(prompt, completion) {
  if (typeof prompt !== 'number' || typeof completion !== 'number') return '';
  return Number(((prompt / 1000000) * 1) + ((completion / 1000000) * 4)).toFixed(6);
}

function reportText({ probe, details, prior, compares }) {
  const empty = prior.filter((row) => EMPTY_IDS.includes(row.query_id));
  const parsedEmpty = empty.filter((row) => row.json_ok && row.parsed_ids.length === 0);
  const lines = [
    '# 定点复测',
    '',
    '原始试运行在 hybrid/pilot，上一轮修正在 hybrid/pilot-fix。本组不覆盖那两个目录，也不纳入正式评测。',
    `模型 hy3。主动召回最多 ${MAX_CALLS} 次实际查找，每次最多 ${FIND_VIDEOS_CARD_CAP} 张卡片，预算 ${BUDGET_MS} 毫秒。`,
    '超出上限的 tool_call_id 收到预算耗尽响应，不再执行 find_videos。不提高次数和预算，也不发送 parallel_tool_calls。',
    '工具查找按视频编号升序。这是评测环境的确定性规则，不是线上未指定顺序。',
    `重排序格式由网关探测决定，本次使用 ${probe.format}。B 和 C1 使用同一模型、同一提示词、温度 0，最多一次格式修正。不补编号。`,
    '',
    '## 上一轮 NO_PROPOSED_IDS',
    '',
    `上一轮这 5 条都没有保存原始正文。解析结果是空数组的有 ${parsedEmpty.length}/5：${parsedEmpty.map((row) => row.query_id).join('、') || '无'}。`,
    '空数组不是格式错误，也不是工具失败。上一轮把它们记成了 NO_PROPOSED_IDS。',
    ...empty.map((row) => `- ${row.query_id}：json_ok ${row.json_ok}，解析编号 ${row.parsed_ids.length} 个，原始正文已保存 ${row.raw_saved ? '是' : '否'}。`),
    '',
    '## 上一轮工具批次',
    '',
    '计数是已保存的结构化调用加正文标记，减去实际执行次数。差值为没有工具响应的调用。',
    ...prior.map((row) => `- ${row.query_id}：结构化 ${row.structured}，标记 ${row.markup}，执行 ${row.executed}，未响应约 ${row.unanswered_estimate}。`),
    '',
    '## 网关探测',
    '',
    ...probe.rows.map((row) => `- ${row.name}：HTTP ${row.http_status}，接受 ${row.accepted ? '是' : '否'}，${row.latency_ms} 毫秒。${row.error_excerpt ? `错误摘要：${row.error_excerpt}` : ''}`),
    `实际重排序使用 ${probe.format}。主动召回不发送 parallel_tool_calls。`,
    '',
    '## 本轮结果',
    '',
  ];
  for (const detail of details) {
    const timeout = (detail.recall.stages || []).filter((stage) => stage.outcome === 'TIMEOUT').pop();
    lines.push(`- ${detail.query.query_id} 召回 ${detail.recall.status} ${detail.recall.reason}。未响应工具 ${detail.recall.unanswered} 个。模型请求 ${detail.recall.model_requests} 次，查找 ${detail.recall.executed} 次。延迟 ${detail.recall.latency_ms} 毫秒。`);
    if (timeout) {
      lines.push(`  超时发生在第 ${timeout.turn} 轮模型请求。该轮开始时剩余 ${timeout.remaining_ms} 毫秒，请求耗时 ${timeout.latency_ms} 毫秒。`);
    }
    if (RERANK_IDS.has(detail.query.query_id)) {
      lines.push(`  B ${detail.rerank_b.status} ${detail.rerank_b.reason}，覆盖 ${detail.rerank_b.coverage}，调用 ${detail.rerank_b.call_count}，延迟 ${detail.rerank_b.latency_ms} 毫秒。`);
      lines.push(`  C1 ${detail.rerank_c1.status} ${detail.rerank_c1.reason}，覆盖 ${detail.rerank_c1.coverage}，调用 ${detail.rerank_c1.call_count}，延迟 ${detail.rerank_c1.latency_ms} 毫秒。`);
    }
  }
  lines.push('', '## Q019 与 Q059 的 B/C1 输入', '');
  for (const row of compares) {
    lines.push(`- ${row.query_id}：首轮输入一致 ${row.equal ? '是' : '否'}。`);
    for (const field of row.fields.filter((item) => !item.equal)) {
      lines.push(`  不一致字段：${field.name}。`);
    }
    if (row.b_gap) lines.push(`  B 最终输出相对候选：缺少 ${row.b_gap.missing.length}，多余 ${row.b_gap.extra.length}，重复 ${row.b_gap.duplicate.length}。`);
    if (row.c1_gap) lines.push(`  C1 最终输出相对候选：缺少 ${row.c1_gap.missing.length}，多余 ${row.c1_gap.extra.length}，重复 ${row.c1_gap.duplicate.length}。`);
    if (row.equal && row.b_gap && row.c1_gap && (row.b_gap.missing.length !== row.c1_gap.missing.length)) {
      lines.push('  首轮请求参数和候选一致。两次生成的完整性不同，发生在模型输出，不是两组实现了不同的提示词。');
    }
  }
  const recorded = details.filter((detail) => typeof detail.recall.prompt_tokens === 'number' && typeof detail.recall.completion_tokens === 'number');
  const recallPrompt = recorded.reduce((sum, detail) => sum + detail.recall.prompt_tokens, 0);
  const recallCompletion = recorded.reduce((sum, detail) => sum + detail.recall.completion_tokens, 0);
  const rerankPrompt = details.reduce((sum, detail) => sum + (Number(detail.rerank_b.prompt_tokens) || 0) + (Number(detail.rerank_c1.prompt_tokens) || 0), 0);
  const rerankCompletion = details.reduce((sum, detail) => sum + (Number(detail.rerank_b.completion_tokens) || 0) + (Number(detail.rerank_c1.completion_tokens) || 0), 0);
  lines.push(
    '',
    '## 用量',
    '',
    `召回有完整 Token 的 ${recorded.length}/${details.length} 条，输入 ${recallPrompt}，输出 ${recallCompletion}。其余条目缺超时那一次的用量。`,
    `B 与 C1 输入 ${rerankPrompt}，输出 ${rerankCompletion}。`,
    `按公开清单每百万输入 1 元、输出 4 元估算，不是账单。召回完整部分约 ${listPrice(recallPrompt, recallCompletion) || '不完整'} 元，重排序约 ${listPrice(rerankPrompt, rerankCompletion) || '不完整'} 元。`,
    '',
  );
  return lines.join('\n');
}

async function main() {
  const missing = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY']
    .filter((name) => !String(process.env[name] || '').trim());
  if (missing.length) {
    console.error(`缺少云开发凭据：${missing.join('、')}。未调用模型。`);
    process.exitCode = 1;
    return;
  }
  const tables = loadTables();
  const snapshot = readTable(SNAPSHOT_FILE);
  const app = cloudbase.init({
    env: String(process.env.TCB_ENV_ID).trim(),
    secretId: String(process.env.TCB_SECRET_ID).trim(),
    secretKey: String(process.env.TCB_SECRET_KEY).trim(),
  });
  const db = app.database();
  const videos = await loadCollection(db, 'videos', { status: 'published' });
  const synonyms = await loadCollection(db, 'synonyms');
  const problems = snapshotProblems(snapshot, videos);
  if (synonyms.length !== 0) problems.push(`同义词 ${synonyms.length}`);
  const rebuiltVideos = videos
    .map((video) => Object.assign({}, video, { searchBlob: rebuiltBlob(video) }))
    .sort((left, right) => String(left._id).localeCompare(String(right._id)));
  const blobMismatches = videos
    .filter((video) => String(video.searchBlob || '') !== rebuiltBlob(video))
    .map((video) => String(video._id));
  const covered = rebuiltVideos.map((video) => Object.assign({}, video, { searchBlob: hashCoveredBlob(video) }));
  const hashDiffs = keywordDiffs(tables.queries, rebuiltVideos, covered, synonyms);
  const freshKeyword = [];
  for (const query of tables.queries) {
    freshKeyword.push.apply(freshKeyword, keywordRank(rebuiltVideos, query.query, synonyms).map((hit) => ({
      query_id: query.query_id,
      rank: hit.rank,
      video_id: hit.video_id,
      tier: hit.tier,
      published_at: hit.published_at,
    })));
  }
  const keywordRows = readTable(path.join(HYBRID_DIR, 'keyword-results.csv'));
  const phase1Diffs = keywordResultDiffs(freshKeyword, keywordRows);
  const auditRows = auditVideos(videos, snapshot);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'searchblob-audit.md'), [
    '# 定点复测前核查',
    `库存正文不一致 ${blobMismatches.length} 条。`,
    `与第一阶段关键词结果不一致 ${phase1Diffs.length} 条。`,
    `去掉哈希未覆盖字段后排序变化 ${hashDiffs.length} 条。`,
    `快照问题 ${problems.length} 条。`,
    `内容哈希一致 ${auditRows.filter((row) => row.content_hash_match === 'Yes').length} 条。`,
    '',
  ].join('\n'), 'utf8');
  if (problems.length || blobMismatches.length || phase1Diffs.length) {
    console.error(`核查未通过：快照 ${problems.length}，正文 ${blobMismatches.length}，关键词 ${phase1Diffs.length}。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const config = await db.collection('admin_config').doc('agent_models').get();
  const model = resolveTextModel({ place: 'video_search', stored: config && config.data, env: process.env });
  if (model !== 'hy3') {
    console.error(`video_search 解析为 ${model}，与已确认的 hy3 不同。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  if (!String(process.env.TCB_API_KEY || '').trim()) {
    console.error('缺少 TCB_API_KEY。核查已通过，未调用模型。');
    process.exitCode = 1;
    return;
  }
  const selected = readTable(path.join(PRIOR_DIR, 'pilot-queries.csv'));
  const targets = selected.filter((query) => RECALL_IDS.includes(query.query_id));
  if (targets.length !== RECALL_IDS.length) {
    console.error(`定点查询应为 ${RECALL_IDS.length} 条，实际 ${targets.length}。未调用模型。`);
    process.exitCode = 2;
    return;
  }
  const probe = await probeGateway(model);
  fs.writeFileSync(path.join(OUT_DIR, 'format-probe.json'), JSON.stringify(probe, null, 2), 'utf8');
  const ragRows = readTable(path.join(HYBRID_DIR, 'rag-results.csv'));
  const videosById = new Map(rebuiltVideos.map((video) => [String(video._id), video]));
  const priorDetails = JSON.parse(fs.readFileSync(path.join(FIX_DIR, 'pilot-details.json'), 'utf8'));
  const prior = priorDetails.map(priorBatch);
  const details = [];
  const compares = [];
  for (const query of targets) {
    try {
      const poolB = Array.from(new Set(idsFor(keywordRows, query.query_id).concat(idsFor(ragRows, query.query_id))));
      const started = process.hrtime.bigint();
      const recall = await runEvalRecall({
        chat: evalChat,
        model,
        query: query.query,
        findVideos: (toolQuery) => findVideos(rebuiltVideos, toolQuery, synonyms),
        now: Date.now,
        budgetMs: BUDGET_MS,
        maxCalls: MAX_CALLS,
      });
      recall.latency_ms = Number((process.hrtime.bigint() - started) / 1000000n);
      const accepted = recall.reason === 'OK_NONEMPTY' ? (recall.acceptedIds || []) : [];
      const baseSet = new Set(poolB);
      const newIds = accepted.filter((id) => !baseSet.has(id));
      const poolC1 = poolB.concat(newIds);
      let rerankB = RERANK_IDS.has(query.query_id) ? noCandidates() : skipped();
      let rerankC1 = RERANK_IDS.has(query.query_id) ? noCandidates() : skipped();
      if (RERANK_IDS.has(query.query_id) && poolB.length) {
        rerankB = await rerankWithConstraint({
          chat: evalChat,
          model,
          queryText: query.query,
          candidates: candidatePayload(videosById, poolB),
          format: probe.format,
        });
      }
      if (RERANK_IDS.has(query.query_id) && poolC1.length) {
        rerankC1 = await rerankWithConstraint({
          chat: evalChat,
          model,
          queryText: query.query,
          candidates: candidatePayload(videosById, poolC1),
          format: probe.format,
        });
      }
      if (RERANK_IDS.has(query.query_id)) {
        const compared = compareRerank(rerankB, rerankC1);
        compares.push({
          query_id: query.query_id,
          equal: compared.equal,
          fields: compared.fields,
          b_gap: rerankGap(rerankB.raw_content, rerankB.candidate_ids),
          c1_gap: rerankGap(rerankC1.raw_content, rerankC1.candidate_ids),
        });
      }
      const timeoutStage = (recall.stages || []).filter((stage) => stage.outcome === 'TIMEOUT').pop();
      details.push({
        query,
        pool_b: poolB.length,
        pool_c1: poolC1.length,
        recall: {
          status: recall.status,
          reason: recall.reason,
          json_ok: recall.json_ok,
          calls: recall.traces,
          call_count: recall.traces.length,
          stages: recall.stages,
          protocol: recall.protocol,
          unanswered: (recall.protocol && recall.protocol.unanswered || []).length,
          tool_calls: recall.tool_calls,
          executed: (recall.tool_calls || []).filter((call) => call.executed).length,
          model_requests: (recall.stages || []).filter((stage) => stage.phase === 'model_request').length,
          model_ids: recall.proposedIds,
          accepted_ids: accepted,
          seen_card_ids: Object.keys(recall.cardById || {}),
          new_ids: newIds,
          nudged: recall.nudged,
          final_content: (recall.traces.length && recall.traces[recall.traces.length - 1].content) || '',
          prompt_tokens: sumCalls(recall.traces, 'prompt_tokens'),
          completion_tokens: sumCalls(recall.traces, 'completion_tokens'),
          latency_ms: recall.latency_ms,
          timeout_turn: timeoutStage ? timeoutStage.turn : '',
        },
        rerank_b: rerankB,
        rerank_c1: rerankC1,
      });
      console.log(JSON.stringify({
        query_id: query.query_id,
        recall: recall.reason || recall.status,
        unanswered: (recall.protocol && recall.protocol.unanswered || []).length,
        rerank_b: RERANK_IDS.has(query.query_id) ? rerankB.status : 'SKIPPED',
        rerank_c1: RERANK_IDS.has(query.query_id) ? rerankC1.status : 'SKIPPED',
      }));
    } catch (error) {
      const reason = (error && error.code) || 'UNAVAILABLE';
      details.push({
        query,
        pool_b: '',
        pool_c1: '',
        recall: {
          status: 'FAILED', reason, json_ok: false, calls: [], call_count: 0, stages: [],
          protocol: { unanswered: [] }, unanswered: '', tool_calls: [], executed: 0, model_requests: 0,
          model_ids: [], accepted_ids: [], seen_card_ids: [], new_ids: [], nudged: false, final_content: '',
          prompt_tokens: '', completion_tokens: '', latency_ms: '', timeout_turn: '',
        },
        rerank_b: { status: 'FAILED', reason, call_count: 0, coverage: '', latency_ms: '' },
        rerank_c1: { status: 'FAILED', reason, call_count: 0, coverage: '', latency_ms: '' },
      });
      console.log(JSON.stringify({ query_id: query.query_id, recall: reason, rerank_b: reason, rerank_c1: reason }));
    }
  }
  const summary = details.map((detail) => ({
    query_id: detail.query.query_id,
    query: detail.query.query,
    recall_status: detail.recall.status,
    recall_reason: detail.recall.reason,
    recall_final: JSON.stringify(detail.recall.model_ids || []),
    recall_unanswered: detail.recall.unanswered,
    recall_executed: detail.recall.executed,
    recall_prompt_tokens: detail.recall.prompt_tokens,
    recall_completion_tokens: detail.recall.completion_tokens,
    recall_latency_ms: detail.recall.latency_ms,
    rerank_b_status: detail.rerank_b.status,
    rerank_b_reason: detail.rerank_b.reason || '',
    rerank_b_calls: detail.rerank_b.call_count,
    rerank_b_coverage: detail.rerank_b.coverage,
    rerank_b_prompt_tokens: detail.rerank_b.prompt_tokens,
    rerank_b_completion_tokens: detail.rerank_b.completion_tokens,
    rerank_b_latency_ms: detail.rerank_b.latency_ms,
    rerank_c1_status: detail.rerank_c1.status,
    rerank_c1_reason: detail.rerank_c1.reason || '',
    rerank_c1_calls: detail.rerank_c1.call_count,
    rerank_c1_coverage: detail.rerank_c1.coverage,
    rerank_c1_prompt_tokens: detail.rerank_c1.prompt_tokens,
    rerank_c1_completion_tokens: detail.rerank_c1.completion_tokens,
    rerank_c1_latency_ms: detail.rerank_c1.latency_ms,
  }));
  writeCsv(path.join(OUT_DIR, 'spot-summary.csv'), Object.keys(summary[0]), summary);
  fs.writeFileSync(path.join(OUT_DIR, 'spot-details.json'), JSON.stringify({ probe, prior, compares, details }, null, 2), 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, 'spot-report.md'), reportText({ probe, details, prior, compares }), 'utf8');
  console.log(JSON.stringify({
    complete: details.length === targets.length,
    model,
    queries: details.length,
    format: probe.format,
    unanswered: details.reduce((sum, detail) => sum + Number(detail.recall.unanswered || 0), 0),
    results: OUT_DIR,
  }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.stack ? error.stack : 'hybrid_pilot_spot_failed');
    process.exitCode = 1;
  });
}

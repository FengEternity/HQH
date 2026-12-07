'use strict';

const fs = require('fs');
const path = require('path');
const { fuseLanes, RRF_K } = require('./hybrid-fuse');
const { fallbackCandidates } = require('./hybrid-timeout-fallback');
const { parseRecallIds } = require('./hybrid-llm');
const { readTable } = require('./hybrid-pilot-select');
const { loadTables } = require('./rag-baseline');
const { scoreWindow } = require('./rag-baseline-v2-metrics');

const HYBRID = path.join(__dirname, '../datasets/120data/hybrid');
const OUT_DIR = path.join(HYBRID, 'timeout-shadow-prep');
const COLLECT = path.join(HYBRID, 'timeout-fallback-collect/runs');
const MAX_CALLS = 3;
const WINDOW = 15;
const BUDGET_MS = 20000;
const CHECKS = ['Q002', 'Q069', 'Q100'];
const QUERY_CAP = 120;
const LOOP_REQUESTS = MAX_CALLS + 4;
const REQUEST_CAP = QUERY_CAP * LOOP_REQUESTS;
const LEDGER_FILE = path.join(HYBRID, 'timing-e2e-120/attempt-ledger.json');
const HISTORICAL_REFERENCE = { recall_at_15: 0.66595, precision_returned: 0.786511 };
const KNOWN_UNRELATED = [
  { query_id: 'Q002', video_id: '37138adf6aa900e00235378612b8a0e1', title: '南方面测量', judgment: '不相关' },
  { query_id: 'Q013', video_id: '025756256ac9de0f0000fb366d2a10bf', title: '南方RTK点放样', judgment: '不相关' },
  { query_id: 'Q051', video_id: '5ff1e8726ac704a2010a438a43fa1155', title: '中海达仪器一键固定设置', judgment: '不相关' },
  { query_id: 'Q100', video_id: '025756256aca38fc001b486954fdf2ef', title: '司南仪器如何注册', judgment: '不相关' },
  { query_id: 'Q100', video_id: '2612439e6aa90205033aa34c4b823fe4', title: '南方主机有线升级', judgment: '不相关' },
];

function normalizeCalls(trace) {
  const source = Array.isArray(trace && trace.tool_queries) ? trace.tool_queries : ((trace && trace.tool_calls) || []);
  return source.map((call) => ({
    query: String((call && (call.query || call.tool_query)) || ''),
    executed: !call || call.executed !== false,
    video_ids: ((call && (call.video_ids || call.cards)) || []).map((card) => String((card && card.id) || card)),
  }));
}

function executedCount(calls) {
  return calls.filter((call) => call.executed).length;
}

function hasCards(calls) {
  return calls.some((call) => call.executed && call.video_ids.length > 0);
}

function formatFailure(trace) {
  if (!trace) return false;
  if (trace.tool_fragment === true) return true;
  if (trace.reason === 'FINAL_FORMAT' || trace.reason === 'INVALID_IDS') return true;
  const text = String(trace.final_text || '');
  return text.includes('<tool_call') && !parseRecallIds(text).jsonOk;
}

function confirmationPhase(trace, maxCalls) {
  const calls = normalizeCalls(trace);
  const executed = executedCount(calls);
  const stages = Array.isArray(trace.stages) ? trace.stages : [];
  const timeoutStage = stages.slice().reverse().find((stage) => stage && stage.outcome === 'TIMEOUT');
  if (timeoutStage) {
    if (executed >= maxCalls) return 'confirmation';
    if (executed === 0) return 'not_confirmation';
    return 'unknown';
  }
  const turns = Array.isArray(trace.turns) ? trace.turns : [];
  const timeoutTurn = turns.find((turn) => turn && turn.outcome === 'TIMEOUT');
  if (!timeoutTurn) return 'unknown';
  if (Number(timeoutTurn.turn) === 1) return executed === 0 ? 'not_confirmation' : 'unknown';
  if (executed >= maxCalls) return 'confirmation';
  if (executed === 0) return 'not_confirmation';
  return 'unknown';
}

function classifyTrace(trace, maxCalls) {
  const limit = maxCalls || MAX_CALLS;
  const calls = normalizeCalls(trace || {});
  const reason = (trace && trace.reason) || '';
  if (reason === 'OK_EMPTY') {
    return { bucket: 'legal_empty', trigger: false, judgeable: true, phase: 'confirmation' };
  }
  if (reason === 'OK_NONEMPTY') {
    return { bucket: 'legal_nonempty', trigger: false, judgeable: true, phase: 'confirmation' };
  }
  if (formatFailure(trace)) {
    return { bucket: 'format_failure', trigger: false, judgeable: true, phase: 'confirmation' };
  }
  if (reason !== 'TIMEOUT') {
    return { bucket: 'other', trigger: false, judgeable: true, phase: '', detail: reason };
  }
  const phase = confirmationPhase(trace, limit);
  if (phase === 'unknown') {
    return { bucket: 'undetermined', trigger: false, judgeable: false, phase };
  }
  if (phase === 'not_confirmation') {
    return { bucket: 'timeout_before_confirmation', trigger: false, judgeable: true, phase };
  }
  if (!hasCards(calls)) {
    return { bucket: 'timeout_no_cards', trigger: false, judgeable: true, phase };
  }
  return { bucket: 'timeout_with_cards', trigger: true, judgeable: true, phase };
}

function acceptedIds(trace) {
  return ((trace && (trace.accepted_ids || trace.acceptedIds)) || []).map((id) => String(id));
}

function controlLlmIds(trace) {
  if (!trace || trace.reason !== 'OK_NONEMPTY') return [];
  return acceptedIds(trace);
}

function shadowLlmIds(trace, decision) {
  if (!decision.trigger) return controlLlmIds(trace);
  return fallbackCandidates(normalizeCalls(trace), 3);
}

function fuseTop(keywordHits, vectorHits, llmIds) {
  const lanes = [
    { source: 'keyword', status: 'OK', hits: keywordHits || [] },
    { source: 'rag', status: 'OK', hits: vectorHits || [] },
    llmIds.length
      ? { source: 'llm', status: 'OK', hits: llmIds.map((id, index) => ({ video_id: id, rank: index + 1 })) }
      : { source: 'llm', status: 'FAILED', hits: [] },
  ];
  return fuseLanes(lanes, RRF_K).map((row) => row.video_id).slice(0, WINDOW);
}

function goldView(rows) {
  const relevant = new Set();
  const labeled = new Set();
  const titles = new Map();
  for (const row of rows || []) {
    const id = String(row.video_id || '');
    if (!id) continue;
    labeled.add(id);
    titles.set(id, row.video_title || titles.get(id) || '');
    if (Number(row.final_grade) >= 2) relevant.add(id);
  }
  return { relevant, labeled, titles };
}

function account(order, rows) {
  const view = goldView(rows);
  const scored = scoreWindow((order || []).map((id) => ({ video_id: id })), rows || []);
  const first = (order || []).findIndex((id) => view.relevant.has(id));
  return {
    returned: (order || []).length,
    relevant: (order || []).filter((id) => view.relevant.has(id)).length,
    unlabeled: (order || []).filter((id) => !view.labeled.has(id)).length,
    recall: scored.recall,
    precision: (order || []).length ? scored.precision : null,
    hit10: (order || []).slice(0, 10).some((id) => view.relevant.has(id)) ? 1 : 0,
    first_relevant_rank: first < 0 ? null : first + 1,
  };
}

function mean(values) {
  const nums = (values || []).filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (!nums.length) return null;
  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

function armMetrics(rows, key) {
  const nonempty = rows.filter((row) => row[key].returned > 0);
  return {
    queries: rows.length,
    recall_at_15: mean(rows.map((row) => row[key].recall)),
    hit_at_10: mean(rows.map((row) => row[key].hit10)),
    nonempty: nonempty.length,
    nonempty_coverage: rows.length ? nonempty.length / rows.length : null,
    precision_returned: mean(nonempty.map((row) => row[key].precision)),
    precision_defined: nonempty.length,
  };
}

function decisionTable(records) {
  const yes = (records || []).filter((row) => row.expected_match === 'Yes');
  const no = (records || []).filter((row) => row.expected_match === 'No');
  const both = yes.filter((row) => row.control.returned > 0 && row.shadow.returned > 0);
  const added = (row) => row.diff.added_relevant.length + row.diff.added_unlabeled.length;
  return {
    same_trace: true,
    yes_queries: yes.length,
    control: armMetrics(yes, 'control'),
    shadow: armMetrics(yes, 'shadow'),
    both_nonempty: {
      queries: both.length,
      control_precision: mean(both.map((row) => row.control.precision)),
      shadow_precision: mean(both.map((row) => row.shadow.precision)),
    },
    no_match: {
      queries: no.length,
      triggered: no.filter((row) => row.triggered).length,
      empty_to_nonempty: no.filter((row) => row.empty_to_nonempty).length,
      added_videos: no.reduce((sum, row) => sum + added(row), 0),
    },
    historical_reference: HISTORICAL_REFERENCE,
    known_cases_in_denominator: CHECKS.filter((id) => yes.some((row) => row.query_id === id)),
  };
}

function appearingOpinions(records) {
  return KNOWN_UNRELATED.filter((pair) => (records || []).some((row) => row.query_id === pair.query_id
    && (row.control_top15.concat(row.shadow_top15)).includes(pair.video_id)));
}

function recallBudget(ledger) {
  const kinds = ['recall_A', 'recall_C1', 'recall_C2'];
  const arms = {};
  for (const kind of kinds) {
    const rows = (ledger.attempts || []).filter((row) => row.kind === kind);
    const byQuery = new Map();
    let input = 0;
    let output = 0;
    let price = 0;
    let priced = 0;
    let missing = 0;
    for (const row of rows) {
      byQuery.set(row.query_id, (byQuery.get(row.query_id) || 0) + 1);
      const hasTokens = typeof row.input_tokens === 'number' && typeof row.output_tokens === 'number' && row.list_price_cny != null;
      if (!hasTokens) {
        missing += 1;
        continue;
      }
      priced += 1;
      input += row.input_tokens;
      output += row.output_tokens;
      price += row.list_price_cny;
    }
    const perQuery = {};
    for (const count of byQuery.values()) perQuery[count] = (perQuery[count] || 0) + 1;
    arms[kind] = {
      calls: rows.length,
      queries: byQuery.size,
      per_query: perQuery,
      max_per_query: byQuery.size ? Math.max(...byQuery.values()) : 0,
      priced_calls: priced,
      missing_usage: missing,
      input_tokens: input,
      output_tokens: output,
      list_price_cny: Number(price.toFixed(6)),
    };
  }
  return arms;
}

function listDiff(control, shadow, rows) {
  const view = goldView(rows);
  const controlSet = new Set(control);
  const shadowSet = new Set(shadow);
  return {
    added_relevant: shadow.filter((id) => view.relevant.has(id) && !controlSet.has(id)),
    added_unlabeled: shadow.filter((id) => !view.labeled.has(id) && !controlSet.has(id)),
    displaced_relevant: control.filter((id) => view.relevant.has(id) && !shadowSet.has(id)),
  };
}

function observe(input) {
  const trace = input.trace || {};
  const decision = classifyTrace(trace, input.maxCalls);
  const calls = normalizeCalls(trace);
  const fallbackIds = decision.trigger ? fallbackCandidates(calls, 3) : [];
  const control = fuseTop(input.keywordHits, input.vectorHits, controlLlmIds(trace));
  const shadow = fuseTop(input.keywordHits, input.vectorHits, shadowLlmIds(trace, decision));
  const gold = input.goldRows || [];
  return {
    query_id: input.queryId || trace.query_id || '',
    expected_match: input.expectedMatch || '',
    role: input.role || 'sample',
    reason: trace.reason || '',
    bucket: decision.bucket,
    judgeable: decision.judgeable,
    triggered: decision.trigger,
    calls,
    fallback_ids: fallbackIds,
    control_top15: control,
    shadow_top15: shadow,
    control: account(control, gold),
    shadow: account(shadow, gold),
    diff: listDiff(control, shadow, gold),
    first_changed: (control[0] || '') !== (shadow[0] || ''),
    empty_to_nonempty: control.length === 0 && shadow.length > 0,
    model_calls_added_by_shadow: 0,
  };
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
    });
  }
  for (const list of byQuery.values()) list.sort((left, right) => left.rank - right.rank);
  return byQuery;
}

function simulations() {
  const keyword = [{ video_id: 'kw', video_title: '关键词', rank: 1 }];
  const vector = [{ video_id: 'vec', video_title: '向量', rank: 1 }];
  const gold = [
    { video_id: 'rel', video_title: '相关', final_grade: 3 },
    { video_id: 'vec', video_title: '向量', final_grade: 3 },
    { video_id: 'old', video_title: '原有相关', final_grade: 3 },
  ];
  const withCards = [
    { query: '甲', executed: true, video_ids: ['rel', 'plain'] },
    { query: '乙', executed: true, video_ids: ['other'] },
    { query: '丙', executed: true, video_ids: [] },
  ];
  const cases = [
    {
      name: '正常返回',
      expectedMatch: 'Yes',
      keywordHits: keyword,
      vectorHits: vector,
      goldRows: gold,
      trace: {
        reason: 'OK_NONEMPTY',
        accepted_ids: ['rel'],
        tool_queries: withCards,
        turns: [{ turn: 1, outcome: 'OK' }, { turn: 2, outcome: 'OK' }],
      },
    },
    {
      name: '合法空名单',
      expectedMatch: 'Yes',
      keywordHits: [],
      vectorHits: [],
      goldRows: gold,
      trace: {
        reason: 'OK_EMPTY',
        accepted_ids: [],
        tool_queries: withCards,
        turns: [{ turn: 1, outcome: 'OK' }, { turn: 2, outcome: 'OK' }],
      },
    },
    {
      name: '确认超时有卡片',
      expectedMatch: 'Yes',
      keywordHits: [],
      vectorHits: [],
      goldRows: gold,
      trace: {
        reason: 'TIMEOUT',
        accepted_ids: [],
        tool_queries: withCards,
        turns: [{ turn: 1, outcome: 'OK' }, { turn: 2, outcome: 'TIMEOUT' }],
      },
    },
    {
      name: '确认超时无卡片',
      expectedMatch: 'Yes',
      keywordHits: vector,
      vectorHits: [],
      goldRows: gold,
      trace: {
        reason: 'TIMEOUT',
        tool_queries: [
          { query: '甲', executed: true, video_ids: [] },
          { query: '乙', executed: true, video_ids: [] },
          { query: '丙', executed: true, video_ids: [] },
        ],
        turns: [{ turn: 1, outcome: 'OK' }, { turn: 2, outcome: 'TIMEOUT' }],
      },
    },
    {
      name: '非确认阶段超时',
      expectedMatch: 'Yes',
      keywordHits: [],
      vectorHits: vector,
      goldRows: gold,
      trace: {
        reason: 'TIMEOUT',
        tool_queries: [],
        turns: [{ turn: 1, outcome: 'TIMEOUT' }],
      },
    },
    {
      name: '确认格式失败',
      expectedMatch: 'Yes',
      keywordHits: [],
      vectorHits: [],
      goldRows: gold,
      trace: {
        reason: 'FINAL_FORMAT',
        tool_fragment: true,
        final_text: '<tool_call>{"query":"再查"}</tool_call>',
        tool_queries: withCards,
        turns: [{ turn: 1, outcome: 'OK' }, { turn: 2, outcome: 'OK' }],
      },
    },
    {
      name: '无法判定',
      expectedMatch: 'Yes',
      keywordHits: [],
      vectorHits: [],
      goldRows: gold,
      trace: {
        reason: 'TIMEOUT',
        tool_queries: [{ query: '甲', executed: true, video_ids: ['rel'] }],
        turns: [{ turn: 1, outcome: 'OK' }, { turn: 2, outcome: 'TIMEOUT' }],
      },
    },
    {
      name: '无匹配空变非空',
      expectedMatch: 'No',
      keywordHits: [],
      vectorHits: [],
      goldRows: [],
      trace: {
        reason: 'TIMEOUT',
        tool_queries: withCards,
        turns: [{ turn: 1, outcome: 'OK' }, { turn: 2, outcome: 'TIMEOUT' }],
      },
    },
    {
      name: '原本非空',
      expectedMatch: 'Yes',
      keywordHits: [{ video_id: 'old', video_title: '原有相关', rank: 1 }],
      vectorHits: [],
      goldRows: gold,
      trace: {
        reason: 'TIMEOUT',
        tool_queries: [
          { query: '甲', executed: true, video_ids: ['plain', 'rel'] },
          { query: '乙', executed: true, video_ids: ['more'] },
          { query: '丙', executed: true, video_ids: [] },
        ],
        turns: [{ turn: 1, outcome: 'OK' }, { turn: 2, outcome: 'TIMEOUT' }],
      },
    },
  ];
  return cases.map((item) => Object.assign({ name: item.name }, observe({
    queryId: item.name,
    expectedMatch: item.expectedMatch,
    role: 'simulation',
    keywordHits: item.keywordHits,
    vectorHits: item.vectorHits,
    goldRows: item.goldRows,
    trace: item.trace,
  })));
}

function verifyKnown() {
  const tables = loadTables();
  const keyword = laneMap(readTable(path.join(HYBRID, 'keyword-results.csv')));
  const vector = laneMap(readTable(path.join(HYBRID, 'rag-results.csv')));
  const queries = new Map(tables.queries.map((query) => [query.query_id, query]));
  return CHECKS.map((queryId) => {
    const trace = JSON.parse(fs.readFileSync(path.join(COLLECT, `${queryId}.json`), 'utf8'));
    const query = queries.get(queryId);
    return Object.assign({ name: queryId }, observe({
      queryId,
      expectedMatch: query && query.expected_match,
      role: 'implementation_check',
      keywordHits: keyword.get(queryId) || [],
      vectorHits: vector.get(queryId) || [],
      goldRows: tables.gold.get(queryId) || [],
      trace,
    }));
  });
}

function fixed6(value) {
  return value == null ? '空' : Number(value).toFixed(6);
}

function reportText(simulated, checks) {
  const triggered = simulated.filter((row) => row.triggered).map((row) => row.name);
  const lines = [];
  lines.push('# 超时回退影子试运行准备');
  lines.push('');
  lines.push('可信的配对结果来自评测入口 `runEvalRecall`，对照是冻结的 0.600 / Top-30 关键词名单、向量名单和同一套 RRF。这不是小程序里的真实搜索流量。');
  lines.push('');
  lines.push('小程序 `videoSearch` 不能做这组成对。它调用搜索时用的是生产阈值 0.678，向量最多 8 条，合并方式是关键词在前、语义结果在后，不是 RRF。确认超时但已经有卡片时，现有实现会把当次全部卡片编号交给合并，用户看到的主动召回不是空名单。`search_traces` 只存步骤文案，没有卡片编号、确认正文和两路名单，无法从同一次线上搜索还原 0.600 / Top-30。');
  lines.push('');
  lines.push('影子只替换主动召回名单。触发要同时满足：已执行工具次数达到 3，因此该次模型请求的 tool_choice 为 none；这次请求超时；此前至少一次已执行的工具调用返回了卡片。取卡仍是已执行查询按原顺序轮流各取一张、按视频编号去重、最多 3 张。合法空名单、合法非空名单、确认超时但没有卡片、最终确认之前的超时，都保持原处理。最终确认的格式失败单列，不计入超时收益。已执行次数在 1 到 2 之间就超时的轨迹记为无法判定，不取卡。');
  lines.push('');
  lines.push('## 模拟');
  lines.push('');
  lines.push(`触发的模拟情形：${triggered.join('、') || '无'}。影子计算的模型调用都是 0。`);
  lines.push('');
  const bucketLabel = {
    legal_nonempty: '合法非空',
    legal_empty: '合法空名单',
    timeout_with_cards: '确认超时有卡片',
    timeout_no_cards: '确认超时无卡片',
    timeout_before_confirmation: '确认前超时',
    format_failure: '格式失败',
    undetermined: '无法判定',
    other: '其他',
  };
  lines.push('| 情形 | 分档 | 触发 | 对照返回 | 影子返回 | 空变非空 | 前十命中 | 首个相关 |');
  lines.push('| --- | --- | --- | ---: | ---: | --- | ---: | --- |');
  for (const row of simulated) {
    lines.push(`| ${row.name} | ${bucketLabel[row.bucket] || row.bucket} | ${row.triggered ? '是' : '否'} | ${row.control.returned} | ${row.shadow.returned} | ${row.empty_to_nonempty ? '是' : '否'} | ${row.shadow.hit10} | ${row.shadow.first_relevant_rank == null ? '无' : row.shadow.first_relevant_rank} |`);
  }
  lines.push('');
  const nonempty = simulated.find((row) => row.name === '原本非空');
  lines.push(`原本非空的模拟：新增相关 ${nonempty.diff.added_relevant.length}，新增未标注 ${nonempty.diff.added_unlabeled.length}，挤出相关 ${nonempty.diff.displaced_relevant.length}。对照精确率 ${fixed6(nonempty.control.precision)}，影子精确率 ${fixed6(nonempty.shadow.precision)}。未标注不记成已确认无关。`);
  lines.push('');
  lines.push('## 实现核对');
  lines.push('');
  lines.push('Q002、Q069、Q100 使用已保存的工具顺序和冻结两路名单复算。这次复算不进入 108 条分母，也没有新的模型调用。');
  lines.push('');
  lines.push('| 查询 | 对照返回 | 影子返回 | 前十命中 | 首个相关 | 回退张数 |');
  lines.push('| --- | ---: | ---: | ---: | --- | ---: |');
  for (const row of checks) {
    lines.push(`| ${row.query_id} | ${row.control.returned} | ${row.shadow.returned} | ${row.shadow.hit10} | ${row.shadow.first_relevant_rank == null ? '无' : row.shadow.first_relevant_rank} | ${row.fallback_ids.length} |`);
  }
  lines.push('');
  lines.push('这次离线复算不进入 108 条分母。窗口正式重跑时，这三条的新轨迹仍计入全量，只是不把它们再写成新发现。');
  lines.push('');
  lines.push('## 决策主表');
  lines.push('');
  lines.push('对照和回退使用同一次主动召回轨迹。108 条有答案查询并列 Recall@15、Hit@10、非空覆盖、Precision@Returned 和精确率有效分母。另报两组最终返回都非空的同一批查询的精确率。12 条无匹配只报触发数、空变非空数和新增视频数。正式 A 的 0.665950 / 0.786511 只作历史参照，不把两次模型运行的波动算成回退收益。v16 仍按冻结标注计分。');
  lines.push('');
  lines.push('主表要等这 120 条跑完才有数字。无匹配组若仍是零触发，按实报告，到窗口结束即停。');
  lines.push('');
  lines.push('## 人工意见');
  lines.push('');
  lines.push('`timeout-fallback-collect/human-review-opinions.md` 的判定列是空的。这不能抹去此前在对话中确认不相关的 5 对。它们不写入 v16，若再次出现在名单里则另列：');
  lines.push('');
  lines.push('| 查询 | 视频 | 视频 ID | 意见 |');
  lines.push('| --- | --- | --- | --- |');
  for (const pair of KNOWN_UNRELATED) {
    lines.push(`| ${pair.query_id} | ${pair.title} | ${pair.video_id} | ${pair.judgment} |`);
  }
  lines.push('');
  lines.push('## 预算与硬上限');
  lines.push('');
  lines.push(budgetText());
  lines.push('');
  lines.push('尚未启动。命令是 `node eval/search/scripts/hybrid-timeout-shadow-run.js --confirmed`。不带 `--confirmed` 不会发请求。');
  lines.push('');
  return lines.join('\n');
}

function budgetText() {
  const arms = recallBudget(JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8')));
  const lines = [];
  lines.push('用量来自 `timing-e2e-120/attempt-ledger.json` 里 A、C1、C2 各自的主动召回，不含嵌入和重排。目录价按输入 ¥1/百万 Token、输出 ¥4/百万 Token，只加总有用量的往返。缺用量不记成 0 元。这不是账单。');
  lines.push('');
  lines.push('| 架构 | 往返 | 查询 | 有用量 | 缺用量 | 输入 Token | 输出 Token | 已知目录价 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const kind of ['recall_A', 'recall_C1', 'recall_C2']) {
    const arm = arms[kind];
    lines.push(`| ${kind} | ${arm.calls} | ${arm.queries} | ${arm.priced_calls} | ${arm.missing_usage} | ${arm.input_tokens} | ${arm.output_tokens} | ${arm.list_price_cny.toFixed(6)} |`);
  }
  lines.push('');
  lines.push('A 每条 2 次的有 102 条，3 次的有 18 条。C1 是 104 与 16，C2 是 96 与 24。三组单条最多都是 3 次，没有第 4 次。缺用量都是该次往返超时、没有 Token。');
  lines.push('');
  lines.push(`本轮只跑一套主动召回，对照和影子共用这次轨迹，不再跑 C1、C2。按 A 组上次全量，预计约 ${arms.recall_A.calls} 次往返；其中 ${arms.recall_A.priced_calls} 次已知目录价 ¥${arms.recall_A.list_price_cny.toFixed(6)}，${arms.recall_A.missing_usage} 次费用未知。`);
  lines.push('');
  lines.push(`硬上限来自 \`runEvalRecall\`：循环条件是 \`turn < maxCalls + 4\`，\`maxCalls\` 为 ${MAX_CALLS}，所以一条查询最多 ${LOOP_REQUESTS} 次模型请求，120 条最多 ${REQUEST_CAP} 次。第 4 次在前三次都因工具调用或工具片段而继续、且 20 秒预算还没用完时发出。第 5 次在前四次都继续时发出；确认正文含工具片段时，循环会先追加一句提醒，再把下一次请求发出去。第 6、7 次同样由这个循环发出，直到 \`LOOP_LIMIT\`。上次全量没有走到第 4 次，是因为名单已返回，或 20 秒预算在第 2、3 次超时。先前写的每条 5 次、全轮 600 次不是这段循环的上限；若把账本卡在 600，第 6、7 次会被挡住，等于改了确认流程。本轮不另加更小的次数闸。`);
  return lines.join('\n');
}

function writeOutputs(simulated, checks) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const sample = simulated.find((row) => row.name === '确认超时有卡片');
  const budget = recallBudget(JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8')));
  fs.writeFileSync(path.join(OUT_DIR, 'sample-record.json'), `${JSON.stringify(sample, null, 2)}\n`);
  fs.writeFileSync(path.join(OUT_DIR, 'simulation.json'), `${JSON.stringify(simulated, null, 2)}\n`);
  fs.writeFileSync(path.join(OUT_DIR, 'implementation-checks.json'), `${JSON.stringify(checks, null, 2)}\n`);
  fs.writeFileSync(path.join(OUT_DIR, 'known-human-opinions.json'), `${JSON.stringify({
    v16_unchanged: true,
    local_opinion_file_blank: true,
    pairs: KNOWN_UNRELATED,
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(OUT_DIR, 'budget.json'), `${JSON.stringify({
    source: 'timing-e2e-120/attempt-ledger.json',
    arms: budget,
    this_round_expected_calls: budget.recall_A.calls,
    this_round_known_list_price_cny: budget.recall_A.list_price_cny,
    this_round_missing_usage: budget.recall_A.missing_usage,
    loop_requests_per_query: LOOP_REQUESTS,
    request_cap: REQUEST_CAP,
    cost_is_bill: false,
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText(simulated, checks));
  const summary = {
    entry: 'runEvalRecall',
    live_traffic: false,
    control: '0.600/Top-30 keyword-results.csv + rag-results.csv + RRF',
    production_timeout_keeps_cards: true,
    shadow_model_calls: 0,
    launch_request_cap: REQUEST_CAP,
    launch_started: false,
    expected_calls: budget.recall_A.calls,
    known_list_price_cny: budget.recall_A.list_price_cny,
    missing_usage: budget.recall_A.missing_usage,
    checks: checks.map((row) => ({
      query_id: row.query_id,
      triggered: row.triggered,
      control_returned: row.control.returned,
      shadow_hit10: row.shadow.hit10,
      first_relevant_rank: row.shadow.first_relevant_rank,
      counted_in_saved_replay: false,
    })),
  };
  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}

function main() {
  const simulated = simulations();
  const checks = verifyKnown();
  for (const row of checks) {
    if (!row.triggered || row.control.returned !== 0 || row.shadow.hit10 !== 1) {
      throw new Error(`${row.query_id} 没有复现空返回到前十命中`);
    }
  }
  const summary = writeOutputs(simulated, checks);
  console.log(JSON.stringify(summary, null, 2));
}

module.exports = {
  BUDGET_MS,
  CHECKS,
  KNOWN_UNRELATED,
  LOOP_REQUESTS,
  MAX_CALLS,
  REQUEST_CAP,
  appearingOpinions,
  classifyTrace,
  decisionTable,
  observe,
  recallBudget,
  simulations,
  verifyKnown,
};

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(String((error && error.message) || error));
    process.exitCode = 1;
  }
}

'use strict';

const fs = require('fs');
const path = require('path');
const { loadTables } = require('./rag-baseline');
const { readTable } = require('./hybrid-pilot-select');
const { fuseQuery } = require('./hybrid-threshold-scan');
const { fallbackCandidates } = require('./hybrid-timeout-fallback');
const { parseRecallIds } = require('./hybrid-llm');
const { scoreWindow } = require('./rag-baseline-v2-metrics');

const HYBRID = path.join(__dirname, '../datasets/120data/hybrid');
const YES = ['Q002', 'Q013', 'Q031', 'Q051', 'Q052', 'Q069', 'Q095', 'Q100'];
const DIRECTED = [
  ['Q075', 1],
  ['Q075', 2],
  ['Q084', 1],
  ['Q084', 2],
  ['Q093', 1],
  ['Q093', 2],
  ['Q043', 1],
  ['Q043', 2],
];

function lanes(keywordRows, ragRows) {
  const keywordByQuery = new Map();
  const ragByQuery = new Map();
  for (const row of keywordRows) {
    if (!row.video_id) continue;
    if (!keywordByQuery.has(row.query_id)) keywordByQuery.set(row.query_id, []);
    keywordByQuery.get(row.query_id).push({
      video_id: String(row.video_id),
      rank: Number(row.rank),
    });
  }
  for (const row of ragRows) {
    if (!row.video_id) continue;
    if (!ragByQuery.has(row.query_id)) ragByQuery.set(row.query_id, []);
    ragByQuery.get(row.query_id).push({
      video_id: String(row.video_id),
      rank: Number(row.rank),
    });
  }
  for (const rows of ragByQuery.values()) rows.sort((left, right) => left.rank - right.rank);
  return { keywordByQuery, ragByQuery };
}

function enteredConfirmation(run) {
  return (run.turns || []).some((turn) => turn.turn === 2);
}

function executedCalls(run) {
  return (run.tool_queries || []).filter((call) => call.executed);
}

function hasCards(run) {
  return executedCalls(run).some((call) => (call.video_ids || []).length > 0);
}

function toolFragment(text) {
  const raw = String(text || '');
  if (!raw.includes('<tool_call')) return false;
  return !parseRecallIds(raw).jsonOk;
}

function classify(run, extraText) {
  const entered = enteredConfirmation(run);
  const cards = hasCards(run);
  const fragment = toolFragment(extraText);
  if (entered && cards && run.reason === 'TIMEOUT') {
    return { trigger: 'timeout', apply: true };
  }
  if (entered && cards && fragment) {
    return { trigger: 'tool_fragment', apply: true };
  }
  if (run.reason === 'OK_EMPTY' || run.reason === 'OK_NONEMPTY') {
    return { trigger: 'legal_list', apply: false };
  }
  return { trigger: 'other', apply: false, detail: run.reason || run.status || '' };
}

function fuse(pack, queryId, llmIds) {
  const keyword = pack.keywordByQuery.get(queryId) || [];
  const vector = pack.ragByQuery.get(queryId) || [];
  return fuseQuery(keyword, vector, llmIds).slice(0, 15);
}

function goldSets(rows) {
  const relevant = new Set();
  const irrelevant = new Set();
  const titles = new Map();
  for (const row of rows || []) {
    const id = String(row.video_id);
    titles.set(id, row.video_title || '');
    const grade = Number(row.final_grade);
    if (grade >= 2) relevant.add(id);
    else if (Number.isFinite(grade)) irrelevant.add(id);
  }
  return { relevant, irrelevant, titles };
}

function account(order, sets) {
  const scored = scoreWindow(order.map((id) => ({ video_id: id })), Array.from(sets.relevant).map((id) => ({
    video_id: id,
    final_grade: 3,
  })).concat(Array.from(sets.irrelevant).map((id) => ({
    video_id: id,
    final_grade: 1,
  }))));
  const relevant = order.filter((id) => sets.relevant.has(id)).length;
  const judgedIrrelevant = order.filter((id) => sets.irrelevant.has(id)).length;
  const unlabeled = order.filter((id) => !sets.relevant.has(id) && !sets.irrelevant.has(id)).length;
  const first = order.findIndex((id) => sets.relevant.has(id));
  const hit10 = order.slice(0, 10).some((id) => sets.relevant.has(id));
  return {
    returned: order.length,
    relevant,
    judged_irrelevant: judgedIrrelevant,
    unlabeled,
    precision: scored.precision,
    hit10: hit10 ? 1 : 0,
    first_relevant_rank: first < 0 ? null : first + 1,
  };
}

function reviewRun(pack, tables, run, extraText) {
  const sets = goldSets(tables.gold.get(run.query_id));
  const decision = classify(run, extraText);
  const accepted = (run.accepted_ids || []).map((id) => String(id));
  const beforeIds = run.reason === 'OK_NONEMPTY' ? accepted : [];
  const picked = decision.apply ? fallbackCandidates(run.tool_queries, 3) : [];
  const afterIds = decision.apply ? picked : beforeIds;
  const before = fuse(pack, run.query_id, beforeIds);
  const after = fuse(pack, run.query_id, afterIds);
  return {
    query_id: run.query_id,
    round: run.round || 1,
    reason: run.reason,
    entered_confirmation: enteredConfirmation(run),
    has_cards: hasCards(run),
    trigger: decision.trigger,
    apply: decision.apply,
    detail: decision.detail || '',
    fallback_ids: picked,
    before: account(before, sets),
    after: account(after, sets),
    before_ids: before,
    after_ids: after,
  };
}

function macro(rows, key) {
  const values = rows.map((row) => row[key].precision).filter((value) => typeof value === 'number');
  const mean = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  return { defined: values.length, mean };
}

function main() {
  const tables = loadTables();
  const keywordRows = readTable(path.join(HYBRID, 'keyword-results.csv'));
  const ragRows = readTable(path.join(HYBRID, 'rag-results.csv'));
  const pack = lanes(keywordRows, ragRows);
  const fragment = JSON.parse(fs.readFileSync(path.join(HYBRID, 'confirm-shorten/results/Q075-r2-full.json'), 'utf8'));
  const yes = YES.map((queryId) => {
    const run = JSON.parse(fs.readFileSync(path.join(HYBRID, 'timeout-fallback-collect/runs', `${queryId}.json`), 'utf8'));
    return reviewRun(pack, tables, run, '');
  });
  const directed = DIRECTED.map(([queryId, round]) => {
    const run = JSON.parse(fs.readFileSync(path.join(HYBRID, 'recall-retest/runs', `${queryId}-r${round}.json`), 'utf8'));
    const extra = queryId === 'Q075' && round === 2 ? fragment.content : '';
    const row = reviewRun(pack, tables, run, extra);
    if (queryId === 'Q075' && round === 2) {
      row.also_tool_fragment = toolFragment(fragment.content);
      row.counted_once = true;
    }
    return row;
  });
  const payload = {
    threshold: '0.600',
    top_k: 30,
    limit: 3,
    yes,
    directed,
    yes_macro_before: macro(yes, 'before'),
    yes_macro_after: macro(yes, 'after'),
    low_grade_rows: Array.from(tables.gold.values()).reduce((sum, rows) => sum + rows.filter((row) => Number(row.final_grade) < 2).length, 0),
  };
  fs.mkdirSync(path.join(HYBRID, 'timeout-fallback-decision'), { recursive: true });
  fs.writeFileSync(path.join(HYBRID, 'timeout-fallback-decision/scores.json'), `${JSON.stringify(payload, null, 2)}\n`);
  console.log(JSON.stringify({
    yes: yes.map((row) => ({
      id: row.query_id,
      trigger: row.trigger,
      apply: row.apply,
      before: row.before,
      after: row.after,
    })),
    directed: directed.map((row) => ({
      id: `${row.query_id}-r${row.round}`,
      trigger: row.trigger,
      apply: row.apply,
      also_tool_fragment: row.also_tool_fragment || false,
      before: row.before,
      after: row.after,
      fallback_ids: row.fallback_ids,
    })),
    yes_macro_before: payload.yes_macro_before,
    yes_macro_after: payload.yes_macro_after,
    low_grade_rows: payload.low_grade_rows,
  }, null, 2));
}

main();

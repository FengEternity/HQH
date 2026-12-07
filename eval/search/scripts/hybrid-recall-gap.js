'use strict';

const fs = require('fs');
const path = require('path');
const { loadTables } = require('./rag-baseline');
const { readTable } = require('./hybrid-pilot-select');

const DATA = path.join(__dirname, '../datasets/120data');
const HYBRID = path.join(DATA, 'hybrid');
const WINDOW = 15;
const VECTOR_CAP = 30;

function idsOf(rows, queryId, cap) {
  return rows
    .filter((row) => row.query_id === queryId && row.video_id)
    .map((row) => ({ id: row.video_id, rank: Number(row.rank) }))
    .filter((row) => !cap || (Number.isInteger(row.rank) && row.rank >= 1 && row.rank <= cap))
    .sort((left, right) => left.rank - right.rank)
    .map((row) => row.id);
}

function rankOf(order, id) {
  const index = (order || []).indexOf(id);
  return index < 0 ? null : index + 1;
}

function main() {
  const tables = loadTables();
  const keyword = readTable(path.join(HYBRID, 'keyword-results.csv'));
  const rag = readTable(path.join(HYBRID, 'rag-results.csv'));
  const snapshot = new Set(readTable(path.join(DATA, 'baseline-v2/video-snapshot.csv')).map((row) => row.video_id));
  const buckets = {
    relevant_pairs: 0,
    in_a_top15: 0,
    absent_all_lanes: 0,
    in_lane_not_fusion: 0,
    in_fusion_after_15: 0,
    not_in_snapshot: 0,
    timeout_queries: 0,
    c1_demoted_from_a_top15: 0,
  };
  const byQuery = [];
  for (const query of tables.queries) {
    if (query.expected_match !== 'Yes') continue;
    const gold = (tables.gold.get(query.query_id) || []).filter((row) => Number(row.final_grade) >= 2);
    const e2e = JSON.parse(fs.readFileSync(path.join(HYBRID, 'official/e2e', `${query.query_id}.json`), 'utf8'));
    const keywordIds = new Set(idsOf(keyword, query.query_id));
    const ragIds = new Set(idsOf(rag, query.query_id, VECTOR_CAP));
    const recallReason = (e2e.recall && e2e.recall.reason) || '';
    const llmIds = new Set(recallReason === 'OK_NONEMPTY' ? ((e2e.recall && e2e.recall.accepted_ids) || []) : []);
    const fusion = new Set((e2e.A && e2e.A.candidate_ids) || []);
    const aOrder = (e2e.A && e2e.A.order) || [];
    const c1Order = (e2e.C1 && e2e.C1.order) || [];
    if (recallReason === 'TIMEOUT') buckets.timeout_queries += 1;
    const misses = [];
    for (const row of gold) {
      buckets.relevant_pairs += 1;
      const id = row.video_id;
      const lanes = { keyword: keywordIds.has(id), vector: ragIds.has(id), llm: llmIds.has(id) };
      const inAny = lanes.keyword || lanes.vector || lanes.llm;
      const aRank = rankOf(aOrder, id);
      const c1Rank = rankOf(c1Order, id);
      const inTop = aRank != null && aRank <= WINDOW;
      if (inTop) buckets.in_a_top15 += 1;
      if (!snapshot.has(id)) buckets.not_in_snapshot += 1;
      if (inTop && (c1Rank == null || c1Rank > WINDOW)) buckets.c1_demoted_from_a_top15 += 1;
      if (!inTop) {
        let bucket = 'in_fusion_after_15';
        if (!inAny) bucket = 'absent_all_lanes';
        else if (!fusion.has(id) && aRank == null) bucket = 'in_lane_not_fusion';
        buckets[bucket] += 1;
        misses.push({ video_id: id, grade: Number(row.final_grade), bucket, lanes, in_fusion: fusion.has(id), a_rank: aRank, c1_rank: c1Rank, in_snapshot: snapshot.has(id), recall_reason: recallReason });
      }
    }
    if (misses.length) byQuery.push({ query_id: query.query_id, recall_reason: recallReason, misses });
  }
  const payload = {
    gold: 'v16',
    window: WINDOW,
    vector_cap: VECTOR_CAP,
    buckets,
    missed_recall_pairs: buckets.relevant_pairs - buckets.in_a_top15,
    by_query: byQuery,
  };
  const out = path.join(HYBRID, 'phase2-recall-gap.json');
  fs.writeFileSync(out, JSON.stringify(payload, null, 2));
  console.log(JSON.stringify({ buckets, missed: payload.missed_recall_pairs, queries_with_miss: byQuery.length }, null, 2));
}

if (require.main === module) main();

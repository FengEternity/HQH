'use strict';

const fs = require('fs');
const path = require('path');
const { loadTables } = require('./rag-baseline');
const { readTable } = require('./hybrid-pilot-select');
const { scoreWindow } = require('./rag-baseline-v2-metrics');

const DATA = path.join(__dirname, '../datasets/120data');
const HYBRID = path.join(DATA, 'hybrid');
const YES = 108;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function macroOf(orders, gold, queries) {
  const recalls = [];
  for (const query of queries) {
    if (query.expected_match !== 'Yes') continue;
    const rows = (gold.get(query.query_id) || []).filter((row) => Number(row.final_grade) >= 2);
    const order = orders.get(query.query_id) || [];
    const scored = scoreWindow(order.map((videoId) => ({ video_id: videoId })), rows);
    recalls.push(scored.recall || 0);
  }
  return recalls.reduce((sum, value) => sum + value, 0) / recalls.length;
}

function main() {
  const tables = loadTables();
  const yesQueries = tables.queries.filter((query) => query.expected_match === 'Yes');
  const keyword = readTable(path.join(HYBRID, 'keyword-results.csv'));
  const rag = readTable(path.join(HYBRID, 'rag-results.csv'));
  const snapshotRows = readTable(path.join(DATA, 'baseline-v2/video-snapshot.csv'));
  const snapshot = new Map(snapshotRows.map((row) => [row.video_id, row]));
  const orders = new Map();
  for (const query of yesQueries) {
    const e2e = readJson(path.join(HYBRID, 'official/e2e', `${query.query_id}.json`));
    orders.set(query.query_id, (e2e.A && e2e.A.order) || []);
  }
  const officialMacro = macroOf(orders, tables.gold, tables.queries);

  const keywordByQuery = new Map();
  for (const row of keyword) {
    if (!keywordByQuery.has(row.query_id)) keywordByQuery.set(row.query_id, new Set());
    keywordByQuery.get(row.query_id).add(row.video_id);
  }
  const ragByQuery = new Map();
  for (const row of rag) {
    if (!ragByQuery.has(row.query_id)) ragByQuery.set(row.query_id, []);
    ragByQuery.get(row.query_id).push(row);
  }

  const timeouts = [];
  for (const architecture of ['A', 'B', 'C1', 'C2']) {
    for (const queryId of ['Q001', 'Q009', 'Q013', 'Q019', 'Q012', 'Q042', 'Q051', 'Q058', 'Q077', 'Q086', 'Q081', 'Q118']) {
      const row = readJson(path.join(HYBRID, 'timing-independent/queries', architecture, `${queryId}.json`));
      if (row.outcome !== 'timeout') continue;
      timeouts.push({
        architecture,
        query_id: queryId,
        order_count: (row.order || []).length,
        keyword_count: (row.keyword_ids || []).length,
        rag_count: (row.rag_ids || []).length,
        llm_count: (row.llm_ids || []).length,
        pool_count: (row.pool_ids || []).length,
        recall_reason: row.recall && row.recall.reason,
        rerank_status: row.rerank && row.rerank.status,
        returned: (row.order || []).length > 0,
      });
    }
  }

  const pairs = [];
  for (const query of yesQueries) {
    const gold = (tables.gold.get(query.query_id) || []).filter((row) => Number(row.final_grade) >= 2);
    const relevantCount = gold.length;
    const e2e = readJson(path.join(HYBRID, 'official/e2e', `${query.query_id}.json`));
    const recallReason = (e2e.recall && e2e.recall.reason) || '';
    const accepted = new Set(recallReason === 'OK_NONEMPTY' ? ((e2e.recall && e2e.recall.accepted_ids) || []) : []);
    const keywordIds = keywordByQuery.get(query.query_id) || new Set();
    const ragHits = (ragByQuery.get(query.query_id) || []).filter((row) => Number(row.rank) >= 1 && Number(row.rank) <= 30);
    const ragIds = new Set(ragHits.map((row) => row.video_id));
    const scores = ragHits.map((row) => Number(row.cosine_score)).filter((value) => Number.isFinite(value));
    const floor = scores.length ? Math.min(...scores) : null;
    const aOrder = new Set((orders.get(query.query_id) || []).slice(0, 15));
    for (const row of gold) {
      if (aOrder.has(row.video_id)) continue;
      const snap = snapshot.get(row.video_id);
      const title = String((snap && snap.video_title) || '');
      const queryText = String(query.query || '');
      const titleHasQuery = queryText && title.toLowerCase().includes(queryText.toLowerCase());
      const usable = Boolean(snap) && snap.chunk_status === 'ready' && snap.embedding_model === 'kinfra-text-embedding-0.6b' && snap.embedding_dim === '1024' && snap.usable === 'Yes';
      const vectorCapFull = ragHits.length >= 30;
      let vectorEvidence = 'index_unusable';
      if (!snap) vectorEvidence = 'not_in_snapshot';
      else if (!usable) vectorEvidence = 'index_unusable';
      else if (ragIds.has(row.video_id)) vectorEvidence = 'in_vector_top30';
      else if (!vectorCapFull) vectorEvidence = 'below_0.600';
      else vectorEvidence = 'top30_full_undistinguished';
      pairs.push({
        query_id: query.query_id,
        query: query.query,
        query_type: query.query_type,
        video_id: row.video_id,
        grade: Number(row.final_grade),
        relevant_count: relevantCount,
        macro_delta: 1 / (YES * relevantCount),
        keyword_hit: keywordIds.has(row.video_id),
        title_contains_query: titleHasQuery,
        index_usable: usable,
        in_snapshot: Boolean(snap),
        vector_hits: ragHits.length,
        vector_floor: floor,
        vector_evidence: vectorEvidence,
        recall_reason: recallReason,
        llm_accepted: accepted.has(row.video_id),
      });
    }
  }

  function sumDelta(rows) {
    return rows.reduce((sum, row) => sum + row.macro_delta, 0);
  }
  const groups = {
    index_not_ready: pairs.filter((row) => row.vector_evidence === 'not_in_snapshot' || row.vector_evidence === 'index_unusable'),
    below_0_600: pairs.filter((row) => row.vector_evidence === 'below_0.600'),
    top30_full_undistinguished: pairs.filter((row) => row.vector_evidence === 'top30_full_undistinguished'),
    recall_timeout: pairs.filter((row) => row.recall_reason === 'TIMEOUT'),
    recall_empty: pairs.filter((row) => row.recall_reason === 'OK_EMPTY'),
    recall_nonempty_not_accepted: pairs.filter((row) => row.recall_reason === 'OK_NONEMPTY'),
    title_contains_query: pairs.filter((row) => row.title_contains_query),
    keyword_miss: pairs.filter((row) => !row.keyword_hit),
  };
  const summary = {
    official_a_macro_recall_at_15: officialMacro,
    absent_pairs: pairs.length,
    potential_if_all_enter_top15: sumDelta(pairs),
    projected_if_all_enter_top15: officialMacro + sumDelta(pairs),
    target: 0.85,
    timeouts: {
      count: timeouts.length,
      returned_after_dual_lane: timeouts.filter((row) => row.returned && row.llm_count === 0),
      empty_return: timeouts.filter((row) => !row.returned && row.llm_count === 0),
    },
    snapshot_rows: snapshotRows.length,
    snapshot_unusable: snapshotRows.filter((row) => !(row.chunk_status === 'ready' && row.embedding_model === 'kinfra-text-embedding-0.6b' && row.embedding_dim === '1024' && row.usable === 'Yes')).map((row) => row.video_id),
    groups: Object.fromEntries(Object.entries(groups).map(([name, rows]) => [name, {
      pairs: rows.length,
      queries: new Set(rows.map((row) => row.query_id)).size,
      macro_delta: sumDelta(rows),
    }])),
  };
  const out = path.join(HYBRID, 'phase2-recall-diagnosis.json');
  fs.writeFileSync(out, JSON.stringify({ summary, pairs }, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

main();

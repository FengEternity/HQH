'use strict';

const fs = require('fs');
const path = require('path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { COSINE_THRESHOLD } = require('../../../cloudfunctions/search/lib/searchConfig');
const { selectVectorHits } = require('../../../cloudfunctions/search/lib/vectorRank');
const {
  dcg,
  gain,
  macroMetrics,
  ndcgAt8,
  noMatchStats,
  scoreHits,
  validateDatasets,
} = require('./rag-baseline-metrics');

function parse(source) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ',') { row.push(cell); cell = ''; }
    else if (char === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (char !== '\r') cell += char;
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

describe('rag baseline metrics', () => {
  it('uses exponential gain and log2(rank + 1)', () => {
    assert.equal(gain(3), 7);
    assert.equal(gain(2), 3);
    assert.equal(gain(0), 0);
    assert.equal(dcg([3]), 7);
    assert.equal(dcg([3, 0, 2]), 7 + (3 / Math.log2(4)));
    const perfect = ndcgAt8([3, 2], [2, 3]);
    assert.equal(perfect, 1);
    assert.equal(ndcgAt8([], [3, 2]), 0);
    const nine = new Array(9).fill(3);
    assert.equal(dcg(nine), dcg(nine.slice(0, 8)));
  });

  it('treats videos outside the gold table as not relevant', () => {
    const scored = scoreHits(
      [{ video_id: 'a' }, { video_id: 'missing' }, { video_id: 'b' }],
      [{ video_id: 'a', final_grade: 3 }, { video_id: 'b', final_grade: 2 }, { video_id: 'c', final_grade: 2 }],
    );
    assert.deepEqual(scored.grades, [3, null, 2]);
    assert.equal(scored.relevant, 2);
    assert.equal(scored.recall, 2 / 3);
    assert.equal(scored.precision, 2 / 3);
    assert.equal(scored.ndcg, ndcgAt8([3, 0, 2], [3, 2, 2]));
  });

  it('leaves precision empty when a successful query returns nothing', () => {
    const scored = scoreHits([], [{ video_id: 'a', final_grade: 3 }]);
    assert.equal(scored.recall, 0);
    assert.equal(scored.precision, null);
    assert.equal(scored.ndcg, 0);
    const summary = macroMetrics([
      { recall: 0, precision: null, ndcg: 0 },
      { recall: 1, precision: 1, ndcg: 1 },
    ]);
    assert.equal(summary.recall_at_8, 0.5);
    assert.equal(summary.precision_returned, 1);
    assert.equal(summary.ndcg_at_8, 0.5);
  });

  it('keeps no-match rates on the fixed set of 12 and ignores them in the answer macro', () => {
    const stats = noMatchStats([
      { result_status: 'EMPTY', returned: 0 },
      { result_status: 'EMPTY', returned: 0 },
      { result_status: 'OK', returned: 3 },
      { result_status: 'ERROR', returned: 0 },
    ], 12);
    assert.equal(stats.correct_empty_rate, 2 / 12);
    assert.equal(stats.false_recall_query_rate, 1 / 12);
    assert.equal(stats.false_recall_total, 3);
    assert.equal(stats.error_queries, 1);
    const answer = macroMetrics([{ recall: 1, precision: 1, ndcg: 1 }]);
    assert.equal(answer.queries, 1);
  });

  it('reads the finalized tables as 108 answerable queries and 12 empty ones', () => {
    const dir = path.join(__dirname, '../datasets/120data');
    const queries = parse(fs.readFileSync(path.join(dir, 'benchmark-queries_v14_finalized.csv'), 'utf8'));
    const relevance = parse(fs.readFileSync(path.join(dir, 'benchmark-relevance.csv'), 'utf8'));
    const qHeader = queries[0];
    const rHeader = relevance[0];
    const checked = validateDatasets(
      queries.slice(1).filter((row) => row[0]).map((row) => ({
        query_id: row[0],
        query: row[1],
        query_type: row[2],
        expected_match: row[4],
      })),
      relevance.slice(1).filter((row) => row[0]).map((row) => ({
        query_id: row[0],
        video_id: row[1],
        video_title: row[2],
        final_grade: row[3],
      })),
    );
    assert.deepEqual(qHeader.slice(0, 5), ['query_id', 'query', 'query_type', 'query_source', 'expected_match']);
    assert.deepEqual(rHeader, ['query_id', 'video_id', 'video_title', 'final_grade']);
    assert.deepEqual(checked.errors, []);
    assert.equal(checked.queries.length, 120);
    assert.equal(checked.queries.filter((row) => row.expected_match === 'Yes').length, 108);
    assert.equal(checked.queries.filter((row) => row.expected_match === 'No').length, 12);
    for (const type of ['DIRECT', 'NATURAL_LANGUAGE', 'SEMANTIC_REWRITE']) {
      assert.equal(checked.queries.filter((row) => row.query_type === type && row.expected_match === 'Yes').length, 36);
    }
  });

  it('keeps the production threshold and top-8 cutoff', () => {
    assert.equal(COSINE_THRESHOLD, 0.678);
    const videos = [];
    const chunks = [];
    for (let index = 0; index < 9; index += 1) {
      const id = `v${index}`;
      videos.push({ _id: id, status: 'published', contentHash: 'hash', publishedAt: index });
      const embedding = new Array(1024).fill(0);
      embedding[0] = index === 0 ? 0.5 : 1;
      chunks.push({
        sourceId: id,
        status: 'ready',
        contentHash: 'hash',
        embeddingModel: 'kinfra-text-embedding-0.6b',
        embedding,
      });
    }
    const query = new Array(1024).fill(0);
    query[0] = 1;
    const ranked = selectVectorHits({
      videos,
      chunks,
      queryEmbedding: query,
      threshold: COSINE_THRESHOLD,
    });
    assert.equal(ranked.hits.length, 8);
    assert.equal(ranked.hits.some((hit) => hit.video._id === 'v0'), false);
  });
});

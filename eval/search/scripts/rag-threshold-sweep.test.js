'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { COSINE_THRESHOLD } = require('../../../cloudfunctions/search/lib/searchConfig');
const { selectVectorHits } = require('../../../cloudfunctions/search/lib/vectorRank');
const { scoreHits } = require('./rag-baseline-metrics');
const {
  buildThresholdMetrics,
  percentile95,
  queryCoverage,
  unlabeledCandidates,
} = require('./rag-threshold-metrics');
const { THRESHOLDS, rankOne } = require('./rag-threshold-sweep');

function video(id, hash) {
  return { _id: id, status: 'published', contentHash: hash, title: id, publishedAt: 1 };
}

function chunk(id, hash, embedding) {
  return {
    _id: `chunk-${id}`,
    sourceId: id,
    sourceType: 'video',
    status: 'ready',
    contentHash: hash,
    embeddingModel: 'kinfra-text-embedding-0.6b',
    embedding,
  };
}

describe('阈值扫描复用线上向量排序', () => {
  it('生产阈值仍是 0.678，实验只通过参数传入更低门槛', () => {
    assert.equal(COSINE_THRESHOLD, 0.678);
    assert.deepEqual(THRESHOLDS, [0.678, 0.66, 0.64, 0.62, 0.6]);
  });

  it('同一查询向量在更低门槛下多召回，并保持 Top 8', () => {
    const axis = new Array(1024).fill(0);
    axis[0] = 1;
    const videos = [];
    const chunks = [];
    for (let index = 0; index < 10; index += 1) {
      const vector = new Array(1024).fill(0);
      vector[0] = 0.6 + index * 0.04;
      vector[1] = 1;
      videos.push(video(`v${index}`, 'hash'));
      chunks.push(chunk(`v${index}`, 'hash', vector));
    }
    const high = rankOne(videos, chunks, axis, 0.678);
    const low = rankOne(videos, chunks, axis, 0.6);
    assert.ok(high.length < low.length);
    assert.ok(low.length <= 8);
    assert.ok(high.every((hit) => low.some((other) => other.video_id === hit.video_id)));
    const direct = selectVectorHits({
      videos,
      chunks,
      queryEmbedding: axis,
      threshold: 0.6,
      model: 'kinfra-text-embedding-0.6b',
    });
    assert.deepEqual(low.map((hit) => hit.video_id), direct.hits.map((hit) => hit.video._id));
  });
});

describe('阈值指标', () => {
  it('P95 取排序后 ceil(0.95n)-1 的位置', () => {
    const values = [];
    for (let index = 1; index <= 100; index += 1) values.push(index);
    assert.equal(percentile95(values), 95);
  });

  it('查询覆盖率只看有没有返回结果', () => {
    assert.equal(queryCoverage([
      { returned: 2 },
      { returned: 0 },
    ]), 0.5);
  });

  it('未标注命中单独列出，不计为已标注相关', () => {
    const groups = [{
      threshold: '0.678',
      queries: [{
        query_id: 'Q001',
        query: '加带号',
        query_type: 'DIRECT',
        hits: [
          { video_id: 'known', video_title: '已知', cosine: 0.8 },
          { video_id: 'new', video_title: '未标注', cosine: 0.7 },
        ],
      }],
    }];
    const gold = new Map([['Q001', [{ video_id: 'known', final_grade: 3 }]]]);
    const rows = unlabeledCandidates(groups, gold);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].video_id, 'new');
    assert.equal(rows[0].also_at_baseline_threshold, 'Yes');
    const scored = scoreHits(groups[0].queries[0].hits, gold.get('Q001'));
    assert.equal(scored.relevant, 1);
    assert.equal(scored.grades[1], null);
  });

  it('无匹配查询单独统计误召回', () => {
    const rows = buildThresholdMetrics([{
      threshold: '0.600',
      answerRows: [{
        query_type: 'DIRECT',
        result_status: 'OK',
        returned: 1,
        recall: 1,
        precision: 1,
        ndcg: 1,
        latency_ms: 10,
      }],
      noRows: [{
        result_status: 'OK',
        returned: 2,
        latency_ms: 12,
      }],
      allRows: [
        { result_status: 'OK', latency_ms: 10 },
        { result_status: 'OK', latency_ms: 12 },
      ],
    }]);
    const noMatch = rows.find((row) => row.scope === 'NO_MATCH');
    assert.match(noMatch.detail, /误召回查询率 1/);
    assert.match(noMatch.detail, /误召回总数 2/);
  });
});

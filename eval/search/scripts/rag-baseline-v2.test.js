'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { selectVectorHits } = require('../../../cloudfunctions/search/lib/vectorRank');
const { ndcgAt8, gain } = require('./rag-baseline-metrics');
const {
  CANDIDATE_LIMIT,
  EVAL_WINDOW,
  rankCandidates,
  verifyQueryCache,
} = require('./rag-baseline-v2-rank');
const { gainAtLeastRelevant, ndcgAt, scoreWindow } = require('./rag-baseline-v2-metrics');

function video(id, hash, publishedAt) {
  return { _id: id, status: 'published', contentHash: hash, title: id, publishedAt };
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

function vector(cosineAxis) {
  const values = new Array(1024).fill(0);
  values[0] = cosineAxis;
  values[1] = 1;
  return values;
}

describe('Baseline V2 排序与线上向量逻辑一致', () => {
  it('前 8 条与 selectVectorHits 相同，并继续保留到 30 条', () => {
    const axis = new Array(1024).fill(0);
    axis[0] = 1;
    const videos = [];
    const chunks = [];
    for (let index = 0; index < 12; index += 1) {
      videos.push(video(`v${String(index).padStart(2, '0')}`, 'hash', 1000 - index));
      chunks.push(chunk(`v${String(index).padStart(2, '0')}`, 'hash', vector(2 + index)));
    }
    const ranked = rankCandidates({
      videos,
      chunks,
      queryEmbedding: axis,
      threshold: 0.6,
      limit: CANDIDATE_LIMIT,
    });
    const production = selectVectorHits({
      videos,
      chunks,
      queryEmbedding: axis,
      threshold: 0.6,
      model: 'kinfra-text-embedding-0.6b',
    });
    assert.deepEqual(
      ranked.slice(0, 8).map((hit) => hit.video_id),
      production.hits.map((hit) => hit.video._id),
    );
    assert.ok(ranked.length > 8);
    assert.ok(ranked.length <= CANDIDATE_LIMIT);
    assert.equal(EVAL_WINDOW, 15);
  });

  it('同分时按上架时间、再按视频编号排序', () => {
    const axis = new Array(1024).fill(0);
    axis[0] = 1;
    const shared = vector(1);
    const ranked = rankCandidates({
      videos: [video('b', 'hash', 1), video('a', 'hash', 2), video('c', 'hash', 2)],
      chunks: [chunk('b', 'hash', shared), chunk('a', 'hash', shared), chunk('c', 'hash', shared)],
      queryEmbedding: axis,
      threshold: 0.6,
      limit: 30,
    });
    assert.deepEqual(ranked.map((hit) => hit.video_id), ['a', 'c', 'b']);
  });
});

describe('Baseline V2 指标', () => {
  it('与 V1 在同一截断下使用同一 NDCG 公式', () => {
    const cases = [
      { returned: [3, 2, 0], gold: [3, 3, 2] },
      { returned: [0, 3], gold: [3, 2] },
      { returned: [3, 3, 2, 2, 0, 0, 3, 2, 2], gold: [3, 3, 3, 2, 2, 2, 2] },
    ];
    for (const item of cases) {
      assert.equal(ndcgAt(item.returned, item.gold, 8), ndcgAt8(item.returned, item.gold));
    }
    assert.equal(gainAtLeastRelevant(2), 3);
    assert.equal(gainAtLeastRelevant(3), 7);
    assert.equal(gain(2), 3);
    assert.equal(gain(3), 7);
    assert.equal(gainAtLeastRelevant(1), 0);
    assert.equal(gainAtLeastRelevant(0), 0);
  });

  it('不在标准答案中的命中按 0 分，Precision 分母用实际返回条数', () => {
    const scored = scoreWindow(
      [
        { video_id: 'known' },
        { video_id: 'missing' },
        { video_id: 'second' },
      ],
      [
        { video_id: 'known', final_grade: 3 },
        { video_id: 'second', final_grade: 2 },
        { video_id: 'unreturned', final_grade: 3 },
      ],
    );
    assert.equal(scored.returned, 3);
    assert.equal(scored.relevant, 2);
    assert.equal(scored.precision, 2 / 3);
    assert.equal(scored.recall, 2 / 3);
    assert.equal(scored.hitAt1, 1);
    assert.equal(scored.labels[1].relevance_grade, 0);
    assert.equal(scored.labels[1].is_relevant, 'No');
    assert.equal(ndcgAt([3, 0, 2], [3, 2, 3], 15), scored.ndcg);
  });

  it('空结果的 Precision 留空，Hit@1 为 0', () => {
    const scored = scoreWindow([], [{ video_id: 'known', final_grade: 3 }]);
    assert.equal(scored.precision, null);
    assert.equal(scored.recall, 0);
    assert.equal(scored.hitAt1, 0);
  });

  it('缓存必须匹配查询文本、模型和 1024 维', () => {
    const queries = [{ query_id: 'Q001', query: 'RTK新建项目' }];
    const embedding = new Array(1024).fill(0.1);
    const errors = verifyQueryCache(queries, [], {
      model: 'kinfra-text-embedding-0.6b',
      items: { Q001: { sentence: 'rtk新建项目', embedding } },
    });
    assert.deepEqual(errors, []);
    const rejected = verifyQueryCache(queries, [], {
      model: 'other',
      items: { Q001: { sentence: '别的句子', embedding: [1] } },
    });
    assert.ok(rejected.length >= 2);
  });
});

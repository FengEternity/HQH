'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  RRF_K,
  fuseLanes,
  keywordRank,
  productionKeywordIds,
  snapshotProblems,
} = require('./hybrid-fuse');
const { acceptRerank, llmRecallRanks } = require('./hybrid-llm');

function video(id, publishedAt, blob, title) {
  return {
    _id: id,
    status: 'published',
    title: title || id,
    publishedAt,
    searchBlob: blob,
    contentHash: `hash-${id}`,
  };
}

describe('关键词排名', () => {
  it('没有完全平局时与线上 searchPublished 的顺序一致', () => {
    const videos = [
      video('late', 2, '新建项目', '新建项目甲'),
      video('early', 1, '新建项目', '新建项目乙'),
      video('other', 9, '别的内容', '别的内容'),
    ];
    const ranked = keywordRank(videos, '新建项目', []);
    assert.deepEqual(ranked.map((hit) => hit.video_id), productionKeywordIds(videos, '新建项目', []));
    assert.deepEqual(ranked.map((hit) => hit.rank), [1, 2]);
    assert.ok(ranked.every((hit) => hit.tier === 3));
    assert.notEqual(ranked[0].rank, ranked[0].tier);
  });

  it('档位和上架时间都相同的时候按视频编号升序', () => {
    const videos = [
      video('b', 5, '手簿升级'),
      video('a', 5, '手簿升级'),
    ];
    const ranked = keywordRank(videos, '手簿升级', []);
    assert.deepEqual(ranked.map((hit) => hit.video_id), ['a', 'b']);
  });
});

describe('RRF', () => {
  it('按各路名次融合，不为缺席的一路补名次', () => {
    const fused = fuseLanes([
      { source: 'keyword', hits: [{ video_id: 'only-keyword', rank: 2, video_title: '甲' }] },
      {
        source: 'rag',
        hits: [
          { video_id: 'both', rank: 1, video_title: '乙' },
          { video_id: 'only-rag', rank: 2, video_title: '丙' },
        ],
      },
      { source: 'llm', status: 'FAILED', hits: [{ video_id: 'ignored', rank: 1 }] },
    ], RRF_K);
    const both = fused.find((row) => row.video_id === 'both');
    const keywordOnly = fused.find((row) => row.video_id === 'only-keyword');
    assert.equal(both.rrf_score, 1 / 61);
    assert.equal(keywordOnly.rrf_score, 1 / 62);
    assert.equal(both.keyword_rank, '');
    assert.equal(keywordOnly.rag_rank, '');
    assert.equal(fused.some((row) => row.video_id === 'ignored'), false);
    assert.ok(fused[0].rrf_score >= fused[1].rrf_score);
  });

  it('同一视频两路都出现时相加，融合分相同则按编号升序', () => {
    const fused = fuseLanes([
      {
        source: 'keyword',
        hits: [
          { video_id: 'a', rank: 1 },
          { video_id: 'b', rank: 2 },
        ],
      },
      {
        source: 'rag',
        hits: [
          { video_id: 'b', rank: 1 },
          { video_id: 'a', rank: 2 },
        ],
      },
    ], 60);
    assert.equal(fused[0].video_id, 'a');
    assert.equal(fused[1].video_id, 'b');
    assert.equal(fused[0].rrf_score, (1 / 61) + (1 / 62));
    assert.equal(fused[0].rank, 1);
  });

  it('同一路出现重复视频时拒绝融合', () => {
    assert.throws(() => fuseLanes([
      { source: 'keyword', hits: [{ video_id: 'a', rank: 1 }, { video_id: 'a', rank: 2 }] },
    ], 60));
  });
});

describe('快照与尚未调用的模型接口', () => {
  it('拒绝快照之外或内容哈希变化的视频', () => {
    const problems = snapshotProblems(
      [{ video_id: 'keep', content_hash: 'hash-keep' }],
      [{ _id: 'keep', contentHash: 'changed' }, { _id: 'new', contentHash: 'hash-new' }],
    );
    assert.ok(problems.some((item) => item.includes('变化')));
    assert.ok(problems.some((item) => item.includes('之外')));
  });

  it('重排序必须返回且只返回给定编号；失败的主动召回不产生名次', () => {
    const accepted = acceptRerank('{"order":["b","a"]}', ['a', 'b']);
    assert.deepEqual(accepted.order, ['b', 'a']);
    assert.equal(acceptRerank('["a"]', ['a', 'b']).ok, false);
    const failed = llmRecallRanks({
      ok: true,
      error: 'TIMEOUT',
      rankedBy: 'card-insertion',
      proposedIds: ['card-order'],
      cardById: { 'card-order': { title: '不该当排名' } },
    });
    assert.equal(failed.status, 'FAILED');
    assert.deepEqual(failed.ranks, []);
    const acceptedRecall = llmRecallRanks({
      rankedBy: 'model',
      proposedIds: ['a'],
      cardById: { a: { title: '甲' }, b: { title: '乙' } },
    });
    assert.deepEqual(acceptedRecall.ranks.map((hit) => hit.video_id), ['a']);
  });
});

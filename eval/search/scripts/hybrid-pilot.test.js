'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { buildSearchBlob } = require('../../../cloudfunctions/search/lib/keywordSearch');
const { actualSearchBlob, auditVideo, hashCoveredBlob, keywordResultDiffs } = require('./hybrid-blob-audit');
const { acceptRerank, classifyRecall, llmRecallRanks } = require('./hybrid-llm');
const { planRerank, selectPilot } = require('./hybrid-pilot-select');

describe('检索字段与内容哈希', () => {
  it('摘要、实体和已有口播时的转写片段不在内容哈希覆盖的正文里', () => {
    const video = {
      _id: 'a',
      title: '甲',
      intro: '简介',
      tags: ['标签'],
      brandName: '南方',
      modelName: 'RTK',
      transcript: '口播正文',
      transcriptSegments: [{ text: '片段额外词' }],
      searchAbstract: '额外摘要',
      entities: { aliases: ['别名'] },
    };
    video.searchBlob = buildSearchBlob(video);
    const row = auditVideo(video, 'hash-a');
    assert.equal(row.has_stored_blob, 'Yes');
    assert.equal(row.stored_equals_rebuilt, 'Yes');
    assert.equal(row.actual_equals_hash_covered, 'No');
    assert.equal(actualSearchBlob(video).includes('额外摘要'), true);
    assert.equal(hashCoveredBlob(video).includes('额外摘要'), false);
    assert.equal(hashCoveredBlob(video).includes('别名'), false);
    assert.equal(hashCoveredBlob(video).includes('片段额外词'), false);
  });

  it('完整正文与第一阶段关键词结果不一致时能指出查询', () => {
    const saved = [{ query_id: 'Q1', rank: '1', video_id: 'a', tier: '3', published_at: '9' }];
    const same = [{ query_id: 'Q1', rank: 1, video_id: 'a', tier: 3, published_at: 9 }];
    const changed = [{ query_id: 'Q1', rank: 1, video_id: 'b', tier: 3, published_at: 9 }];
    assert.deepEqual(keywordResultDiffs(same, saved), []);
    assert.deepEqual(keywordResultDiffs(changed, saved), ['Q1']);
  });
});

describe('试运行选择', () => {
  it('按候选规模选取，不读取标准答案', () => {
    const rows = [];
    for (const type of ['DIRECT', 'NATURAL_LANGUAGE', 'SEMANTIC_REWRITE']) {
      for (let index = 0; index < 6; index += 1) {
        rows.push({
          query_id: `${type}-${index}`,
          query: type,
          query_type: type,
          expected_match: 'Yes',
          pool: index,
        });
      }
    }
    for (let index = 0; index < 4; index += 1) {
      rows.push({
        query_id: `NO-${index}`,
        query: '无匹配',
        query_type: 'DIRECT',
        expected_match: 'No',
        pool: index === 3 ? 5 : 0,
      });
    }
    const selected = selectPilot(rows);
    assert.equal(selected.length, 12);
    assert.deepEqual(selected.filter((row) => row.query_type === 'DIRECT' && row.expected_match === 'Yes').map((row) => row.pool), [0, 2, 5]);
    assert.deepEqual(selected.filter((row) => row.expected_match === 'No').map((row) => row.pool), [0, 0, 5]);
  });

  it('空候选只探针一次，之后记为不调用', () => {
    const probe = { used: false };
    assert.equal(planRerank(0, probe), 'PROBE');
    assert.equal(planRerank(3, probe), 'CALL');
    assert.equal(planRerank(0, probe), 'NO_CANDIDATES');
  });
});

describe('模型输出', () => {
  it('只接受最终 JSON 数组，卡片插入顺序不算排名', () => {
    const model = classifyRecall({
      ok: true,
      proposedIds: ['a', 'b'],
    }, [{ content: '["a","b"]', toolCalls: [] }]);
    assert.equal(model.rankedBy, 'model');
    const fallback = classifyRecall({
      ok: true,
      proposedIds: ['card'],
      error: 'TIMEOUT',
    }, []);
    assert.equal(fallback.rankedBy, 'fallback');
    assert.deepEqual(llmRecallRanks(fallback).ranks, []);
  });

  it('重排序必须是完整覆盖的 order 对象', () => {
    const accepted = acceptRerank('{"order":["b","a"]}', ['a', 'b']);
    assert.deepEqual(accepted.order, ['b', 'a']);
    assert.equal(acceptRerank('["b","a"]', ['a', 'b']).ok, false);
    assert.equal(acceptRerank('{"order":["a"]}', ['a', 'b']).ok, false);
  });
});

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { SCHEME1_COSINE_THRESHOLD, COSINE_THRESHOLD } = require('./searchConfig');
const { selectVectorHits } = require('./vectorRank');
const { runSearch } = require('./searchIndex');

function axis(index) {
  const values = new Array(1024).fill(0);
  values[index] = 1;
  return values;
}

function video(id, publishedAt) {
  return {
    _id: id,
    status: 'published',
    title: id,
    intro: `${id}简介`,
    searchAbstract: '不应进入评级简介',
    brandName: '南方',
    brandId: 'b',
    modelName: 'M',
    tags: ['测量'],
    coverFileId: '',
    searchBlob: id,
    contentHash: `hash-${id}`,
    publishedAt,
  };
}

function chunk(id) {
  return {
    sourceId: id,
    status: 'ready',
    contentHash: `hash-${id}`,
    embeddingModel: 'kinfra-text-embedding-0.6b',
    embedding: axis(0),
  };
}

describe('scheme1 vector lane', () => {
  const videos = [];
  for (let index = 0; index < 10; index += 1) videos.push(video(`v${index}`, index));
  const chunks = videos.map((item) => chunk(item._id));

  it('keeps the default cap at 8 and the other entry threshold unchanged', () => {
    const ranked = selectVectorHits({
      videos,
      chunks,
      queryEmbedding: axis(0),
      threshold: COSINE_THRESHOLD,
    });
    assert.equal(COSINE_THRESHOLD, 0.678);
    assert.equal(ranked.hits.length, 8);
    const keyword = runSearch({
      scene: 'video',
      mode: 'keyword',
      query: 'v1',
      videos,
      synonyms: [],
    });
    assert.equal(keyword.vectorLane, undefined);
    assert.equal(keyword.items[0].id, 'v1');
  });

  it('returns the full top 30 at the scheme1 threshold, including keyword overlaps', () => {
    const result = runSearch({
      scene: 'video',
      mode: 'ai',
      profile: 'scheme1',
      query: 'v1',
      videos,
      synonyms: [],
      chunks,
      queryEmbedding: axis(0),
      threshold: SCHEME1_COSINE_THRESHOLD,
      vectorLimit: 30,
    });
    assert.equal(SCHEME1_COSINE_THRESHOLD, 0.5180921763704607);
    assert.equal(result.vectorLane.length, 10);
    assert.equal(result.vectorLane.some((item) => item.id === 'v1'), true);
    assert.equal(result.vectorLane[0].rank, 1);
    assert.equal(result.vectorLane[0].intro, `${result.vectorLane[0].id}简介`);
    assert.ok(result.vectorLane.every((item) => item.intro !== '不应进入评级简介'));
  });
});

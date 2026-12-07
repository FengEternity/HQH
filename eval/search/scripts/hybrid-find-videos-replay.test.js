'use strict';

const assert = require('assert');
const { keywordTop, blobOutsideHash, compareUnions, sameIds } = require('./hybrid-find-videos-replay');

const videos = [
  { _id: 'b', status: 'published', title: '其他', brandName: '', modelName: '', searchBlob: 'alpha x beta', publishedAt: 2 },
  { _id: 'a', status: 'published', title: '其他', brandName: '', modelName: '', searchBlob: 'alpha beta', publishedAt: 2 },
];
assert.deepStrictEqual(keywordTop(videos, 'alpha beta', 8), ['a', 'b']);
assert.deepStrictEqual(keywordTop(videos, 'alpha beta', 1), ['a']);

const tied = [
  { _id: 'b', status: 'published', title: '其他', brandName: '', modelName: '', searchBlob: 'alpha beta', publishedAt: 5 },
  { _id: 'a', status: 'published', title: '其他', brandName: '', modelName: '', searchBlob: 'alpha beta', publishedAt: 5 },
];
assert.deepStrictEqual(keywordTop(tied, 'alpha beta', 8), ['a', 'b']);

assert.strictEqual(blobOutsideHash({
  title: '标题',
  intro: '',
  tags: [],
  brandName: '',
  modelName: '',
  transcript: '口播正文',
  transcriptSegments: [{ text: '片段额外' }],
  searchAbstract: '',
  entities: {},
}), true);

assert.strictEqual(blobOutsideHash({
  title: '标题',
  intro: '',
  tags: [],
  brandName: '',
  modelName: '',
  transcript: '',
  transcriptSegments: [{ text: '只有片段' }],
  searchAbstract: '',
  entities: {},
}), false);

const compared = compareUnions(
  ['old'],
  ['old', 'new'],
  new Set(['old', 'new']),
  new Set(),
  new Set(),
  new Set(['old', 'new']),
  new Set(),
);
assert.deepStrictEqual(compared.gainedDual, ['new']);
assert.deepStrictEqual(compared.lost, []);

const { relevantSet } = require('./hybrid-find-videos-replay');
assert.deepStrictEqual(
  Array.from(relevantSet([{ video_id: 'v', final_grade: 3 }, { video_id: 'w', final_grade: 1 }])),
  ['v'],
);
assert.strictEqual(sameIds(['a', 'b'], ['a', 'b']), true);
assert.strictEqual(sameIds(['a'], ['b']), false);

console.log('ok');

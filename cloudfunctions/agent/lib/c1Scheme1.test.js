'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { confirmFinalList } = require('./videoSearchLane');
const { composeScheme1Result } = require('./c1Scheme1');
const { C1_SYSTEM_PROMPT } = require('./c1Prompt');
const { EXPECTED_SHA, PARAMS, inputSha, programOrder } = require('./c1Rank');

function lane(id, title) {
  return { id, title, brandName: '南方', modelName: 'M', tags: ['测量'], intro: `${title}简介`, summary: `${title}简介` };
}

describe('confirmFinalList', () => {
  it('keeps a legal empty list and rejects ids the tool did not return', () => {
    assert.deepEqual(confirmFinalList('[]', {}), { confirmed: true, acceptedIds: [], reason: 'OK_EMPTY' });
    assert.equal(confirmFinalList('["missing"]', { cors: { id: 'cors' } }).confirmed, false);
    assert.deepEqual(confirmFinalList('{"ids":["cors"]}', { cors: { id: 'cors' } }).acceptedIds, []);
    assert.equal(confirmFinalList('{"ids":["cors"]}', { cors: { id: 'cors' } }).reason, 'FINAL_FORMAT');
    assert.deepEqual(confirmFinalList('不是数组', { cors: { id: 'cors' } }).acceptedIds, []);
  });
});

describe('composeScheme1Result', () => {
  const keywordLane = [lane('kw', '关键词')];
  const vectorLane = [lane('kw', '关键词'), lane('vec', '向量')];

  it('drops unconfirmed cards and dedupes the three lanes', async () => {
    let called = false;
    const result = await composeScheme1Result({
      query: '面测量',
      keywordLane,
      vectorLane,
      recall: { confirmed: false, acceptedIds: [], cardById: { card: lane('card', '未确认') } },
      chat: async () => { called = true; return { message: { content: '{"ratings":{"kw":"DIRECT","vec":"WEAK"}}' } }; },
      now: () => 1000,
      startedAt: 0,
      budgetMs: 60000,
    });
    assert.equal(called, true);
    assert.equal(result.ranking, 'c1');
    assert.deepEqual(result.items.map((item) => item.id), ['kw', 'vec']);
    assert.equal(result.items[0].type, 'video');
    assert.equal(result.items[0].summary, '关键词简介');
  });

  it('returns the legal RRF list when C1 times out', async () => {
    const result = await composeScheme1Result({
      query: '面测量',
      keywordLane,
      vectorLane,
      recall: { confirmed: true, acceptedIds: ['llm'], cardById: { llm: lane('llm', '确认') } },
      chat: async () => {
        const error = new Error('TIMEOUT');
        error.code = 'TIMEOUT';
        throw error;
      },
      now: () => 1000,
      startedAt: 0,
      budgetMs: 60000,
    });
    assert.equal(result.ranking, 'rrf');
    assert.equal(result.degrade, 'TIMEOUT');
    assert.deepEqual(result.items.map((item) => item.id), ['kw', 'llm', 'vec']);
  });

  it('does not call C1 after content rejection or when the pool is empty', async () => {
    let calls = 0;
    const chat = async () => { calls += 1; return { message: { content: '{}' } }; };
    const rejected = await composeScheme1Result({
      query: '敏感',
      keywordLane,
      vectorLane,
      contentRejected: true,
      recall: { confirmed: false, acceptedIds: [], cardById: { card: lane('card', '卡片') } },
      chat,
      now: () => 1000,
      startedAt: 0,
      budgetMs: 60000,
    });
    const empty = await composeScheme1Result({
      query: '没有',
      keywordLane: [],
      vectorLane: [],
      recall: { confirmed: true, acceptedIds: [] },
      chat,
      now: () => 1000,
      startedAt: 0,
      budgetMs: 60000,
    });
    const rushed = await composeScheme1Result({
      query: '来不及',
      keywordLane,
      vectorLane,
      recall: { confirmed: false, acceptedIds: [] },
      chat,
      now: () => 58000,
      startedAt: 0,
      budgetMs: 60000,
    });
    assert.equal(calls, 0);
    assert.equal(rejected.degrade, 'CONTENT_REJECTED');
    assert.deepEqual(rejected.items.map((item) => item.id), ['kw', 'vec']);
    assert.equal(empty.ranking, 'empty');
    assert.equal(rushed.degrade, 'C1_TIME_BUDGET');
  });

  it('keeps the official same-level order and prompt hash', () => {
    assert.deepEqual(programOrder(['b', 'a', 'c'], { a: 'DIRECT', b: 'DIRECT', c: 'WEAK' }), ['b', 'a', 'c']);
    assert.equal(EXPECTED_SHA, '459ac116450d47940ddbf5bace52936c827fecdecc8278a9c450f16c319af538');
    assert.equal(PARAMS.model, 'hy3');
    assert.equal(PARAMS.temperature, 0);
    assert.equal(PARAMS.thinking.type, 'disabled');
    const message = JSON.stringify({ query: '样例', candidates: [{ id: 'a', title: '甲', brand: '南', model: 'M', tags: '一', intro: '简介' }] });
    assert.equal(inputSha(C1_SYSTEM_PROMPT, message), '85e79cd33e72c3cca0be9d94a4b20e431bb8bd9c89d24b9b8d199d37fb0274ce');
  });
});

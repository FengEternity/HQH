'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { handleVideoSearch } = require('../index');
const { DISPLAY_LIMIT, rrfOrder } = require('./c1Rank');

function item(id) {
  return {
    id,
    title: id,
    brandName: '示例',
    modelName: '',
    tags: [],
    intro: `${id}简介`,
    summary: `${id}简介`,
    coverFileId: '',
    brandId: 'b',
  };
}

function lanes() {
  const vectorLane = [];
  for (let index = 1; index <= 16; index += 1) vectorLane.push(item(`v${String(index).padStart(2, '0')}`));
  return {
    keywordLane: [item('v01'), item('kw')],
    vectorLane,
  };
}

function deps(extra) {
  const modelCalls = [];
  return {
    modelCalls,
    ports: Object.assign({
      checkText: async () => {},
      emit: async () => {},
      now: () => 1000,
      model: 'hy3',
      callSearch: async () => Object.assign({ ok: true, notice: '' }, lanes()),
      findVideos: async () => [item('seen-card')],
    }, extra, {
      client: { chat: extra.recallChat },
    }),
  };
}

describe('handleVideoSearch', () => {
  it('returns the C1 order after one rating call', async () => {
    const { ports, modelCalls } = deps({
      recallChat: async ({ messages }) => {
        modelCalls.push('recall');
        if (!messages.some((row) => row.role === 'tool')) {
          return { message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'find_videos', arguments: '{"query":"样例"}' } }] } };
        }
        return { message: { content: '["seen-card"]' } };
      },
      c1Chat: async (input) => {
        modelCalls.push('c1');
        const ids = JSON.parse(input.messages[1].content).candidates.map((row) => row.id);
        const ratings = Object.fromEntries(ids.map((id, index) => [id, index === 0 ? 'DIRECT' : 'UNRELATED']));
        return { message: { content: JSON.stringify({ ratings }) } };
      },
    });
    const result = await handleVideoSearch({ query: '样例查询' }, ports);
    assert.equal(result.ranking, 'c1');
    assert.equal(result.degrade, '');
    assert.equal(result.items[0].id, 'kw');
    assert.equal(result.items.some((row) => row.id === 'seen-card'), true);
    assert.ok(result.items.length <= DISPLAY_LIMIT);
    assert.equal(modelCalls.filter((name) => name === 'c1').length, 1);
    assert.equal(modelCalls.filter((name) => name === 'recall').length, 2);
  });

  it('sends only the keyword and vector lanes to C1 when recall times out after seeing a card', async () => {
    let c1Ids = [];
    const { ports, modelCalls } = deps({
      recallChat: async ({ messages }) => {
        modelCalls.push('recall');
        if (!messages.some((row) => row.role === 'tool')) {
          return { message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'find_videos', arguments: '{"query":"样例"}' } }] } };
        }
        const error = new Error('TIMEOUT');
        error.code = 'TIMEOUT';
        throw error;
      },
      c1Chat: async (input) => {
        modelCalls.push('c1');
        c1Ids = JSON.parse(input.messages[1].content).candidates.map((row) => row.id);
        const ratings = Object.fromEntries(c1Ids.map((id) => [id, 'PARTIAL']));
        return { message: { content: JSON.stringify({ ratings }) } };
      },
    });
    const result = await handleVideoSearch({ query: '样例查询' }, ports);
    assert.equal(result.ranking, 'c1');
    assert.equal(result.degrade, '');
    assert.equal(c1Ids.includes('seen-card'), false);
    assert.deepEqual(result.items.map((row) => row.id), c1Ids.slice(0, DISPLAY_LIMIT));
    assert.equal(modelCalls.filter((name) => name === 'recall').length, 2);
    assert.equal(modelCalls.filter((name) => name === 'c1').length, 1);
  });

  it('returns the legal RRF top 15 when C1 fails', async () => {
    const { ports, modelCalls } = deps({
      recallChat: async ({ messages }) => {
        modelCalls.push('recall');
        if (!messages.some((row) => row.role === 'tool')) {
          return { message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'find_videos', arguments: '{"query":"样例"}' } }] } };
        }
        return { message: { content: '["seen-card"]' } };
      },
      c1Chat: async () => {
        modelCalls.push('c1');
        const error = new Error('TIMEOUT');
        error.code = 'TIMEOUT';
        throw error;
      },
    });
    const result = await handleVideoSearch({ query: '样例查询' }, ports);
    const lane = lanes();
    const expected = rrfOrder({
      keywordLane: lane.keywordLane,
      vectorLane: lane.vectorLane,
      acceptedIds: ['seen-card'],
      confirmed: true,
    }).slice(0, DISPLAY_LIMIT);
    assert.equal(result.ranking, 'rrf');
    assert.equal(result.degrade, 'TIMEOUT');
    assert.equal(result.items.length, DISPLAY_LIMIT);
    assert.deepEqual(result.items.map((row) => row.id), expected);
    assert.equal(modelCalls.filter((name) => name === 'c1').length, 1);
    assert.equal(modelCalls.filter((name) => name === 'recall').length, 2);
  });
});

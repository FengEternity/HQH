'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { confirmFinalList, mergeThreeLaneItems, parseProposedIds, runVideoSearchLoop } = require('./videoSearchLane');

describe('parseProposedIds', () => {
  it('reads a json array and drops duplicates', () => {
    assert.deepEqual(parseProposedIds('找到这些：["cors", "rtk", "cors"]'), ['cors', 'rtk']);
    assert.deepEqual(parseProposedIds('cors\nrtk'), ['cors', 'rtk']);
    assert.deepEqual(parseProposedIds(''), []);
  });
});

describe('mergeThreeLaneItems', () => {
  const keywordItems = [{ type: 'video', id: 'kw', title: '关键词' }];
  const semanticOnlyItems = [{ type: 'video', id: 'rag', title: '语义' }];
  const cardById = {
    llm: { id: 'llm', title: '模型找的', brandName: '南方', brandId: 'b1', modelName: '', tags: [], summary: 's', coverFileId: 'cloud://c' },
  };

  it('keeps only proposed ids the tool returned, in order', () => {
    const items = mergeThreeLaneItems({
      keywordItems,
      proposedIds: ['missing', 'llm', 'kw'],
      cardById,
      semanticOnlyItems,
    });
    assert.deepEqual(items.map((item) => item.id), ['kw', 'llm', 'rag']);
    assert.equal(items[1].coverFileId, 'cloud://c');
    assert.equal(items[1].type, 'video');
  });
});

describe('runVideoSearchLoop', () => {
  const card = { id: 'cors', title: '南方CORS设置', brandName: '南方', brandId: 'b1', modelName: '', tags: [], summary: 's', coverFileId: '' };

  it('rewrites once, calls the tool, and finishes with the proposed ids', async () => {
    const seen = [];
    const steps = [];
    const result = await runVideoSearchLoop({
      model: 'hy3',
      query: '怎么设置账号',
      now: () => 0,
      budgetMs: 20000,
      maxCalls: 3,
      onStep: async (step) => { steps.push(`${step.key}:${step.state}:${step.detail || ''}`); },
      findVideos: async (query) => { seen.push(query); return [card]; },
      chat: async ({ messages, tool_choice }) => {
        const toolTurns = messages.filter((m) => m.role === 'tool').length;
        if (toolTurns === 0) {
          return { message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'find_videos', arguments: '{"query":"账号设置"}' } }] } };
        }
        assert.equal(tool_choice, 'auto');
        return { message: { role: 'assistant', content: '["cors"]' } };
      },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(seen, ['账号设置']);
    assert.deepEqual(result.calls, ['账号设置']);
    assert.deepEqual(result.proposedIds, ['cors']);
    assert.ok(result.cardById.cors);
    assert.deepEqual(steps, [
      'understand:running:',
      'understand:done:',
      'find:账号设置:running:',
      'find:账号设置:done:找到 1 条',
      'pick:running:',
      'understand:done:',
      'pick:done:1 条',
    ]);
  });

  it('does not put cards already seen into the recall list when picking fails', async () => {
    let calls = 0;
    const result = await runVideoSearchLoop({
      model: 'hy3',
      query: '怎么设置账号',
      now: () => 0,
      budgetMs: 20000,
      maxCalls: 3,
      findVideos: async () => [card],
      chat: async () => {
        calls += 1;
        if (calls === 1) {
          return { message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'find_videos', arguments: '{"query":"账号设置"}' } }] } };
        }
        const error = new Error('TIMEOUT');
        error.code = 'TIMEOUT';
        throw error;
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'TIMEOUT');
    assert.deepEqual(result.acceptedIds, []);
    assert.deepEqual(result.proposedIds, []);
    assert.equal(result.confirmed, false);
    assert.ok(result.cardById.cors);
  });

  it('fails closed when the model throws', async () => {
    const result = await runVideoSearchLoop({
      model: 'hy3',
      query: '怎么设置账号',
      now: () => 0,
      budgetMs: 20000,
      maxCalls: 3,
      findVideos: async () => [],
      chat: async () => { const e = new Error('UNAVAILABLE'); e.code = 'UNAVAILABLE'; throw e; },
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'UNAVAILABLE');
    assert.deepEqual(result.proposedIds, []);
  });

  it('forces the model to wrap up after the third tool call', async () => {
    const choices = [];
    const result = await runVideoSearchLoop({
      model: 'hy3',
      query: '怎么设置账号',
      now: () => 0,
      budgetMs: 20000,
      maxCalls: 3,
      findVideos: async () => [card],
      chat: async ({ tool_choice }) => {
        choices.push(tool_choice);
        if (choices.length <= 3) {
          return { message: { role: 'assistant', content: '', tool_calls: [{ id: 'c' + choices.length, type: 'function', function: { name: 'find_videos', arguments: '{"query":"q' + choices.length + '"}' } }] } };
        }
        assert.equal(tool_choice, 'none');
        return { message: { role: 'assistant', content: '["cors"]' } };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.calls.length, 3);
    assert.equal(choices[3], 'none');
    assert.deepEqual(result.acceptedIds, ['cors']);
  });

  it('executes only the first three tool queries from one turn and marks the fourth as not run', async () => {
    const executed = [];
    let missed;
    let emptyHit;
    await runVideoSearchLoop({
      model: 'hy3',
      query: '怎么设置账号',
      now: () => 0,
      budgetMs: 20000,
      maxCalls: 3,
      findVideos: async (query) => {
        executed.push(query);
        return [];
      },
      chat: async ({ messages }) => {
        const tools = messages.filter((row) => row.role === 'tool');
        if (!tools.length) {
          return {
            message: {
              tool_calls: ['甲', '乙', '丙', '丁'].map((query, index) => ({
                id: `c${index + 1}`,
                type: 'function',
                function: { name: 'find_videos', arguments: JSON.stringify({ query }) },
              })),
            },
          };
        }
        emptyHit = JSON.parse(tools[0].content);
        missed = JSON.parse(tools[3].content);
        return { message: { content: '[]' } };
      },
    });
    assert.deepEqual(executed, ['甲', '乙', '丙']);
    assert.deepEqual(emptyHit, { cards: [] });
    assert.equal(emptyHit.executed, undefined);
    assert.equal(missed.executed, false);
    assert.equal(missed.budget_exhausted, true);
    assert.deepEqual(missed.cards, []);
    assert.equal(missed.message, '工具调用次数已达上限，这次调用没有执行。');
  });
});

function evalConfirm(text, cardById) {
  const raw = String(text || '').trim();
  const objectAt = raw.indexOf('{');
  const arrayAt = raw.indexOf('[');
  let parsed = null;
  if (objectAt >= 0 || arrayAt >= 0) {
    const objectFirst = objectAt >= 0 && (arrayAt < 0 || objectAt < arrayAt);
    const start = objectFirst ? objectAt : arrayAt;
    const end = objectFirst ? raw.lastIndexOf('}') : raw.lastIndexOf(']');
    if (end > start) {
      try {
        parsed = JSON.parse(raw.slice(start, end + 1));
      } catch (error) {
        parsed = null;
      }
    }
  }
  if (!Array.isArray(parsed)) return { confirmed: false, acceptedIds: [], reason: 'FINAL_FORMAT' };
  const ids = parsed.map((value) => String(value || '').trim());
  if (!ids.length) return { confirmed: true, acceptedIds: [], reason: 'OK_EMPTY' };
  if (ids.some((id) => !(cardById || {})[id])) return { confirmed: false, acceptedIds: [], reason: 'INVALID_IDS' };
  return { confirmed: true, acceptedIds: ids, reason: 'OK_NONEMPTY' };
}

describe('recall confirmation matches the frozen eval rules', () => {
  const card = { id: 'cors', title: '账号设置', brandName: '南方', brandId: 'b1', modelName: '', tags: [], summary: 's', coverFileId: 'cloud://c' };
  const cards = { v1: { id: 'v1' } };
  const texts = ['["v1"]', '[]', '{"ids":["v1"]}', '["missing"]', '不是名单'];

  it('uses the same final-list decision for each text', () => {
    for (const text of texts) {
      assert.deepEqual(confirmFinalList(text, cards), evalConfirm(text, cards));
    }
    assert.equal(confirmFinalList('{"ids":["v1"]}', cards).confirmed, false);
  });

  it('treats structured calls, markup, empty lists, unknown ids, timeout and format failure the same way', async () => {
    const markup = '<tool_call:1>find_videos<tool_sep:1><arg_key:1>query</arg_key:1><arg_value:1>账号设置</arg_value:1></tool_call:1>';
    const base = {
      model: 'hy3',
      query: '怎么设置账号',
      now: () => 0,
      budgetMs: 20000,
      maxCalls: 3,
      findVideos: async () => [card],
    };
    const structured = await runVideoSearchLoop(Object.assign({}, base, {
      chat: async ({ messages }) => {
        if (!messages.some((item) => item.role === 'tool')) {
          return { message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'find_videos', arguments: '{"query":"账号设置"}' } }] } };
        }
        return { message: { content: '["cors"]' } };
      },
    }));
    const fromMarkup = await runVideoSearchLoop(Object.assign({}, base, {
      chat: async ({ messages }) => {
        if (!messages.some((item) => item.role === 'tool')) return { message: { content: markup } };
        return { message: { content: '["cors"]' } };
      },
    }));
    const empty = await runVideoSearchLoop(Object.assign({}, base, {
      chat: async ({ messages }) => (messages.some((item) => item.role === 'tool')
        ? { message: { content: '[]' } }
        : { message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'find_videos', arguments: '{"query":"账号设置"}' } }] } }),
    }));
    const unknown = await runVideoSearchLoop(Object.assign({}, base, {
      chat: async ({ messages }) => (messages.some((item) => item.role === 'tool')
        ? { message: { content: '["missing"]' } }
        : { message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'find_videos', arguments: '{"query":"账号设置"}' } }] } }),
    }));
    const timedOut = await runVideoSearchLoop(Object.assign({}, base, {
      chat: async ({ messages }) => {
        if (!messages.some((item) => item.role === 'tool')) {
          return { message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'find_videos', arguments: '{"query":"账号设置"}' } }] } };
        }
        const error = new Error('TIMEOUT');
        error.code = 'TIMEOUT';
        throw error;
      },
    }));
    const wrapped = await runVideoSearchLoop(Object.assign({}, base, {
      chat: async ({ messages }) => (messages.some((item) => item.role === 'tool')
        ? { message: { content: '{"ids":["cors"]}' } }
        : { message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'find_videos', arguments: '{"query":"账号设置"}' } }] } }),
    }));
    assert.deepEqual(structured.acceptedIds, ['cors']);
    assert.deepEqual(fromMarkup.acceptedIds, ['cors']);
    assert.deepEqual(empty.acceptedIds, []);
    assert.equal(empty.confirmed, true);
    assert.deepEqual(unknown.acceptedIds, []);
    assert.equal(unknown.reason, 'INVALID_IDS');
    assert.deepEqual(timedOut.acceptedIds, []);
    assert.equal(timedOut.cardById.cors.id, 'cors');
    assert.deepEqual(wrapped.acceptedIds, []);
    assert.equal(wrapped.reason, 'FINAL_FORMAT');
    assert.ok(wrapped.cardById.cors);
  });
});

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { parseHy3ToolMarkup, rerankSchema, rerankSchemaWithUniqueItems } = require('./hybrid-hy3-message');
const { chooseRerankFormat } = require('./hybrid-format-probe');
const { classifyFinalArray, RERANK_PROMPT_SHA256, RERANK_PROMPT_VERSION, RERANK_SYSTEM } = require('./hybrid-llm');
const crypto = require('crypto');
const { runEvalRecall } = require('./hybrid-recall-loop');
const { rerankWithConstraint } = require('./hybrid-rerank-fix');

const MARKUP = [
  '<tool_calls:6124c78e>',
  '<tool_call:6124c78e>find_videos<tool_sep:6124c78e>',
  '<arg_key:6124c78e>query</arg_key:6124c78e>',
  '<arg_value:6124c78e>配准</arg_value:6124c78e>',
  '</tool_call:6124c78e>',
  '</tool_calls:6124c78e>',
].join('\n');

describe('hy3 工具调用正文', () => {
  it('把完整标记还原成带编号的 find_videos 调用', () => {
    const calls = parseHy3ToolMarkup(MARKUP);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].id, 'markup-1');
    assert.equal(JSON.parse(calls[0].function.arguments).query, '配准');
  });

  it('未闭合的标记不算最终编号', async () => {
    const result = await runEvalRecall({
      chat: async () => ({ message: { content: '<tool_calls:6124c78e>\n<tool_call:6124c78e>find_videos' }, finish_reason: 'stop' }),
      model: 'hy3',
      query: '校正',
      findVideos: async () => [],
      now: () => 0,
      budgetMs: 20000,
      maxCalls: 3,
    });
    assert.equal(result.reason, 'TOOL_ERROR');
    assert.notEqual(result.reason, 'FINAL_FORMAT');
  });
});

describe('主动召回循环', () => {
  it('先执行正文里的工具调用，循环结束后才解析 JSON', async () => {
    const seen = [];
    const result = await runEvalRecall({
      chat: async ({ messages }) => {
        seen.push(messages[messages.length - 1].role);
        if (seen.length === 1) return { message: { content: MARKUP }, finish_reason: 'stop', usage: { input: 3, output: 2 } };
        assert.equal(messages.some((message) => message.role === 'tool' && message.tool_call_id === 'markup-1'), true);
        return { message: { content: '["video-a"]' }, finish_reason: 'stop', usage: { input: 4, output: 1 } };
      },
      model: 'hy3',
      query: '校正',
      findVideos: async (query) => {
        assert.equal(query, '配准');
        return [{ id: 'video-a', title: '甲' }];
      },
      now: () => 0,
      budgetMs: 20000,
      maxCalls: 3,
    });
    assert.equal(result.status, 'OK');
    assert.deepEqual(result.proposedIds, ['video-a']);
    assert.deepEqual(result.calls, ['配准']);
  });

  it('超时保持为超时，不记成最终格式错误', async () => {
    const result = await runEvalRecall({
      chat: async () => {
        const error = new Error('TIMEOUT');
        error.code = 'TIMEOUT';
        throw error;
      },
      model: 'hy3',
      query: '放样',
      findVideos: async () => [],
      now: () => 0,
      budgetMs: 20000,
      maxCalls: 3,
    });
    assert.equal(result.reason, 'TIMEOUT');
    assert.equal(result.stages[0].phase, 'model_request');
    assert.equal(typeof result.stages[0].latency_ms, 'number');
  });

  it('一次返回 4 个工具调用时，第 4 个得到预算耗尽响应', async () => {
    const executed = [];
    const result = await runEvalRecall({
      chat: async ({ messages }) => {
        const assistant = messages.filter((message) => message.role === 'assistant');
        if (!assistant.length) {
          return {
            message: {
              content: '',
              tool_calls: ['a', 'b', 'c', 'd'].map((id) => ({
                id,
                type: 'function',
                function: { name: 'find_videos', arguments: JSON.stringify({ query: id }) },
              })),
            },
            finish_reason: 'tool_calls',
            usage: { input: 4, output: 4 },
          };
        }
        const tools = messages.filter((message) => message.role === 'tool');
        assert.deepEqual(tools.map((message) => message.tool_call_id), ['a', 'b', 'c', 'd']);
        assert.equal(JSON.parse(tools[3].content).budget_exhausted, true);
        return { message: { content: '["video-a"]' }, finish_reason: 'stop', usage: { input: 5, output: 1 } };
      },
      model: 'hy3',
      query: '点测量',
      findVideos: async (query) => {
        executed.push(query);
        return query === 'a' ? [{ id: 'video-a', title: '甲' }] : [];
      },
      now: () => 0,
      budgetMs: 20000,
      maxCalls: 3,
    });
    assert.deepEqual(executed, ['a', 'b', 'c']);
    assert.equal(result.reason, 'OK_NONEMPTY');
    assert.deepEqual(result.protocol.unanswered, []);
    assert.equal(result.tool_calls[3].reason, 'BUDGET_EXHAUSTED');
  });

  it('合法空数组记为正常完成', async () => {
    const result = await runEvalRecall({
      chat: async () => ({ message: { content: '[]' }, finish_reason: 'stop', usage: { input: 2, output: 1 } }),
      model: 'hy3',
      query: '交会',
      findVideos: async () => [],
      now: () => 0,
      budgetMs: 20000,
      maxCalls: 3,
    });
    assert.equal(result.status, 'OK');
    assert.equal(result.reason, 'OK_EMPTY');
    assert.deepEqual(result.proposedIds, []);
  });

  it('卡片外编号单独记为无效编号', async () => {
    const result = await runEvalRecall({
      chat: async () => ({ message: { content: '["missing"]' }, finish_reason: 'stop', usage: { input: 2, output: 2 } }),
      model: 'hy3',
      query: '交会',
      findVideos: async () => [{ id: 'video-a', title: '甲' }],
      now: () => 0,
      budgetMs: 20000,
      maxCalls: 3,
    });
    assert.equal(result.status, 'FAILED');
    assert.equal(result.reason, 'INVALID_IDS');
    assert.deepEqual(result.proposedIds, ['missing']);
  });
});

describe('重排序约束', () => {
  it('格式修正后仍然不合法时不补编号', async () => {
    const replies = [
      { message: { content: '{"order":["a"]}' }, finish_reason: 'stop', usage: { input: 5, output: 2 } },
      { message: { content: '{"order":["a","a"]}' }, finish_reason: 'stop', usage: { input: 6, output: 2 } },
    ];
    const formats = [];
    const result = await rerankWithConstraint({
      chat: async (input) => {
        formats.push(input.response_format);
        return replies.shift();
      },
      model: 'hy3',
      queryText: '点测量',
      candidates: [{ id: 'a' }, { id: 'b' }],
    });
    assert.equal(result.status, 'FAILED');
    assert.equal(result.reason, 'FINAL_FORMAT');
    assert.deepEqual(result.order, []);
    assert.equal(result.call_count, 2);
    assert.equal(result.prompt_version, 'rerank-v2');
    assert.equal(result.prompt_sha256, RERANK_PROMPT_SHA256);
    assert.equal(result.system_prompt, RERANK_SYSTEM);
    assert.deepEqual(formats, [undefined, undefined]);
  });
});

describe('重排序提示词版本', () => {
  it('记录 v2 原文的哈希', () => {
    assert.equal(RERANK_PROMPT_VERSION, 'rerank-v2');
    assert.equal(crypto.createHash('sha256').update(RERANK_SYSTEM).digest('hex'), RERANK_PROMPT_SHA256);
    assert.equal(RERANK_SYSTEM.startsWith('你是测量仪器讲解视频的相关性重排序器。'), true);
    assert.equal(RERANK_SYSTEM.endsWith('`{"order":[]}`'), true);
  });
});

describe('最终编号分类', () => {
  it('空数组、有效编号和卡片外编号分开', () => {
    assert.equal(classifyFinalArray([], { a: {} }).reason, 'OK_EMPTY');
    assert.equal(classifyFinalArray(['a'], { a: {} }).reason, 'OK_NONEMPTY');
    assert.equal(classifyFinalArray(['missing'], { a: {} }).reason, 'INVALID_IDS');
  });
});

describe('重排序格式', () => {
  it('实际使用的 Schema 不含 uniqueItems', () => {
    assert.equal(JSON.stringify(rerankSchema(['a', 'b'])).includes('uniqueItems'), false);
    assert.equal(JSON.stringify(rerankSchemaWithUniqueItems(['a', 'b'])).includes('uniqueItems'), true);
  });

  it('只采用探测通过的格式', () => {
    assert.equal(chooseRerankFormat([
      { name: 'schema_unique_2', accepted: false },
      { name: 'schema_enum_23', accepted: true },
    ]), 'json_schema');
    assert.equal(chooseRerankFormat([
      { name: 'schema_enum_23', accepted: false },
      { name: 'json_object', accepted: true },
    ]), 'json_object');
    assert.equal(chooseRerankFormat([
      { name: 'schema_enum_23', accepted: false },
      { name: 'json_object', accepted: false },
    ]), 'prompt');
  });
});

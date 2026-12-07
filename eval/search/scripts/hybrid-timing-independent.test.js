'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { openLedger } = require('./hybrid-timing-ledger');
const { auditRetryClosed, FULL_LIMITS, FULL_QUERY_IDS, FULL_RECALL_TOTAL, measureOne, summarize } = require('./hybrid-timing-independent');
const { loadTables } = require('./rag-baseline');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function context() {
  const video = {
    _id: 'v1',
    title: '全站仪',
    intro: '简介',
    tags: ['测量'],
    brandName: '品牌',
    modelName: '型号',
    transcript: '',
    publishedAt: 10,
  };
  return {
    model: 'hy3',
    synonyms: [],
    videos: [video],
    videosById: new Map([[video._id, video]]),
    chunks: [],
    gold: new Map(),
    systemPrompt: 'frozen',
  };
}

function query() {
  return { query_id: 'Q001', query: '全站仪', expected_match: 'Yes' };
}

function limits(extra) {
  return Object.assign({
    embed: 48,
    recall_A: 36,
    recall_C1: 36,
    recall_C2: 36,
    b_rerank: 12,
    c1_rerank: 12,
    c2: 12,
  }, extra);
}

function ledgerFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hqh-indep-')), 'attempt-ledger.json');
}

test('重试审计确认嵌入、hy3 和主动召回都是单次请求', () => {
  const audit = auditRetryClosed();
  assert.deepEqual(audit.problems, []);
  assert.equal(audit.http_auto_retry, false);
});

test('四套入口各自冷嵌入，外层墙钟短于阶段耗时之和', async () => {
  const file = ledgerFile();
  const ledger = openLedger(file, limits());
  let embeds = 0;
  const measured = await measureOne({
    architecture: 'A',
    query: query(),
    context: context(),
    ledger,
    keywordRank: async () => {
      await sleep(40);
      return [];
    },
    embed: async () => {
      embeds += 1;
      await sleep(80);
      return { ok: true, embedding: [1], usage: { input: null, total: null }, request_id: null };
    },
    rankCandidates: async () => [],
    hy3: async () => {
      await sleep(120);
      return { message: { content: '[]' }, usage: { input: 3, output: 1 }, model: 'hy3', finish_reason: 'stop' };
    },
  });
  const durations = measured.record.stage_intervals.reduce((sum, stage) => sum + stage.duration_ms, 0);
  assert.equal(embeds, 1);
  assert.equal(measured.record.outcome, 'empty');
  assert.ok(measured.record.independent_e2e_wall_ms >= 110);
  assert.ok(measured.record.independent_e2e_wall_ms < durations - 30);
  assert.ok(measured.record.stage_intervals.some((stage) => stage.name === 'query_embedding' && stage.start_ms >= 0));
});

test('四套独立入口不共用嵌入、召回和重排', async () => {
  const file = ledgerFile();
  const ledger = openLedger(file, limits());
  let embeds = 0;
  let recalls = 0;
  let reranks = 0;
  let bge = 0;
  const records = [];
  for (const architecture of ['A', 'B', 'C1', 'C2']) {
    const measured = await measureOne({
      architecture,
      query: query(),
      context: context(),
      ledger,
      keywordRank: () => [{ video_id: 'v1', rank: 1 }],
      embed: async () => {
        embeds += 1;
        return { ok: true, embedding: [1], usage: { input: 4, total: 4 }, request_id: `emb-${architecture}` };
      },
      rankCandidates: () => [],
      findVideos: async () => [{ id: 'v1', title: '全站仪' }],
      hy3: async (input) => {
        if (input.response_format) {
          reranks += 1;
          return { message: { content: JSON.stringify({ ratings: { v1: 'DIRECT' } }) }, usage: { input: 11, output: 2 }, model: 'hy3' };
        }
        recalls += 1;
        const sawTool = input.messages.some((message) => message.role === 'tool');
        if (!sawTool) {
          return {
            message: { tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'find_videos', arguments: '{"query":"全站仪"}' } }] },
            usage: { input: 9, output: 3 },
            model: 'hy3',
          };
        }
        return { message: { content: '["v1"]' }, usage: { input: 8, output: 2 }, model: 'hy3' };
      },
      bge: async () => {
        bge += 1;
        return { status: 200, json: { results: [{ index: 0, relevance_score: 0.4 }], meta: { tokens: { input_tokens: 15, output_tokens: 0 } } }, requestId: 'ti_sim' };
      },
    });
    assert.ok(measured.record, architecture);
    records.push(measured.record);
  }
  assert.equal(embeds, 4);
  assert.equal(recalls, 6);
  assert.equal(reranks, 2);
  assert.equal(bge, 1);
  assert.equal(ledger.used('embed'), 4);
  assert.equal(ledger.used('recall_A'), 2);
  assert.equal(ledger.used('recall_C1'), 2);
  assert.equal(ledger.used('recall_C2'), 2);
  assert.equal(ledger.used('b_rerank'), 1);
  assert.equal(ledger.used('c1_rerank'), 1);
  assert.equal(ledger.used('c2'), 1);
  const summary = summarize(records, ledger);
  assert.equal(summary.architectures.A.main.n, 1);
  assert.equal(summary.calls.recall_total, 6);
});

test('空池不发排序请求，超时和降级留在主统计', async () => {
  const file = ledgerFile();
  const ledger = openLedger(file, limits());
  const empty = await measureOne({
    architecture: 'B',
    query: query(),
    context: context(),
    ledger,
    keywordRank: () => [],
    embed: async () => ({ ok: true, embedding: [1], usage: { input: null, total: null }, request_id: null }),
    rankCandidates: () => [],
    hy3: async () => {
      throw new Error('empty pool must not call rerank');
    },
  });
  assert.equal(empty.record.outcome, 'empty');
  assert.equal(empty.record.rerank.status, 'NO_CANDIDATES');
  assert.equal(empty.record.rerank.call_count, 0);
  assert.equal(ledger.used('b_rerank'), 0);
  let timeouts = 0;
  const timed = await measureOne({
    architecture: 'A',
    query: { query_id: 'Q013', query: '全站仪' },
    context: context(),
    ledger,
    keywordRank: () => [{ video_id: 'v1', rank: 1 }],
    embed: async () => ({ ok: true, embedding: [1], usage: { input: null, total: null }, request_id: null }),
    rankCandidates: () => [],
    hy3: async () => {
      timeouts += 1;
      const error = new Error('TIMEOUT');
      error.code = 'TIMEOUT';
      throw error;
    },
  });
  assert.equal(timeouts, 1);
  assert.equal(timed.record.outcome, 'timeout');
  assert.equal(timed.record.included_in_main_percentile, true);
  assert.equal(ledger.attempts().filter((attempt) => attempt.kind === 'recall_A' && attempt.status === 'timeout').length, 1);
  let failedEmbeds = 0;
  const degraded = await measureOne({
    architecture: 'C2',
    query: { query_id: 'Q086', query: '全站仪' },
    context: context(),
    ledger,
    keywordRank: () => [{ video_id: 'v1', rank: 1 }],
    embed: async () => {
      failedEmbeds += 1;
      return { ok: false, error: 'embed_timeout', usage: { input: null, total: null }, request_id: null };
    },
    rankCandidates: () => [],
    hy3: async () => ({ message: { content: '[]' }, usage: { input: 2, output: 1 }, model: 'hy3' }),
    bge: async () => ({ status: 200, json: { results: [{ index: 0, relevance_score: 0.2 }], meta: { tokens: { input_tokens: 10, output_tokens: 0 } } }, requestId: 'ti_deg' }),
  });
  assert.equal(failedEmbeds, 1);
  assert.equal(degraded.record.outcome, 'degraded');
  assert.equal(degraded.record.rerank.call_count, 1);
  const summary = summarize([empty.record, timed.record, degraded.record], ledger);
  assert.equal(summary.architectures.A.main.n, 1);
  assert.deepEqual(summary.architectures.A.timeout_query_ids, ['Q013']);
});

test('预算耗尽不再发出，失败嵌入也不自动再试', async () => {
  const file = ledgerFile();
  const ledger = openLedger(file, limits({ embed: 1 }));
  let embeds = 0;
  const embed = async () => {
    embeds += 1;
    return { ok: false, error: 'embed_timeout', usage: { input: null, total: null }, request_id: null };
  };
  const first = await measureOne({
    architecture: 'A',
    query: query(),
    context: context(),
    ledger,
    keywordRank: () => [],
    embed,
    rankCandidates: () => [],
    hy3: async () => ({ message: { content: '[]' }, usage: { input: 1, output: 1 }, model: 'hy3' }),
  });
  const second = await measureOne({
    architecture: 'B',
    query: query(),
    context: context(),
    ledger,
    keywordRank: () => [],
    embed,
    rankCandidates: () => [],
  });
  assert.equal(embeds, 1);
  assert.equal(first.record.outcome, 'degraded');
  assert.equal(second.stop, 'budget_exhausted');
  assert.equal(ledger.used('embed'), 1);
});

test('发出后中断再打开标为待核，续跑不重复发送', async () => {
  const file = ledgerFile();
  const first = openLedger(file, limits());
  await assert.rejects(() => measureOne({
    architecture: 'B',
    query: query(),
    context: context(),
    ledger: first,
    keywordRank: () => [],
    embed: async () => {
      throw new Error('process exit before finish');
    },
    rankCandidates: () => [],
  }));
  const second = openLedger(file, limits());
  assert.equal(second.attempts()[0].status, 'pending_verification');
  let embeds = 0;
  const resumed = await measureOne({
    architecture: 'B',
    query: query(),
    context: context(),
    ledger: second,
    keywordRank: () => [],
    embed: async () => {
      embeds += 1;
      return { ok: true, embedding: [1], usage: { input: null, total: null }, request_id: null };
    },
    rankCandidates: () => [],
    hy3: async () => ({ message: { content: '[]' }, usage: { input: 1, output: 1 }, model: 'hy3' }),
  });
  assert.equal(embeds, 0);
  assert.equal(resumed.stop, 'blocked');
  assert.equal(second.used('embed'), 1);
});

test('BGE 失败只发一次', async () => {
  const file = ledgerFile();
  const ledger = openLedger(file, limits());
  let calls = 0;
  const measured = await measureOne({
    architecture: 'C2',
    query: query(),
    context: context(),
    ledger,
    keywordRank: () => [{ video_id: 'v1', rank: 1 }],
    embed: async () => ({ ok: true, embedding: [1], usage: { input: null, total: null }, request_id: null }),
    rankCandidates: () => [],
    hy3: async () => ({ message: { content: '[]' }, usage: { input: 1, output: 1 }, model: 'hy3' }),
    bge: async () => {
      calls += 1;
      const error = new Error('timeout');
      error.code = 'TIMEOUT';
      throw error;
    },
  });
  assert.equal(calls, 1);
  assert.equal(measured.record.outcome, 'timeout');
  assert.equal(ledger.used('c2'), 1);
});

test('全量 120 条名单和硬上限与基准一致', () => {
  const ids = loadTables().queries.map((query) => query.query_id);
  assert.deepEqual(FULL_QUERY_IDS, ids);
  assert.equal(FULL_LIMITS.embed, 480);
  assert.equal(FULL_LIMITS.recall_A, 360);
  assert.equal(FULL_LIMITS.recall_C1, 360);
  assert.equal(FULL_LIMITS.recall_C2, 360);
  assert.equal(FULL_RECALL_TOTAL, 1080);
  assert.equal(FULL_LIMITS.b_rerank, 120);
  assert.equal(FULL_LIMITS.c1_rerank, 120);
  assert.equal(FULL_LIMITS.c2, 120);
  assert.equal(Math.min(119, Math.ceil(120 * 0.95) - 1), 113);
});

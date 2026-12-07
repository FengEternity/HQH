'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { openLedger } = require('./hybrid-timing-ledger');
const { runEvalRecall } = require('./hybrid-recall-loop');
const {
  HTTP_PER_RUN,
  bindChat,
  goalThreshold,
  judgeRun,
  nextStep,
  reproduce,
  schedule,
} = require('./hybrid-recall-retest');

test('达标档使用保存的 float64', () => {
  const value = goalThreshold();
  assert.equal(value.toFixed(6), '0.518092');
  assert.equal(Buffer.from('3fe094360b3a6310', 'hex').readDoubleBE(0), value);
});

test('两轮按四条查询交错', () => {
  assert.deepEqual(schedule().map((item) => `${item.round}:${item.query_id}`), [
    '1:Q084', '1:Q093', '1:Q043', '1:Q075',
    '2:Q084', '2:Q093', '2:Q043', '2:Q075',
  ]);
});

test('单次运行第四次模型往返不发出', async () => {
  const file = path.join(os.tmpdir(), `hqh-retest-${Date.now()}.json`);
  const ledger = openLedger(file, { recall: 24 });
  let sent = 0;
  const chat = bindChat(ledger, { queryId: 'Q084', round: 1 }, async () => {
    sent += 1;
    return { message: { content: '', tool_calls: [{ id: `c${sent}`, type: 'function', function: { name: 'find_videos', arguments: '{"query":"边界"}' } }] }, usage: { input: 10, output: 2 } };
  });
  const result = await runEvalRecall({
    chat,
    model: 'hy3',
    query: '现场测完边界点',
    findVideos: async () => [{ id: '37138adf6aa0d81601adb32e7c46965d', title: '边界' }],
    now: () => 0,
    budgetMs: 20000,
    maxCalls: 3,
  });
  assert.equal(sent, HTTP_PER_RUN);
  assert.equal(result.reason, 'BUDGET');
  assert.equal(ledger.used('recall'), HTTP_PER_RUN);
  fs.rmSync(file, { force: true });
});

test('事后评价分开工具、模型和前 15', () => {
  const judged = judgeRun({
    goldRows: [{ video_id: 'v1', final_grade: 3 }, { video_id: 'v2', final_grade: 2 }, { video_id: 'old', final_grade: 2 }],
    referenceTop15: ['old'],
    order: ['v1', 'new'],
    toolCalls: [{ executed: true, cards: [{ id: 'v1' }] }],
    accepted: ['v1'],
    targets: [{ video_id: 'v1', grade: 3 }, { video_id: 'v2', grade: 2 }],
  });
  assert.equal(judged.targets[0].tool_found, true);
  assert.equal(judged.targets[0].model_selected, true);
  assert.equal(judged.targets[0].in_top15, true);
  assert.equal(judged.targets[1].tool_found, false);
  assert.deepEqual(judged.gained_relevant, ['v1']);
  assert.deepEqual(judged.displaced_relevant, ['old']);
  assert.deepEqual(judged.unlabeled, ['new']);
  const done = (queryId, videoId) => ({ query_id: queryId, reason: 'OK_NONEMPTY', targets: [{ video_id: videoId, tool_found: true, model_selected: true, in_top15: true }] });
  const runs = [
    { query_id: 'Q084', reason: 'TIMEOUT', targets: [{ video_id: '37138adf6aa0d81601adb32e7c46965d', tool_found: true, model_selected: false, in_top15: false }, { video_id: '37138adf6aa9037b02359ad1332f4c93', tool_found: true, model_selected: false, in_top15: false }] },
    { query_id: 'Q084', reason: 'OK_NONEMPTY', targets: [{ video_id: '37138adf6aa0d81601adb32e7c46965d', tool_found: true, model_selected: true, in_top15: true }, { video_id: '37138adf6aa9037b02359ad1332f4c93', tool_found: true, model_selected: true, in_top15: true }] },
    done('Q093', '345cf9926ab7981901c2db921d775eac'),
    done('Q093', '345cf9926ab7981901c2db921d775eac'),
    done('Q043', '2612439e6aa0d5df027dabba60e15ed6'),
    done('Q043', '2612439e6aa0d5df027dabba60e15ed6'),
    done('Q075', '2612439e6aa0d5df027dabba60e15ed6'),
    done('Q075', '2612439e6aa0d5df027dabba60e15ed6'),
  ];
  runs[2].targets.push({ video_id: 'c1dc89f26aa8fdd30319553f692b1e89', tool_found: true, model_selected: true, in_top15: true });
  runs[3].targets.push({ video_id: 'c1dc89f26aa8fdd30319553f692b1e89', tool_found: true, model_selected: true, in_top15: true });
  assert.match(nextStep(runs), /预留时间/);
});

test('复现次数按进入前 15 计数', () => {
  const runs = [
    { query_id: 'Q043', targets: [{ video_id: '2612439e6aa0d5df027dabba60e15ed6', in_top15: true }] },
    { query_id: 'Q043', targets: [{ video_id: '2612439e6aa0d5df027dabba60e15ed6', in_top15: false }] },
    { query_id: 'Q075', targets: [{ video_id: '2612439e6aa0d5df027dabba60e15ed6', in_top15: false }] },
    { query_id: 'Q075', targets: [{ video_id: '2612439e6aa0d5df027dabba60e15ed6', in_top15: false }] },
    { query_id: 'Q084', targets: [{ video_id: '37138adf6aa0d81601adb32e7c46965d', in_top15: true }, { video_id: '37138adf6aa9037b02359ad1332f4c93', in_top15: true }] },
    { query_id: 'Q084', targets: [{ video_id: '37138adf6aa0d81601adb32e7c46965d', in_top15: true }, { video_id: '37138adf6aa9037b02359ad1332f4c93', in_top15: true }] },
    { query_id: 'Q093', targets: [{ video_id: '345cf9926ab7981901c2db921d775eac', in_top15: true }, { video_id: 'c1dc89f26aa8fdd30319553f692b1e89', in_top15: false }] },
    { query_id: 'Q093', targets: [{ video_id: '345cf9926ab7981901c2db921d775eac', in_top15: true }, { video_id: 'c1dc89f26aa8fdd30319553f692b1e89', in_top15: true }] },
  ];
  const labels = Object.fromEntries(reproduce(runs).map((row) => [`${row.query_id}:${row.video_id.slice(0, 4)}`, row.label]));
  assert.equal(labels['Q043:2612'], '一次');
  assert.equal(labels['Q075:2612'], '零次');
  assert.equal(labels['Q084:3713'], '两次');
  assert.equal(labels['Q093:c1dc'], '一次');
});

'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { diffTops, judgment, loadPlan, pairLists, summarize } = require('./hybrid-timeout-collect');

test('固定名单是 12 条无匹配加 8 条有答案', () => {
  const plan = loadPlan();
  assert.equal(plan.planned.length, 20);
  assert.deepEqual(plan.planned.slice(0, 12), plan.noMatch);
  assert.deepEqual(plan.planned.slice(12), plan.yes);
  assert.equal(plan.planned.includes('Q084'), false);
});

test('只有超时才换回退名单', () => {
  const timeout = pairLists('TIMEOUT', [], [
    { executed: true, video_ids: ['a', 'c'] },
    { executed: true, video_ids: ['b'] },
  ]);
  assert.deepEqual(timeout.controlIds, []);
  assert.deepEqual(timeout.experimentIds, ['a', 'b', 'c']);
  const done = pairLists('OK_NONEMPTY', ['m'], [{ executed: true, video_ids: ['a'] }]);
  assert.deepEqual(done.controlIds, ['m']);
  assert.deepEqual(done.experimentIds, ['m']);
});

test('无匹配和有答案分母分开', () => {
  const runs = [
    { group: '无匹配', reason: 'TIMEOUT', card_count: 2, judged: { empty_to_nonempty: true, gained_relevant: [], displaced_relevant: [], new_unlabeled: ['x'], added_videos: ['x'], first_changed: true } },
    { group: '无匹配', reason: 'OK_EMPTY', card_count: 0, judged: { empty_to_nonempty: false, gained_relevant: [], displaced_relevant: [], new_unlabeled: [], added_videos: [], first_changed: false } },
    { group: '有答案', reason: 'TIMEOUT', card_count: 1, judged: { empty_to_nonempty: false, gained_relevant: ['r'], displaced_relevant: [], new_unlabeled: [], added_videos: ['r'], first_changed: true } },
  ];
  assert.equal(summarize(runs, '无匹配').queries, 2);
  assert.equal(summarize(runs, '无匹配').timeouts_with_cards, 1);
  assert.equal(summarize(runs, '有答案').gained_relevant, 1);
  const judged = diffTops(['old'], ['old', 'new'], ['old']);
  assert.deepEqual(judged.new_unlabeled, ['new']);
  assert.equal(judged.displaced_relevant.length, 0);
  assert.match(judgment({ timeouts: 0 }, { timeouts: 0 }), /没有实际超时/);
});

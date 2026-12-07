'use strict';

const assert = require('assert');
const {
  buildMessages,
  emptyLaneOrder,
  enteredConfirmation,
  prepareLocal,
  replayProblem,
  requestBody,
  sameCards,
  sendPlan,
  validateArm,
} = require('./hybrid-confirm-shorten');

const card = (id) => ({
  id,
  title: '标题',
  brandName: '品牌',
  brandId: '',
  modelName: '',
  tags: [],
  summary: '简介',
  coverFileId: '',
});
const calls = [
  { query: '坐标转换', cards: [card('2612439e6aa0d5df027dabba60e15ed6'), card('650815a96aafa5e500701ad512cf3789')] },
  { query: '施工坐标', cards: [card('025756256acc580f00a3e13243cce5c8')] },
  { query: '坐标换算', cards: [] },
];
const messages = buildMessages({
  queryId: 'Q075',
  round: 1,
  queryText: '施工坐标怎么转换？',
  calls,
});
assert.strictEqual(sameCards(messages.full, messages.short), true);
for (const arm of ['full', 'short']) {
  const problems = validateArm(requestBody(messages[arm]), { queryText: '施工坐标怎么转换？', calls });
  assert.deepStrictEqual(problems, []);
}
assert.notStrictEqual(
  requestBody(messages.full).messages.length,
  requestBody(messages.short).messages.length,
);
assert.strictEqual(JSON.stringify(requestBody(messages.full).tools), JSON.stringify(requestBody(messages.short).tools));
assert.strictEqual(requestBody(messages.full).tool_choice, 'none');

const withCover = [Object.assign(card('2612439e6aa0d5df027dabba60e15ed6'), {
  coverFileId: '37138adf6aa0d40101ad7e4d2b03b5e9',
})];
const covered = buildMessages({
  queryId: 'Q075',
  round: 1,
  queryText: '施工坐标怎么转换？',
  calls: [
    { query: '坐标转换', cards: withCover },
    { query: '施工坐标', cards: [] },
    { query: '坐标换算', cards: [] },
  ],
});
assert.deepStrictEqual(validateArm(requestBody(covered.full), {
  queryText: '施工坐标怎么转换？',
  calls: covered.full ? [
    { query: '坐标转换', cards: withCover },
    { query: '施工坐标', cards: [] },
    { query: '坐标换算', cards: [] },
  ] : [],
}), []);
const leaked = buildMessages({
  queryId: 'Q075',
  round: 1,
  queryText: '施工坐标怎么转换？ bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  calls: [{ query: '坐标转换', cards: [card('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')] }],
});
assert.ok(validateArm(requestBody(leaked.full), {
  queryText: '施工坐标怎么转换？ bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  calls: [{ query: '坐标转换', cards: [card('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')] }],
}).some((item) => item.includes('卡片以外')));

assert.strictEqual(replayProblem(
  [{ query: '坐标转换', executed: true, video_ids: ['a'] }],
  [{ query: '坐标转换', executed: true, cards: [{ id: 'b' }] }],
).includes('顺序'), true);
assert.strictEqual(replayProblem(
  [{ query: '坐标转换', executed: true, video_ids: ['a'] }],
  [{ query: '坐标转换', executed: true, cards: [{ id: 'a' }] }],
), '');

assert.strictEqual(enteredConfirmation({
  turns: [{ turn: 1, outcome: 'OK' }, { turn: 2, remaining_ms: 14538, outcome: 'TIMEOUT' }],
  tool_queries: [{ executed: true }, { executed: true }, { executed: true }],
}), true);
assert.strictEqual(enteredConfirmation({
  turns: [{ turn: 1, outcome: 'OK' }, { turn: 2, remaining_ms: 13997, outcome: 'OK' }],
  tool_queries: [{ executed: true }, { executed: false }, { executed: true }],
}), false);

const pack = prepareLocal();
assert.deepStrictEqual(emptyLaneOrder(pack, 'Q075'), []);
assert.deepStrictEqual(emptyLaneOrder(pack, 'Q043'), []);
const plan = sendPlan([
  { queryId: 'Q075', round: 1 },
  { queryId: 'Q075', round: 2 },
  { queryId: 'Q043', round: 2 },
]);
assert.deepStrictEqual(plan.map((step) => `${step.query_id}-r${step.round}:${step.arm}`), [
  'Q075-r1:full',
  'Q075-r1:short',
  'Q075-r2:short',
  'Q075-r2:full',
  'Q043-r2:full',
  'Q043-r2:short',
]);

console.log('ok');

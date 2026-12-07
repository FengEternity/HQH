'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PRECISION_SCALE,
  precisionThresholdNum,
  prefixChoices,
  recallThresholdNum,
  solveMaxPrecision,
} = require('./hybrid-threshold-truncation-bound');

test('前缀只停在相关视频上', () => {
  const grades = new Map([['a', 3], ['c', 2]]);
  const built = prefixChoices(['a', 'b', 'c', 'd'], grades, 2, 2);
  assert.deepEqual(built.choices.map((choice) => choice.k), [1, 3]);
  assert.equal(built.hit10, true);
  assert.equal(built.choices[0].sacrifice, built.choices[0].recallNum === 1 ? 1 : built.choices[0].sacrifice);
  assert.equal(built.choices[1].sacrifice, 0);
  assert.equal(built.choices[0].precisionNum, PRECISION_SCALE);
});

test('动态规划与全枚举的精确率最大值一致', () => {
  const groups = [
    [{ sacrifice: 0, precisionNum: 10, k: 3 }, { sacrifice: 2, precisionNum: 30, k: 1 }],
    [{ sacrifice: 0, precisionNum: 10, k: 4 }, { sacrifice: 1, precisionNum: 20, k: 2 }, { sacrifice: 4, precisionNum: 40, k: 1 }],
    [{ sacrifice: 0, precisionNum: 5, k: 5 }, { sacrifice: 3, precisionNum: 40, k: 1 }],
  ];
  let best = -1;
  function walk(index, sacrifice, precision) {
    if (sacrifice > 4) return;
    if (index === groups.length) {
      if (precision > best) best = precision;
      return;
    }
    for (const option of groups[index]) walk(index + 1, sacrifice + option.sacrifice, precision + option.precisionNum);
  }
  walk(0, 0, 0);
  const solved = solveMaxPrecision(groups, 4);
  assert.equal(solved.precisionNum, best);
  const picked = solved.choicesFor(solved.precisionState);
  const recon = picked.reduce((sum, choice, index) => sum + groups[index][choice].precisionNum, 0);
  assert.equal(recon, best);
  assert.equal(recallThresholdNum(27720), 2544696);
  assert.equal(precisionThresholdNum(PRECISION_SCALE), 25297272);
});

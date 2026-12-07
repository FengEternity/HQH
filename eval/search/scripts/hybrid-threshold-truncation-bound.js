'use strict';

const fs = require('fs');
const path = require('path');
const { loadTables } = require('./rag-baseline');
const { scoreArm } = require('./hybrid-official-common');

const DATA = path.join(__dirname, '../datasets/120data');
const HYBRID = path.join(DATA, 'hybrid');
const OUT_DIR = path.join(HYBRID, 'threshold-truncation-bound');
const ARMS = ['A', 'C1', 'C2'];
const EXPECTED = {
  A: { recall: '0.850977', precision: '0.554416' },
  C1: { recall: '0.855916', precision: '0.556268' },
  C2: { recall: '0.854758', precision: '0.556268' },
};
const RECALL_FLOOR = 0.85;
const PRECISION_GOAL = 0.65;
const PRECISION_SCALE = 360360;

function fixed(value) {
  return value == null || !Number.isFinite(value) ? '' : Number(value).toFixed(6);
}

function mean(values) {
  const nums = (values || []).filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (!nums.length) return null;
  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

function gcd(left, right) {
  let a = Math.abs(left);
  let b = Math.abs(right);
  while (b) {
    const next = a % b;
    a = b;
    b = next;
  }
  return a;
}

function lcm(left, right) {
  if (!left || !right) return 0;
  return left / gcd(left, right) * right;
}

function recallThresholdNum(scale) {
  if ((108 * scale) % 20 !== 0) throw new Error('召回约束无法用整数表示');
  return (17 * 108 * scale) / 20;
}

function precisionThresholdNum(scale) {
  if ((108 * scale) % 20 !== 0) throw new Error('精确率约束无法用整数表示');
  return (13 * 108 * scale) / 20;
}

function asIds(order) {
  return (order || []).map((item) => (typeof item === 'string' ? item : String(item.id || item.video_id || '')));
}

function gradeMap(rows) {
  const grades = new Map();
  for (const row of rows || []) grades.set(String(row.video_id), Number(row.final_grade));
  return grades;
}

function relevantGoldCount(grades) {
  let count = 0;
  for (const grade of grades.values()) {
    if (grade >= 2) count += 1;
  }
  return count;
}

function isRelevant(grades, id) {
  return grades.has(id) && grades.get(id) >= 2;
}

function slotKind(grades, id) {
  if (!grades.has(id)) return 'unlabeled';
  return grades.get(id) >= 2 ? 'relevant' : 'labeled_low';
}

function prefixChoices(ids, grades, goldCount, recallScale = 27720) {
  const shown = (ids || []).slice(0, 15);
  const ranks = [];
  for (let index = 0; index < shown.length; index += 1) {
    if (isRelevant(grades, String(shown[index]))) ranks.push(index + 1);
  }
  const hit10 = ranks.length > 0 && ranks[0] <= 10;
  if (!goldCount) throw new Error('有答案查询缺少相关标注');
  if ((PRECISION_SCALE % 1) !== 0) throw new Error('精确率尺度无效');
  for (let length = 1; length <= 15; length += 1) {
    if (PRECISION_SCALE % length !== 0) throw new Error('精确率尺度不能整除前缀长度');
  }
  if (!shown.length) {
    return { shown, ranks, hit10: false, choices: [], empty: true };
  }
  if (!ranks.length) {
    return {
      shown,
      ranks,
      hit10: false,
      empty: false,
      choices: [{
        k: 1,
        relevant: 0,
        recallNum: 0,
        precisionNum: 0,
        sacrifice: 0,
      }],
    };
  }
  const fullRecall = ranks.length * (recallScale / goldCount);
  if (!Number.isInteger(fullRecall)) throw new Error('召回刻度不能整除该查询的相关数');
  const choices = ranks.map((rank, index) => {
    const relevant = index + 1;
    const recallNum = relevant * (recallScale / goldCount);
    return {
      k: rank,
      relevant,
      recallNum,
      precisionNum: relevant * (PRECISION_SCALE / rank),
      sacrifice: fullRecall - recallNum,
    };
  });
  return { shown, ranks, hit10, empty: false, choices };
}

function solveMaxPrecision(groups, maxSacrifice) {
  const width = maxSacrifice + 1;
  let precision = new Int32Array(width).fill(-1);
  let display = new Int32Array(width).fill(-1);
  precision[0] = 0;
  display[0] = 0;
  const choiceLayers = [];
  for (const options of groups) {
    const nextPrecision = new Int32Array(width).fill(-1);
    const nextDisplay = new Int32Array(width).fill(-1);
    const choice = new Int16Array(width).fill(-1);
    for (let state = 0; state < width; state += 1) {
      if (precision[state] < 0) continue;
      for (let index = 0; index < options.length; index += 1) {
        const option = options[index];
        const next = state + option.sacrifice;
        if (next > maxSacrifice) continue;
        const nextValue = precision[state] + option.precisionNum;
        const nextLength = display[state] + option.k;
        const known = nextPrecision[next];
        if (known < 0 || nextValue > known || (nextValue === known && nextLength < nextDisplay[next])) {
          nextPrecision[next] = nextValue;
          nextDisplay[next] = nextLength;
          choice[next] = index;
        }
      }
    }
    choiceLayers.push(choice);
    precision = nextPrecision;
    display = nextDisplay;
  }
  let best = -1;
  let recallBest = -1;
  for (let state = 0; state < width; state += 1) {
    if (precision[state] < 0) continue;
    if (
      best < 0
      || precision[state] > precision[best]
      || (precision[state] === precision[best] && state < best)
    ) best = state;
    if (precision[state] >= precisionThresholdNum(PRECISION_SCALE)) {
      if (
        recallBest < 0
        || state < recallBest
        || (state === recallBest && precision[state] > precision[recallBest])
      ) recallBest = state;
    }
  }
  if (best < 0) return { feasible: false };
  return {
    feasible: true,
    precisionState: best,
    precisionNum: precision[best],
    precisionDisplay: display[best],
    recallState: recallBest,
    recallNum: recallBest < 0 ? null : precision[recallBest],
    recallDisplay: recallBest < 0 ? null : display[recallBest],
    choicesFor(state) {
      const picked = [];
      let cursor = state;
      for (let query = groups.length - 1; query >= 0; query -= 1) {
        const index = choiceLayers[query][cursor];
        if (index < 0) throw new Error('最优路径断开');
        picked.push(index);
        cursor -= groups[query][index].sacrifice;
      }
      if (cursor !== 0) throw new Error('最优路径没有回到零损失');
      return picked.reverse();
    },
  };
}

function hitAt10(ids, grades) {
  const shown = (ids || []).slice(0, 10);
  return shown.some((id) => isRelevant(grades, String(id))) ? 1 : 0;
}

function counts(ids, grades) {
  const tally = { relevant: 0, unlabeled: 0, labeled_low: 0 };
  for (const id of ids || []) tally[slotKind(grades, String(id))] += 1;
  return tally;
}

function loadGoalOrders() {
  const pools = JSON.parse(fs.readFileSync(path.join(HYBRID, 'threshold-pool-precheck/pools.json'), 'utf8'));
  const byPool = new Map(pools.map((row) => [row.query_id, row]));
  const orders = { A: new Map(), C1: new Map(), C2: new Map() };
  for (const row of pools) {
    orders.A.set(row.query_id, asIds(row.rrf_order));
    for (const arm of ['C1', 'C2']) {
      const file = path.join(HYBRID, 'threshold-pool-compare/runs', arm, `${row.query_id}.json`);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved.complete !== true || (saved.status && saved.status !== 'OK' && saved.status !== 'NO_CANDIDATES')) {
        throw new Error(`${arm} ${row.query_id} 不是完整成功结果`);
      }
      orders[arm].set(row.query_id, asIds(saved.order));
    }
  }
  return { byPool, orders };
}

function loadBaselineNonempty(queryId) {
  const e2e = JSON.parse(fs.readFileSync(path.join(HYBRID, 'official/e2e', `${queryId}.json`), 'utf8'));
  const c2 = JSON.parse(fs.readFileSync(path.join(HYBRID, 'official/c2', `${queryId}.json`), 'utf8'));
  return {
    A: asIds(e2e.A && e2e.A.order),
    C1: asIds(e2e.C1 && e2e.C1.order),
    C2: asIds(c2.final_order),
  };
}

function scoreList(query, ids, goldRows) {
  return scoreArm(query, (ids || []).slice(0, 15), goldRows, false);
}

function macroOf(queries, metricsById) {
  const recalls = [];
  const precisions = [];
  let hits = 0;
  let nonempty = 0;
  let display = 0;
  for (const query of queries) {
    const metrics = metricsById.get(query.query_id);
    recalls.push(metrics.end_to_end.recall);
    if (metrics.end_to_end.precision != null) precisions.push(metrics.end_to_end.precision);
    hits += metrics.hit10;
    if (metrics.returned > 0) nonempty += 1;
    display += metrics.returned;
  }
  return {
    recall: mean(recalls),
    precision: mean(precisions),
    hit10: hits,
    hit10_denominator: queries.length,
    nonempty,
    display,
    average_display: queries.length ? display / queries.length : null,
  };
}

function metricsFor(query, ids, goldRows, grades) {
  const shown = (ids || []).slice(0, 15);
  const scored = scoreList(query, shown, goldRows);
  return {
    ...scored,
    hit10: query.expected_match === 'Yes' ? hitAt10(shown, grades) : null,
    slots: counts(shown, grades),
  };
}

function buildArm(spec) {
  const { arm, queries, goldRowsOf, gradesOf, orders, cohortOf, recallScale } = spec;
  const fullRecallNum = queries.reduce((sum, query) => {
    const built = prefixChoices(orders.get(query.query_id), gradesOf(query.query_id), relevantGoldCount(gradesOf(query.query_id)), recallScale);
    if (built.empty) throw new Error(`${arm} ${query.query_id} 在达标档没有返回`);
    return sum + built.choices[built.choices.length - 1].recallNum + built.choices[built.choices.length - 1].sacrifice;
  }, 0);
  const threshold = recallThresholdNum(recallScale);
  if (fullRecallNum < threshold) {
    return { arm, feasible: false, reason: '完整列表的召回已经低于 0.85' };
  }
  const groups = [];
  const prepared = [];
  for (const query of queries) {
    const grades = gradesOf(query.query_id);
    const built = prefixChoices(orders.get(query.query_id), grades, relevantGoldCount(grades), recallScale);
    const feasible = built.choices.filter((choice) => choice.sacrifice <= fullRecallNum - threshold);
    if (!feasible.length) throw new Error(`${arm} ${query.query_id} 没有落在召回预算内的前缀`);
    groups.push(feasible);
    prepared.push(built);
  }
  const solved = solveMaxPrecision(groups, fullRecallNum - threshold);
  if (!solved.feasible) return { arm, feasible: false, reason: '动态规划没有可行解' };
  const objectives = [
    ['max_precision', solved.precisionState, solved.choicesFor(solved.precisionState)],
  ];
  if (solved.recallState >= 0) {
    objectives.push(['max_recall_at_precision_0_65', solved.recallState, solved.choicesFor(solved.recallState)]);
  }
  const solutions = {};
  for (const [name, state, indexes] of objectives) {
    const rows = [];
    const byId = new Map();
    queries.forEach((query, index) => {
      const grades = gradesOf(query.query_id);
      const original = prepared[index].shown;
      const choice = groups[index][indexes[index]];
      const prefix = original.slice(0, choice.k);
      const before = metricsFor(query, original, goldRowsOf(query.query_id), grades);
      const after = metricsFor(query, prefix, goldRowsOf(query.query_id), grades);
      if (before.hit10 === 1 && after.hit10 !== 1) {
        throw new Error(`${arm} ${query.query_id} 的最优前缀丢失了前十命中`);
      }
      const removed = counts(original.slice(choice.k), grades);
      const record = {
        arm,
        objective: name,
        query_id: query.query_id,
        cohort: cohortOf(query.query_id),
        gold: relevantGoldCount(grades),
        original_length: original.length,
        k: choice.k,
        relevant_before: before.slots.relevant,
        relevant_after: after.slots.relevant,
        unlabeled_before: before.slots.unlabeled,
        unlabeled_after: after.slots.unlabeled,
        labeled_low_before: before.slots.labeled_low,
        removed_relevant: removed.relevant,
        removed_unlabeled: removed.unlabeled,
        removed_labeled_low: removed.labeled_low,
        first_relevant_rank: prepared[index].ranks[0] || '',
        hit10_before: before.hit10,
        hit10_after: after.hit10,
        recall_before: before.end_to_end.recall,
        recall_after: after.end_to_end.recall,
        precision_before: before.end_to_end.precision,
        precision_after: after.end_to_end.precision,
      };
      rows.push(record);
      byId.set(query.query_id, after);
    });
    const macro = macroOf(queries, byId);
    if (name === 'max_precision' && !(macro.recall >= RECALL_FLOOR)) {
      throw new Error(`${arm} 的精确率最优解用正式口径复算后召回为 ${macro.recall}，低于 0.85`);
    }
    if (name === 'max_recall_at_precision_0_65' && !(macro.precision >= PRECISION_GOAL)) {
      throw new Error(`${arm} 的召回最优解用正式口径复算后精确率低于 0.65`);
    }
    solutions[name] = {
      sacrifice: state,
      rows,
      macro,
      removed_relevant: rows.reduce((sum, row) => sum + row.removed_relevant, 0),
      removed_unlabeled: rows.reduce((sum, row) => sum + row.removed_unlabeled, 0),
      removed_labeled_low: rows.reduce((sum, row) => sum + row.removed_labeled_low, 0),
      removed_total: rows.reduce((sum, row) => sum + row.original_length - row.k, 0),
      cohorts: cohortMacros(queries, rows, byId),
    };
  }
  return {
    arm,
    feasible: true,
    fullRecallNum,
    threshold,
    maxSacrifice: fullRecallNum - threshold,
    recallScale,
    solutions,
    reachesPrecisionGoal: solved.recallState >= 0,
  };
}

function cohortMacros(queries, rows, metricsById) {
  const result = {};
  for (const cohort of ['kept', 'added']) {
    const subset = queries.filter((query, index) => rows[index].cohort === cohort);
    const byId = new Map(subset.map((query) => [query.query_id, metricsById.get(query.query_id)]));
    const before = {
      recall: mean(subset.map((query, index) => rows[queries.indexOf(query)].recall_before)),
      hit10: subset.reduce((sum, query) => sum + rows[queries.indexOf(query)].hit10_before, 0),
      display: subset.reduce((sum, query) => sum + rows[queries.indexOf(query)].original_length, 0),
    };
    const after = macroOf(subset, byId);
    result[cohort] = {
      queries: subset.length,
      recall_before: before.recall,
      recall_after: after.recall,
      hit10_before: before.hit10,
      hit10_after: after.hit10,
      display_before: before.display,
      display_after: after.display,
      average_before: subset.length ? before.display / subset.length : null,
      average_after: after.average_display,
    };
  }
  return result;
}

function cappedMetrics(queries, orders, goldRowsOf, gradesOf, cap) {
  const byId = new Map();
  for (const query of queries) {
    const grades = gradesOf(query.query_id);
    const shown = (orders.get(query.query_id) || []).slice(0, cap == null ? 15 : cap);
    byId.set(query.query_id, metricsFor(query, shown, goldRowsOf(query.query_id), grades));
  }
  return macroOf(queries, byId);
}

function reproduce(tables, orders) {
  const yes = tables.queries.filter((query) => query.expected_match === 'Yes');
  const problems = [];
  const reproduced = {};
  for (const arm of ARMS) {
    const byId = new Map();
    for (const query of yes) {
      const grades = gradeMap(tables.gold.get(query.query_id));
      byId.set(query.query_id, metricsFor(query, orders[arm].get(query.query_id), tables.gold.get(query.query_id), grades));
    }
    const macro = macroOf(yes, byId);
    reproduced[arm] = macro;
    if (fixed(macro.recall) !== EXPECTED[arm].recall || fixed(macro.precision) !== EXPECTED[arm].precision) {
      problems.push(`${arm} 复算为 Recall@15 ${fixed(macro.recall)}、Precision@Returned ${fixed(macro.precision)}`);
    }
    if (arm === 'A') continue;
    for (const query of yes) {
      const saved = JSON.parse(fs.readFileSync(path.join(HYBRID, 'threshold-pool-compare/runs', arm, `${query.query_id}.json`), 'utf8'));
      const got = byId.get(query.query_id);
      const recallDiffers = fixed(got.end_to_end.recall) !== fixed(saved.metrics.end_to_end.recall);
      const precisionDiffers = fixed(got.end_to_end.precision) !== fixed(saved.metrics.end_to_end.precision);
      if (recallDiffers || precisionDiffers) {
        problems.push(`${arm} ${query.query_id} 与已保存逐查询指标不一致`);
        break;
      }
    }
  }
  return { yes, problems, reproduced };
}

function evaluateFrozen() {
  const tables = loadTables();
  let goldRows = 0;
  for (const rows of tables.gold.values()) goldRows += rows.length;
  if (tables.queries.length !== 120 || goldRows !== 445) {
    throw new Error(`查询或标注数量是 ${tables.queries.length}/${goldRows}，不是 120/445`);
  }
  const yes = tables.queries.filter((query) => query.expected_match === 'Yes');
  const no = tables.queries.filter((query) => query.expected_match === 'No');
  if (yes.length !== 108 || no.length !== 12) throw new Error('有答案或无匹配查询数量不对');
  let recallScale = 1;
  for (const query of yes) {
    recallScale = lcm(recallScale, relevantGoldCount(gradeMap(tables.gold.get(query.query_id))));
  }
  const { orders } = loadGoalOrders();
  const checked = reproduce(tables, orders);
  const cohort = new Map();
  const baselineMismatch = [];
  for (const query of yes) {
    const baseline = loadBaselineNonempty(query.query_id);
    const nonempty = {};
    for (const arm of ARMS) {
      const metrics = scoreList(query, baseline[arm], tables.gold.get(query.query_id));
      nonempty[arm] = metrics.returned > 0;
    }
    if (nonempty.C1 !== nonempty.A || nonempty.C2 !== nonempty.A) baselineMismatch.push(query.query_id);
    cohort.set(query.query_id, nonempty.A ? 'kept' : 'added');
  }
  const kept = yes.filter((query) => cohort.get(query.query_id) === 'kept').length;
  const added = yes.length - kept;
  if (kept !== 93 || added !== 15) {
    throw new Error(`0.600 已有返回 ${kept} 条，新增 ${added} 条，不是 93 和 15`);
  }
  return { tables, yes, no, orders, recallScale, checked, cohort, baselineMismatch };
}

function rowLine(label, macro) {
  return `| ${label} | ${fixed(macro.precision)} | ${fixed(macro.recall)} | ${macro.hit10}/${macro.hit10_denominator} | ${macro.nonempty}/${macro.hit10_denominator} | ${fixed(macro.average_display)} |`;
}

function cohortLine(label, cohort) {
  return `| ${label} | ${cohort.queries} | ${fixed(cohort.recall_before)} | ${fixed(cohort.recall_after)} | ${cohort.hit10_before}/${cohort.queries} | ${cohort.hit10_after}/${cohort.queries} | ${fixed(cohort.average_before)} | ${fixed(cohort.average_after)} |`;
}

function reportText(result) {
  const lines = ['# 降阈值后按查询截断的离线上限', ''];
  lines.push('本轮只使用本地冻结结果，模型调用为 0，没有读取云索引，也没有改写正式结果。向量阈值是 0.5180921763704607。截断只保留原排序的前缀。');
  lines.push('');
  if (result.checked.problems.length) {
    lines.push('正式结果没有复现，后续上限没有计算。');
    lines.push('');
    result.checked.problems.forEach((problem) => lines.push(`- ${problem}`));
    lines.push('');
    return lines.join('\n');
  }
  lines.push('## 上限');
  lines.push('');
  for (const arm of ARMS) {
    const solved = result.arms[arm];
    const precision = solved.solutions.max_precision.macro.precision;
    const gap = precision - PRECISION_GOAL;
    const verdict = gap >= 0
      ? `达到 0.65，高出 ${fixed(gap)}。这个数字使用了人工标注来选择每条查询的截断点，线上能否识别这些位置仍待验证。`
      : `低于 0.65，还差 ${fixed(PRECISION_GOAL - precision)}。这个结论只适用于当前冻结基准、当前三组排序，以及只保留前缀的条件。`;
    lines.push(`- ${arm} 的理想 Precision@Returned 上限是 ${fixed(precision)}，${verdict}`);
  }
  lines.push('');
  lines.push('## 原始结果复现');
  lines.push('');
  lines.push('| 组别 | Recall@15 | Precision@Returned | Hit@10 |');
  lines.push('| --- | ---: | ---: | ---: |');
  for (const arm of ARMS) {
    const macro = result.checked.reproduced[arm];
    lines.push(`| ${arm} | ${fixed(macro.recall)} | ${fixed(macro.precision)} | ${macro.hit10}/${macro.hit10_denominator} |`);
  }
  lines.push('');
  lines.push('Hit@10 沿用 Hit@1 的口径：展示列表前 10 条中至少有一条等级不低于 2 记为命中，分母是 108 条有答案查询。未标注视频不计为命中。');
  lines.push('');
  lines.push('## 求解');
  lines.push('');
  lines.push('目标是最大化 108 条有答案查询的宏平均 Precision@Returned。召回约束是同一批查询的宏平均 Recall@15 大于等于 0.85，用未舍入的正式宏平均判断。原先前十命中的查询截断后仍须前十命中。原先非空的有答案查询保持非空。12 条无匹配查询保留原始返回，不参与选点和目标函数。');
  lines.push('');
  lines.push(`每条查询先列出 Top-15 里每个相关视频所在的位置。候选前缀只停在这些位置上：停在两个相关视频之间时，召回不变、精确率下降、展示条数增加，因此对精确率最大化和召回最大化都更差。没有相关视频的列表只保留第 1 条，因为任意前缀的精确率和召回都是 0，较短前缀在并列时少展示。相关数的最小公倍数是 ${result.recallScale}，召回损失用这个整数刻度计数；完整列表允许损失的上限是完整召回减去 ${recallThresholdNum(result.recallScale)}。精确率分子使用 ${PRECISION_SCALE} 的整数倍，比较不经过浮点舍入。`);
  lines.push('');
  lines.push('动态规划按查询递推，状态是已经损失的召回刻度，值是可达到的最大精确率分子；精确率相同时保留更少的展示条数。超出损失预算的前缀不会进入转移。任意合法前缀的召回都等于某个保留切点，且精确率不会更高，因此被省略的中间前缀不改变最优值。预算内的组合都被考察过，所以精确率最大值是全局最优，不是抽样可行解。并列时依次取更高召回、更少展示条数。');
  lines.push('');
  for (const arm of ARMS) {
    const solved = result.arms[arm];
    const best = solved.solutions.max_precision;
    lines.push(`${arm} 的零损失切法是每条列表停在最后一个相关视频。它的正式 Precision@Returned 为 ${fixed(result.tails[arm].precision)}，Recall@15 为 ${fixed(result.tails[arm].recall)}。全局最优少展示 ${best.removed_total} 条，其中已标注相关 ${best.removed_relevant} 条，未标注 ${best.removed_unlabeled} 条。`);
  }
  lines.push('');
  lines.push('## 四种展示长度');
  lines.push('');
  lines.push('统一最多 13 条、统一最多 12 条是对照，不保证达到召回约束。理想截断是上一节的最优解。平均展示条数的分母是 108。');
  lines.push('');
  for (const arm of ARMS) {
    lines.push(`### ${arm}`);
    lines.push('');
    lines.push('| 方案 | Precision@Returned | Recall@15 | Hit@10 | 非空覆盖 | 平均展示条数 |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
    lines.push(rowLine('原始最多 15 条', result.checked.reproduced[arm]));
    lines.push(rowLine('统一最多 13 条', result.caps[arm][13]));
    lines.push(rowLine('统一最多 12 条', result.caps[arm][12]));
    lines.push(rowLine('逐查询理想截断', result.arms[arm].solutions.max_precision.macro));
    lines.push('');
    const best = result.arms[arm].solutions.max_precision;
    if (result.arms[arm].reachesPrecisionGoal) {
      const kept = result.arms[arm].solutions.max_recall_at_precision_0_65;
      lines.push(`在 Precision@Returned 不低于 0.65、前十命中、非空覆盖和前缀约束不变时，${arm} 最高能保住 Recall@15 ${fixed(kept.macro.recall)}。相对原始列表少展示 ${kept.removed_total} 条，其中已标注相关 ${kept.removed_relevant} 条，未标注 ${kept.removed_unlabeled} 条。对应的 Precision@Returned 是 ${fixed(kept.macro.precision)}，Hit@10 是 ${kept.macro.hit10}/${kept.macro.hit10_denominator}，平均展示 ${fixed(kept.macro.average_display)} 条。`);
      lines.push('');
    } else {
      lines.push(`${arm} 的理想上限低于 0.65，因此没有继续求解“精确率不低于 0.65 时的最高召回”。`);
      lines.push('');
    }
    lines.push('| 分组 | 查询数 | 截断前召回 | 截断后召回 | 截断前 Hit@10 | 截断后 Hit@10 | 截断前平均条数 | 截断后平均条数 |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    lines.push(cohortLine('0.600 已有返回', best.cohorts.kept));
    lines.push(cohortLine('降阈值新增返回', best.cohorts.added));
    lines.push('');
    if (result.arms[arm].reachesPrecisionGoal) {
      const kept = result.arms[arm].solutions.max_recall_at_precision_0_65;
      lines.push('精确率不低于 0.65 的最高召回解：');
      lines.push('');
      lines.push('| 分组 | 查询数 | 截断前召回 | 截断后召回 | 截断前 Hit@10 | 截断后 Hit@10 | 截断前平均条数 | 截断后平均条数 |');
      lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
      lines.push(cohortLine('0.600 已有返回', kept.cohorts.kept));
      lines.push(cohortLine('降阈值新增返回', kept.cohorts.added));
      lines.push('');
    }
  }
  lines.push('## 无匹配查询');
  lines.push('');
  lines.push('12 条无匹配查询没有参与截断。下表是达标档的原始返回，三组理想解都保持这些结果。');
  lines.push('');
  lines.push('| 组别 | 非空查询 | 返回条数 |');
  lines.push('| --- | ---: | ---: |');
  for (const arm of ARMS) {
    const item = result.noMatch[arm];
    lines.push(`| ${arm} | ${item.nonempty}/12 | ${item.videos} |`);
  }
  lines.push('');
  if (result.baselineMismatch.length) {
    lines.push(`以下查询在 0.600 的三组之间，非空情况不一致：${result.baselineMismatch.join('、')}。93 与 15 的划分仍按 A 组是否已有返回。`);
    lines.push('');
  }
  lines.push('逐查询的原长度、选定 k、截断前后相关数和首个相关排名在 query-details.csv。本轮没有把这些 k 写入生产代码，也没有继续寻找线上截断规则。');
  lines.push('');
  return lines.join('\n');
}

function csvText(arms) {
  const header = [
    'arm', 'objective', 'query_id', 'cohort', 'gold', 'original_length', 'k',
    'relevant_before', 'relevant_after', 'unlabeled_before', 'unlabeled_after',
    'removed_relevant', 'removed_unlabeled', 'first_relevant_rank',
    'hit10_before', 'hit10_after', 'recall_before', 'recall_after',
    'precision_before', 'precision_after',
  ];
  const lines = [header.join(',')];
  for (const arm of ARMS) {
    for (const solution of Object.values(arms[arm].solutions)) {
      for (const row of solution.rows) {
        lines.push(header.map((key) => row[key] == null ? '' : row[key]).join(','));
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

function tailChoiceMetrics(frozen) {
  const tails = {};
  for (const arm of ARMS) {
    const byId = new Map();
    for (const query of frozen.yes) {
      const grades = gradeMap(frozen.tables.gold.get(query.query_id));
      const built = prefixChoices(
        frozen.orders[arm].get(query.query_id),
        grades,
        relevantGoldCount(grades),
        frozen.recallScale,
      );
      const kept = built.choices[built.choices.length - 1];
      byId.set(query.query_id, metricsFor(query, built.shown.slice(0, kept.k), frozen.tables.gold.get(query.query_id), grades));
    }
    tails[arm] = macroOf(frozen.yes, byId);
  }
  return tails;
}

function main() {
  const frozen = evaluateFrozen();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (frozen.checked.problems.length) {
    fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText({ checked: frozen.checked }));
    console.error(frozen.checked.problems.join('；'));
    process.exitCode = 2;
    return;
  }
  const gradesOf = (queryId) => gradeMap(frozen.tables.gold.get(queryId));
  const goldRowsOf = (queryId) => frozen.tables.gold.get(queryId);
  const arms = {};
  const caps = {};
  for (const arm of ARMS) {
    caps[arm] = {
      13: cappedMetrics(frozen.yes, frozen.orders[arm], goldRowsOf, gradesOf, 13),
      12: cappedMetrics(frozen.yes, frozen.orders[arm], goldRowsOf, gradesOf, 12),
    };
    arms[arm] = buildArm({
      arm,
      queries: frozen.yes,
      goldRowsOf,
      gradesOf,
      orders: frozen.orders[arm],
      cohortOf: (queryId) => frozen.cohort.get(queryId),
      recallScale: frozen.recallScale,
    });
  }
  const noMatch = {};
  for (const arm of ARMS) {
    let nonempty = 0;
    let videos = 0;
    for (const query of frozen.no) {
      const scored = scoreList(query, frozen.orders[arm].get(query.query_id), frozen.tables.gold.get(query.query_id));
      if (scored.returned > 0) nonempty += 1;
      videos += scored.returned;
    }
    noMatch[arm] = { nonempty, videos };
  }
  const result = {
    checked: frozen.checked,
    recallScale: frozen.recallScale,
    arms,
    caps,
    tails: tailChoiceMetrics(frozen),
    noMatch,
    baselineMismatch: frozen.baselineMismatch,
  };
  const summary = {
    label: '降阈值后按查询截断展示列表的离线上限',
    threshold: '0.5180921763704607',
    model_calls: 0,
    optimal: true,
    recall_scale: frozen.recallScale,
    precision_scale: PRECISION_SCALE,
    reproduced: Object.fromEntries(ARMS.map((arm) => [arm, {
      recall: fixed(frozen.checked.reproduced[arm].recall),
      precision: fixed(frozen.checked.reproduced[arm].precision),
      hit10: `${frozen.checked.reproduced[arm].hit10}/${frozen.checked.reproduced[arm].hit10_denominator}`,
    }])),
    bounds: Object.fromEntries(ARMS.map((arm) => {
      const macro = arms[arm].solutions.max_precision.macro;
      return [arm, {
        precision: fixed(macro.precision),
        recall: fixed(macro.recall),
        gap_to_0_65: fixed(macro.precision - PRECISION_GOAL),
        reaches_0_65: macro.precision >= PRECISION_GOAL,
      }];
    })),
  };
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), reportText(result));
  fs.writeFileSync(path.join(OUT_DIR, 'query-details.csv'), csvText(arms));
  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary.bounds));
}

module.exports = {
  PRECISION_SCALE,
  prefixChoices,
  precisionThresholdNum,
  recallThresholdNum,
  solveMaxPrecision,
};

if (require.main === module) main();

'use strict';

const { gain } = require('./rag-baseline-metrics');
const { EVAL_WINDOW } = require('./rag-baseline-v2-rank');

function gradeForScoring(storedGrade) {
  if (storedGrade == null) return 0;
  const value = Number(storedGrade);
  if (!Number.isFinite(value) || value < 2) return 0;
  return value;
}

function gainAtLeastRelevant(grade) {
  return gain(gradeForScoring(grade));
}

function dcgAt(grades, cutoff) {
  const list = (grades || []).slice(0, cutoff);
  let sum = 0;
  for (let index = 0; index < list.length; index += 1) {
    sum += gainAtLeastRelevant(list[index]) / Math.log2(index + 2);
  }
  return sum;
}

function ndcgAt(returnedGrades, goldGrades, cutoff) {
  const ideal = (goldGrades || [])
    .map((grade) => Number(grade) || 0)
    .sort((left, right) => right - left);
  const idealScore = dcgAt(ideal, cutoff);
  if (idealScore === 0) return null;
  return dcgAt(returnedGrades, cutoff) / idealScore;
}

function scoreWindow(hits, goldRows) {
  const gold = new Map();
  for (const row of goldRows || []) gold.set(String(row.video_id), Number(row.final_grade));
  const returned = (hits || []).slice(0, EVAL_WINDOW);
  let relevant = 0;
  const labelFor = (hit) => {
    const stored = gold.has(String(hit.video_id)) ? gold.get(String(hit.video_id)) : null;
    const gainGrade = gradeForScoring(stored);
    return {
      relevance_grade: stored == null ? 0 : stored,
      is_relevant: gainGrade >= 2 ? 'Yes' : 'No',
      gainGrade,
      gain: gainAtLeastRelevant(gainGrade),
    };
  };
  const returnedGrades = returned.map((hit) => {
    const label = labelFor(hit);
    if (label.is_relevant === 'Yes') relevant += 1;
    return label.gainGrade;
  });
  const goldGrades = Array.from(gold.values()).filter((grade) => grade >= 2);
  const recall = goldGrades.length ? relevant / goldGrades.length : null;
  const precision = returned.length ? relevant / returned.length : null;
  const ndcg = goldGrades.length ? ndcgAt(returnedGrades, goldGrades, EVAL_WINDOW) : null;
  const topGrade = returned.length ? gold.get(String(returned[0].video_id)) : null;
  return {
    returned: returned.length,
    relevant,
    gold: goldGrades.length,
    recall,
    precision,
    ndcg,
    hitAt1: topGrade >= 2 ? 1 : 0,
    labels: (hits || []).map(labelFor),
  };
}

function mean(values) {
  const nums = (values || []).filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (!nums.length) return null;
  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

function macroWindow(rows) {
  return {
    queries: rows.length,
    recall_at_15: mean(rows.map((row) => row.recall)),
    precision_returned: mean(rows.map((row) => row.precision)),
    ndcg_at_15: mean(rows.map((row) => row.ndcg)),
    hit_at_1: mean(rows.map((row) => row.hitAt1)),
  };
}

module.exports = {
  dcgAt,
  gainAtLeastRelevant,
  gradeForScoring,
  macroWindow,
  ndcgAt,
  scoreWindow,
};

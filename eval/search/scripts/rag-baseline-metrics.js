'use strict';

const RELEVANT_GRADE = 2;
const RANK_CUTOFF = 8;

function gain(grade) {
  const value = Number(grade) || 0;
  return (2 ** value) - 1;
}

function dcg(grades) {
  const list = (grades || []).slice(0, RANK_CUTOFF);
  let sum = 0;
  for (let index = 0; index < list.length; index += 1) {
    sum += gain(list[index]) / Math.log2(index + 2);
  }
  return sum;
}

function ndcgAt8(returnedGrades, goldGrades) {
  const ideal = (goldGrades || [])
    .map((grade) => Number(grade) || 0)
    .sort((left, right) => right - left);
  const idealScore = dcg(ideal);
  if (idealScore === 0) {
    return null;
  }
  return dcg(returnedGrades) / idealScore;
}

function scoreHits(hits, goldRows) {
  const gold = new Map();
  for (const row of goldRows || []) {
    gold.set(String(row.video_id), Number(row.final_grade));
  }
  const returned = hits || [];
  let relevant = 0;
  const returnedGrades = returned.map((hit) => {
    const grade = gold.get(String(hit.video_id));
    if (grade >= RELEVANT_GRADE) {
      relevant += 1;
      return grade;
    }
    return 0;
  });
  const goldGrades = Array.from(gold.values());
  const recall = goldGrades.length ? relevant / goldGrades.length : null;
  const precision = returned.length ? relevant / returned.length : null;
  const ndcg = goldGrades.length ? ndcgAt8(returnedGrades, goldGrades) : null;
  return {
    returned: returned.length,
    relevant,
    gold: goldGrades.length,
    recall,
    precision,
    ndcg,
    grades: returned.map((hit) => {
      const grade = gold.get(String(hit.video_id));
      return grade >= RELEVANT_GRADE ? grade : null;
    }),
  };
}

function mean(values) {
  const nums = (values || []).filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (!nums.length) {
    return null;
  }
  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

function macroMetrics(rows) {
  return {
    queries: rows.length,
    recall_at_8: mean(rows.map((row) => row.recall)),
    precision_returned: mean(rows.map((row) => row.precision)),
    ndcg_at_8: mean(rows.map((row) => row.ndcg)),
  };
}

function noMatchStats(rows, expectedCount) {
  const empty = rows.filter((row) => row.result_status === 'EMPTY').length;
  const recalled = rows.filter((row) => row.result_status === 'OK');
  const errors = rows.filter((row) => row.result_status === 'ERROR');
  const falseTotal = recalled.reduce((sum, row) => sum + row.returned, 0);
  return {
    queries: expectedCount,
    correct_empty: empty,
    correct_empty_rate: expectedCount ? empty / expectedCount : null,
    false_recall_queries: recalled.length,
    false_recall_query_rate: expectedCount ? recalled.length / expectedCount : null,
    false_recall_total: falseTotal,
    error_queries: errors.length,
  };
}

function validateDatasets(queryRows, relevanceRows) {
  const errors = [];
  const queries = [];
  const seenQuery = new Set();
  for (const row of queryRows) {
    const id = String(row.query_id || '').trim();
    if (!id || seenQuery.has(id)) {
      errors.push(`查询编号重复或为空：${id}`);
      continue;
    }
    seenQuery.add(id);
    if (!String(row.query || '').trim()) {
      errors.push(`${id} 缺少查询文本`);
    }
    if (row.expected_match !== 'Yes' && row.expected_match !== 'No') {
      errors.push(`${id} 的 expected_match 不是 Yes 或 No`);
    }
    if (!['DIRECT', 'NATURAL_LANGUAGE', 'SEMANTIC_REWRITE'].includes(row.query_type)) {
      errors.push(`${id} 的 query_type 无法分类`);
    }
    queries.push(row);
  }
  const gold = new Map();
  const seenPair = new Set();
  for (const row of relevanceRows) {
    const id = String(row.query_id || '').trim();
    const videoId = String(row.video_id || '').trim();
    const grade = Number(row.final_grade);
    if (!seenQuery.has(id)) {
      errors.push(`标准答案里的 ${id} 不在查询集`);
      continue;
    }
    const pair = `${id}\t${videoId}`;
    if (!videoId || seenPair.has(pair)) {
      errors.push(`${id} 的视频 ${videoId} 重复或为空`);
      continue;
    }
    seenPair.add(pair);
    if (grade !== 2 && grade !== 3) {
      errors.push(`${id} 的 ${videoId} 分数不是 2 或 3`);
      continue;
    }
    if (!gold.has(id)) {
      gold.set(id, []);
    }
    gold.get(id).push({ video_id: videoId, video_title: row.video_title || '', final_grade: grade });
  }
  for (const query of queries) {
    const rows = gold.get(query.query_id) || [];
    if (query.expected_match === 'Yes' && !rows.length) {
      errors.push(`${query.query_id} 标记为有答案，但没有 2 分或 3 分`);
    }
    if (query.expected_match === 'No' && rows.length) {
      errors.push(`${query.query_id} 标记为无匹配，但仍有标准答案`);
    }
  }
  return { queries, gold, errors };
}

module.exports = {
  RANK_CUTOFF,
  dcg,
  gain,
  macroMetrics,
  ndcgAt8,
  noMatchStats,
  scoreHits,
  validateDatasets,
};

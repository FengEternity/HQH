'use strict';

const fs = require('fs');

function parseCsv(source) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else quoted = false;
      } else cell += char;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (char !== '\r') cell += char;
  }
  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((record) => record.some((value) => value !== ''));
}

function readTable(file) {
  const rows = parseCsv(fs.readFileSync(file, 'utf8'));
  const header = rows[0];
  return rows.slice(1).map((record) => Object.fromEntries(header.map((name, index) => [name, record[index] || ''])));
}

function poolsFromResults(keywordRows, ragRows) {
  const byId = new Map();
  const add = (row, source) => {
    if (!byId.has(row.query_id)) {
      byId.set(row.query_id, {
        query_id: row.query_id,
        query: row.query,
        query_type: row.query_type,
        expected_match: row.expected_match,
        keyword: new Set(),
        rag: new Set(),
      });
    }
    if (row.video_id) byId.get(row.query_id)[source].add(row.video_id);
  };
  for (const row of keywordRows || []) add(row, 'keyword');
  for (const row of ragRows || []) add(row, 'rag');
  return Array.from(byId.values()).map((row) => ({
    query_id: row.query_id,
    query: row.query,
    query_type: row.query_type,
    expected_match: row.expected_match,
    keyword_count: row.keyword.size,
    rag_count: row.rag.size,
    pool: new Set([...row.keyword, ...row.rag]).size,
  }));
}

function spread(rows) {
  const sorted = (rows || []).slice().sort((left, right) => left.pool - right.pool
    || String(left.query_id).localeCompare(String(right.query_id)));
  const chosen = [];
  const take = (index, scale) => {
    let cursor = index;
    while (cursor < sorted.length && chosen.some((row) => row.query_id === sorted[cursor].query_id)) cursor += 1;
    if (cursor >= sorted.length) {
      cursor = index;
      while (cursor >= 0 && chosen.some((row) => row.query_id === sorted[cursor].query_id)) cursor -= 1;
    }
    if (cursor < 0 || cursor >= sorted.length) throw new Error('候选规模不足，无法选出 3 条');
    chosen.push(Object.assign({ scale }, sorted[cursor]));
  };
  take(0, 'small');
  take(Math.floor((sorted.length - 1) / 2), 'median');
  take(sorted.length - 1, 'large');
  return chosen;
}

function planRerank(candidateCount, probe) {
  if (candidateCount > 0) return 'CALL';
  if (!probe.used) {
    probe.used = true;
    return 'PROBE';
  }
  return 'NO_CANDIDATES';
}

function selectPilot(rows) {
  const yes = (type) => rows.filter((row) => row.expected_match === 'Yes' && row.query_type === type);
  const selected = []
    .concat(spread(yes('DIRECT')))
    .concat(spread(yes('NATURAL_LANGUAGE')))
    .concat(spread(yes('SEMANTIC_REWRITE')))
    .concat(spread(rows.filter((row) => row.expected_match === 'No')));
  if (selected.length !== 12) throw new Error(`试运行必须是 12 条，当前 ${selected.length}`);
  return selected;
}

module.exports = {
  planRerank,
  poolsFromResults,
  readTable,
  selectPilot,
  spread,
};

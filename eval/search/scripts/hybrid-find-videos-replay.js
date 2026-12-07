'use strict';

const fs = require('fs');
const path = require('path');
const { loadTables } = require('./rag-baseline');
const { scoreArm } = require('./hybrid-official-common');
const { readTable } = require('./hybrid-pilot-select');
const { contentHash } = require('../../../cloudfunctions/catalog/lib/videoContentHash');
const { buildSearchBlob, expandQuery, scoreVideo } = require('../../../cloudfunctions/search/lib/keywordSearch');
const { findVideos } = require('../../../cloudfunctions/search/lib/findVideos');

const HYBRID = path.join(__dirname, '../datasets/120data/hybrid');
const OUT_DIR = path.join(HYBRID, 'find-videos-replay');
const DIRECTED = ['Q084', 'Q093', 'Q043', 'Q075'];
const YES_CONTROL = ['Q002', 'Q013', 'Q031', 'Q051', 'Q052', 'Q069', 'Q095', 'Q100'];
const NO_MATCH = ['Q037', 'Q038', 'Q039', 'Q040', 'Q077', 'Q078', 'Q079', 'Q080', 'Q117', 'Q118', 'Q119', 'Q120'];
const SOURCES = [
  {
    name: 'recall-retest',
    dir: path.join(HYBRID, 'recall-retest/runs'),
    note: '阈值 0.518092 的 4 条定向复测，每条 2 轮',
  },
  {
    name: 'timeout-fallback-collect',
    dir: path.join(HYBRID, 'timeout-fallback-collect/runs'),
    note: '阈值 0.518092 的 20 条采集，含 12 条无匹配和 8 条有答案对照',
  },
];

function fixed(value) {
  return Number(value).toFixed(6);
}

function mean(values) {
  const nums = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

function reproduceOfficial() {
  const tables = loadTables();
  const yes = tables.queries.filter((query) => query.expected_match === 'Yes');
  const recalls = [];
  const precisions = [];
  for (const query of yes) {
    const saved = JSON.parse(fs.readFileSync(path.join(HYBRID, 'official/e2e', `${query.query_id}.json`), 'utf8'));
    const scored = scoreArm(query, saved.A.order || [], tables.gold.get(query.query_id), false);
    recalls.push(scored.end_to_end.recall);
    if (scored.end_to_end.precision != null) precisions.push(scored.end_to_end.precision);
  }
  let goldRows = 0;
  for (const rows of tables.gold.values()) goldRows += rows.length;
  return {
    queries: tables.queries.length,
    gold_rows: goldRows,
    recall: mean(recalls),
    precision: mean(precisions),
    matches: fixed(mean(recalls)) === '0.665950' && fixed(mean(precisions)) === '0.786511',
  };
}

function inventory() {
  const calls = [];
  for (const source of SOURCES) {
    for (const name of fs.readdirSync(source.dir).filter((file) => file.endsWith('.json'))) {
      const run = JSON.parse(fs.readFileSync(path.join(source.dir, name), 'utf8'));
      const list = Array.isArray(run.tool_queries) ? run.tool_queries : null;
      if (!list) {
        calls.push({
          source: source.name,
          file: name,
          query_id: run.query_id || '',
          run_reason: run.reason || '',
          call_index: '',
          tool_query: '',
          executed: '',
          cards_saved: 'no',
          card_count: '',
        });
        continue;
      }
      list.forEach((call, index) => {
        const saved = Array.isArray(call.video_ids);
        calls.push({
          source: source.name,
          file: name,
          query_id: run.query_id || '',
          run_reason: run.reason || '',
          call_index: index + 1,
          tool_query: call.query == null ? '' : String(call.query),
          executed: call.executed === true ? 'yes' : 'no',
          cards_saved: saved ? 'yes' : 'no',
          card_count: saved ? call.video_ids.length : '',
          video_ids: saved ? call.video_ids.map((id) => String(id)) : null,
        });
      });
    }
  }
  return calls;
}

function csvCell(value) {
  const text = value == null ? '' : String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function writeCsv(file, rows, header) {
  const lines = [header.join(',')];
  for (const row of rows) lines.push(header.map((key) => csvCell(row[key])).join(','));
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
}

function groupOf(queryId) {
  if (DIRECTED.includes(queryId)) return 'directed';
  if (YES_CONTROL.includes(queryId)) return 'yes_control';
  if (NO_MATCH.includes(queryId)) return 'no_match';
  return 'other';
}

function groupLabel(group) {
  if (group === 'directed') return '定向正例';
  if (group === 'yes_control') return '有答案对照';
  if (group === 'no_match') return '无匹配';
  return '其他';
}

function sameIds(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  return left.every((id, index) => id === right[index]);
}

function unionIds(calls, key) {
  const ids = [];
  const seen = new Set();
  for (const call of calls) {
    for (const id of call[key] || []) {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
  }
  return ids;
}

function hashFields(video) {
  const transcript = String(video.transcript || '').trim();
  const speech = transcript || (video.transcriptSegments || [])
    .map((item) => String(item && item.text || '').trim())
    .filter(Boolean)
    .join('\n');
  return {
    title: video.title,
    intro: video.intro,
    tags: video.tags,
    brandName: video.brandName,
    modelName: video.modelName,
    transcript: speech,
  };
}

function blobOutsideHash(video) {
  return buildSearchBlob(video) !== buildSearchBlob(hashFields(video));
}

function keywordTop(videos, query, limit) {
  const tokens = expandQuery(query, []);
  if (!tokens.length) return [];
  const rows = [];
  for (const video of videos) {
    const scored = scoreVideo(video, tokens);
    if (!scored) continue;
    rows.push({
      id: String(video._id),
      rank: scored.rank,
      publishedAt: scored.publishedAt,
    });
  }
  rows.sort((left, right) => right.rank - left.rank || right.publishedAt - left.publishedAt || left.id.localeCompare(right.id));
  return rows.slice(0, limit == null ? 8 : limit).map((row) => row.id);
}

function timeOf(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  if (value && typeof value === 'object') {
    if (value.$date != null) return timeOf(value.$date);
    if (typeof value.getTime === 'function') {
      const time = value.getTime();
      if (Number.isFinite(time)) return time;
    }
  }
  if (typeof value === 'string' && value.trim()) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) return asNumber;
    const dated = new Date(value).getTime();
    if (Number.isFinite(dated)) return dated;
  }
  return NaN;
}

function textList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item == null ? '' : item));
}

function slimVideo(doc) {
  const entities = doc && doc.entities && typeof doc.entities === 'object' ? doc.entities : {};
  return {
    _id: String(doc && doc._id || ''),
    status: String(doc && doc.status || ''),
    contentHash: String(doc && doc.contentHash || ''),
    publishedAt: timeOf(doc && doc.publishedAt),
    title: String(doc && doc.title || ''),
    intro: String(doc && doc.intro || ''),
    searchAbstract: String(doc && doc.searchAbstract || ''),
    transcript: String(doc && doc.transcript || ''),
    transcriptSegments: Array.isArray(doc && doc.transcriptSegments)
      ? doc.transcriptSegments.map((item) => ({ text: String(item && item.text || '') }))
      : [],
    brandName: String(doc && doc.brandName || ''),
    modelName: String(doc && doc.modelName || ''),
    tags: Array.isArray(doc && doc.tags) ? textList(doc.tags) : String(doc && doc.tags || ''),
    entities: Array.isArray(doc && doc.entities)
      ? textList(doc.entities)
      : {
        models: textList(entities.models),
        actions: textList(entities.actions),
        menus: textList(entities.menus),
        aliases: textList(entities.aliases),
      },
    searchBlob: doc && doc.searchBlob == null ? null : String(doc.searchBlob),
  };
}

function laneSets(file) {
  const map = new Map();
  for (const row of readTable(file)) {
    if (!row.query_id || !row.video_id) continue;
    if (!map.has(row.query_id)) map.set(row.query_id, new Set());
    map.get(row.query_id).add(row.video_id);
  }
  return map;
}

function gradeOf(row) {
  if (!row) return NaN;
  return Number(row.final_grade != null ? row.final_grade : row.grade);
}

function relevantSet(rows) {
  const set = new Set();
  for (const row of rows || []) {
    if (row.video_id && gradeOf(row) >= 2) set.add(String(row.video_id));
  }
  return set;
}

function labeledSet(rows) {
  const set = new Set();
  for (const row of rows || []) {
    if (row.video_id) set.add(String(row.video_id));
  }
  return set;
}

function lowGradeSet(rows) {
  const set = new Set();
  for (const row of rows || []) {
    if (row.video_id && gradeOf(row) < 2) set.add(String(row.video_id));
  }
  return set;
}

function compareUnions(oldIds, newIds, relevant, keywordIds, vectorIds, labeled, lowGrade) {
  const oldSet = new Set(oldIds);
  const newSet = new Set(newIds);
  const gained = newIds.filter((id) => !oldSet.has(id) && relevant.has(id));
  const lost = oldIds.filter((id) => !newSet.has(id) && relevant.has(id));
  const gainedDual = gained.filter((id) => !keywordIds.has(id) && !vectorIds.has(id));
  const lostDual = lost.filter((id) => !keywordIds.has(id) && !vectorIds.has(id));
  const unlabeled = newIds.filter((id) => !oldSet.has(id) && !labeled.has(id));
  const confirmedLow = newIds.filter((id) => !oldSet.has(id) && lowGrade.has(id));
  return { gained, lost, gainedDual, lostDual, unlabeled, confirmedLow };
}

function loadSnapshot() {
  const rows = readTable(path.join(__dirname, '../datasets/120data/baseline-v2/video-snapshot.csv'));
  const ids = [];
  const byId = new Map();
  for (const row of rows) {
    if (!row.video_id || byId.has(row.video_id)) continue;
    byId.set(row.video_id, row);
    ids.push(row.video_id);
  }
  return { ids, byId };
}

function safeError(error) {
  return String((error && error.message) || error).replace(/[A-Za-z0-9+/=_-]{24,}/g, '[redacted]').slice(0, 180);
}

async function readSnapshotVideos(ids) {
  const cloudbase = require('../../../scripts/video-ingest/node_modules/@cloudbase/node-sdk');
  const app = cloudbase.init({
    env: String(process.env.TCB_ENV_ID).trim(),
    secretId: String(process.env.TCB_SECRET_ID).trim(),
    secretKey: String(process.env.TCB_SECRET_KEY).trim(),
  });
  const db = app.database();
  const found = new Map();
  for (let offset = 0; offset < ids.length; offset += 10) {
    const batch = ids.slice(offset, offset + 10);
    const loaded = await db.collection('videos').where({ _id: db.command.in(batch) }).limit(10).get();
    const data = (loaded && loaded.data) || [];
    for (const doc of data) {
      const slim = slimVideo(doc);
      if (!slim._id || found.has(slim._id)) throw new Error('只读结果出现空编号或重复编号');
      found.set(slim._id, slim);
    }
  }
  return found;
}

function prepareVideos(found, snapshot) {
  const checks = [];
  const problems = [];
  for (const id of snapshot.ids) {
    const video = found.get(id);
    const expected = snapshot.byId.get(id);
    if (!video) {
      problems.push(`快照视频缺失 ${id}`);
      checks.push({ video_id: id, present: 'no' });
      continue;
    }
    const recomputed = contentHash(video);
    const outside = blobOutsideHash(video);
    const rebuilt = buildSearchBlob(video);
    const stored = video.searchBlob;
    const hashOk = recomputed === String(expected.content_hash || '');
    const statusOk = video.status === 'published';
    const timeOk = video.publishedAt === Number(expected.published_at);
    const transcript = String(video.transcript || '').trim();
    if (!hashOk) problems.push(`内容哈希变化 ${id}`);
    if (!statusOk) problems.push(`不是已发布 ${id}`);
    if (!timeOk) problems.push(`上架时间变化 ${id}`);
    checks.push({
      video_id: id,
      present: 'yes',
      status: video.status,
      hash_matches: hashOk ? 'yes' : 'no',
      recomputed_hash: recomputed,
      snapshot_hash: expected.content_hash,
      stored_hash: video.contentHash,
      published_at_matches: timeOk ? 'yes' : 'no',
      hash_transcript_source: transcript ? 'transcript' : 'transcriptSegments',
      blob_outside_hash: outside ? 'yes' : 'no',
      blob_equals_rebuilt: stored != null && stored === rebuilt ? 'yes' : 'no',
      blob_source: stored == null || stored === '' ? 'rebuilt' : (stored === rebuilt ? 'stored_matches_rebuilt' : 'stored'),
    });
  }
  for (const id of found.keys()) {
    if (!snapshot.byId.has(id)) problems.push(`快照之外的视频 ${id}`);
  }
  return { checks, problems };
}

function playbackVideos(found, checks) {
  const videos = [];
  for (const check of checks) {
    if (check.present !== 'yes') continue;
    const video = Object.assign({}, found.get(check.video_id));
    const rebuilt = buildSearchBlob(video);
    video.searchBlob = check.blob_source === 'rebuilt' ? rebuilt : String(video.searchBlob || '');
    video.publishedAt = video.publishedAt;
    videos.push(video);
  }
  videos.sort((left, right) => left._id.localeCompare(right._id));
  return videos;
}

function titleOf(videosById, id) {
  const video = videosById.get(id);
  const title = video ? video.title : '';
  return title ? `${title}（${id}）` : id;
}

function phraseRank(videos, query, videoId) {
  const phrase = expandQuery(query, []).join(' ');
  if (!phrase) return { phrase: '', rank: 0 };
  let rank = 0;
  for (const video of videos) {
    if (!String(video.searchBlob || '').includes(phrase)) continue;
    rank += 1;
    if (video._id === videoId) return { phrase, rank };
  }
  return { phrase, rank: 0 };
}

function hashSection(checks) {
  if (checks.length !== 78) {
    return [
      '## 内容哈希',
      '',
      '快照内容哈希只覆盖标题、简介、标签、品牌、型号，以及口播；口播去空白后为空时才改用转写片段。摘要、实体，以及口播非空时的转写片段，都不在哈希里，因此哈希不覆盖构造 searchBlob 的全部正文。本轮没有形成 78 条完整核对。',
      '',
    ];
  }
  const outside = checks.filter((row) => row.blob_outside_hash === 'yes').length;
  const transcriptSource = checks.filter((row) => row.hash_transcript_source === 'transcript').length;
  const rebuilt = checks.filter((row) => row.blob_equals_rebuilt === 'yes').length;
  const lines = [
    '## 内容哈希',
    '',
    '快照里的内容哈希只覆盖六个字段：标题、简介、标签、品牌、型号，以及口播。口播去空白后为空时，哈希才改用转写片段，片段之间用换行拼接。摘要、实体不进入哈希。口播非空时，转写片段也不进入哈希。',
    '',
    '`searchBlob` 还会把摘要、口播、转写片段和实体放在一起，再做大小写与空白归一。哈希算法本身并不总是覆盖这些字段。本轮 78 条里，归一后的检索正文与“只含哈希字段”的正文不同的有 ' + `${outside} 条；口播非空、因而转写片段没有进入哈希的有 ${transcriptSource} 条；库存 searchBlob 与按相同字段重建的结果一致的有 ${rebuilt} 条。`,
    '',
    outside || rebuilt !== 78
      ? '哈希没有锁住全部检索正文。正文只用于本地回放，报告不摘录正文。'
      : '这 78 条的额外字段没有改变归一后的检索正文，库存正文也与重建结果一致，可检索文本可以由快照哈希确定。报告不摘录正文。',
    '',
  ];
  return lines;
}

function renderStop(official, reason, details) {
  const lines = [
    '# find_videos 离线回放',
    '',
    reason,
    '',
    `正式 A 组在 0.600、Top-30 下复算为 Recall@15 ${fixed(official.recall)}、Precision@Returned ${fixed(official.precision)}，与 0.665950、0.786511 一致。查询 ${official.queries} 条，标注 ${official.gold_rows} 行。`,
    '',
    ...hashSection(details.checks || []),
    ...details.lines,
    '',
    '常规关键词对照没有运行。模型、Embedding、Reranker 请求都是 0。没有写云数据库，也没有改生产代码和正式结果。不开始付费复测。',
    '',
  ];
  return lines.join('\n');
}

function queryView(queryId, calls, tables, keyword, vector) {
  const gold = tables.gold.get(queryId) || [];
  const compared = compareUnions(
    unionIds(calls, 'old_ids'),
    unionIds(calls, 'new_ids'),
    relevantSet(gold),
    keyword.get(queryId) || new Set(),
    vector.get(queryId) || new Set(),
    labeledSet(gold),
    lowGradeSet(gold),
  );
  const oldIds = unionIds(calls, 'old_ids');
  const newIds = unionIds(calls, 'new_ids');
  return {
    query_id: queryId,
    group: groupOf(queryId),
    expected_match: (tables.queries.find((query) => query.query_id === queryId) || {}).expected_match || '',
    user_query: (tables.queries.find((query) => query.query_id === queryId) || {}).query || '',
    old_count: oldIds.length,
    new_count: newIds.length,
    old_ids: oldIds,
    new_ids: newIds,
    ...compared,
    flipped: groupOf(queryId) === 'no_match' && oldIds.length === 0 && newIds.length > 0,
  };
}

function renderExamples(examples, videosById) {
  if (!examples.length) {
    return ['没有找到需要单独展示的卡片变化。', ''];
  }
  const lines = [];
  examples.forEach((example, index) => {
    const entered = example.entered.map((item) => {
      const where = item.note
        ? item.note
        : (item.phrase_rank > 8
          ? `连续短语排在第 ${item.phrase_rank}，超过 8 张上限`
          : (item.phrase_rank === 0 ? '连续短语没有命中，关键词要求每个词都出现' : `连续短语排在第 ${item.phrase_rank}`));
      const rank = item.keyword_rank ? `，关键词档位 ${item.keyword_rank}` : '';
      return `${titleOf(videosById, item.id)}：${where}${rank}`;
    });
    lines.push(`${index + 1}. ${example.query_id}（${groupLabel(example.group)}）`);
    lines.push(`用户查询：${example.user_query}`);
    lines.push(`工具词：${example.tool_query}`);
    lines.push(`原卡片：${example.old_ids.length ? example.old_ids.map((id) => titleOf(videosById, id)).join('；') : '无'}`);
    lines.push(`新卡片：${example.new_ids.length ? example.new_ids.map((id) => titleOf(videosById, id)).join('；') : '无'}`);
    lines.push(entered.length ? `新相关视频如何进入：${entered.join('；')}` : '这次调用没有新增已标注相关视频。');
    lines.push(example.pushed.length ? `被换出的原有相关视频：${example.pushed.map((id) => titleOf(videosById, id)).join('；')}` : '没有换出原有相关视频。');
    lines.push('');
  });
  return lines;
}

function renderComparison(official, checks, replay, queries, examples, videosById) {
  const yes = queries.filter((query) => query.group === 'directed' || query.group === 'yes_control');
  const directed = yes.filter((query) => query.group === 'directed' && query.gainedDual.length);
  const control = yes.filter((query) => query.group === 'yes_control' && query.gainedDual.length);
  const gainedQueries = yes.filter((query) => query.gainedDual.length);
  const positiveNet = yes.filter((query) => query.gainedDual.length > query.lostDual.length);
  const gainedPairs = yes.reduce((sum, query) => sum + query.gainedDual.length, 0);
  const lostPairs = yes.reduce((sum, query) => sum + query.lost.length, 0);
  const flips = queries.filter((query) => query.flipped);
  const outside = checks.some((row) => row.blob_outside_hash === 'yes' || row.blob_equals_rebuilt !== 'yes');
  const label = outside ? '当前核验文本上的配对回放。' : '';
  const clear = positiveNet.length >= 2 && gainedPairs > lostPairs;
  const judgment = clear
    ? `有 ${positiveNet.length} 条不同的有答案查询出现双路遗漏相关视频的净增，且新增对数多于丢失的原有相关卡片。损失和无匹配代价已经列在下面。可以考虑之后做少量端到端复测。本轮不开始付费复测。`
    : (gainedQueries.length <= 1
      ? '双路遗漏相关视频的新增没有同时出现在多条不同查询上，建议停止这一改法。'
      : '原有相关卡片的损失抵消了新增，或者净增没有同时出现在多条查询上，建议停止这一改法。');
  const lines = [
    '# find_videos 离线回放',
    '',
    label,
    '',
    `在 ${gainedQueries.length} 条不同的有答案查询上，新方法带回了原工具、0.600 关键词路和向量路都漏掉的已标注相关视频。其中定向正例 ${directed.length} 条，有答案对照 ${control.length} 条；跨轮去重后共 ${gainedPairs} 对。同时丢失原有相关卡片 ${lostPairs} 对。12 条无匹配查询中，有 ${flips.length} 条从零卡片变成有卡片。`,
    '',
    '这些数字只说明工具会多给模型看哪些卡片，不能记成最终 Recall@15 或 Precision@Returned 的增益。',
    '',
    `正式 A 组在 0.600、Top-30 下复算为 Recall@15 ${fixed(official.recall)}、Precision@Returned ${fixed(official.precision)}，与 0.665950、0.786511 一致。`,
    '',
    ...hashSection(checks),
    '## 原工具复现',
    '',
    `已执行 ${replay.executed} 次。原本有卡片的 ${replay.nonempty} 次里，卡片编号和顺序完全一致的有 ${replay.nonempty_matched} 次。原本零卡片的 ${replay.zero} 次里，仍然返回零卡片的有 ${replay.zero_matched} 次。`,
    '',
    replay.mismatches.length ? `差异：${replay.mismatches.map((row) => `${row.query_id} 的「${row.tool_query}」`).join('；')}。` : '两类调用都没有差异。',
    '',
    '回放使用库存 `searchBlob`；它与重建结果不一致时才改用重建正文。视频只取快照中的 78 条，按 `_id` 升序，同义词为空，最多 8 张。这与当时“已发布集合必须等于快照”的检查一致。',
    '',
    '## 对照',
    '',
    '对照只改匹配方式：沿用现有关键词检索，每个词都要出现；标题命中为 3 档，品牌或型号命中为 2 档，其余正文命中为 1 档；再按档位、上架时间降序，两者相同则按 `_id` 升序。工具词、检索字段、78 条视频、调用次数和每次最多 8 张卡片都不变。没有按查询补词，也没有提高上限。',
    '',
    '| 分组 | 查询 | 有双路遗漏新增的查询 | 新增对数 | 丢失原有相关对数 | 从零卡片变成有卡片 |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const group of ['directed', 'yes_control', 'no_match']) {
    const rows = queries.filter((query) => query.group === group);
    lines.push(`| ${groupLabel(group)} | ${rows.length} | ${rows.filter((query) => query.gainedDual.length).length} | ${rows.reduce((sum, query) => sum + query.gainedDual.length, 0)} | ${rows.reduce((sum, query) => sum + query.lost.length, 0)} | ${rows.filter((query) => query.flipped).length} |`);
  }
  lines.push('');
  lines.push('| 查询 | 分组 | 新增双路遗漏相关 | 丢失原有相关 | 新增未标注 | 从零到有卡片 |');
  lines.push('| --- | --- | --- | --- | ---: | --- |');
  for (const query of queries) {
    lines.push(`| ${query.query_id} | ${groupLabel(query.group)} | ${query.gainedDual.length ? query.gainedDual.join(' ') : '无'} | ${query.lost.length ? query.lost.join(' ') : '无'} | ${query.unlabeled.length} | ${query.flipped ? '是' : '否'} |`);
  }
  lines.push('');
  lines.push('标注里没有低于 2 分的行。未标注只表示这条查询没有该视频的相关分，不等于已经确认不相关。');
  lines.push('');
  lines.push('## 例子');
  lines.push('');
  lines.push(...renderExamples(examples, videosById));
  lines.push('## 判断');
  lines.push('');
  lines.push(judgment);
  lines.push('');
  lines.push('模型、Embedding、Reranker 请求都是 0。没有写云数据库，也没有改生产代码和正式结果。');
  lines.push('');
  return { text: lines.join('\n'), judgment, clear, gainedQueries: gainedQueries.length, gainedPairs, lostPairs, flips: flips.length, positiveNet: positiveNet.length };
}

function pickExamples(executed, queries, videos, tables, keyword, vector) {
  const byQuery = new Map(queries.map((query) => [query.query_id, query]));
  const relevantOf = (queryId) => relevantSet(tables.gold.get(queryId) || []);
  const examples = [];
  const used = new Set();
  function push(kind, call) {
    if (!call || used.has(`${call.source}:${call.file}:${call.call_index}`) || examples.length >= 3) return;
    const relevant = relevantOf(call.query_id);
    const oldSet = new Set(call.old_ids);
    const newSet = new Set(call.new_ids);
    const entered = call.new_ids.filter((id) => !oldSet.has(id) && relevant.has(id)).map((id) => {
      const located = phraseRank(videos, call.tool_query, id);
      const scored = scoreVideo(videos.find((video) => video._id === id), expandQuery(call.tool_query, []));
      return { id, phrase_rank: located.rank, keyword_rank: scored ? scored.rank : 0 };
    });
    const pushed = call.old_ids.filter((id) => !newSet.has(id) && relevant.has(id));
    if (kind === 'gain' && !entered.length) return;
    if (kind === 'loss' && !pushed.length) return;
    if (kind === 'flip' && (call.old_ids.length || !call.new_ids.length || groupOf(call.query_id) !== 'no_match')) return;
    used.add(`${call.source}:${call.file}:${call.call_index}`);
    examples.push({
      kind,
      query_id: call.query_id,
      group: groupOf(call.query_id),
      user_query: (byQuery.get(call.query_id) || {}).user_query || '',
      tool_query: call.tool_query,
      old_ids: call.old_ids,
      new_ids: call.new_ids,
      entered,
      pushed,
    });
  }
  const keywordOf = keyword || new Map();
  const vectorOf = vector || new Map();
  const dualMiss = (call, id) => relevantOf(call.query_id).has(id)
    && !(keywordOf.get(call.query_id) || new Set()).has(id)
    && !(vectorOf.get(call.query_id) || new Set()).has(id);
  push('gain', executed.find((call) => call.new_ids.some((id) => !call.old_ids.includes(id) && dualMiss(call, id))));
  push('loss', executed.find((call) => call.old_ids.some((id) => !call.new_ids.includes(id) && relevantOf(call.query_id).has(id))));
  push('flip', executed.find((call) => groupOf(call.query_id) === 'no_match' && !call.old_ids.length && call.new_ids.length));
  return examples;
}

function writeStop(official, reason, details, summary) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (details.checks) writeCsv(path.join(OUT_DIR, 'video-checks.csv'), details.checks, Object.keys(details.checks[0] || { video_id: '' }));
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), renderStop(official, reason, details));
  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(Object.assign({
    label: 'find_videos 只读回放停止',
    model_calls: 0,
    embedding_calls: 0,
    reranker_calls: 0,
    official_recall: fixed(official.recall),
    official_precision: fixed(official.precision),
    alternative_ran: false,
  }, summary), null, 2));
}

async function main() {
  const official = reproduceOfficial();
  if (!official.matches) {
    console.error('正式 A 组没有复现。未读取云端。');
    process.exitCode = 2;
    return;
  }
  const calls = inventory();
  const executed = calls.filter((row) => row.executed === 'yes' && Array.isArray(row.video_ids));
  const nonempty = executed.filter((row) => row.video_ids.length > 0);
  const zeros = executed.filter((row) => row.video_ids.length === 0);
  const missingCards = calls.filter((row) => row.cards_saved === 'no');
  if (executed.length !== 84 || nonempty.length !== 23 || zeros.length !== 61 || missingCards.length !== 0) {
    console.error(`工具调用清单与已保存轨迹不一致：已执行 ${executed.length}，有卡片 ${nonempty.length}，零卡片 ${zeros.length}，缺卡片记录 ${missingCards.length}。未读取云端。`);
    process.exitCode = 2;
    return;
  }
  const missingEnv = ['TCB_ENV_ID', 'TCB_SECRET_ID', 'TCB_SECRET_KEY'].filter((name) => !String(process.env[name] || '').trim());
  if (missingEnv.length) {
    console.error(`当前终端缺少只读凭证：${missingEnv.join('、')}。未读取云端，未改报告。`);
    console.error('请在已有这些环境变量的终端执行：');
    console.error('Set-Location F:\\HQHagent\\HQH');
    console.error('node eval/search/scripts/hybrid-find-videos-replay.js');
    process.exitCode = 2;
    return;
  }
  const snapshot = loadSnapshot();
  if (snapshot.ids.length !== 78) {
    console.error(`快照视频数是 ${snapshot.ids.length}，不是 78。未读取云端。`);
    process.exitCode = 2;
    return;
  }
  let found;
  try {
    console.log('正在只读快照中的 78 个视频。不写数据库，不调用模型。');
    found = await readSnapshotVideos(snapshot.ids);
  } catch (error) {
    writeStop(official, `只读云端视频失败：${safeError(error)}。文本没有核验，对照没有运行。`, { checks: [], lines: [] }, { judgment: '文本无法核验' });
    console.error(`只读失败：${safeError(error)}`);
    process.exitCode = 2;
    return;
  }
  const prepared = prepareVideos(found, snapshot);
  if (prepared.problems.length || found.size !== 78) {
    writeStop(official, `78 条视频的身份、发布状态、内容哈希或上架时间没有全部对上：${prepared.problems.slice(0, 8).join('；')}。文本无法按快照核验，对照没有运行。`, {
      checks: prepared.checks,
      lines: [`核对 ${prepared.checks.length} 条，问题 ${prepared.problems.length} 个。`],
    }, { judgment: '文本无法核验', problems: prepared.problems.length });
    console.error(`文本无法核验：${prepared.problems.length} 个问题。`);
    process.exitCode = 2;
    return;
  }
  const videos = playbackVideos(found, prepared.checks);
  const replayRows = [];
  for (const call of executed) {
    const got = findVideos(videos, call.tool_query, []).map((card) => card.id);
    replayRows.push(Object.assign({}, call, { old_ids: call.video_ids, new_ids: got, replay_match: sameIds(call.video_ids, got) ? 'yes' : 'no' }));
  }
  const nonemptyRows = replayRows.filter((row) => row.old_ids.length > 0);
  const zeroRows = replayRows.filter((row) => row.old_ids.length === 0);
  const mismatches = replayRows.filter((row) => row.replay_match !== 'yes');
  const replay = {
    executed: replayRows.length,
    nonempty: nonemptyRows.length,
    nonempty_matched: nonemptyRows.filter((row) => row.replay_match === 'yes').length,
    zero: zeroRows.length,
    zero_matched: zeroRows.filter((row) => row.replay_match === 'yes').length,
    mismatches: mismatches.map((row) => ({ query_id: row.query_id, tool_query: row.tool_query, expected: row.old_ids.join(' '), got: row.new_ids.join(' ') })),
  };
  if (mismatches.length) {
    writeStop(official, `历史卡片没有全部复现。原本有卡片的 ${replay.nonempty} 次里一致 ${replay.nonempty_matched} 次，原本零卡片的 ${replay.zero} 次里一致 ${replay.zero_matched} 次。对照没有运行。`, {
      checks: prepared.checks,
      lines: mismatches.slice(0, 12).map((row) => `${row.query_id}｜${row.tool_query}｜保存 ${row.old_ids.join(' ') || '无'}｜复现 ${row.new_ids.join(' ') || '无'}`),
    }, { judgment: '历史卡片无法可靠复现', replay });
    console.error(`复现失败：有卡片 ${replay.nonempty_matched}/${replay.nonempty}，零卡片 ${replay.zero_matched}/${replay.zero}。`);
    process.exitCode = 2;
    return;
  }
  const tables = loadTables();
  const keyword = laneSets(path.join(HYBRID, 'keyword-results.csv'));
  const vector = laneSets(path.join(HYBRID, 'rag-results.csv'));
  const withAlternative = replayRows.map((row) => Object.assign({}, row, { new_ids: keywordTop(videos, row.tool_query, 8) }));
  const queryIds = [];
  for (const row of withAlternative) {
    if (!queryIds.includes(row.query_id)) queryIds.push(row.query_id);
  }
  const expectedQueries = DIRECTED.concat(YES_CONTROL, NO_MATCH);
  const absentQueries = expectedQueries.filter((id) => !queryIds.includes(id));
  if (queryIds.length !== 24 || absentQueries.length) {
    writeStop(official, `已复现的调用没有覆盖约定的 4 条定向正例、8 条有答案对照和 12 条无匹配查询。对照没有运行。`, {
      checks: prepared.checks,
      lines: [`缺少 ${absentQueries.join('、') || '无'}。实际查询 ${queryIds.length} 条。`],
    }, { judgment: '查询覆盖不足', replay });
    process.exitCode = 2;
    return;
  }
  const queries = queryIds.map((queryId) => queryView(queryId, withAlternative.filter((row) => row.query_id === queryId), tables, keyword, vector));
  const videosById = new Map(videos.map((video) => [video._id, video]));
  const examples = pickExamples(withAlternative, queries, videos, tables, keyword, vector);
  const rendered = renderComparison(official, prepared.checks, replay, queries, examples, videosById);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  writeCsv(path.join(OUT_DIR, 'video-checks.csv'), prepared.checks, Object.keys(prepared.checks[0]));
  writeCsv(path.join(OUT_DIR, 'calls.csv'), withAlternative.map((row) => ({
    source: row.source,
    file: row.file,
    query_id: row.query_id,
    call_index: row.call_index,
    tool_query: row.tool_query,
    replay_match: row.replay_match,
    old_ids: row.old_ids.join(' '),
    new_ids: row.new_ids.join(' '),
  })), ['source', 'file', 'query_id', 'call_index', 'tool_query', 'replay_match', 'old_ids', 'new_ids']);
  const pairRows = [];
  for (const query of queries) {
    for (const id of query.gainedDual) pairRows.push({ query_id: query.query_id, group: query.group, video_id: id, change: 'gained_dual_miss' });
    for (const id of query.lost) pairRows.push({ query_id: query.query_id, group: query.group, video_id: id, change: 'lost_relevant' });
    for (const id of query.unlabeled) pairRows.push({ query_id: query.query_id, group: query.group, video_id: id, change: 'added_unlabeled' });
  }
  writeCsv(path.join(OUT_DIR, 'pairs.csv'), pairRows, ['query_id', 'group', 'video_id', 'change']);
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), rendered.text);
  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify({
    label: rendered.clear ? 'find_videos 关键词对照有跨查询净增' : 'find_videos 关键词对照没有清楚净收益',
    model_calls: 0,
    embedding_calls: 0,
    reranker_calls: 0,
    cloud_writes: 0,
    official_recall: fixed(official.recall),
    official_precision: fixed(official.precision),
    videos_read: 78,
    replay,
    version_label: rendered.text.startsWith('# find_videos 离线回放\n\n当前核验文本上的配对回放') ? '当前核验文本上的配对回放' : '',
    yes_queries_with_dual_miss_gain: rendered.gainedQueries,
    dual_miss_pairs: rendered.gainedPairs,
    lost_relevant_pairs: rendered.lostPairs,
    no_match_zero_to_cards: rendered.flips,
    positive_net_queries: rendered.positiveNet,
    alternative_ran: true,
    judgment: rendered.judgment,
  }, null, 2));
  console.log(JSON.stringify({
    replay_nonempty: `${replay.nonempty_matched}/${replay.nonempty}`,
    replay_zero: `${replay.zero_matched}/${replay.zero}`,
    yes_queries_with_dual_miss_gain: rendered.gainedQueries,
    lost_relevant_pairs: rendered.lostPairs,
    no_match_zero_to_cards: rendered.flips,
    alternative_ran: true,
  }));
}

function splitIds(value) {
  if (Array.isArray(value)) return value.filter(Boolean);
  return String(value || '').split(/\s+/).filter(Boolean);
}

function rescoreSaved() {
  const official = reproduceOfficial();
  const saved = readTable(path.join(OUT_DIR, 'calls.csv'));
  const checks = readTable(path.join(OUT_DIR, 'video-checks.csv'));
  if (!official.matches || saved.length !== 84 || checks.length !== 78 || saved.some((row) => row.replay_match !== 'yes')) {
    console.error('已保存的回放不完整，不能只重算配对。');
    process.exitCode = 2;
    return;
  }
  const replayRows = saved.map((row) => ({
    source: row.source,
    file: row.file,
    query_id: row.query_id,
    call_index: Number(row.call_index),
    tool_query: row.tool_query,
    old_ids: splitIds(row.old_ids),
    new_ids: splitIds(row.new_ids),
  }));
  const nonempty = replayRows.filter((row) => row.old_ids.length);
  const zeros = replayRows.filter((row) => !row.old_ids.length);
  const replay = {
    executed: replayRows.length,
    nonempty: nonempty.length,
    nonempty_matched: nonempty.length,
    zero: zeros.length,
    zero_matched: zeros.length,
    mismatches: [],
  };
  const tables = loadTables();
  const keyword = laneSets(path.join(HYBRID, 'keyword-results.csv'));
  const vector = laneSets(path.join(HYBRID, 'rag-results.csv'));
  const queryIds = [];
  for (const row of replayRows) {
    if (!queryIds.includes(row.query_id)) queryIds.push(row.query_id);
  }
  const queries = queryIds.map((queryId) => queryView(queryId, replayRows.filter((row) => row.query_id === queryId), tables, keyword, vector));
  const titles = new Map();
  for (const row of readTable(path.join(__dirname, '../datasets/120data/baseline-v2/video-snapshot.csv'))) {
    titles.set(row.video_id, row.video_title || '');
  }
  for (const rows of tables.gold.values()) {
    for (const row of rows) titles.set(row.video_id, row.video_title || titles.get(row.video_id) || '');
  }
  const videosById = new Map(Array.from(titles, ([id, title]) => [id, { _id: id, title }]));
  const examples = [];
  const used = new Set();
  function pushExample(kind, call) {
    if (!call || examples.length >= 3) return;
    const key = `${call.file}:${call.call_index}`;
    if (used.has(key)) return;
    const query = queries.find((item) => item.query_id === call.query_id);
    const relevant = relevantSet(tables.gold.get(call.query_id) || []);
    const oldSet = new Set(call.old_ids);
    const newSet = new Set(call.new_ids);
    const entered = call.new_ids.filter((id) => !oldSet.has(id) && relevant.has(id)).map((id) => ({
      id,
      note: '出现在这次关键词对照的 8 张卡片里，同一次原工具卡片没有它',
    }));
    const pushed = call.old_ids.filter((id) => !newSet.has(id) && relevant.has(id));
    if (kind === 'gain' && !entered.some((item) => query.gainedDual.includes(item.id))) return;
    if (kind === 'loss' && !pushed.some((id) => query.lost.includes(id))) return;
    if (kind === 'flip' && (call.old_ids.length || !call.new_ids.length || query.group !== 'no_match')) return;
    used.add(key);
    examples.push({
      query_id: call.query_id,
      group: query.group,
      user_query: query.user_query,
      tool_query: call.tool_query,
      old_ids: call.old_ids,
      new_ids: call.new_ids,
      entered,
      pushed,
    });
  }
  pushExample('gain', replayRows.find((call) => {
    const query = queries.find((item) => item.query_id === call.query_id);
    return call.new_ids.some((id) => query.gainedDual.includes(id) && !call.old_ids.includes(id));
  }));
  pushExample('loss', replayRows.find((call) => {
    const query = queries.find((item) => item.query_id === call.query_id);
    return call.old_ids.some((id) => query.lost.includes(id) && !call.new_ids.includes(id));
  }));
  pushExample('flip', replayRows.find((call) => groupOf(call.query_id) === 'no_match' && !call.old_ids.length && call.new_ids.length));
  const rendered = renderComparison(official, checks, replay, queries, examples, videosById);
  writeCsv(path.join(OUT_DIR, 'calls.csv'), replayRows.map((row) => ({
    source: row.source,
    file: row.file,
    query_id: row.query_id,
    call_index: row.call_index,
    tool_query: row.tool_query,
    replay_match: 'yes',
    old_ids: row.old_ids.join(' '),
    new_ids: row.new_ids.join(' '),
  })), ['source', 'file', 'query_id', 'call_index', 'tool_query', 'replay_match', 'old_ids', 'new_ids']);
  const pairRows = [];
  for (const query of queries) {
    for (const id of query.gainedDual) pairRows.push({ query_id: query.query_id, group: query.group, video_id: id, change: 'gained_dual_miss' });
    for (const id of query.lost) pairRows.push({ query_id: query.query_id, group: query.group, video_id: id, change: 'lost_relevant' });
    for (const id of query.unlabeled) pairRows.push({ query_id: query.query_id, group: query.group, video_id: id, change: 'added_unlabeled' });
  }
  writeCsv(path.join(OUT_DIR, 'pairs.csv'), pairRows, ['query_id', 'group', 'video_id', 'change']);
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), rendered.text);
  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify({
    label: rendered.clear ? 'find_videos 关键词对照有跨查询净增' : 'find_videos 关键词对照没有清楚净收益',
    model_calls: 0,
    embedding_calls: 0,
    reranker_calls: 0,
    cloud_writes: 0,
    official_recall: fixed(official.recall),
    official_precision: fixed(official.precision),
    videos_read: 78,
    replay,
    version_label: rendered.text.includes('当前核验文本上的配对回放') ? '当前核验文本上的配对回放' : '',
    yes_queries_with_dual_miss_gain: rendered.gainedQueries,
    dual_miss_pairs: rendered.gainedPairs,
    lost_relevant_pairs: rendered.lostPairs,
    no_match_zero_to_cards: rendered.flips,
    positive_net_queries: rendered.positiveNet,
    alternative_ran: true,
    rescored_from_saved_cards: true,
    judgment: rendered.judgment,
  }, null, 2));
  console.log(JSON.stringify({
    replay_nonempty: `${replay.nonempty_matched}/${replay.nonempty}`,
    replay_zero: `${replay.zero_matched}/${replay.zero}`,
    yes_queries_with_dual_miss_gain: rendered.gainedQueries,
    dual_miss_pairs: rendered.gainedPairs,
    lost_relevant_pairs: rendered.lostPairs,
    no_match_zero_to_cards: rendered.flips,
    positive_net_queries: rendered.positiveNet,
  }));
}

if (require.main === module) {
  const start = process.argv.includes('--rescore') ? Promise.resolve(rescoreSaved()) : main();
  start.catch((error) => {
    console.error(safeError(error));
    process.exitCode = 2;
  });
}

module.exports = {
  keywordTop,
  blobOutsideHash,
  compareUnions,
  sameIds,
  relevantSet,
};

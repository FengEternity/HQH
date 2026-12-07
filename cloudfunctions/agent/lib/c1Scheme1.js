'use strict';

const {
  DISPLAY_LIMIT,
  c1TimeoutMs,
  ratePool,
  rrfOrder,
  scheme1CandidateIds,
  sortedIds,
} = require('./c1Rank');

function fieldMap(keywordLane, vectorLane, cardById) {
  const fields = new Map();
  const remember = (item) => {
    if (!item || !item.id || fields.has(String(item.id))) return;
    fields.set(String(item.id), {
      title: item.title || '',
      brandName: item.brandName || '',
      brandId: item.brandId || '',
      modelName: item.modelName || '',
      tags: Array.isArray(item.tags) ? item.tags : [],
      intro: item.intro || '',
      coverFileId: item.coverFileId || '',
      summary: item.summary || item.intro || '',
      posterUrl: item.posterUrl || '',
    });
  };
  for (const item of keywordLane || []) remember(item);
  for (const item of vectorLane || []) remember(item);
  for (const card of Object.values(cardById || {})) remember(card);
  return fields;
}

function displayItem(id, fields) {
  const row = fields.get(String(id)) || {};
  return {
    type: 'video',
    id: String(id),
    title: row.title || '',
    coverFileId: row.coverFileId || '',
    summary: row.summary || '',
    brandName: row.brandName || '',
    brandId: row.brandId || '',
    modelName: row.modelName || '',
    tags: Array.isArray(row.tags) ? row.tags : [],
    posterUrl: row.posterUrl || '',
  };
}

function resultOf(ids, fields, ranking, degrade) {
  return {
    ok: true,
    scene: 'video',
    items: ids.slice(0, DISPLAY_LIMIT).map((id) => displayItem(id, fields)),
    ranking,
    degrade: degrade || '',
  };
}

function scheme1SearchRequest(query) {
  return { scene: 'video', query, mode: 'ai', profile: 'scheme1' };
}

async function composeScheme1Result(input) {
  const keywordLane = input.keywordLane || [];
  const vectorLane = input.vectorLane || [];
  const recall = input.recall || {};
  const confirmed = Boolean(recall.confirmed);
  const acceptedIds = confirmed ? (recall.acceptedIds || []) : [];
  const pool = scheme1CandidateIds({ keywordLane, vectorLane, acceptedIds, confirmed });
  const fields = fieldMap(keywordLane, vectorLane, recall.cardById);
  const fallback = (reason) => resultOf(
    rrfOrder({ keywordLane, vectorLane, acceptedIds, confirmed }),
    fields,
    'rrf',
    reason,
  );
  if (!pool.length) {
    return { ok: true, scene: 'video', items: [], ranking: 'empty', degrade: '' };
  }
  if (input.contentRejected) {
    return fallback('CONTENT_REJECTED');
  }
  const timeoutMs = c1TimeoutMs(input.now || Date.now, input.startedAt, input.budgetMs);
  if (!timeoutMs) {
    return fallback('C1_TIME_BUDGET');
  }
  const modelIds = sortedIds(pool);
  const rating = await ratePool({
    chat: input.chat,
    queryText: input.query,
    ids: modelIds,
    videosById: fields,
    timeoutMs,
  });
  if (rating.status !== 'OK') {
    return fallback(rating.reason || 'C1_FAILED');
  }
  return resultOf(rating.order, fields, 'c1', '');
}

module.exports = {
  composeScheme1Result,
  fieldMap,
  scheme1SearchRequest,
};

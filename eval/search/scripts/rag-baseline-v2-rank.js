'use strict';

const { EMBEDDING_DIM, EMBEDDING_MODEL } = require('../../../cloudfunctions/search/lib/searchConfig');
const { expandQuery } = require('../../../cloudfunctions/search/lib/keywordSearch');
const { cosine, usableChunk } = require('../../../cloudfunctions/search/lib/vectorRank');

const CANDIDATE_LIMIT = 30;
const EVAL_WINDOW = 15;
const V2_THRESHOLD = 0.6;

function rankCandidates({ videos, chunks, queryEmbedding, model, threshold, limit }) {
  const modelName = model || EMBEDDING_MODEL;
  const floor = typeof threshold === 'number' && Number.isFinite(threshold) ? threshold : null;
  const cap = Number.isFinite(limit) ? limit : CANDIDATE_LIMIT;
  const byId = new Map();
  for (const chunk of chunks || []) {
    if (chunk && chunk.sourceId) byId.set(String(chunk.sourceId), chunk);
  }
  const hits = [];
  for (const video of videos || []) {
    if (!video || video.status !== 'published') continue;
    const chunk = byId.get(String(video._id));
    if (!usableChunk(video, chunk, modelName)) continue;
    hits.push({
      video_id: String(video._id),
      video_title: String(video.title || ''),
      published_at: Number(video.publishedAt) || 0,
      cosine: cosine(queryEmbedding, chunk.embedding),
    });
  }
  hits.sort((left, right) => {
    if (right.cosine !== left.cosine) return right.cosine - left.cosine;
    if (right.published_at !== left.published_at) return right.published_at - left.published_at;
    return left.video_id.localeCompare(right.video_id);
  });
  const passing = floor == null ? hits : hits.filter((hit) => hit.cosine >= floor);
  return passing.slice(0, cap);
}

function verifyQueryCache(queries, synonyms, cache) {
  const errors = [];
  if (!cache || cache.model !== EMBEDDING_MODEL) {
    errors.push(`缓存模型不是 ${EMBEDDING_MODEL}`);
  }
  const items = (cache && cache.items) || {};
  if (Object.keys(items).length !== queries.length) {
    errors.push(`缓存查询数 ${Object.keys(items).length}，查询表 ${queries.length}`);
  }
  for (const query of queries) {
    const sentence = expandQuery(query.query, synonyms).join(' ');
    const item = items[query.query_id];
    if (!item) {
      errors.push(`${query.query_id} 没有缓存向量`);
      continue;
    }
    if (item.sentence !== sentence) {
      errors.push(`${query.query_id} 的同义词展开结果与缓存不一致`);
    }
    if (!Array.isArray(item.embedding) || item.embedding.length !== EMBEDDING_DIM) {
      errors.push(`${query.query_id} 的向量维度不是 ${EMBEDDING_DIM}`);
    }
  }
  return errors;
}

function microsSince(started) {
  return Number((process.hrtime.bigint() - started) / 1000n);
}

function catalogExpected(catalog, synonymCount) {
  const problems = [];
  if (catalog.publishedVideos !== 78) problems.push(`已上架视频 ${catalog.publishedVideos}`);
  if (catalog.chunkDocuments !== 78) problems.push(`向量块总数 ${catalog.chunkDocuments}`);
  if (catalog.usableChunks !== 78) problems.push(`可用向量块 ${catalog.usableChunks}`);
  if (catalog.videosWithoutUsableChunk !== 0) problems.push(`无可用块 ${catalog.videosWithoutUsableChunk}`);
  if (catalog.duplicateVideoChunks !== 0) problems.push(`重复视频块 ${catalog.duplicateVideoChunks}`);
  if (synonymCount !== 0) problems.push(`同义词 ${synonymCount}`);
  return problems;
}

module.exports = {
  CANDIDATE_LIMIT,
  EVAL_WINDOW,
  V2_THRESHOLD,
  catalogExpected,
  microsSince,
  rankCandidates,
  verifyQueryCache,
};

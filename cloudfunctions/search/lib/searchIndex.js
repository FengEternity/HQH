'use strict';

const { buildSearchBlob, searchPublished } = require('./keywordSearch');
const {
  COSINE_THRESHOLD,
  EMBEDDING_DIM,
  EMBEDDING_MODEL,
  VECTOR_CAP,
} = require('./searchConfig');
const { decideNotice, mergeVideos } = require('./mergeNotice');
const { selectVectorHits } = require('./vectorRank');

function withSearchBlob(video) {
  if (video && video.searchBlob) {
    return video;
  }
  return Object.assign({}, video, { searchBlob: buildSearchBlob(video || {}) });
}

function toVideoItem(video) {
  return {
    type: 'video',
    id: video._id,
    title: video.title || '',
    coverFileId: video.coverFileId || '',
    summary: video.intro || video.searchAbstract || '',
    brandName: video.brandName || '',
    brandId: video.brandId || '',
    modelName: video.modelName || '',
    tags: Array.isArray(video.tags) ? video.tags : [],
  };
}

function toLaneItem(video, rank) {
  return Object.assign(toVideoItem(video), {
    intro: video.intro || '',
    rank,
  });
}

function resolveSearchMode(mode) {
  return mode === 'ai' ? 'ai' : 'keyword';
}

function runSearch(input) {
  const scene = input && input.scene;
  if (scene !== 'video' && scene !== 'product') {
    return { ok: false, code: 'BAD_INPUT' };
  }
  if (scene === 'product') {
    return { ok: true, scene, items: [] };
  }
  const query = input && input.query;
  if (!String(query || '').trim()) {
    return { ok: true, scene, items: [] };
  }
  const synonyms = (input && input.synonyms) || [];
  const videos = ((input && input.videos) || []).map(withSearchBlob);
  const keywordHits = searchPublished(videos, query, synonyms);
  const keywordItems = keywordHits.map(toVideoItem);
  const libraryTruncated = Boolean(input && input.libraryTruncated);
  if (resolveSearchMode(input && input.mode) !== 'ai') {
    const keywordResult = {
      ok: true,
      scene,
      items: keywordItems,
    };
    if (libraryTruncated) {
      keywordResult.notice = 'library_overflow';
    }
    return keywordResult;
  }
  const published = videos.filter((video) => video && video.status === 'published');
  const threshold = input && Object.prototype.hasOwnProperty.call(input, 'threshold')
    ? input.threshold
    : COSINE_THRESHOLD;
  const vectorEnabled = typeof threshold === 'number' && Number.isFinite(threshold);
  const overCap = published.length > VECTOR_CAP;
  let embedError = Boolean(input && input.embedError);
  let indexed = 0;
  let expected = 0;
  let vectorHits = [];
  if (vectorEnabled && !overCap && !embedError && published.length > 0) {
    const queryEmbedding = input && input.queryEmbedding;
    if (!Array.isArray(queryEmbedding) || queryEmbedding.length !== EMBEDDING_DIM) {
      embedError = true;
    } else {
      const ranked = selectVectorHits({
        videos: published,
        chunks: input.chunks || [],
        queryEmbedding,
        threshold,
        limit: input && input.vectorLimit,
        model: (input && input.embeddingModel) || EMBEDDING_MODEL,
      });
      indexed = ranked.indexed;
      expected = ranked.expected;
      vectorHits = ranked.hits;
    }
  }
  const notice = decideNotice({
    publishedCount: published.length,
    libraryTruncated,
    vectorEnabled,
    embedError: vectorEnabled && embedError,
    overCap: vectorEnabled && overCap,
    indexed,
    expected,
  });
  const usableVectorHits = vectorEnabled && !embedError && !overCap ? vectorHits : [];
  const merged = mergeVideos(keywordHits, usableVectorHits);
  const keywordIds = new Set(keywordHits.map((video) => String(video && video._id)));
  const result = {
    ok: true,
    scene,
    items: merged.map(toVideoItem),
    keywordItems,
    semanticOnlyItems: merged.filter((video) => !keywordIds.has(String(video && video._id))).map(toVideoItem),
  };
  if (notice) {
    result.notice = notice;
  }
  if (input && input.profile === 'scheme1') {
    result.keywordLane = keywordHits.map((video, index) => toLaneItem(video, index + 1));
    result.vectorLane = usableVectorHits.map((hit, index) => toLaneItem(hit.video, index + 1));
  }
  return result;
}

module.exports = {
  resolveSearchMode,
  runSearch,
};

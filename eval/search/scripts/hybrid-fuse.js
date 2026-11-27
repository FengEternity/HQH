'use strict';

const { buildSearchBlob, scoreVideo, expandQuery, searchPublished } = require('../../../cloudfunctions/search/lib/keywordSearch');

const RRF_K = 60;
const TIE_BREAK = 'tier_desc,published_at_desc,video_id_asc';

function withSearchBlob(video) {
  if (video && video.searchBlob) return video;
  return Object.assign({}, video, { searchBlob: buildSearchBlob(video || {}) });
}

function keywordRank(videos, query, synonyms) {
  const tokens = expandQuery(query, synonyms);
  if (!tokens.length) return [];
  const hits = [];
  for (const video of videos || []) {
    const prepared = withSearchBlob(video);
    const scored = scoreVideo(prepared, tokens);
    if (!scored) continue;
    hits.push({
      video_id: String(prepared._id),
      video_title: String(prepared.title || ''),
      tier: scored.rank,
      published_at: scored.publishedAt,
    });
  }
  hits.sort((left, right) => {
    if (right.tier !== left.tier) return right.tier - left.tier;
    if (right.published_at !== left.published_at) return right.published_at - left.published_at;
    return left.video_id.localeCompare(right.video_id);
  });
  return hits.map((hit, index) => Object.assign({ rank: index + 1 }, hit));
}

function productionKeywordIds(videos, query, synonyms) {
  return searchPublished((videos || []).map(withSearchBlob), query, synonyms).map((video) => String(video._id));
}

function fuseLanes(lanes, k) {
  const constant = Number.isFinite(k) ? k : RRF_K;
  if (!(constant > 0)) {
    throw new Error('RRF k 必须大于 0');
  }
  const byId = new Map();
  for (const lane of lanes || []) {
    if (!lane || lane.status === 'FAILED') continue;
    const seen = new Set();
    for (const hit of lane.hits || []) {
      const id = String(hit.video_id || '');
      const rank = Number(hit.rank);
      if (!id || !Number.isInteger(rank) || rank < 1) {
        throw new Error(`${lane.source || 'lane'} 的排名无效`);
      }
      if (seen.has(id)) {
        throw new Error(`${lane.source || 'lane'} 出现重复视频 ${id}`);
      }
      seen.add(id);
      if (!byId.has(id)) {
        byId.set(id, {
          video_id: id,
          video_title: String(hit.video_title || ''),
          ranks: {},
        });
      }
      const row = byId.get(id);
      if (!row.video_title && hit.video_title) row.video_title = String(hit.video_title);
      row.ranks[lane.source] = rank;
    }
  }
  const fused = [];
  for (const row of byId.values()) {
    let score = 0;
    for (const rank of Object.values(row.ranks)) {
      score += 1 / (constant + rank);
    }
    fused.push({
      video_id: row.video_id,
      video_title: row.video_title,
      rrf_score: score,
      keyword_rank: row.ranks.keyword || '',
      rag_rank: row.ranks.rag || '',
      llm_rank: row.ranks.llm || '',
    });
  }
  fused.sort((left, right) => {
    if (right.rrf_score !== left.rrf_score) return right.rrf_score - left.rrf_score;
    return left.video_id.localeCompare(right.video_id);
  });
  return fused.map((row, index) => Object.assign({ rank: index + 1 }, row));
}

function snapshotProblems(snapshotRows, videos) {
  const problems = [];
  const snapIds = new Set();
  const bySnap = new Map();
  for (const row of snapshotRows || []) {
    if (!row.video_id || snapIds.has(row.video_id)) {
      problems.push(`快照编号重复或为空：${row.video_id || ''}`);
      continue;
    }
    snapIds.add(row.video_id);
    bySnap.set(row.video_id, row);
  }
  if (snapIds.size !== 78) problems.push(`快照视频数 ${snapIds.size}`);
  const liveIds = new Set();
  for (const video of videos || []) {
    const id = String(video && video._id || '');
    if (!id || liveIds.has(id)) {
      problems.push(`线上视频编号重复或为空：${id}`);
      continue;
    }
    liveIds.add(id);
    if (!snapIds.has(id)) problems.push(`快照之外的视频 ${id}`);
    const expected = bySnap.get(id);
    if (expected && String(video.contentHash || '') !== String(expected.content_hash || '')) {
      problems.push(`内容哈希变化 ${id}`);
    }
  }
  for (const id of snapIds) {
    if (!liveIds.has(id)) problems.push(`快照视频缺失 ${id}`);
  }
  return problems;
}

module.exports = {
  RRF_K,
  TIE_BREAK,
  fuseLanes,
  keywordRank,
  productionKeywordIds,
  snapshotProblems,
  withSearchBlob,
};

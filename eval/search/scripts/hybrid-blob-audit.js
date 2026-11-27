'use strict';

const { buildSearchBlob } = require('../../../cloudfunctions/search/lib/keywordSearch');

const HASH_FIELDS = ['title', 'intro', 'tags', 'brandName', 'modelName', 'transcript'];
const BLOB_ONLY_FIELDS = ['searchAbstract', 'entities.models', 'entities.actions', 'entities.menus', 'entities.aliases', 'transcriptSegments'];

function hashCoveredBlob(video) {
  const source = video || {};
  const fields = {
    title: source.title,
    intro: source.intro,
    tags: source.tags,
    brandName: source.brandName,
    modelName: source.modelName,
    transcript: source.transcript,
  };
  if (!String(source.transcript || '').trim()) {
    fields.transcriptSegments = source.transcriptSegments;
  }
  return buildSearchBlob(fields);
}

function rebuiltBlob(video) {
  return buildSearchBlob(video || {});
}

function actualSearchBlob(video) {
  if (video && video.searchBlob) return String(video.searchBlob);
  return rebuiltBlob(video);
}

function entityChars(video) {
  return buildSearchBlob({ entities: video && video.entities }).length;
}

function auditVideo(video, expectedHash) {
  const actual = actualSearchBlob(video);
  const rebuilt = rebuiltBlob(video);
  const covered = hashCoveredBlob(video);
  return {
    video_id: String(video && video._id || ''),
    content_hash_match: String(video && video.contentHash || '') === String(expectedHash || '') ? 'Yes' : 'No',
    has_stored_blob: video && video.searchBlob ? 'Yes' : 'No',
    stored_equals_rebuilt: video && video.searchBlob && String(video.searchBlob) === rebuilt ? 'Yes' : 'No',
    actual_equals_hash_covered: actual === covered ? 'Yes' : 'No',
    abstract_chars: String(video && video.searchAbstract || '').trim().length,
    entity_chars: entityChars(video),
    segment_count: Array.isArray(video && video.transcriptSegments) ? video.transcriptSegments.length : 0,
  };
}

function auditVideos(videos, snapshotRows) {
  const hashes = new Map((snapshotRows || []).map((row) => [row.video_id, row.content_hash]));
  return (videos || []).map((video) => auditVideo(video, hashes.get(String(video && video._id || ''))));
}

function resultSignature(rows) {
  return (rows || [])
    .filter((row) => row && row.video_id)
    .map((row) => [row.rank, row.video_id, row.tier, row.published_at].map((value) => String(value == null ? '' : value)).join('|'))
    .join(';');
}

function keywordResultDiffs(freshRows, savedRows) {
  const group = (rows) => {
    const byId = new Map();
    for (const row of rows || []) {
      if (!byId.has(row.query_id)) byId.set(row.query_id, []);
      byId.get(row.query_id).push(row);
    }
    return byId;
  };
  const fresh = group(freshRows);
  const saved = group(savedRows);
  const ids = Array.from(new Set([...fresh.keys(), ...saved.keys()])).sort();
  const diffs = [];
  for (const queryId of ids) {
    const left = resultSignature(fresh.get(queryId));
    const right = resultSignature(saved.get(queryId));
    if (left !== right) diffs.push(queryId);
  }
  return diffs;
}

module.exports = {
  BLOB_ONLY_FIELDS,
  HASH_FIELDS,
  actualSearchBlob,
  auditVideo,
  auditVideos,
  hashCoveredBlob,
  keywordResultDiffs,
  rebuiltBlob,
  resultSignature,
};

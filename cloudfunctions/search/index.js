'use strict';

const cloud = require('wx-server-sdk');
const crypto = require('crypto');
const { resolveSearchMode, runSearch } = require('./lib/searchIndex');
const { attachResultPosters } = require('./lib/resolvePosterUrls');
const { createReadCache, readCatalogChunks, writeCatalogChunks } = require('./lib/searchCatalogCache');
const { verifyTicket } = require('./lib/ticket');
const { expandQuery } = require('./lib/keywordSearch');
const { contentHash } = require('./lib/chunkText');
const { attemptEmbed, markStaleForRewrite, shouldCommit, outcomeKind } = require('./lib/indexAttempt');
const { embedChunkText } = require('./lib/embedClient');
const { createTask, driveIndexTask, taskView } = require('./lib/indexTask');
const { auditChunks, scorePublishedVideos } = require('./lib/vectorRank');
const { COSINE_THRESHOLD, EMBEDDING_MODEL, INDEX_BATCH_SIZE, MAX_INPUT_CHARS, SCHEME1_COSINE_THRESHOLD, SCHEME1_VECTOR_LIMIT, VECTOR_CAP } = require('./lib/searchConfig');
const { resolveQueryEmbedding } = require('./lib/queryEmbeddingCache');
const { loadAllPages } = require('./lib/pagedRead');
const { findVideos } = require('./lib/findVideos');
const { cleanupQueryCache } = require('./lib/cleanupQueryCache');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

function badInput() {
  const error = new Error('BAD_INPUT');
  error.code = 'BAD_INPUT';
  throw error;
}

function requireAdmin(ticket) {
  const pin = process.env.ADMIN_PIN;
  if (!verifyTicket(pin, ticket)) {
    badInput();
  }
}

function missingDocument(error) {
  const text = String((error && (error.errMsg || error.message)) || '');
  return /not exist|does not exist|cannot find|不存在|DOCUMENT_NOT_FOUND/i.test(text);
}

const PUBLISHED_PAGE_SIZE = 1000;
const PUBLISHED_HARD_CAP = 5000;

const videosCache = createReadCache();
const synonymsCache = createReadCache();

async function loadPublishedVideosFresh() {
  const { rows, truncated } = await loadAllPages(async (skip, limit) => {
    const res = await db
      .collection('videos')
      .where({ status: 'published' })
      .field({
        title: true,
        intro: true,
        brandId: true,
        brandName: true,
        productId: true,
        modelName: true,
        tags: true,
        coverFileId: true,
        videoFileId: true,
        status: true,
        publishedAt: true,
        searchBlob: true,
        searchAbstract: true,
        contentHash: true,
      })
      .skip(skip)
      .limit(limit)
      .get();
    return res.data || [];
  }, { pageSize: PUBLISHED_PAGE_SIZE, hardCap: PUBLISHED_HARD_CAP });
  return { videos: rows, truncated };
}

async function loadPublishedVideos() {
  const cached = videosCache.read(Date.now());
  if (cached) {
    return cached;
  }
  const loaded = await loadPublishedVideosFresh();
  videosCache.write(loaded, Date.now());
  return loaded;
}

async function loadSynonymsFresh() {
  const res = await db.collection('synonyms').limit(200).get();
  return res.data || [];
}

async function loadSynonyms() {
  const cached = synonymsCache.read(Date.now());
  if (cached) {
    return cached;
  }
  const loaded = await loadSynonymsFresh();
  synonymsCache.write(loaded, Date.now());
  return loaded;
}

function invalidateCatalogReads() {
  videosCache.invalidate();
  synonymsCache.invalidate();
}

async function readVideo(id) {
  const snap = await db.collection('videos').doc(id).get();
  if (!snap || !snap.data) {
    return null;
  }
  return Object.assign({ _id: id }, snap.data);
}

async function readChunk(id) {
  try {
    const snap = await db.collection('search_chunks').doc(id).get();
    if (!snap || !snap.data) {
      return null;
    }
    return Object.assign({ sourceId: id }, snap.data);
  } catch (error) {
    if (missingDocument(error)) {
      return null;
    }
    throw error;
  }
}

async function writeChunk(row) {
  const data = Object.assign({}, row);
  const id = data.sourceId;
  delete data._id;
  await db.collection('search_chunks').doc(id).set({ data });
}

async function removeChunk(id) {
  if (!id) {
    return;
  }
  try {
    await db.collection('search_chunks').doc(id).remove();
  } catch (error) {
    if (!missingDocument(error)) {
      throw error;
    }
  }
}

async function readTask(taskId) {
  try {
    const snap = await db.collection('search_index_tasks').doc(taskId).get();
    if (!snap || !snap.data) {
      return null;
    }
    return Object.assign({ taskId }, snap.data);
  } catch (error) {
    if (missingDocument(error)) {
      return null;
    }
    throw error;
  }
}

async function saveTask(task) {
  const data = Object.assign({}, task);
  delete data.batchFailed;
  await db.collection('search_index_tasks').doc(task.taskId).set({ data });
}

async function indexOne(videoId) {
  const video = await readVideo(videoId);
  if (!video || video.status !== 'published') {
    await removeChunk(videoId);
    return { id: videoId, kind: 'skipped' };
  }
  let existing = await readChunk(videoId);
  const startedHash = contentHash(video);
  const stale = markStaleForRewrite(existing, startedHash, Date.now());
  if (stale) {
    await writeChunk(stale);
    existing = stale;
  }
  const planned = await attemptEmbed({
    video,
    existing,
    now: Date.now(),
    maxInputChars: MAX_INPUT_CHARS,
    embed: (text) => embedChunkText(text),
  });
  const fresh = await readVideo(videoId);
  const storedHash = (fresh && fresh.contentHash) || '';
  const computedHash = fresh ? contentHash(fresh) : '';
  if (!shouldCommit(planned.startedHash, storedHash, computedHash)) {
    return { id: videoId, kind: 'unchanged' };
  }
  if (planned.action === 'skip') {
    if (!storedHash) {
      await db.collection('videos').doc(videoId).update({
        data: { contentHash: planned.startedHash },
      });
    }
    return { id: videoId, kind: outcomeKind(planned) };
  }
  await writeChunk(planned.row);
  if (!storedHash) {
    await db.collection('videos').doc(videoId).update({
      data: { contentHash: planned.startedHash },
    });
  }
  return {
    id: videoId,
    kind: outcomeKind(planned),
    error: planned.row && planned.row.error,
  };
}

async function handleQuery(event) {
  const scene = event && event.scene;
  const mode = resolveSearchMode(event && event.mode);
  if (scene !== 'video' && scene !== 'product') {
    return { ok: false, code: 'BAD_INPUT' };
  }
  if (scene === 'product') {
    return runSearch({ scene, mode, query: event && event.query });
  }
  const query = event && event.query;
  if (!String(query || '').trim()) {
    return runSearch({ scene, mode, query });
  }
  const [loaded, synonyms] = await Promise.all([loadPublishedVideos(), loadSynonyms()]);
  const videos = loaded.videos;
  const scheme1 = event && event.profile === 'scheme1';
  const threshold = scheme1 ? SCHEME1_COSINE_THRESHOLD : COSINE_THRESHOLD;
  const vectorOn = typeof threshold === 'number' && Number.isFinite(threshold);
  const publishedCount = videos.filter((video) => video && video.status === 'published').length;
  let embedError = false;
  let queryEmbedding;
  let chunks = [];
  if (mode === 'ai' && vectorOn && publishedCount > 0 && publishedCount <= VECTOR_CAP) {
    const sentence = expandQuery(query, synonyms).join(' ');
    const embedded = sentence
      ? await resolveQueryEmbedding({
        db,
        sentence,
        embed: (text) => embedChunkText(text),
        now: Date.now(),
        model: EMBEDDING_MODEL,
      })
      : { ok: false, error: 'embed_failed' };
    if (!embedded.ok) {
      embedError = true;
    } else {
      queryEmbedding = embedded.embedding;
      const now = Date.now();
      const cached = readCatalogChunks(videos, now);
      if (cached) {
        chunks = cached;
      } else {
        chunks = await loadChunks(videos);
        writeCatalogChunks(videos, chunks, now);
      }
    }
  }
  const result = runSearch({
    scene,
    mode,
    query,
    videos,
    synonyms,
    chunks,
    queryEmbedding,
    embedError,
    libraryTruncated: loaded.truncated,
    threshold,
    vectorLimit: scheme1 ? SCHEME1_VECTOR_LIMIT : undefined,
    profile: scheme1 ? 'scheme1' : '',
  });
  if (!result.ok || !result.items || !result.items.length) {
    return result;
  }
  return attachResultPosters(result, (payload) => cloud.getTempFileURL(payload));
}

async function handleReindex(event) {
  const videoId = String((event && event.videoId) || '').trim();
  if (!videoId) {
    badInput();
  }
  const outcome = await indexOne(videoId);
  invalidateCatalogReads();
  return { ok: true, videoId, status: outcome.kind };
}

async function handleDeleteChunk(event) {
  const videoId = String((event && event.videoId) || '').trim();
  if (!videoId) {
    badInput();
  }
  await removeChunk(videoId);
  invalidateCatalogReads();
  return { ok: true, videoId };
}

async function loadChunks(videos) {
  const command = db.command;
  const ids = (videos || []).map((video) => video && video._id).filter(Boolean);
  const batches = [];
  for (let index = 0; index < ids.length; index += 10) {
    const part = ids.slice(index, index + 10);
    batches.push(
      db
        .collection('search_chunks')
        .where({ sourceType: 'video', sourceId: command.in(part) })
        .field({
          sourceId: true,
          status: true,
          contentHash: true,
          embeddingModel: true,
          embedding: true,
        })
        .limit(10)
        .get(),
    );
  }
  const loaded = await Promise.all(batches);
  const rows = [];
  for (const res of loaded) {
    rows.push.apply(rows, (res && res.data) || []);
  }
  return rows;
}

async function listPublishedIds() {
  const res = await db
    .collection('videos')
    .where({ status: 'published' })
    .field({ _id: true })
    .limit(1000)
    .get();
  return (res.data || []).map((row) => row._id).filter(Boolean);
}

const TASK_DRIVE_BUDGET_MS = 45000;

async function advanceStoredTask(task) {
  return driveIndexTask({
    task,
    budgetMs: TASK_DRIVE_BUDGET_MS,
    now: Date.now,
    indexOne,
    saveTask,
    batchSize: INDEX_BATCH_SIZE,
  });
}

async function handleStartTask(event) {
  const taskType = event && event.taskType;
  if (taskType !== 'backfill' && taskType !== 'brandRename' && taskType !== 'rebuild') {
    badInput();
  }
  const provided = Array.isArray(event.videoIds) ? event.videoIds : [];
  const videoIds = provided.length ? provided : await listPublishedIds();
  const task = createTask({
    taskId: crypto.randomBytes(8).toString('hex'),
    taskType,
    videoIds,
    now: Date.now(),
  });
  await saveTask(task);
  if (!task.videoIds.length) {
    return taskView(task);
  }
  return advanceStoredTask(task);
}

async function handleAdvanceTask(event) {
  const taskId = String((event && event.taskId) || '').trim();
  if (!taskId) {
    badInput();
  }
  const task = await readTask(taskId);
  if (!task) {
    badInput();
  }
  if (!task.cursor) {
    return taskView(task);
  }
  return advanceStoredTask(task);
}

async function handleProbe(event) {
  const query = String((event && event.query) || '').trim();
  if (!query) {
    badInput();
  }
  const [loadedProbe, synonyms] = await Promise.all([loadPublishedVideos(), loadSynonyms()]);
  const videos = loadedProbe.videos;
  const sentence = expandQuery(query, synonyms).join(' ');
  const embedded = sentence ? await embedChunkText(sentence) : { ok: false, error: 'embed_failed' };
  if (!embedded.ok) {
    return { ok: false, code: embedded.error || 'embed_failed' };
  }
  const chunks = await loadChunks(videos);
  const scored = scorePublishedVideos({
    videos,
    chunks,
    queryEmbedding: embedded.embedding,
  });
  return {
    ok: true,
    published: scored.published,
    scored: scored.scored,
    items: scored.items,
  };
}

async function handleOps(event) {
  requireAdmin(event && event.ticket);
  if (event.action === 'probeCosine') {
    return handleProbe(event);
  }
  if (event.action === 'reindexVideo') {
    return handleReindex(event);
  }
  if (event.action === 'deleteChunk') {
    return handleDeleteChunk(event);
  }
  if (event.action === 'startIndexTask') {
    return handleStartTask(event);
  }
  if (event.action === 'advanceIndexTask') {
    return handleAdvanceTask(event);
  }
  if (event.action === 'auditIndex') {
    return handleAudit(event);
  }
  if (event.action === 'cleanupQueryCache') {
    return cleanupQueryCache({ db, now: Date.now() });
  }
  badInput();
}

async function handleAudit() {
  const loaded = await loadPublishedVideos();
  const chunks = await loadChunks(loaded.videos);
  const report = auditChunks(loaded.videos, chunks);
  return {
    ok: true,
    missing: report.missing,
    stale: report.stale,
    published: loaded.videos.filter((video) => video && video.status === 'published').length,
  };
}

async function handleFindVideos(event) {
  const query = String((event && event.query) || '').trim();
  if (!query) {
    return { ok: true, cards: [] };
  }
  const [loaded, synonyms] = await Promise.all([loadPublishedVideos(), loadSynonyms()]);
  return { ok: true, cards: findVideos(loaded.videos, query, synonyms) };
}

async function handle(event) {
  if (event && event.action === 'findVideos') {
    return handleFindVideos(event);
  }
  if (event && event.action) {
    return handleOps(event);
  }
  return handleQuery(event);
}

exports.main = async (event) => {
  try {
    return await handle(event);
  } catch (error) {
    return { ok: false, code: error.code === 'BAD_INPUT' ? 'BAD_INPUT' : 'FAIL' };
  }
};
